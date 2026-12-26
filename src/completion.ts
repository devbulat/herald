import { shouldSuppressCompletion } from "./attention.js";
import { configPath } from "./config.js";
import { connectionExpiry } from "./connection.js";
import { HostedAuthError } from "./providers/herald.js";
import { notify, toNotification } from "./providers/notify.js";
import { warnIfExpiring } from "./renewal.js";
import type { AgentEvent, Config } from "./types.js";

export async function deliverCompletion(
  config: Config, event: AgentEvent, request: typeof fetch = fetch,
  suppress: () => Promise<boolean> = shouldSuppressCompletion, file = configPath(),
  report: (message: string) => void = console.error,
): Promise<void> {
  // Expiry warnings are independent of terminal focus and cannot prevent
  // completion delivery. Run checks in parallel to avoid an extra serial delay.
  const warning = warnIfExpiring(config, request, file).catch(error => {
    report(error instanceof HostedAuthError ? error.message :
      "Herald could not deliver its token expiry reminder. It will retry on a later completion.");
  });
  try {
    if (!await suppress()) await notify(config, toNotification(event), request);
    else if (config.provider === "herald") {
      const expiry = connectionExpiry(config.herald.token);
      if (expiry !== undefined && expiry <= Math.floor(Date.now() / 1000)) report(new HostedAuthError().message);
    }
  } finally {
    await warning;
  }
}
