export type Agent = "codex" | "claude";
export type AgentEvent = {
  agent: Agent;
  type: "turn.completed";
  cwd: string;
  sessionId?: string;
};
export type Config = { telegram: { token: string; chatId: string } };
export type IntegrationStatus = "installed" | "missing" | "conflict";
export type IntegrationAction = "install" | "uninstall" | "status";

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}
