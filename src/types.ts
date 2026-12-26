export type Agent = "codex" | "claude";
export type AgentEvent = {
  agent: Agent;
  type: "turn.completed";
  cwd: string;
  sessionId?: string;
};
export type TelegramConfig = { provider: "telegram"; telegram: { token: string; chatId: string } };
export type HostedConfig = { provider: "herald"; herald: { token: string; apiUrl: string } };
export type Config = TelegramConfig | HostedConfig;
export type IntegrationStatus = "installed" | "missing" | "removed" | "external" | "conflict" | "needs-review";
export type IntegrationAction = "install" | "uninstall" | "status";

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}
