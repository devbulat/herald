import { homedir } from "node:os";
import { join } from "node:path";
import { readOptional, writeAtomic } from "../files.js";
import { object, type AgentEvent, type IntegrationAction, type IntegrationStatus } from "../types.js";

export function claudePath(): string {
  return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.json");
}

export function parseClaudeEvent(value: unknown): AgentEvent | undefined {
  const event = object(value);
  if (event.hook_event_name !== "Stop") return undefined;
  if (typeof event.cwd !== "string" || !event.cwd) throw new Error("Claude event is missing cwd.");
  return { agent: "claude", type: "turn.completed", cwd: event.cwd,
    sessionId: typeof event.session_id === "string" ? event.session_id : undefined };
}

// Quote each argument for POSIX shell. macOS/Linux are the MVP targets.
export function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\" + "''") + "'";
}

export function configureClaude(action: IntegrationAction, command: string[], file = claudePath()): IntegrationStatus {
  const original = readOptional(file);
  const settings = object(JSON.parse(original ?? "{}"));
  const hooks = settings.hooks === undefined ? {} : object(settings.hooks);
  const stop = hooks.Stop === undefined ? [] : hooks.Stop;
  if (!Array.isArray(stop)) throw new Error("Claude Stop hooks must be an array.");
  const expected = { hooks: [{ type: "command", command: command.map(shellQuote).join(" ") }] };
  const matches = (entry: unknown) => {
    try {
      const group = object(entry);
      if (Object.keys(group).length !== 1 || !Array.isArray(group.hooks) || group.hooks.length !== 1) return false;
      const handler = object(group.hooks[0]);
      return Object.keys(handler).length === 2 && handler.type === "command" &&
        handler.command === expected.hooks[0]!.command;
    } catch { return false; }
  };
  const installed = stop.some(matches);
  if (action === "status") return installed ? "installed" : "missing";
  if (action === "install" && !installed) {
    hooks.Stop = [...stop, expected];
    settings.hooks = hooks;
    writeAtomic(file, JSON.stringify(settings, null, 2) + "\n");
    return "installed";
  }
  if (action === "uninstall" && installed) {
    const remaining = stop.filter(entry => !matches(entry));
    if (remaining.length) hooks.Stop = remaining;
    else delete hooks.Stop;
    if (Object.keys(hooks).length) settings.hooks = hooks;
    else delete settings.hooks;
    writeAtomic(file, JSON.stringify(settings, null, 2) + "\n");
    return "missing";
  }
  return installed ? "installed" : "missing";
}
