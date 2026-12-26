#!/usr/bin/env node
import { Command } from "commander";
import * as p from "@clack/prompts";
import { readFileSync, realpathSync } from "node:fs";
import { configPath, loadConfig, saveConfig, validateConfig, isConnectionToken, validateApiUrl } from "./config.js";
import { configureCodex, parseCodexEvent } from "./adapters/codex.js";
import { configureClaude, parseClaudeEvent } from "./adapters/claude.js";
import { notify } from "./providers/notify.js";
import { inspectAttention } from "./attention.js";
import { DEFAULT_HERALD_API_URL, HERALD_BOT_URL, HostedAuthError } from "./providers/herald.js";
import { expiryDescription } from "./connection.js";
import { renewHostedToken } from "./renewal.js";
import { deliverCompletion } from "./completion.js";
import type { Agent, Config, IntegrationAction, IntegrationStatus } from "./types.js";

const program = new Command();
const agents: Agent[] = ["codex", "claude"];
function isAgent(agent: string): agent is Agent { return agents.includes(agent as Agent); }
function commandFor(agent: Agent): string[] {
  return [process.execPath, realpathSync(process.argv[1]!), "notify", agent];
}
function agentLabel(agent: Agent): string { return agent === "codex" ? "Codex" : "Claude Code"; }
function integration(agent: Agent, action: IntegrationAction): IntegrationStatus {
  const fn = agent === "codex" ? configureCodex : configureClaude;
  const status = fn(action, commandFor(agent));
  const label = agentLabel(agent);
  if (status === "conflict") {
    console.error(`${label}: Cannot connect — existing notify setting was left unchanged.`);
  } else if (status === "needs-review") {
    console.error(`${label}: Existing Herald entry needs manual review; settings were left unchanged.`);
  } else {
    const message = status === "installed" ? "Connected"
      : status === "removed" ? "Disconnected"
      : status === "external" && action === "uninstall" ? "Not connected (existing notify preserved)"
      : action === "uninstall" ? "Already disconnected" : "Not connected";
    console.log(`${label}: ${message}`);
  }
  return status;
}
function selectAgents(agent: string): Agent[] {
  if (agent === "all") return agents;
  if (isAgent(agent)) return [agent];
  throw new Error("Unknown agent. Use codex, claude or all.");
}
function runIntegrations(agent: string, action: IntegrationAction): { ok: boolean; removed: Agent[] } {
  let ok = true;
  const removed: Agent[] = [];
  for (const selected of selectAgents(agent)) {
    try {
      const status = integration(selected, action);
      if (status === "conflict" || status === "needs-review") ok = false;
      if (status === "removed") removed.push(selected);
    } catch {
      console.error(`${agentLabel(selected)}: Could not read or update configuration; check settings manually.`);
      ok = false;
    }
  }
  if (!ok) process.exitCode = 1;
  return { ok, removed };
}
function canceled<T>(value: T | symbol): value is symbol {
  if (p.isCancel(value)) { p.cancel("Setup cancelled."); return true; }
  return false;
}

program.name("herald").description("The voice of your agents.").version("0.2.6");
program.command("init").description("Configure notifications and install agent integrations")
  .option("--api-url <url>", "Herald HTTPS server origin (for self-hosted deployments)")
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
  const selected = await p.multiselect<Agent>({ message: "Select agents (Space to toggle, Enter to confirm)", options: agents.map(value => ({ value, label: value === "codex" ? "Codex" : "Claude Code" })), initialValues: [], required: true });
  if (canceled(selected)) return;
  await notify(config, { type: "test" });
  saveConfig(config);
  p.log.success("Telegram test delivered and configuration saved.");
  for (const agent of selected) runIntegrations(agent, "install");
  p.outro(process.exitCode ? "Setup partially completed; see messages above." : "Herald is ready.");
});
program.command("renew").description("Update the Herald Bot connection token without reinstalling hooks").action(async () => {
  const config = loadConfig();
  if (config.provider !== "herald") throw new Error("herald renew is only for Herald Bot. Run herald init to change a custom bot.");
  if (!process.stdin.isTTY) throw new Error("herald renew requires an interactive terminal.");
  p.intro("Renew Herald connection");
  p.note(`Send /start to ${HERALD_BOT_URL} and copy your new connection token.`);
  const token = await p.password({
    message: "New Herald connection token",
    validate: value => !isConnectionToken(value.trim()) ? "Enter the connection token from the bot."
      : value.trim() === config.herald.token ? "This is your current token. Send /start again for a new one." : undefined,
  });
  if (canceled(token)) return;
  const renewed = await renewHostedToken(config, token.trim());
  p.log.success("Connection renewed. Telegram test delivered. Existing hooks were kept.");
  p.outro(expiryDescription(renewed.herald.token));
});
program.command("install [agent]").description("Install integrations (codex, claude, all)").action((agent = "all") => {
  loadConfig();
  runIntegrations(agent, "install");
});
program.command("uninstall [agent]").description("Remove Herald integrations only").action((agent = "all") => {
  const { ok, removed } = runIntegrations(agent, "uninstall");
  if (!ok) console.error("Uninstall partially completed; see messages above.");
  else if (removed.length) console.log(`Uninstall complete. Disconnected: ${removed.map(agentLabel).join(", ")}. Telegram configuration kept.`);
  else console.log("Uninstall complete. No Herald integrations were connected. Telegram configuration kept.");
});
program.command("status").description("Show configuration location and integration status").action(() => {
  try {
    const config = loadConfig();
    console.log(`Provider: ${config.provider === "herald" ? "Herald Bot" : "Custom Telegram Bot"} (configured)`);
    if (config.provider === "herald") console.log("Connection token: " + expiryDescription(config.herald.token));
  }
  catch { console.log("Provider: not configured or invalid"); }
  console.log("Config: " + configPath());
  runIntegrations("all", "status");
});
program.command("doctor").description("Diagnose local terminal focus and notification delivery (no message sent)").action(async () => {
  const report = await inspectAttention();
  console.log("OS: " + report.platform);
  console.log("Screen: " + report.screen);
  console.log("Foreground: " + report.foreground);
  console.log("Originating terminal: " + report.terminal);
  console.log("Adapter: " + report.adapter);
  console.log("Detection: " + report.method);
  console.log("Session: " + report.session);
  console.log("Reason: " + report.reason);
  console.log("Notification: " + (report.suppress ? "suppressed" : "would send"));
  try {
    const config = loadConfig();
    if (config.provider === "herald") console.log("Connection token: " + expiryDescription(config.herald.token));
  } catch { console.log("Provider: not configured or invalid"); }
  console.log("Local check only; no notification sent.");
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
    if (event) await deliverCompletion(loadConfig(), event);
  } catch (error) {
    // Notification failure must not block the agent or leak payload contents.
    console.error(error instanceof HostedAuthError ? error.message : "Herald could not deliver an agent notification. Run herald test.");
  }
});
program.parseAsync().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Herald failed.");
  process.exitCode = 1;
});
