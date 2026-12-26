import { object, type Agent } from "./types.js";

export type Notification = { type: "test" } | { type: "turn.completed"; agent: Agent; project: string };

export type HostedNotification = Notification | { type: "token.expiring" };

// Only send a short project basename. Strip control characters and whitespace.
export function sanitizeProject(value: string): string {
  return Array.from(value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").replace(/[/\\]/g, "").trim()).slice(0, 100).join("") || "Unknown";
}

export function parseNotification(value: unknown): HostedNotification {
  const item = object(value);
  if (item.type === "token.expiring" && Object.keys(item).length === 1) return { type: "token.expiring" };
  if (item.type === "test" && Object.keys(item).length === 1) return { type: "test" };
  if (item.type !== "turn.completed" || Object.keys(item).length !== 3 ||
      (item.agent !== "codex" && item.agent !== "claude") ||
      typeof item.project !== "string" || sanitizeProject(item.project) !== item.project) {
    throw new Error("Invalid notification.");
  }
  return { type: "turn.completed", agent: item.agent, project: item.project };
}

export function formatNotification(event: Notification): string {
  if (event.type === "test") return "Herald — test notification";
  const name = event.agent === "codex" ? "Codex" : "Claude Code";
  return `✅ ${name} — Turn completed\nProject: ${event.project}`;
}
