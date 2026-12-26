import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { inspectAttention, shouldSuppressCompletion } from "../dist/attention.js";

const mac = { platform: "darwin", env: {}, pid: 55, uid: 501 };
const linux = { platform: "linux", env: { DISPLAY: ":0", XDG_SESSION_TYPE: "x11", XDG_SESSION_ID: "2" }, pid: 55, uid: 1000 };
const processes = (tty, owner, extras = "") => `10 1 ? ${owner}\n20 10 ${tty} shell\n40 20 ${tty} agent\n55 40 ${tty} node\n${extras}`;
const macState = { available: true, uid: 501, onConsole: true, loginDone: true, locked: false,
  displayAsleep: false, pid: 10, bundle: "com.mitchellh.ghostty" };
const macRun = (overrides = {}, ps = processes("ttys001", "/Applications/Ghostty.app/Contents/MacOS/ghostty")) =>
  async (command, args) => command === "/usr/bin/osascript" && args[0] === "-l" ? JSON.stringify({ ...macState, ...overrides }) : command === "/bin/ps" ? ps : undefined;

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

const multiMac = processes("s001", "ghostty", "21 10 s002 shell");
function appleRun(bundle, tty, ps = multiMac, overrides = {}) {
  return async (cmd, args) => {
    if (cmd === "/usr/bin/osascript" && args[0] === "-e") {
      assert.match(args[1], /get tty of/);
      if (tty instanceof Error) throw tty;
      return tty;
    }
    return macRun({ bundle, ...overrides }, ps)(cmd, args);
  };
}
test("AppleScript adapters distinguish focused tabs and splits, even with abbreviated ps TTYs", async () => {
  for (const [bundle, name] of [
    ["com.mitchellh.ghostty", "Ghostty"], ["com.apple.Terminal", "Terminal.app"], ["com.googlecode.iterm2", "iTerm2"]
  ]) {
    const focused = await inspectAttention(mac, appleRun(bundle, "/dev/ttys001"));
    assert.equal(focused.adapter, name);
    assert.equal(focused.method, "adapter");
    assert.equal(focused.suppress, true);
    const other = await inspectAttention(mac, appleRun(bundle, "/dev/ttys002"));
    assert.equal(other.session, "not focused");
    assert.equal(other.suppress, false);
    // A definite mismatch is never overridden by a successful generic fallback.
    assert.equal(await shouldSuppressCompletion(mac, appleRun(bundle, "/dev/ttys002", processes("s001", "ghostty"))), false);
  }
});
test("adapter failure, unsupported API or invalid TTY uses fallback; unknown multi-pane state sends", async () => {
  for (const unavailable of [undefined, "", "error", new Error("automation denied")]) {
    const one = await inspectAttention(mac, appleRun(macState.bundle, unavailable, processes("s001", "ghostty")));
    assert.equal(one.method, "fallback");
    assert.equal(one.suppress, true);
    const multi = await inspectAttention(mac, appleRun(macState.bundle, unavailable));
    assert.equal(multi.method, "fallback");
    assert.equal(multi.suppress, false);
  }
  const alacritty = await inspectAttention(mac, macRun({ bundle: "org.alacritty" }));
  assert.equal(alacritty.method, "fallback");
  assert.equal(alacritty.suppress, true);
  const konsole = await inspectAttention(linux, linuxRun({ ps: processes("pts/1", "konsole") }));
  assert.equal(konsole.method, "fallback");
  assert.equal(konsole.suppress, true);
});
test("screen lock bypasses terminal adapter; changed foreground after query never suppresses", async () => {
  let queries = 0;
  const locked = await inspectAttention(mac, async (cmd, args) => {
    if (args[0] === "-e") queries++;
    return macRun({ locked: true })(cmd, args);
  });
  assert.equal(locked.screen, "locked");
  assert.equal(locked.suppress, false);
  assert.equal(queries, 0);
  let probe = 0;
  const switched = await inspectAttention(mac, async (cmd, args) => {
    if (cmd === "/usr/bin/osascript" && args[0] === "-l") {
      probe++;
      return JSON.stringify({ ...macState, ...(probe > 1 ? { pid: 99, bundle: "com.apple.Safari" } : {}) });
    }
    return appleRun(macState.bundle, "/dev/ttys001")(cmd, args);
  });
  assert.equal(switched.suppress, false);
  assert.match(switched.reason, /changed/);
});

const multiLinux = owner => processes("pts/1", owner, "21 10 pts/2 shell");
test("WezTerm identifies origin by local socket, pane ID and TTY; focus mismatch sends", async () => {
  const ctx = { ...linux, env: { ...linux.env, WEZTERM_PANE: "1", WEZTERM_UNIX_SOCKET: "/tmp/wezterm" } };
  const run = (focus, clients = 1, tty = "/dev/pts/1") => async (cmd, args) => {
    if (cmd === "wezterm") {
      assert.equal(args[0], "cli");
      if (args[1] === "list-clients") return JSON.stringify(Array.from({ length: clients }, () => ({ focused_pane_id: focus })));
      return JSON.stringify([{ pane_id: 1, tty_name: tty }, { pane_id: 2, tty_name: "/dev/pts/2" }]);
    }
    return linuxRun({ ps: multiLinux("wezterm-gui") })(cmd, args);
  };
  const focused = await inspectAttention(ctx, run(1));
  assert.equal(focused.adapter, "WezTerm");
  assert.equal(focused.method, "adapter");
  assert.equal(focused.suppress, true);
  assert.equal(await shouldSuppressCompletion(ctx, run(2)), false);
  assert.equal((await inspectAttention(ctx, run(1, 2))).method, "fallback");
  assert.equal(await shouldSuppressCompletion(ctx, run(1, 1, "/dev/pts/9")), false);
  assert.equal(await shouldSuppressCompletion({ ...ctx, env: linux.env }, run(1)), false);
});
test("Kitty queries only an existing local socket and checks focused window plus origin shell PID", async () => {
  const ctx = { ...linux, env: { ...linux.env, KITTY_WINDOW_ID: "1", KITTY_LISTEN_ON: "unix:/tmp/kitty" } };
  const run = (focus, originPid = 20, ps = multiLinux("kitty")) => async (cmd, args) => {
    if (cmd === "kitty") {
      assert.deepEqual(args, ["@", "--to", "unix:/tmp/kitty", "ls"]);
      return JSON.stringify([{ is_focused: true, tabs: [{ is_focused: true, windows: [
        { id: 1, pid: originPid, is_focused: focus === 1 }, { id: 2, pid: 21, is_focused: focus === 2 }
      ] }] }]);
    }
    return linuxRun({ ps })(cmd, args);
  };
  const focused = await inspectAttention(ctx, run(1));
  assert.equal(focused.adapter, "Kitty");
  assert.equal(focused.method, "adapter");
  assert.equal(focused.suppress, true);
  assert.equal(await shouldSuppressCompletion(ctx, run(2)), false);
  assert.equal(await shouldSuppressCompletion(ctx, run(1, 99)), false);
  const noSocket = await inspectAttention({ ...ctx, env: { ...ctx.env, KITTY_LISTEN_ON: "tcp:127.0.0.1:1234" } }, run(1, 20, processes("pts/1", "kitty")));
  assert.equal(noSocket.method, "fallback");
  assert.equal(noSocket.suppress, true);
});

test("macOS JXA probe casts the CFDictionaryRef before reading session keys", async () => {
  // Exercise the actual JXA script, not just a preconstructed probe result.
  // Like the macOS bridge, unwrapping a raw CF reference does not expose keys.
  const rawRef = Symbol("CFDictionaryRef");
  const makeRunner = (overrides = {}, displayAsleep = 0) => async (command, args) => {
    if (command === "/usr/bin/osascript" && args[0] === "-l") {
      const dictionary = {
        kCGSSessionUserIDKey: 501,
        kCGSSessionOnConsoleKey: true,
        kCGSessionLoginDoneKey: true,
        ...overrides,
      };
      const ObjC = {
        import() {},
        castRefToObject(ref) {
          assert.equal(ref, rawRef);
          return dictionary;
        },
        deepUnwrap(ref) { return ref === rawRef ? {} : ref; },
        unwrap(value) { return value; },
      };
      const $ = {
        CGSessionCopyCurrentDictionary: () => rawRef,
        CGMainDisplayID: () => 1,
        CGDisplayIsAsleep: () => displayAsleep,
        NSWorkspace: { sharedWorkspace: { frontmostApplication: {
          processIdentifier: 10, bundleIdentifier: macState.bundle,
        } } },
      };
      return runInNewContext(args[3] + "\nrun()", { ObjC, $ });
    }
    if (command === "/bin/ps") return processes("s001", "ghostty");
    if (command === "/usr/bin/osascript" && args[0] === "-e") return "/dev/ttys001";
  };
  const unlocked = await inspectAttention(mac, makeRunner());
  assert.equal(unlocked.screen, "unlocked and awake");
  assert.equal(unlocked.method, "adapter");
  assert.equal(unlocked.suppress, true);
  const locked = await inspectAttention(mac, makeRunner({ CGSSessionScreenIsLocked: true }));
  assert.equal(locked.screen, "locked");
  assert.equal(locked.suppress, false);
  const asleep = await inspectAttention(mac, makeRunner({}, 1));
  assert.equal(asleep.screen, "asleep");
  assert.equal(asleep.suppress, false);
  for (const flags of [
    { kCGSSessionUserIDKey: 502 },
    { kCGSSessionOnConsoleKey: false },
    { kCGSessionLoginDoneKey: false },
  ]) assert.equal(await shouldSuppressCompletion(mac, makeRunner(flags)), false);
});
