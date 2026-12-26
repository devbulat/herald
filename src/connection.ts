// Shared token timing. The CLI can read the unsigned expiry as a hint;
// only the server can authenticate it.
export const DAY_SECONDS = 24 * 60 * 60;
export const TOKEN_LIFETIME_DAYS = 365;
export const EXPIRY_WARNING_DAYS = 7;
export const EXPIRY_WARNING_SECONDS = EXPIRY_WARNING_DAYS * DAY_SECONDS;

export function connectionExpiry(token: string): number | undefined {
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "hr1" || !/^[A-Za-z0-9_-]{1,256}$/.test(parts[1]!)) return undefined;
    const encoded = parts[1]!.replaceAll("-", "+").replaceAll("_", "/");
    const bytes = Uint8Array.from(atob(encoded + "=".repeat((4 - encoded.length % 4) % 4)), c => c.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    if (payload.aud !== "herald-notify" || !Number.isSafeInteger(payload.exp) || payload.exp <= 0 ||
        payload.exp > 8640000000000) return undefined;
    return payload.exp;
  } catch { return undefined; }
}

export function expiryDescription(token: string, now = Math.floor(Date.now() / 1000)): string {
  const expiry = connectionExpiry(token);
  if (expiry === undefined) return "Unknown — run herald test to verify the connection.";
  if (expiry <= now) return "Expired — send /start to @AgentHeraldBot, then run herald renew.";
  const days = Math.ceil((expiry - now) / DAY_SECONDS);
  const date = new Date(expiry * 1000).toISOString().slice(0, 10);
  return `${days} day${days === 1 ? "" : "s"} remaining (expires ${date} UTC)` +
    (expiry - now <= EXPIRY_WARNING_SECONDS ? " — run herald renew soon." : "");
}
