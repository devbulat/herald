import { basename } from "node:path";
import type { AgentEvent, TelegramConfig } from "../types.js";

export function formatEvent(event: AgentEvent): string {
  const name = event.agent === "codex" ? "Codex" : "Claude Code";
  return `✅ ${name} — Turn completed\nProject: ${basename(event.cwd) || "Unknown"}`;
}

export async function sendTelegram(config: Pick<TelegramConfig, "telegram">, text: string, request: typeof fetch = fetch): Promise<void> {
  const { token, chatId } = config.telegram;
  try {
    const response = await request(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("HTTP status " + response.status);
    const result = await response.json() as { ok?: boolean };
    if (result.ok !== true) throw new Error("Telegram declined the request.");
  } catch {
    // Never print the request URL, bot token, or response body.
    throw new Error("Telegram notification failed. Check your bot token, chat ID and connection.");
  }
}
