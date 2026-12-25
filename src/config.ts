import { homedir } from "node:os";
import { join } from "node:path";
import { readOptional, writeAtomic } from "./files.js";
import { object, type Config } from "./types.js";

export function configPath(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "herald", "config.json");
}

export function validateConfig(value: unknown): Config {
  const input = object(value);
  if (input.provider === "herald") {
    const herald = object(input.herald);
    if (typeof herald.token !== "string" || !isConnectionToken(herald.token)) {
      throw new Error("Invalid Herald connection token.");
    }
    if (typeof herald.apiUrl !== "string") throw new Error("Missing Herald API URL.");
    return { provider: "herald", herald: { token: herald.token, apiUrl: validateApiUrl(herald.apiUrl) } };
  }
  if (input.provider !== undefined && input.provider !== "telegram") throw new Error("Unknown notification provider.");
  const telegram = object(input.telegram);
  const { token, chatId } = telegram;
  if (typeof token !== "string" || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
    throw new Error("Invalid Telegram bot token.");
  }
  if (typeof chatId !== "string" || !/^-?\d+$/.test(chatId)) {
    throw new Error("Invalid Telegram chat ID. Use a numeric chat ID.");
  }
  return { provider: "telegram", telegram: { token, chatId } };
}

export function isConnectionToken(token: string): boolean {
  return /^hr1\.[A-Za-z0-9_-]{1,256}\.[A-Za-z0-9_-]{43}$/.test(token);
}

export function validateApiUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("Herald API URL must be an HTTPS origin without a path.");
  }
  return url.origin;
}

export function loadConfig(file = configPath()): Config {
  const text = readOptional(file);
  if (text === undefined) throw new Error("Herald is not configured. Run herald init.");
  try { return validateConfig(JSON.parse(text)); }
  catch { throw new Error("Herald config is invalid. Run herald init."); }
}

export function saveConfig(config: Config, file = configPath()): void {
  writeAtomic(file, JSON.stringify(validateConfig(config), null, 2) + "\n", true);
}
