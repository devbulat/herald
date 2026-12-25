// Best-effort, local-only attention detection. Unknown state means send.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename } from "node:path";

type Runner = (command: string, args: string[]) => Promise<string | undefined>;
type Context = { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; pid: number; uid?: number };
type ProcessInfo = { pid: number; parent: number; tty?: string; command: string };
const exec = promisify(execFile);
const runLocal: Runner = async (command, args) => {
  try {
    const { stdout } = await exec(command, args, { encoding: "utf8", timeout: 1800, maxBuffer: 1024 * 1024 });
    return stdout.trim();
  } catch { return undefined; }
};

const macTerminals = new Set([
  "com.apple.Terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty",
  "net.kovidgoyal.kitty", "org.alacritty", "com.github.wez.wezterm",
  "dev.warp.Warp-Stable",
]);
const linuxTerminals = new Set([
  "ghostty", "alacritty", "kitty", "wezterm-gui", "wezterm", "konsole",
  "gnome-terminal-server", "gnome-terminal-", "xfce4-terminal", "xterm",
  "mate-terminal", "lxterminal", "tilix", "terminator", "foot", "footclient",
  "qterminal", "st", "urxvt",
]);

// Use AppKit directly, not System Events or Accessibility automation.
// CGSSessionScreenIsLocked is a best-effort session key observed on macOS;
// the console and completed-login flags must also be positively confirmed.
const macProbe = `
ObjC.import('AppKit');
ObjC.import('CoreGraphics');
function run() {
  const isTrue = value => value === true || value === 1;
  const isFalse = value => value === false || value === 0;
  const session = ObjC.deepUnwrap($.CGSessionCopyCurrentDictionary());
  if (!session || !isTrue(session.kCGSSessionOnConsoleKey) || !isTrue(session.kCGSessionLoginDoneKey)) {
    return JSON.stringify({ available: false });
  }
  const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  const display = Number($.CGMainDisplayID());
  const sleepState = display > 0 ? $.CGDisplayIsAsleep(display) : undefined;
  return JSON.stringify({
    available: true,
    uid: session.kCGSSessionUserIDKey,
    onConsole: true,
    loginDone: true,
    locked: session.CGSSessionScreenIsLocked !== undefined && !isFalse(session.CGSSessionScreenIsLocked),
    displayAsleep: !isFalse(sleepState),
    pid: Number(app.processIdentifier),
    bundle: ObjC.unwrap(app.bundleIdentifier)
  });
}
`;

function positivePid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 1;
}
function parseProcesses(output: string): Map<number, ProcessInfo> {
  const result = new Map<number, ProcessInfo>();
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const [, pid, parent, terminal, command] = match;
    result.set(Number(pid), { pid: Number(pid), parent: Number(parent),
      tty: terminal && /^(?:tty|pts\/|pty|s\d+$)/.test(terminal) ? terminal : undefined,
      command: command! });
  }
  return result;
}
function ancestors(pid: number, processes: Map<number, ProcessInfo>): ProcessInfo[] {
  const result: ProcessInfo[] = [];
  const seen = new Set<number>();
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid);
    const info = processes.get(pid);
    if (!info) break;
    result.push(info);
    pid = info.parent;
  }
  return result;
}
function isOnlyLocalTerminal(pid: number, terminalPid: number, processes: Map<number, ProcessInfo>): boolean {
  const lineage = ancestors(pid, processes);
  const terminal = lineage.find(item => item.pid === terminalPid);
  if (!terminal) return false;

  // Multiple tabs/panes can share a GUI process. Only suppress when the
  // originating TTY is identifiable and is the sole distinct descendant TTY.
  const tty = lineage.find(item => item.tty)?.tty;
  if (!tty) return false;
  const children = new Map<number, ProcessInfo[]>();
  for (const item of processes.values()) {
    const siblings = children.get(item.parent) ?? [];
    siblings.push(item);
    children.set(item.parent, siblings);
  }
  const stack = [terminal];
  const seen = new Set<number>();
  const terminals = new Set<string>();
  while (stack.length) {
    const item = stack.pop()!;
    if (seen.has(item.pid)) continue;
    seen.add(item.pid);
    if (item.tty) terminals.add(item.tty);
    if (terminals.size > 1) return false;
    stack.push(...(children.get(item.pid) ?? []));
  }
  return terminals.size === 1 && terminals.has(tty);
}

async function macFocus(run: Runner, context: Context): Promise<number | undefined> {
  const raw = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", macProbe]);
  if (!raw) return undefined;
  try {
    const data = JSON.parse(raw);
    if (data.available !== true || data.onConsole !== true || data.loginDone !== true ||
        data.locked !== false || data.displayAsleep !== false || context.uid === undefined ||
        data.uid !== context.uid || !positivePid(data.pid) || !macTerminals.has(data.bundle)) return undefined;
    return data.pid;
  } catch { return undefined; }
}
function properties(text: string): Record<string, string> {
  return Object.fromEntries(text.split("\n").filter(line => line.includes("=")).map(line => {
    const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)];
  }));
}
async function linuxFocus(run: Runner, context: Context): Promise<number | undefined> {
  if (!/^(?:unix)?:\d+(?:\.\d+)?$/.test(context.env.DISPLAY ?? "") || context.env.WAYLAND_DISPLAY ||
      (context.env.XDG_SESSION_TYPE && context.env.XDG_SESSION_TYPE !== "x11")) return undefined;
  const session = context.env.XDG_SESSION_ID;
  if (session && !/^[a-zA-Z0-9_-]+$/.test(session)) return undefined;
  const [raw, window, display] = await Promise.all([
    run("loginctl", ["show-session", session || "self", "-p", "Active", "-p", "Remote", "-p", "Type", "-p", "LockedHint"]),
    run("xprop", ["-root", "_NET_ACTIVE_WINDOW"]),
    run("xset", ["q"]),
  ]);
  if (!raw || !window || !display) return undefined;
  const info = properties(raw);
  if (info.Active !== "yes" || info.Remote !== "no" || info.Type !== "x11" || info.LockedHint !== "no" ||
      !/Monitor is On\b/i.test(display)) return undefined;
  const id = /_NET_ACTIVE_WINDOW[^\n]*window id # (0x[\da-f]+)/i.exec(window)?.[1];
  if (!id || /^0x0+$/i.test(id)) return undefined;
  const owner = await run("xprop", ["-id", id, "_NET_WM_PID"]);
  const pid = Number(/_NET_WM_PID\(CARDINAL\)\s*=\s*(\d+)\s*$/.exec(owner ?? "")?.[1]);
  return positivePid(pid) ? pid : undefined;
}

export async function shouldSuppressCompletion(
  context: Context = { platform: process.platform, env: process.env, pid: process.pid, uid: process.getuid?.() },
  run: Runner = runLocal,
): Promise<boolean> {
  // Remote shells, multiplexers and background/non-GUI sessions always notify.
  if (context.env.SSH_CONNECTION || context.env.SSH_CLIENT || context.env.SSH_TTY ||
      context.env.TMUX || context.env.STY || context.env.CI) return false;
  try {
    const activePid = context.platform === "darwin" ? await macFocus(run, context)
      : context.platform === "linux" ? await linuxFocus(run, context) : undefined;
    if (activePid === undefined) return false;
    const raw = await run(context.platform === "darwin" ? "/bin/ps" : "ps", ["-axo", "pid=,ppid=,tty=,comm="]);
    if (!raw) return false;
    const processes = parseProcesses(raw);
    const owner = processes.get(activePid);
    if (!owner || (context.platform === "linux" && !linuxTerminals.has(basename(owner.command)))) return false;
    return isOnlyLocalTerminal(context.pid, activePid, processes);
  } catch { return false; }
}
