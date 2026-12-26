// Best-effort, local-only attention detection. Unknown state means send.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { basename } from "node:path";

import { normalizeTty, terminalAdapter, type Runner, type TerminalContext } from "./attention/terminals.js";
export type Context = { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; pid: number; uid?: number };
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
  // CGSessionCopyCurrentDictionary returns a CFDictionaryRef, not an ObjC
  // object. Unwrapping the raw reference silently omits the session keys.
  const session = ObjC.deepUnwrap(ObjC.castRefToObject($.CGSessionCopyCurrentDictionary()));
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
      tty: normalizeTty(terminal),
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

export type AttentionReport = {
  platform: NodeJS.Platform;
  screen: string;
  foreground: string;
  terminal: string;
  adapter: string;
  method: "none" | "adapter" | "fallback";
  session: "focused" | "not focused" | "unknown";
  suppress: boolean;
  reason: string;
};
type Focus = { pid?: number; bundle?: string; screen: string; reason: string };

async function macFocus(run: Runner, context: Context): Promise<Focus> {
  const raw = await run("/usr/bin/osascript", ["-l", "JavaScript", "-e", macProbe]);
  const unknown = { screen: "unknown", reason: "macOS session/display probe unavailable" };
  if (!raw) return unknown;
  try {
    const data = JSON.parse(raw);
    if (data.available !== true || data.onConsole !== true || data.loginDone !== true ||
        context.uid === undefined || data.uid !== context.uid) return unknown;
    if (data.locked === true) return { screen: "locked", reason: "Screen locked" };
    if (data.displayAsleep === true) return { screen: "asleep", reason: "Display asleep" };
    if (data.locked !== false || data.displayAsleep !== false) return unknown;
    if (!positivePid(data.pid) || typeof data.bundle !== "string") return { screen: "unlocked and awake", reason: "Foreground app unavailable" };
    return { screen: "unlocked and awake", pid: data.pid, bundle: data.bundle, reason: "" };
  } catch { return unknown; }
}
function properties(text: string): Record<string, string> {
  return Object.fromEntries(text.split("\n").filter(line => line.includes("=")).map(line => {
    const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)];
  }));
}
async function linuxFocus(run: Runner, context: Context): Promise<Focus> {
  const unknown = { screen: "unknown", reason: "X11 session/display probe unavailable" };
  if (context.env.WAYLAND_DISPLAY || context.env.XDG_SESSION_TYPE === "wayland")
    return { screen: "unknown", reason: "Wayland focus detection is unavailable" };
  if (!/^(?:unix)?:\d+(?:\.\d+)?$/.test(context.env.DISPLAY ?? "") ||
      (context.env.XDG_SESSION_TYPE && context.env.XDG_SESSION_TYPE !== "x11")) return unknown;
  const session = context.env.XDG_SESSION_ID;
  if (session && !/^[a-zA-Z0-9_-]+$/.test(session)) return unknown;
  const [raw, window, display] = await Promise.all([
    run("loginctl", ["show-session", session || "self", "-p", "Active", "-p", "Remote", "-p", "Type", "-p", "LockedHint"]),
    run("xprop", ["-root", "_NET_ACTIVE_WINDOW"]),
    run("xset", ["q"]),
  ]);
  if (!raw) return unknown;
  const info = properties(raw);
  if (info.LockedHint === "yes") return { screen: "locked", reason: "Screen locked" };
  if (info.Active !== "yes" || info.Remote !== "no" || info.Type !== "x11" || info.LockedHint !== "no") return unknown;
  if (/Monitor is (?:Off|Standby|Suspend)\b/i.test(display ?? "")) return { screen: "asleep", reason: "Display asleep" };
  if (!/Monitor is On\b/i.test(display ?? "")) return unknown;
  const noWindow = { screen: "unlocked and awake", reason: "Foreground window unavailable" };
  const id = /_NET_ACTIVE_WINDOW[^\n]*window id # (0x[\da-f]+)/i.exec(window ?? "")?.[1];
  if (!id || /^0x0+$/i.test(id)) return noWindow;
  const owner = await run("xprop", ["-id", id, "_NET_WM_PID"]);
  const pid = Number(/_NET_WM_PID\(CARDINAL\)\s*=\s*(\d+)\s*$/.exec(owner ?? "")?.[1]);
  return positivePid(pid) ? { screen: "unlocked and awake", pid, reason: "" } : noWindow;
}

function defaultContext(): Context {
  return { platform: process.platform, env: process.env, pid: process.pid, uid: process.getuid?.() };
}

export async function inspectAttention(context: Context = defaultContext(), run: Runner = runLocal): Promise<AttentionReport> {
  const report: AttentionReport = {
    platform: context.platform, screen: "unknown", foreground: "unknown", terminal: "unknown",
    adapter: "none", method: "none", session: "unknown", suppress: false, reason: "",
  };
  const finish = (reason: string) => ({ ...report, reason });
  // Remote shells, multiplexers and background/non-GUI sessions always notify.
  if (context.env.SSH_CONNECTION || context.env.SSH_CLIENT || context.env.SSH_TTY ||
      context.env.TMUX || context.env.STY || context.env.CI) return finish("Remote, multiplexed or CI session");
  const focus = context.platform === "darwin" ? macFocus : context.platform === "linux" ? linuxFocus : undefined;
  if (!focus) return finish("Unsupported operating system");
  try {
    const active = await focus(run, context);
    report.screen = active.screen;
    report.foreground = active.bundle ?? "unknown";
    if (active.pid === undefined) return finish(active.reason);
    const raw = await run(context.platform === "darwin" ? "/bin/ps" : "ps", ["-axo", "pid=,ppid=,tty=,comm="]);
    if (!raw) return finish("Process tree unavailable");
    const processes = parseProcesses(raw);
    const owner = processes.get(active.pid);
    if (!owner) return finish("Foreground process unavailable");
    const terminal = active.bundle ?? basename(owner.command);
    report.foreground = terminal;
    if (!(context.platform === "darwin" ? macTerminals : linuxTerminals).has(terminal))
      return finish("Foreground app is not a recognized terminal");
    const lineage = ancestors(context.pid, processes);
    if (!lineage.some(item => item.pid === active.pid)) {
      report.session = "not focused";
      return finish("Foreground terminal is not the originating terminal process");
    }
    report.terminal = terminal;
    const tty = lineage.find(item => item.tty)?.tty;
    if (!tty) return finish("Originating TTY unavailable");
    const terminalContext: TerminalContext = { platform: context.platform, env: context.env, terminal,
      command: owner.command, tty, lineagePids: lineage.map(item => item.pid) };
    const adapter = terminalAdapter(terminalContext);
    let focused: boolean | undefined;
    if (adapter) {
      report.adapter = adapter.name;
      try { focused = await adapter.isFocused(terminalContext, run); } catch { /* fallback below */ }
    }
    if (focused !== undefined) {
      report.method = "adapter";
      report.session = focused ? "focused" : "not focused";
      if (!focused) return finish("Another terminal tab or pane is focused");
    } else {
      report.method = "fallback";
      if (!isOnlyLocalTerminal(context.pid, active.pid, processes))
        return finish(adapter ? "Adapter unavailable; fallback cannot identify a single originating TTY" : "Fallback cannot identify a single originating TTY");
      report.session = "focused";
    }
    // Recheck screen and foreground after potentially slow adapter queries.
    // Never suppress from stale focus information if the user switched apps.
    const current = await focus(run, context);
    report.screen = current.screen;
    if (current.pid !== active.pid || current.bundle !== active.bundle) {
      report.session = "unknown";
      report.foreground = current.bundle ?? "unknown";
      return finish("Screen or foreground app changed during detection");
    }
    report.suppress = true;
    return finish(report.method === "adapter" ? "Originating tab/pane is focused" :
      adapter ? "Adapter unavailable; fallback confirmed a single focused terminal TTY" : "Fallback confirmed a single focused terminal TTY");
  } catch { return finish("Attention detection failed; sending safely"); }
}

export async function shouldSuppressCompletion(context: Context = defaultContext(), run: Runner = runLocal): Promise<boolean> {
  return (await inspectAttention(context, run)).suppress;
}
