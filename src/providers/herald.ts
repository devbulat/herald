import type { HostedConfig } from "../types.js";
import type { HostedNotification } from "../protocol.js";

// Public production origin; no server credentials are included in the CLI.
export const DEFAULT_HERALD_API_URL = "https://herald-api.bulat-dev.workers.dev";
export const HERALD_BOT_URL = "https://t.me/AgentHeraldBot";

export class HostedAuthError extends Error {
  constructor() { super("Herald token expired or invalid. Send /start to @AgentHeraldBot and run herald renew."); }
}

export async function sendHosted(config: HostedConfig, event: HostedNotification, request: typeof fetch = fetch): Promise<void> {
  let result: Response;
  try {
    result = await request(config.herald.apiUrl + "/notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + config.herald.token },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(8000),
      redirect: "error",
    });
  } catch {
    throw new Error("Could not reach Herald. Check your connection and API URL.");
  }
  if (result.status === 401) throw new HostedAuthError();
  if (result.status === 429) throw new Error("Herald rate limit reached. Try again later.");
  if (!result.ok) throw new Error("Herald could not deliver the notification.");
  const body = await result.json().catch(() => null) as { ok?: boolean } | null;
  if (body?.ok !== true) throw new Error("Herald could not confirm notification delivery.");
}
