// Read-only terminal-specific focus probes. An unavailable/ambiguous result
// is distinct from a confirmed mismatch; only unavailable uses the fallback.
export type Runner = (command: string, args: string[]) => Promise<string | undefined>;
export type TerminalContext = {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  terminal: string;
  command: string;
  tty: string;
  lineagePids: number[];
};
export type Adapter = {
  name: string;
  isFocused: (context: TerminalContext, run: Runner) => Promise<boolean | undefined>;
};

export function normalizeTty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const tty = value.trim().replace(/^\/dev\//, "");
  // Darwin ps abbreviates /dev/ttysNNN as sNNN.
  if (/^s\d+$/.test(tty)) return "tty" + tty;
  return /^(?:ttys?\w+|pts\/\d+|pty\w+)$/.test(tty) ? tty : undefined;
}

const appleAdapters: Record<string, { name: string; query: string }> = {
  "com.mitchellh.ghostty": { name: "Ghostty", query: "tty of focused terminal of selected tab of front window" },
  "com.apple.Terminal": { name: "Terminal.app", query: "tty of selected tab of front window" },
  "com.googlecode.iterm2": { name: "iTerm2", query: "tty of current session of current window" },
};

function appleAdapter(terminal: string): Adapter | undefined {
  const entry = appleAdapters[terminal];
  if (!entry) return undefined;
  return {
    name: entry.name,
    async isFocused(context, run) {
      // Never activate an app or send keystrokes. System focus is checked
      // before and after this read; Automation denial or an old API falls back.
      const tty = normalizeTty(await run("/usr/bin/osascript", ["-e",
        `tell application id "${terminal}" to get ${entry.query}`]));
      return tty === undefined ? undefined : tty === context.tty;
    },
  };
}

function numericId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function numericEnv(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const id = Number(value);
  return numericId(id) ? id : undefined;
}

const wezterm: Adapter = {
  name: "WezTerm",
  async isFocused(context, run) {
    const pane = numericEnv(context.env.WEZTERM_PANE);
    // Do not accidentally query some other mux/GUI instance.
    if (pane === undefined || !context.env.WEZTERM_UNIX_SOCKET?.startsWith("/")) return undefined;
    const binary = context.platform === "darwin" && context.command.endsWith("/wezterm-gui")
      ? context.command.replace(/\/wezterm-gui$/, "/wezterm") : "wezterm";
    const clients = JSON.parse(await run(binary, ["cli", "list-clients", "--format", "json"]) ?? "null");
    if (!Array.isArray(clients) || clients.length !== 1 || !numericId(clients[0]?.focused_pane_id)) return undefined;
    const panes = JSON.parse(await run(binary, ["cli", "list", "--format", "json"]) ?? "null");
    if (!Array.isArray(panes)) return undefined;
    const origin = panes.filter(p => p?.pane_id === pane && normalizeTty(p.tty_name) === context.tty);
    if (origin.length !== 1 || !panes.some(p => p?.pane_id === clients[0].focused_pane_id)) return undefined;
    return clients[0].focused_pane_id === pane;
  },
};

const kitty: Adapter = {
  name: "Kitty",
  async isFocused(context, run) {
    const id = numericEnv(context.env.KITTY_WINDOW_ID);
    const socket = context.env.KITTY_LISTEN_ON;
    // Only use existing local socket access. Never enable remote control,
    // connect to TCP, or write escape sequences to an agent's terminal.
    if (id === undefined || !socket || !/^unix:(?:\/|@).+/.test(socket)) return undefined;
    const binary = context.platform === "darwin" && context.command.endsWith("/kitty")
      ? context.command : "kitty";
    const windows = JSON.parse(await run(binary, ["@", "--to", socket, "ls"]) ?? "null");
    if (!Array.isArray(windows)) return undefined;
    const all: { os: any; tab: any; win: any }[] = [];
    for (const os of windows) {
      if (!Array.isArray(os?.tabs)) return undefined;
      for (const tab of os.tabs) {
        if (!Array.isArray(tab?.windows)) return undefined;
        for (const win of tab.windows) all.push({ os, tab, win });
      }
    }
    const origin = all.filter(({ win }) => win?.id === id && context.lineagePids.includes(win.pid));
    // Confirm the actual shell process belongs to our hook's lineage so
    // overlapping window IDs in different kitty instances cannot match.
    if (origin.length !== 1) return undefined;
    const focused = all.filter(({ os, tab, win }) => os.is_focused === true && tab.is_focused === true && win?.is_focused === true);
    if (focused.length !== 1) return undefined;
    return focused[0]!.win.id === id;
  },
};

export function terminalAdapter(context: TerminalContext): Adapter | undefined {
  if (context.platform === "darwin") {
    const apple = appleAdapter(context.terminal);
    if (apple) return apple;
  }
  if (["com.github.wez.wezterm", "wezterm", "wezterm-gui"].includes(context.terminal)) return wezterm;
  if (["net.kovidgoyal.kitty", "kitty"].includes(context.terminal)) return kitty;
  return undefined;
}
