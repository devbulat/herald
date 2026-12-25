import { homedir } from "node:os";
import { join } from "node:path";
import { readOptional, writeAtomic } from "./files.js";
import { object, type Config } from "./types.js";

export function configPath(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "herald", "config.json");
}

export function validateConfig(value: unknown): Config {
  const telegram = object(object(value).telegram);
  const { token, chatId } = telegram;
  if (typeof token !== "string" || !/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
    throw new Error("Invalid Telegram bot token.");
  }
  if (typeof chatId !== "string" || !/^-?\d+$/.test(chatId)) {
    throw new Error("Invalid Telegram chat ID. Use a numeric chat ID.");
  }
  return { telegram: { token, chatId } };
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
