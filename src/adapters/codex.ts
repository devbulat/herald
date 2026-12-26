import { homedir } from "node:os";
import { join } from "node:path";
import TOML from "@iarna/toml";
import { readOptional, writeAtomic } from "../files.js";
import { object, type AgentEvent, type IntegrationAction, type IntegrationStatus } from "../types.js";

export function codexPath(): string {
  return join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
}

export function parseCodexEvent(value: unknown): AgentEvent | undefined {
  const event = object(value);
  if (event.type !== "agent-turn-complete") return undefined;
  if (typeof event.cwd !== "string" || !event.cwd) throw new Error("Codex event is missing cwd.");
  return { agent: "codex", type: "turn.completed", cwd: event.cwd,
    sessionId: typeof event["thread-id"] === "string" ? event["thread-id"] : undefined };
}

const marker = "# Herald managed notification";
function block(command: string[]): string {
  return marker + "\nnotify = " + JSON.stringify(command) + "\n";
}

export function configureCodex(action: IntegrationAction, command: string[], file = codexPath()): IntegrationStatus {
  const text = readOptional(file) ?? "";
  const parsed = TOML.parse(text);
  const expected = block(command);
  const isOurs = JSON.stringify(parsed.notify) === JSON.stringify(command) && text.startsWith(expected);
  const status: IntegrationStatus = isOurs ? "installed"
    : text.includes(marker) ? "needs-review"
    : parsed.notify !== undefined ? (action === "install" ? "conflict" : "external") : "missing";
  if (action === "status") return status;
  if (action === "install" && status === "missing") {
    writeAtomic(file, expected + text);
    return "installed";
  }
  if (action === "uninstall" && isOurs) {
    writeAtomic(file, text.slice(expected.length));
    return "removed";
  }
  return status;
}
