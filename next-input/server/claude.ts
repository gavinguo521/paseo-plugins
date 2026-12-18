import { access, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

const windowsExtensions = new Set([".exe", ".com", ".cmd", ".bat"]);

function windowsCandidates(name: string, path: string, home: string, pathExt: string | undefined, appData: string) {
  const extensions = new Set((pathExt?.trim() || ".COM;.EXE;.BAT;.CMD").toLowerCase()
    .split(";").map(ext => ext.trim()).filter(ext => windowsExtensions.has(ext)));
  const ordered = [...extensions].sort((a, b) => Number(b === ".exe") - Number(a === ".exe"));
  const dirs = new Set([
    ...path.split(";").filter(win32.isAbsolute).map(dir => win32.normalize(dir)),
    win32.join(home, ".local/bin"),
    ...(name === "claude" ? [win32.join(home, ".claude/local")]
      : [win32.join(home, ".npm-global/bin"), win32.join(home, ".bun/bin")]),
    win32.join(appData || win32.join(home, "AppData/Roaming"), "npm"),
  ]);
  return [...dirs].flatMap(dir => ordered.map(ext => win32.join(dir, name + ext)));
}

export function claudeCandidates(path = process.env.PATH ?? "", home = homedir(),
  platform = process.platform, pathExt = process.env.PATHEXT, appData = process.env.APPDATA ?? ""): string[] {
  if (platform === "win32") return windowsCandidates("claude", path, home, pathExt, appData);
  const { delimiter, isAbsolute, resolve, join } = posix;
  return [...new Set([
    ...path.split(delimiter).filter(isAbsolute).map(dir => resolve(dir, "claude")),
    join(home, ".local/bin/claude"), join(home, ".claude/local/claude"),
    "/opt/homebrew/bin/claude", "/usr/local/bin/claude",
  ])];
}

export function codexCandidates(path = process.env.PATH ?? "", home = homedir(),
  platform = process.platform, pathExt = process.env.PATHEXT, appData = process.env.APPDATA ?? ""): string[] {
  if (platform === "win32") return windowsCandidates("codex", path, home, pathExt, appData);
  const { delimiter, isAbsolute, resolve, join } = posix;
  return [...new Set([
    ...path.split(delimiter).filter(isAbsolute).map(dir => resolve(dir, "codex")),
    join(home, ".local/bin/codex"), join(home, ".npm-global/bin/codex"), join(home, ".bun/bin/codex"),
    "/opt/homebrew/bin/codex", "/usr/local/bin/codex",
  ])];
}

// 只识别 @openai/codex 的 npm bin 入口，不让 cmd.exe 解析参数，也不假定 daemon 本身是 Node。
export async function cliCommand(cli: string, args: string[]) {
  if (process.platform !== "win32" || !/\.(cmd|bat)$/i.test(cli)) return { file: cli, args };
  const shim = (await readFile(cli, "utf8")).replaceAll("\\", "/");
  const entry = /"%(?:dp0%\/|~dp0)(node_modules\/@openai\/codex\/bin\/codex\.js)"\s+%\*/i.exec(shim);
  if (!entry) throw new Error("无法识别 CLI 的 npm 启动脚本");
  const dir = win32.dirname(cli);
  const script = win32.join(dir, entry[1]);
  if (!(await stat(script)).isFile()) throw new Error("npm CLI 入口不是文件");
  for (const base of [dir, ...(process.env.PATH ?? "").split(win32.delimiter).filter(win32.isAbsolute)]) {
    const node = win32.join(base, "node.exe");
    if (await stat(node).then(info => info.isFile() && info.size > 0, () => false)) return { file: node, args: [script, ...args] };
  }
  throw new Error("找不到运行 npm CLI 所需的 node.exe");
}

export const findCodex = (candidates = codexCandidates()) => findExecutable(candidates);
export const findClaude = (candidates = claudeCandidates()) => findExecutable(candidates);

async function findExecutable(candidates: string[]): Promise<{ path: string | null; searched: string[] }> {
  const searched: string[] = [];
  for (const path of candidates) {
    searched.push(path);
    if (process.platform === "win32" && !windowsExtensions.has(win32.extname(path).toLowerCase())) continue;
    try {
      await access(path, constants.X_OK);
      if (!(await stat(path)).isFile()) continue;
      if (process.platform === "win32") await cliCommand(path, []);
      return { path, searched };
    } catch { /* 继续查找下一个安装位置。 */ }
  }
  return { path: null, searched };
}
