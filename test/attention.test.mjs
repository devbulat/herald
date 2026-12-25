import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldSuppressCompletion } from "../dist/attention.js";

const mac = { platform: "darwin", env: {}, pid: 55, uid: 501 };
const linux = { platform: "linux", env: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11", XDG_SESSION_ID: "2" }, pid: 55, uid: 1000 };
const processes = (tty, owner, extras = "") => `10 1 ? ${owner}\n20 10 ${tty} shell\n40 20 ${tty} agent\n55 40 ${tty} node\n${extras}`;
const macState = { available: true, uid: 501, onConsole: true, loginDone: true, locked: false,
  displayAsleep: false, pid: 10, bundle: "com.mitchellh.ghostty" };
const macRun = (overrides = {}, ps = processes("ttys001", "/Applications/Ghostty.app/Contents/MacOS/ghostty")) =>
  async (command) => command === "/usr/bin/osascript" ? JSON.stringify({ ...macState, ...overrides }) : command === "/bin/ps" ? ps : undefined;

const linuxState = "Active=yes\nRemote=no\nType=x11\nLockedHint=no";
const linuxRun = ({ session = linuxState, window = "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x1200001", owner = "_NET_WM_PID(CARDINAL) = 10", monitor = "Monitor is On", ps = processes("pts/1", "ghostty") } = {}) =>
  async (command, args) => {
    if (command === "loginctl") return session;
    if (command === "xprop") return args[0] === "-root" ? window : owner;
    if (command === "xset") return monitor;
    if (command === "ps") return ps;
  };

test("macOS suppresses completion in the same active terminal with a single TTY and unlocked screen", async () => {
  assert.equal(await shouldSuppressCompletion(mac, macRun()), true);
  assert.equal(await shouldSuppressCompletion(mac, macRun({ bundle: "com.apple.Terminal" }, processes("s001", "Terminal"))), true);
});

test("macOS sends when the display is locked, asleep, not on console, another user, or other app is active", async () => {
  for (const state of [{ locked: true }, { displayAsleep: true }, { onConsole: false }, { loginDone: false },
    { available: false }, { uid: 999 }, { bundle: "com.apple.Safari" }, { pid: 11 }, { locked: undefined }])
    assert.equal(await shouldSuppressCompletion(mac, macRun(state)), false);
});

test("ambiguous terminal tabs, unrelated processes, missing tty, and remote sessions always send", async () => {
  const multi = processes("ttys001", "ghostty", "21 10 ttys002 shell");
  assert.equal(await shouldSuppressCompletion(mac, macRun({}, multi)), false);
  assert.equal(await shouldSuppressCompletion(mac, macRun({}, processes("?", "ghostty"))), false);
  assert.equal(await shouldSuppressCompletion(mac, macRun({}, "10 1 ? ghostty\n40 2 ttys001 agent\n55 40 ttys001 node")), false);
  for (const env of [{ SSH_CONNECTION: "remote" }, { TMUX: "session" }, { STY: "screen" }, { CI: "true" }]) {
    assert.equal(await shouldSuppressCompletion({ ...mac, env }, async () => { throw Error("must not query remote environment"); }), false);
  }
});

test("Linux X11 suppresses only the active terminal session, with unlocked logind session and awake monitor", async () => {
  assert.equal(await shouldSuppressCompletion(linux, linuxRun()), true);
  for (const options of [
    { session: linuxState.replace("LockedHint=no", "LockedHint=yes") },
    { session: linuxState.replace("Active=yes", "Active=no") },
    { session: linuxState.replace("Remote=no", "Remote=yes") },
    { session: linuxState.replace("Type=x11", "Type=wayland") },
    { session: "" },
    { monitor: "Monitor is Off" },
    { monitor: "" },
    { owner: "_NET_WM_PID(CARDINAL) = 12" },
    { window: "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x0" },
    { ps: processes("pts/1", "firefox") },
    { ps: processes("pts/1", "ghostty", "21 10 pts/2 shell") },
  ]) assert.equal(await shouldSuppressCompletion(linux, linuxRun(options)), false);
});

test("Wayland, headless Linux, missing commands, errors, unsupported OS and invalid probe output always notify", async () => {
  assert.equal(await shouldSuppressCompletion({ ...linux, env: { ...linux.env, WAYLAND_DISPLAY: "wayland-0" } }, linuxRun()), false);
  assert.equal(await shouldSuppressCompletion({ ...linux, env: {} }, linuxRun()), false);
  assert.equal(await shouldSuppressCompletion(mac, async () => undefined), false);
  assert.equal(await shouldSuppressCompletion(linux, async () => { throw Error("command failed"); }), false);
  assert.equal(await shouldSuppressCompletion(mac, async () => "malformed"), false);
  assert.equal(await shouldSuppressCompletion({ ...mac, platform: "win32" }, macRun()), false);
});
