import { basename } from "node:path";
import type { AgentEvent, Config } from "../types.js";
import { formatNotification, sanitizeProject, type Notification } from "../protocol.js";
import { sendTelegram } from "./telegram.js";
import { sendHosted } from "./herald.js";

export function toNotification(event: AgentEvent): Notification {
  return { type: "turn.completed", agent: event.agent, project: sanitizeProject(basename(event.cwd)) };
}

export async function notify(config: Config, event: Notification, request: typeof fetch = fetch): Promise<void> {
  if (config.provider === "herald") {
    await sendHosted(config, event, request);
  } else {
    await sendTelegram(config, formatNotification(event), request);
  }
}
