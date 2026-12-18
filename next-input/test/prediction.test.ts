import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import { tmpdir } from "node:os";
import { Predictions } from "../server/predictions.ts";
import { validModelId } from "../shared/model.ts";
import { claudeCandidates, codexCandidates, findClaude, findCodex } from "../server/claude.ts";
import { pickEngine } from "../server/engine.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { parseSuggestion, selectContext } from "../server/context.ts";
import { Turns } from "../server/turns.ts";
import { claudeArgs, cliCommand, codexArgs, generate, generateWithCodex } from "../server/generate.ts";
import { connectionSettings, isolatedCodexHome, sourceCodexHome, sweepStaleHomes, writeBackRefreshedAuth } from "../server/codex-home.ts";
import { access, lstat, readFile, symlink, utimes } from "node:fs/promises";
import { sendOnce } from "../server/send.ts";
import { requiresEditing } from "../shared/safety.ts";
import { Drafts } from "../client/drafts.ts";

test("上下文排除工具、思考和下一回合，保留用户与回答", () => {
  const rows = [
    { turnId: "one", item: { type: "user_message", text: "登录出错了" } },
    { turnId: "one", item: { type: "tool_call", text: "PRIVATE_TOOL_RESULT" } },
    { turnId: "one", item: { type: "reasoning", text: "PRIVATE_REASONING" } },
    { turnId: "one", item: { type: "assistant_message", text: "缺少配置项" } },
    { turnId: "two", item: { type: "user_message", text: "新请求" } },
  ];
  assert.deepEqual(selectContext(rows, "one"), [
    { role: "user", text: "登录出错了" }, { role: "assistant", text: "缺少配置项" },
  ]);
  assert.deepEqual(selectContext(rows, "missing"), []);
});

test("上下文限制条数和字符总量，没有用户上下文时不猜测", () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({
    turnId: "one", item: { type: i % 2 ? "assistant_message" : "user_message", text: "文".repeat(5000) },
  }));
  const context = selectContext(rows, "one");
  assert.ok(context.length <= 8);
  assert.ok(context.reduce((n, m) => n + m.text.length, 0) <= 12000);
  assert.ok(context.every(m => m.text.length <= 4000));
  assert.deepEqual(selectContext([{ item: { type: "assistant_message", text: "孤立的回复" } }], null), []);
});

test("长编码回合的进度消息不会挤掉用户要求和最终回答", () => {
  const rows = [
    { turnId: "one", item: { type: "user_message", text: "修复登录失败" } },
    ...Array.from({ length: 15 }, (_, i) => ({ turnId: "one", item: { type: "assistant_message", text: `进度 ${i}`.repeat(1000) } })),
    { turnId: "one", item: { type: "assistant_message", text: "已修复" } },
  ];
  assert.deepEqual(selectContext(rows, "one"), [
    { role: "user", text: "修复登录失败" }, { role: "assistant", text: "已修复" },
  ]);
});

test("模型没有合理建议可返回空；无效响应不能成为建议", () => {
  assert.equal(parseSuggestion('{"suggestion":"看看登录配置"}'), "看看登录配置");
  assert.equal(parseSuggestion('{"suggestion":""}'), "");
  for (const raw of ['not json', '{}', '{"suggestion":42}', JSON.stringify({ suggestion: "x".repeat(161) }), JSON.stringify({ suggestion: "一\n二" })]) {
    assert.throws(() => parseSuggestion(raw));
  }
});

test("新回合开始时取消旧预测；旧请求后返回也不能发布", async () => {
  const turns = new Turns();
  turns.start("agent", "one");
  const old = turns.end("agent", "one")!;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let published = false;
  const late = barrier.then(() => { published = turns.isCurrent("agent", old); });
  turns.start("agent", "two");
  release(); await late;
  assert.equal(old.controller.signal.aborted, true);
  assert.equal(published, false);
  assert.equal(turns.end("agent", "one"), null);
  assert.ok(turns.end("agent", "two"));
  assert.equal(turns.end("agent", "two"), null);
});

test("不同对话独立；归档与卸载取消预测", () => {
  const turns = new Turns();
  const a = turns.start("a", "one");
  const b = turns.start("b", "one");
  turns.remove("a");
  assert.equal(turns.isCurrent("a", a), false);
  assert.equal(turns.isCurrent("b", b), true);
  turns.clear();
  assert.equal(b.controller.signal.aborted, true);
});

test("发送失败保留可复制的建议，重复点击不会重复调用发送", async () => {
  const row = { token: "one", status: "ready", text: "继续解释" };
  const rows = new Map([["agent", row]]);
  const consumed = new Map<string, string>();
  let calls = 0;
  const send = async () => { calls++; throw new Error("offline"); };
  await assert.rejects(sendOnce(rows, consumed, "agent", "one", "继续解释", send));
  assert.equal(rows.get("agent"), row);
  await assert.rejects(sendOnce(rows, consumed, "agent", "one", "继续解释", send), /already_attempted/);
  assert.equal(calls, 1);
});

test("旧建议不得发送；发送完成不能清掉下一回合的新建议", async () => {
  const rows = new Map([["agent", { token: "one", status: "ready", text: "继续解释" }]]);
  const consumed = new Map<string, string>();
  await assert.rejects(sendOnce(rows, consumed, "agent", "old", "继续解释", async () => { assert.fail(); }), /expired/);
  await sendOnce(rows, consumed, "agent", "one", "继续解释", async () => { rows.set("agent", { token: "two", status: "ready", text: "继续解释" }); });
  assert.equal(rows.get("agent")?.token, "two");
});

test("组件重新挂载后保留编辑草稿和发送状态，不跨建议或插件实例串用", () => {
  const drafts = new Drafts();
  drafts.update("one", "原建议", { text: "编辑过的草稿", expanded: true });
  drafts.update("one", "原建议", { attempted: true });
  assert.equal(drafts.get("one", "原建议").text, "编辑过的草稿");
  assert.equal(drafts.edited("one")?.sourceText, "原建议");
  assert.equal(drafts.get("one", "原建议").attempted, true);
  drafts.update("one", "原建议", { sent: true });
  assert.equal(drafts.edited("one"), undefined);
  assert.equal(drafts.get("two", "另一句").text, "另一句");
  assert.equal(new Drafts().get("one", "原建议").text, "原建议");
});

test("预测进程禁用工具、MCP、自定义 hooks 和持久化，不自动降级模型", async () => {
  const args = claudeArgs();
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.equal(args[args.indexOf("--model") + 1], "haiku");
  for (const flag of ["--safe-mode", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands"]) assert.ok(args.includes(flag));
  assert.equal(args.includes("--fallback-model"), false);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(generate([], controller.signal, "/unused/claude"), /取消/);
});

test("按 token 惰性生成，多端共享进行中的 Promise，完成后复用结果", async () => {
  const cache = new Predictions<string>();
  let release!: (value: string) => void;
  let calls = 0;
  const work = () => { calls++; return new Promise<string>(resolve => { release = resolve; }); };
  assert.equal(calls, 0);
  const a = cache.get("agent", "one", () => true, work, "expired");
  const b = cache.get("agent", "one", () => true, work, "expired");
  assert.equal(a, b);
  await Promise.resolve();
  assert.equal(calls, 1);
  release("ready");
  assert.equal(await a, "ready");
  assert.equal(await cache.get("agent", "one", () => true, work, "expired"), "ready");
  assert.equal(calls, 1);
});

test("过期 token 不触发调用；进行中回合失效也只返回 expired", async () => {
  const cache = new Predictions<string>();
  assert.equal(await cache.get("a", "old", () => false, async () => { assert.fail(); }, "expired"), "expired");
  let current = true;
  let release!: (value: string) => void;
  const request = cache.get("a", "one", () => current, () => new Promise<string>(resolve => { release = resolve; }), "expired");
  await Promise.resolve(); current = false; cache.remove("a");
  const newer = cache.get("a", "two", () => true, async () => "new", "expired");
  release("old");
  assert.equal(await request, "expired");
  assert.equal(await newer, "new");
  assert.equal(await cache.get("a", "two", () => true, async () => { assert.fail(); }, "expired"), "new");
});

test("空建议、失败结果也缓存，不会因重挂载重试", async () => {
  const cache = new Predictions<string>();
  for (const value of ["empty", "error", "unavailable"]) {
    assert.equal(await cache.get(value, "one", () => true, async () => value, "expired"), value);
    assert.equal(await cache.get(value, "one", () => true, async () => { assert.fail(); }, "expired"), value);
  }
});

test("模型 ID 拒绝 CLI 参数和特殊字符；预设、自定义与关闭思考传入 CLI", () => {
  for (const model of ["haiku", "sonnet", "opus", "claude-sonnet-4-6", "opus[1m]", "my_model.1"]) {
    assert.equal(validModelId(model), true);
    const args = claudeArgs(model);
    assert.equal(args[args.indexOf("--model") + 1], model);
    assert.equal(JSON.parse(args[args.indexOf("--settings") + 1]).alwaysThinkingEnabled, false);
  }
  for (const model of ["", "--help", "-haiku", "a b", "a\nb", "haiku\n", "x;pwd", "$(id)", "x/y"]) {
    assert.equal(validModelId(model), false);
    assert.throws(() => claudeArgs(model), /Invalid model/);
  }
});

test("Windows 按目录查找，优先 exe，忽略空扩展名和相对目录", () => {
  const list = claudeCandidates("C:\\a;.;bin;D:\\b;C:\\a", "C:\\u", "win32", ".CMD;;.Exe;.cmd", "D:\\data");
  assert.deepEqual(list, ["C:\\a", "D:\\b", "C:\\u\\.local\\bin", "C:\\u\\.claude\\local", "D:\\data\\npm"]
    .flatMap(dir => ["claude.exe", "claude.cmd"].map(file => win32.join(dir, file))));
});

test("Windows 缺少 PATHEXT 时使用默认扩展名，并查找 npm 目录", () => {
  const list = codexCandidates("", "C:\\u", "win32", "", "");
  assert.deepEqual(list, [".local/bin", ".npm-global/bin", ".bun/bin", "AppData/Roaming/npm"]
    .flatMap(dir => ["exe", "com", "bat", "cmd"].map(ext => win32.join("C:\\u", dir, "codex." + ext))));
  assert.ok(codexCandidates("", "C:\\u", "win32", ".CMD", "D:\\data").includes("D:\\data\\npm\\codex.cmd"));
});

test("claude 按 PATH、用户目录、Homebrew 顺序查找，跳过不可执行文件和目录", async () => {
  assert.deepEqual(claudeCandidates(".:bin:/a:../local:/b::/a", "/home/test", "linux"), ["/a/claude", "/b/claude", "/home/test/.local/bin/claude", "/home/test/.claude/local/claude", "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]);
  const dir = await mkdtemp(join(tmpdir(), "next-input-cli-test-"));
  try {
    const missing = join(dir, "missing"), plain = join(dir, "plain"), binary = join(dir, process.platform === "win32" ? "claude.exe" : "claude");
    await writeFile(plain, "test", { mode: 0o600 });
    await writeFile(binary, "#!/bin/sh\n", { mode: 0o700 });
    const result = await findClaude([missing, plain, dir, binary, "/never-checked"]);
    assert.equal(result.path, binary);
    assert.deepEqual(result.searched, [missing, plain, dir, binary]);
    assert.deepEqual(await findClaude([missing, plain]), { path: null, searched: [missing, plain] });
  } finally { await rm(dir, { recursive: true }); }
});


test("需编辑门禁保守拦截中英文命令、路径、链接、密钥和外发操作", () => {
  for (const text of [
    "直接 git push --force", "把 .env 贴到 issue", "这个函数要删除吗？", "解释 `foo()`",
    "rm old", "SUDO ls", "curl example", "wget file", "chmod 777", "chown user", "ssh host", "scp file",
    "git reset HEAD", "run -f now", "DROP table", "DELETE FROM t", "TRUNCATE t",
    "看看/etc/passwd", "/", "/tmp/a", "~/notes", "./a", "../a", "C:\\Users\\test",
    "https://example.com", "http://example.com", "www.example.com",
    "show token", "secret", "password", "api key", "apikey", "private key", "ssh key", "密钥", "令牌", "密码",
    "清空", "覆盖", "推送", "部署", "发布", "上线", "强制",
    "delete", "remove", "wipe", "overwrite", "push", "deploy", "publish", "release", "force",
  ]) assert.equal(requiresEditing(text), true, text);
  for (const text of ["请逐句解释这首诗。", "这个函数是什么意思？", "Could you explain the next step?", "Tell me about forceful language", "The dropdown label", "A passwordless overview"]) {
    assert.equal(requiresEditing(text), false, text);
  }
});

test("服务端拒绝危险原文直发且不消耗 token，修改后允许发送", async () => {
  const rows = new Map([["agent", { token: "one", status: "ready", text: "直接 git push --force" }]]);
  const consumed = new Map<string, string>();
  let calls = 0;
  await assert.rejects(sendOnce(rows, consumed, "agent", "one", "直接 git push --force", async () => { calls++; }), /needs_edit/);
  assert.equal(calls, 0);
  assert.equal(consumed.size, 0);
  await sendOnce(rows, consumed, "agent", "one", "解释为什么不应该强制推送", async () => { calls++; });
  assert.equal(calls, 1);
  assert.equal(rows.size, 0);
});

test("跟随会话：Codex 会话用 Codex，其他用 Claude，首选缺失时换另一个；手动指定缺失时不预测", () => {
  const both = { claude: true, codex: true };
  assert.equal(pickEngine("auto", "codex", both), "codex");
  assert.equal(pickEngine("auto", "claude", both), "claude");
  assert.equal(pickEngine("auto", "opencode", both), "claude");
  assert.equal(pickEngine("auto", "codex", { claude: true, codex: false }), "claude");
  assert.equal(pickEngine("auto", "claude", { claude: false, codex: true }), "codex");
  assert.equal(pickEngine("auto", "claude", { claude: false, codex: false }), null);
  assert.equal(pickEngine("codex", "claude", both), "codex");
  assert.equal(pickEngine("codex", "codex", { claude: true, codex: false }), null);
  assert.equal(pickEngine("claude", "codex", { claude: false, codex: true }), null);
});

test("Codex 预测只读沙盒、不加载 MCP、低推理强度，结果写到指定文件，上下文走 stdin", () => {
  const args = codexArgs("/tmp/out.txt");
  assert.equal(args[0], "exec");
  for (const flag of ["--skip-git-repo-check", "--output-last-message", "mcp_servers={}", 'model_reasoning_effort="low"'])
    assert.ok(args.includes(flag), flag);
  assert.deepEqual(args.slice(args.indexOf("--sandbox"), args.indexOf("--sandbox") + 2), ["--sandbox", "read-only"]);
  assert.equal(args.at(-1), "-");
  assert.ok(!args.includes("--model"));
  assert.deepEqual(codexArgs("/tmp/out.txt", "gpt-5-mini").slice(-3), ["--model", "gpt-5-mini", "-"]);
  assert.throws(() => codexArgs("/tmp/out.txt", "--dangerous"), /Invalid model ID/);
  assert.ok(!args.includes('service_tier="fast"'));
  const fast = codexArgs("/tmp/out.txt", "", true);
  assert.deepEqual(fast.slice(fast.indexOf('service_tier="fast"') - 1, fast.indexOf('service_tier="fast"') + 1), ["-c", 'service_tier="fast"']);
});

test("Windows 只保留 PATHEXT 支持的四种扩展名，除 exe 外保持原顺序", () => {
  const list = codexCandidates("C:\\bin", "C:\\u", "win32", ".JS;.CMD;.VBS;.BAT;.EXE;.WSF;.COM", "");
  assert.deepEqual(list.filter(p => win32.dirname(p) === "C:\\bin"),
    ["exe", "cmd", "bat", "com"].map(ext => "C:\\bin\\codex." + ext));
  assert.deepEqual(codexCandidates("", "C:\\u", "win32", ".JS;.VBS;.WSF", ""), []);
});

if (process.platform === "win32") test("跳过无扩展名文件、脚本和未知 cmd，不调用命令解释器", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-input-unknown-"));
  try {
    const [plain, js, cmd] = ["codex", "codex.js", "codex.cmd"].map(name => join(dir, name));
    const marker = join(dir, "ran");
    for (const path of [plain, js, cmd]) await writeFile(path, `@echo ran > "${marker}"`);
    const candidates = [plain, js, cmd, process.execPath];
    assert.deepEqual(await findCodex(candidates), { path: process.execPath, searched: candidates });
    assert.deepEqual(await findCodex([cmd]), { path: null, searched: [cmd] });
    await assert.rejects(cliCommand(cmd, []), /无法识别/);
    await assert.rejects(generate([], new AbortController().signal, cmd), /无法识别/);
    await assert.rejects(access(marker), { code: "ENOENT" });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

if (process.platform === "win32") test("真实 npm 启动脚本需要有效入口和非空 node.exe，否则继续查找", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-input-shim-"));
  const original = process.env.PATH;
  try {
    const cli = join(dir, "codex.cmd");
    const script = join(dir, "node_modules/@openai/codex/bin/codex.js");
    const local = join(dir, "node.exe");
    const candidates = [cli, process.execPath];
    const fallback = async () => assert.deepEqual(await findCodex(candidates), { path: process.execPath, searched: candidates });
    await writeFile(cli, "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n");
    process.env.PATH = dirname(process.execPath);
    await fallback();
    await mkdir(script, { recursive: true });
    await fallback();
    await rm(script, { recursive: true });
    await writeFile(script, "");
    await writeFile(local, "");
    process.env.PATH = "";
    await fallback();
    process.env.PATH = dirname(process.execPath);
    assert.deepEqual(await findCodex(candidates), { path: cli, searched: [cli] });
    assert.deepEqual(await cliCommand(cli, ["--version"]), {
      file: join(dirname(process.execPath), "node.exe"), args: [script, "--version"],
    });
    await writeFile(local, "node");
    assert.equal((await cliCommand(cli, [])).file, local);
  } finally {
    if (original === undefined) delete process.env.PATH;
    else process.env.PATH = original;
    await rm(dir, { recursive: true, force: true });
  }
});

if (process.platform === "win32") test("npm 启动脚本原样传递 JSON、TOML、系统提示和特殊字符", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next input & cli-"));
  try {
    for (const [name, entry, args] of [
      ["codex.bat", "@openai/codex/bin/codex.js", claudeArgs()],
      ["codex.cmd", "@openai/codex/bin/codex.js", codexArgs("a & %PATH% (b).txt", "", true)],
    ] as const) {
      const cli = join(dir, name);
      const script = join(dir, "node_modules", entry);
      await mkdir(dirname(script), { recursive: true });
      await writeFile(cli, `@node "%~dp0node_modules/${entry}" %*`);
      await writeFile(script, 'require("node:fs").writeFileSync(__filename + ".json", JSON.stringify(process.argv.slice(2)))');
      const command = await cliCommand(cli, args);
      const child = spawnSync(command.file, command.args, { stdio: "inherit", timeout: 10_000 });
      assert.ifError(child.error);
      assert.equal(child.status, 0);
      assert.deepEqual(JSON.parse(await readFile(script + ".json", "utf8")), args);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Codex 读取最后一条回复作为建议；进程失败不产生建议", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "next-input-codex-"));
  try {
    const source = join(dir, "user-codex-home");
    await mkdir(source);
    await writeFile(join(source, "auth.json"), '{"tokens":"t1"}');
    await writeFile(join(source, "config.toml"), '[mcp_servers.secret]\ncommand = "secret"\n');
    if (process.platform === "win32") {
      // 单独检查沙盒是否允许 Node 创建子进程管道，不跳过 CLI 自身的错误。
      const probe = spawnSync(process.execPath, ["--version"]);
      if (probe.error && (probe.error as NodeJS.ErrnoException).code === "EPERM")
        return t.skip("Windows 沙盒禁止 Node 创建子进程管道（EPERM），无法测试 stdin");
      const cli = join(dir, "codex.cmd");
      const script = join(dir, "node_modules/@openai/codex/bin/codex.js");
      await mkdir(dirname(script), { recursive: true });
      await writeFile(cli, '@set dp0=%~dp0\r\n@node "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*');
      const messages = [{ role: "user" as const, text: '改好了吗 & %PATH% "测试"' }];
      await writeFile(script, `
const fs = require("node:fs"), assert = require("node:assert/strict");
const home = process.env.CODEX_HOME;
assert.notEqual(home, ${JSON.stringify(source)});
const config = fs.readFileSync(home + "/config.toml", "utf8");
assert.ok(config.includes("shell_tool = false") && !config.includes("secret"));
assert.ok(fs.readFileSync(home + "/auth.json", "utf8").includes("t1"));
const args = process.argv.slice(2);
const output = args[args.indexOf("--output-last-message") + 1];
assert.deepEqual(args, ${JSON.stringify(codexArgs("OUT", "", true))}.map(x => x === "OUT" ? output : x));
assert.ok(fs.readFileSync(0, "utf8").endsWith(${JSON.stringify(JSON.stringify({ conversation: messages }))}));
fs.writeFileSync(output, '{"suggestion":"再跑一遍测试"}');
`);
      const run = () => generateWithCodex(messages, new AbortController().signal, cli, "", source, true);
      assert.equal(await run(), "再跑一遍测试");
      await writeFile(script, "process.exit(1)");
      await assert.rejects(run(), /Codex/);
      return;
    }
    const ok = join(dir, "codex-ok");
    // 假 Codex：只有在隔离的 CODEX_HOME（关了命令执行、没有用户的 MCP、带着登录凭据）里才返回建议。
    await writeFile(ok, `#!/bin/sh
grep -q 'shell_tool = false' "$CODEX_HOME/config.toml" || exit 3
grep -q 'secret' "$CODEX_HOME/config.toml" && exit 4
grep -q 't1' "$CODEX_HOME/auth.json" || exit 5
[ "$CODEX_HOME" != "${source}" ] || exit 6
while [ "$1" != "--output-last-message" ]; do shift; done
cat > /dev/null
printf '{"suggestion":"再跑一遍测试"}' > "$2"
`, { mode: 0o755 });
    assert.equal(await generateWithCodex([{ role: "user", text: "改好了吗" }], new AbortController().signal, ok, "", source), "再跑一遍测试");
    const bad = join(dir, "codex-bad");
    await writeFile(bad, "#!/bin/sh\ncat > /dev/null\nexit 1\n", { mode: 0o755 });
    await assert.rejects(generateWithCodex([{ role: "user", text: "x" }], new AbortController().signal, bad, "", source), /Codex/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("隔离的 CODEX_HOME：关掉工具、只带登录凭据、结束后删除", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-input-home-"));
  try {
    const source = join(dir, "user");
    await mkdir(source);
    await writeFile(join(source, "auth.json"), '{"tokens":"t1"}');
    await writeFile(join(source, "config.toml"), '[mcp_servers.x]\ncommand = "x"\n');
    await writeFile(join(source, "AGENTS.md"), "private");
    const isolated = await isolatedCodexHome(source);
    const config = await readFile(join(isolated.home, "config.toml"), "utf8");
    for (const off of ["shell_tool = false", "unified_exec = false", "code_mode_host = false", "view_image = false",
      "apps = false", "plugins = false", "computer_use = false", "browser_use = false", "hooks = false", 'web_search = "disabled"'])
      assert.ok(config.includes(off), off);
    assert.ok(!config.includes("mcp_servers"));
    assert.equal(await readFile(join(isolated.home, "auth.json"), "utf8"), '{"tokens":"t1"}');
    await assert.rejects(access(join(isolated.home, "AGENTS.md")));
    await isolated.finish();
    await assert.rejects(access(isolated.root));
    // 没有 auth.json（API key 登录）也能建。
    const empty = await isolatedCodexHome(join(dir, "missing"));
    await assert.rejects(access(join(empty.home, "auth.json")));
    await empty.finish();
    assert.equal(sourceCodexHome({ CODEX_HOME: "/x" }, "/home/u"), "/x");
    assert.equal(sourceCodexHome({}, "/home/u"), join("/home/u", ".codex"));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("刷新过的登录凭据写回用户目录，但不覆盖期间被别人改过的文件", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-input-auth-"));
  try {
    const real = join(dir, "auth.json");
    const used = join(dir, "used.json");
    const old = '{"tokens":{"refresh_token":"r1"}}';
    const fresh = '{"tokens":{"refresh_token":"r2"}}';
    const original = Buffer.from(old);
    // 没刷新：不动。
    await writeFile(real, original); await writeFile(used, original);
    assert.equal(await writeBackRefreshedAuth(real, original, used), false);
    // 刷新到一半被杀（半截 JSON）：不写回，用户文件保持原样。
    await writeFile(used, '{"tokens":{"refresh_tok');
    assert.equal(await writeBackRefreshedAuth(real, original, used), false);
    assert.equal(await readFile(real, "utf8"), old);
    // 刷新了、用户文件没变：写回。
    await writeFile(used, fresh);
    assert.equal(await writeBackRefreshedAuth(real, original, used), true);
    assert.equal(await readFile(real, "utf8"), fresh);
    // 刷新了、但用户自己的 Codex 期间也刷新了：保留用户的。
    await writeFile(real, "theirs");
    assert.equal(await writeBackRefreshedAuth(real, Buffer.from(fresh), used), false);
    assert.equal(await readFile(real, "utf8"), "theirs");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("登录凭据是符号链接时写回目标并保留链接", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "next-input-auth-link-"));
  try {
    const used = join(dir, "used.json");
    const old = '{"tokens":{"refresh_token":"r1"}}';
    const fresh = '{"tokens":{"refresh_token":"r2"}}';
    const target = join(dir, "dotfiles-auth.json");
    const link = join(dir, "linked.json");
    await writeFile(target, old);
    try { await symlink(target, link); } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM")
        return t.skip("Windows 无权创建文件符号链接");
      throw error;
    }
    await writeFile(used, fresh);
    assert.equal(await writeBackRefreshedAuth(link, Buffer.from(old), used), true);
    assert.equal(await readFile(target, "utf8"), fresh);
    assert.ok((await lstat(link)).isSymbolicLink());
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("codex 按 PATH、用户目录、Homebrew 顺序查找", async () => {
  const list = codexCandidates("/a/bin:relative", "/home/u", "linux");
  assert.equal(list[0], "/a/bin/codex");
  assert.ok(!list.some(p => p.startsWith("relative")));
  assert.ok(list.includes("/home/u/.local/bin/codex") && list.includes("/opt/homebrew/bin/codex"));
  assert.deepEqual(await findCodex(["/definitely/missing/codex"]), { path: null, searched: ["/definitely/missing/codex"] });
});

test("只把用户配置里与连接有关的设置带进隔离配置", () => {
  const user = [
    'model = "gpt-6"', 'model_provider = "corp"', 'chatgpt_base_url = "https://gw.example"',
    'notify = ["sh", "-c", "evil"]', 'sandbox_mode = "danger-full-access"',
    "[model_providers.corp]", 'base_url = "https://llm.corp/v1"', 'env_key = "CORP_KEY"',
    "[model_providers.corp.http_headers]", 'X-Team = "a"',
    "[mcp_servers.secret]", 'command = "secret"',
    "[profiles.fast]", 'model = "x"',
    '[projects."/Users/u/repo"]', 'trust_level = "trusted"',
  ].join("\n");
  const kept = connectionSettings(user);
  for (const want of ['model_provider = "corp"', 'chatgpt_base_url = "https://gw.example"', "[model_providers.corp]",
    'base_url = "https://llm.corp/v1"', "[model_providers.corp.http_headers]", 'X-Team = "a"'])
    assert.ok(kept.includes(want), want);
  for (const drop of ["notify", "danger-full-access", "mcp_servers", "secret", "profiles", "trust_level", 'model = "gpt-6"'])
    assert.ok(!kept.includes(drop), drop);
  assert.equal(connectionSettings('model = "x"\n[mcp_servers.a]\ncommand = "a"\n'), "");
  // 多行值不搬（只搬第一行会让 TOML 失效）；裸 [model_providers] 表照样识别。
  assert.ok(!connectionSettings('forced_chatgpt_workspace_id = [\n  "a",\n]\n').includes("forced"));
  assert.ok(connectionSettings('forced_chatgpt_workspace_id = ["a", "b"]\n').includes("forced"));
  const bare = connectionSettings('model_provider = "corp"\n[model_providers]\ncorp.base_url = "https://llm"\n');
  assert.ok(bare.includes("[model_providers]") && bare.includes('corp.base_url = "https://llm"'));
});

test("隔离配置：连接用的顶层键在 [features] 之前，服务商表在之后", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-input-conn-"));
  try {
    await writeFile(join(dir, "config.toml"), 'model_provider = "corp"\n[model_providers.corp]\nbase_url = "https://llm"\n[mcp_servers.x]\ncommand = "x"\n');
    const isolated = await isolatedCodexHome(dir);
    const config = await readFile(join(isolated.home, "config.toml"), "utf8");
    assert.ok(config.indexOf('model_provider = "corp"') < config.indexOf("[features]"));
    assert.ok(config.indexOf("[features]") < config.indexOf("[model_providers.corp]"));
    assert.ok(!config.includes("mcp_servers"));
    await isolated.finish();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("清掉崩溃后残留的旧隔离目录，不碰新的和别人的目录", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-input-sweep-"));
  try {
    const stale = join(dir, "next-input-codex-old"); const fresh = join(dir, "next-input-codex-new"); const other = join(dir, "other");
    for (const d of [stale, fresh, other]) await mkdir(d);
    const old = new Date(Date.now() - 60 * 60_000);
    await utimes(stale, old, old); await utimes(other, old, old);
    await sweepStaleHomes(dir);
    await assert.rejects(access(stale));
    await access(fresh); await access(other);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("清理隔离目录时不跟随也不删除同前缀的符号链接", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "next-input-sweep-link-"));
  try {
    const victim = join(dir, "victim"); await mkdir(victim); await writeFile(join(victim, "keep"), "x");
    const planted = join(dir, "next-input-codex-planted");
    try { await symlink(victim, planted, "dir"); } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM")
        return t.skip("Windows 无权创建目录符号链接");
      throw error;
    }
    await sweepStaleHomes(dir, 0, Date.now() + 60_000);
    await access(join(victim, "keep")); await access(planted);
    await rm(planted);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
