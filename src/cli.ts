#!/usr/bin/env node
import { Command } from "commander";
import * as p from "@clack/prompts";
import { readFileSync, realpathSync } from "node:fs";
import { configPath, loadConfig, saveConfig, validateConfig, isConnectionToken, validateApiUrl } from "./config.js";
import { configureCodex, parseCodexEvent } from "./adapters/codex.js";
import { configureClaude, parseClaudeEvent } from "./adapters/claude.js";
import { notify, toNotification } from "./providers/notify.js";
import { DEFAULT_HERALD_API_URL, HERALD_BOT_URL } from "./providers/herald.js";
import type { Agent, Config, IntegrationAction } from "./types.js";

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

program.name("herald").description("The voice of your agents.").version("0.2.0");
program.command("init").description("Configure notifications and install agent integrations")
  .option("--api-url <url>", "Herald HTTPS server origin (for self-hosted or pre-release deployments)")
  .action(async (options: { apiUrl?: string }) => {
  if (!process.stdin.isTTY) throw new Error("herald init requires an interactive terminal.");
  p.intro("Herald");
  const provider = await p.select<Config["provider"]>({
    message: "Notification provider",
    options: [
      { value: "herald", label: "Herald Bot (recommended)", hint: "@AgentHeraldBot" },
      { value: "telegram", label: "Custom Telegram Bot", hint: "Direct Telegram API, no Herald server" },
    ],
    initialValue: "herald",
  });
  if (canceled(provider)) return;
  let config: Config;
  if (provider === "herald") {
    const apiUrl = options.apiUrl || process.env.HERALD_API_URL || DEFAULT_HERALD_API_URL;
    if (!apiUrl) throw new Error("The shared Herald server is not deployed/configured yet. Run herald init --api-url <HTTPS origin> after deployment, or choose Custom Telegram Bot.");
    const origin = validateApiUrl(apiUrl);
    p.note(`Open ${HERALD_BOT_URL}, press Start and copy your connection token. Only agent name, completion status and project directory name are sent to the Herald server.`, "Connect Telegram");
    const token = await p.password({ message: "Herald connection token", validate: v => isConnectionToken(v.trim()) ? undefined : "Enter the connection token from the bot." });
    if (canceled(token)) return;
    config = validateConfig({ provider, herald: { token: token.trim(), apiUrl: origin } });
  } else {
    const token = await p.password({ message: "Telegram bot token", validate: v => /^\d+:[A-Za-z0-9_-]+$/.test(v) ? undefined : "Enter a valid BotFather token." });
    if (canceled(token)) return;
    const chatId = await p.text({ message: "Telegram chat ID", validate: v => /^-?\d+$/.test(v.trim()) ? undefined : "Enter a numeric chat ID." });
    if (canceled(chatId)) return;
    config = validateConfig({ provider, telegram: { token, chatId: chatId.trim() } });
  }
  const selected = await p.multiselect<Agent>({ message: "Select agents", options: agents.map(value => ({ value, label: value === "codex" ? "Codex" : "Claude Code" })), initialValues: agents });
  if (canceled(selected)) return;
  await notify(config, { type: "test" });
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
  try { const config = loadConfig(); console.log(`Provider: ${config.provider === "herald" ? "Herald Bot" : "Custom Telegram Bot"} (configured)`); }
  catch { console.log("Provider: not configured or invalid"); }
  console.log("Config: " + configPath());
  runIntegrations("all", "status");
});
program.command("test").description("Send a Telegram test message").action(async () => {
  await notify(loadConfig(), { type: "test" });
  console.log("Test notification delivered.");
});
program.command("notify <agent> [payload]", { hidden: true }).action(async (agent: string, payload?: string) => {
  if (!isAgent(agent)) throw new Error("Unknown agent.");
  try {
    const input: unknown = JSON.parse(agent === "codex" ? payload ?? "" : readFileSync(0, "utf8"));
    const event = (agent === "codex" ? parseCodexEvent : parseClaudeEvent)(input);
    if (event) await notify(loadConfig(), toNotification(event));
  } catch {
    // Notification failure must not block the agent or leak payload contents.
    console.error("Herald could not deliver an agent notification. Run herald test.");
  }
});
program.parseAsync().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Herald failed.");
  process.exitCode = 1;
});
