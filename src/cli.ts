#!/usr/bin/env node
import { Command } from "commander";
import * as p from "@clack/prompts";
import { readFileSync, realpathSync } from "node:fs";
import { configPath, loadConfig, saveConfig, validateConfig } from "./config.js";
import { configureCodex, parseCodexEvent } from "./adapters/codex.js";
import { configureClaude, parseClaudeEvent } from "./adapters/claude.js";
import { formatEvent, sendTelegram } from "./providers/telegram.js";
import type { Agent, IntegrationAction } from "./types.js";

const program = new Command();
const agents: Agent[] = ["codex", "claude"];
function isAgent(agent: string): agent is Agent { return agents.includes(agent as Agent); }
function commandFor(agent: Agent): string[] {
  return [process.execPath, realpathSync(process.argv[1]!), "notify", agent];
}
function integration(agent: Agent, action: IntegrationAction): boolean {
  const fn = agent === "codex" ? configureCodex : configureClaude;
  const status = fn(action, commandFor(agent));
  console.log(`${agent}: ${status}`);
  if (status === "conflict") console.error("Existing Codex notify setting was not changed.");
  return status !== "conflict";
}
function selectAgents(agent: string): Agent[] {
  if (agent === "all") return agents;
  if (isAgent(agent)) return [agent];
  throw new Error("Unknown agent. Use codex, claude or all.");
}
function runIntegrations(agent: string, action: IntegrationAction): void {
  for (const selected of selectAgents(agent)) {
    try { if (!integration(selected, action)) process.exitCode = 1; }
    catch { console.error(`${selected}: configuration could not be updated or read; existing settings were not intentionally replaced.`); process.exitCode = 1; }
  }
}
function canceled<T>(value: T | symbol): value is symbol {
  if (p.isCancel(value)) { p.cancel("Setup cancelled."); return true; }
  return false;
}

program.name("herald").description("The voice of your agents.").version("0.1.0");
program.command("init").description("Configure Telegram and install agent integrations").action(async () => {
  if (!process.stdin.isTTY) throw new Error("herald init requires an interactive terminal.");
  p.intro("Herald");
  const token = await p.password({ message: "Telegram bot token", validate: v => /^\d+:[A-Za-z0-9_-]+$/.test(v) ? undefined : "Enter a valid BotFather token." });
  if (canceled(token)) return;
  const chatId = await p.text({ message: "Telegram chat ID", validate: v => /^-?\d+$/.test(v.trim()) ? undefined : "Enter a numeric chat ID." });
  if (canceled(chatId)) return;
  const selected = await p.multiselect<Agent>({ message: "Select agents", options: agents.map(value => ({ value, label: value === "codex" ? "Codex" : "Claude Code" })), initialValues: agents });
  if (canceled(selected)) return;
  const config = validateConfig({ telegram: { token, chatId: chatId.trim() } });
  await sendTelegram(config, "Herald — test notification");
  saveConfig(config);
  p.log.success("Telegram test delivered and configuration saved.");
  for (const agent of selected) runIntegrations(agent, "install");
  p.outro(process.exitCode ? "Setup partially completed; see messages above." : "Herald is ready.");
});
program.command("install [agent]").description("Install integrations (codex, claude, all)").action((agent = "all") => {
  loadConfig();
  runIntegrations(agent, "install");
});
program.command("uninstall [agent]").description("Remove Herald integrations only").action((agent = "all") => runIntegrations(agent, "uninstall"));
program.command("status").description("Show configuration location and integration status").action(() => {
  try { loadConfig(); console.log("Telegram: configured"); }
  catch { console.log("Telegram: not configured or invalid"); }
  console.log("Config: " + configPath());
  runIntegrations("all", "status");
});
program.command("test").description("Send a Telegram test message").action(async () => {
  await sendTelegram(loadConfig(), "Herald — test notification");
  console.log("Test notification delivered.");
});
program.command("notify <agent> [payload]", { hidden: true }).action(async (agent: string, payload?: string) => {
  if (!isAgent(agent)) throw new Error("Unknown agent.");
  try {
    const input: unknown = JSON.parse(agent === "codex" ? payload ?? "" : readFileSync(0, "utf8"));
    const event = (agent === "codex" ? parseCodexEvent : parseClaudeEvent)(input);
    if (event) await sendTelegram(loadConfig(), formatEvent(event));
  } catch {
    // Notification failure must not block the agent or leak payload contents.
    console.error("Herald could not deliver an agent notification. Run herald test.");
  }
});
program.parseAsync().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Herald failed.");
  process.exitCode = 1;
});
