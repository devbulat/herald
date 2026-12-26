import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, statSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { configPath, saveConfig, validateConfig } from "./config.js";
import { connectionExpiry, EXPIRY_WARNING_SECONDS } from "./connection.js";
import { readOptional, writeAtomic } from "./files.js";
import { sendHosted } from "./providers/herald.js";
import type { Config, HostedConfig } from "./types.js";

const LOCK_STALE_MS = 60_000; // Longer than the network timeout.
function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}
function unlinkOptional(path: string): void {
  try { unlinkSync(path); } catch (error) { if (!missing(error)) throw error; }
}
function acquireLock(path: string): number | undefined {
  try { return openSync(path, "wx", 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Recover after a crashed hook, but leave a recent concurrent hook alone.
    try {
      if (Date.now() - statSync(path).mtimeMs <= LOCK_STALE_MS) return undefined;
      unlinkOptional(path);
    } catch (error) { if (!missing(error)) throw error; }
    try { return openSync(path, "wx", 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
      throw error;
    }
  }
}

export async function warnIfExpiring(
  config: Config, request: typeof fetch = fetch, file = configPath(), now = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (config.provider !== "herald") return false;
  const expiry = connectionExpiry(config.herald.token);
  if (expiry === undefined || expiry <= now || expiry - now > EXPIRY_WARNING_SECONDS) return false;
  // Per-token, per-origin state on this machine; never store the raw token
  // again or modify config.json from a concurrently running hook.
  const fingerprint = createHash("sha256").update(config.herald.apiUrl).update("\0").update(config.herald.token).digest("hex");
  const dir = join(dirname(file), "expiry-warnings");
  const marker = join(dir, fingerprint + ".sent");
  if (readOptional(marker) !== undefined) return false;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockPath = marker + ".lock";
  const lock = acquireLock(lockPath);
  if (lock === undefined) return false;
  try {
    if (readOptional(marker) !== undefined) return false;
    await sendHosted(config, { type: "token.expiring" }, request);
    // Mark only a confirmed Telegram delivery. Failed requests can retry on
    // the next completion; a lost acknowledgement can cause a duplicate.
    writeAtomic(marker, "sent\n", true);
    return true;
  } finally {
    closeSync(lock);
    unlinkOptional(lockPath);
  }
}

export async function renewHostedToken(config: Config, token: string, request: typeof fetch = fetch, file = configPath()): Promise<HostedConfig> {
  if (config.provider !== "herald") throw new Error("herald renew is only for Herald Bot. Run herald init to change a custom bot.");
  if (token === config.herald.token) throw new Error("This is the current token. Send /start to @AgentHeraldBot to get a new one.");
  const candidate = validateConfig({ provider: "herald", herald: { ...config.herald, token } }) as HostedConfig;
  // Verify through the existing server before replacing any credentials.
  await sendHosted(candidate, { type: "test" }, request);
  saveConfig(candidate, file);
  return candidate;
}
