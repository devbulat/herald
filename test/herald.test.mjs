import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { configureCodex, parseCodexEvent } from "../dist/adapters/codex.js";
import { configureClaude, parseClaudeEvent, shellQuote } from "../dist/adapters/claude.js";
import { loadConfig, saveConfig } from "../dist/config.js";
import { sendTelegram, formatEvent } from "../dist/providers/telegram.js";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "herald-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const command = ["/usr/bin/node", "/some path/herald.js", "notify", "codex"];
const settings = { provider: "telegram", telegram: { token: "123:fake_token", chatId: "456" } };

test("Codex preserves TOML bytes and installs at root, idempotently", t => {
  const file = join(fixture(t), "config.toml");
  const original = '# keep comment\n[projects."/a"]\ntrust_level = "trusted"\n';
  writeFileSync(file, original);
  assert.equal(configureCodex("install", command, file), "installed");
  const installed = readFileSync(file, "utf8");
  assert.ok(installed.endsWith(original));
  assert.equal(configureCodex("install", command, file), "installed");
  assert.equal(readFileSync(file, "utf8"), installed);
  assert.equal(configureCodex("uninstall", command, file), "missing");
  assert.equal(readFileSync(file, "utf8"), original);
});
test("Codex doesn't overwrite an existing notify", t => {
  const file = join(fixture(t), "config.toml");
  const original = 'notify = ["existing"]\n';
  writeFileSync(file, original);
  for (const action of ["install", "uninstall", "status"]) {
    assert.equal(configureCodex(action, command, file), "conflict");
    assert.equal(readFileSync(file, "utf8"), original);
  }
});
test("Invalid Codex TOML stays untouched", t => {
  const file = join(fixture(t), "config.toml");
  writeFileSync(file, "[");
  assert.throws(() => configureCodex("install", command, file));
  assert.equal(readFileSync(file, "utf8"), "[");
});
test("Claude preserves existing configuration and hooks and only removes Herald", t => {
  const file = join(fixture(t), "settings.json");
  const original = { permissions: { allow: ["Bash(ls)"] }, hooks: {
    Stop: [{ hooks: [{ type: "command", command: "existing" }] }],
    SessionStart: [{ hooks: [{ type: "command", command: "start" }] }]
  }};
  writeFileSync(file, JSON.stringify(original));
  assert.equal(configureClaude("install", command, file), "installed");
  const result = readFileSync(file, "utf8");
  assert.equal(configureClaude("install", command, file), "installed");
  assert.equal(readFileSync(file, "utf8"), result);
  assert.equal(JSON.parse(result).hooks.Stop.length, 2);
  assert.equal(configureClaude("uninstall", command, file), "missing");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), original);
});
test("Claude missing or invalid config", t => {
  const file = join(fixture(t), "settings.json");
  assert.equal(configureClaude("status", command, file), "missing");
  assert.equal(configureClaude("install", command, file), "installed");
  writeFileSync(file, '{ "hooks": { "Stop": 123 } }');
  assert.throws(() => configureClaude("install", command, file));
});
test("POSIX shell arguments are escaped", () => {
  const values = ["a b", "it's okay", '$(echo unsafe)', "a;echo no"];
  for (const value of values) {
    assert.equal(execFileSync("sh", ["-c", "printf %s " + shellQuote(value)], { encoding: "utf8" }), value);
  }
});
test("normalize both event payloads, omit message and prompt content", () => {
  const codex = parseCodexEvent({ type: "agent-turn-complete", cwd: "/work/herald", "thread-id": "t", "last-assistant-message": "private" });
  const claude = parseClaudeEvent({ hook_event_name: "Stop", cwd: "/work/herald", session_id: "t", last_assistant_message: "private" });
  assert.deepEqual(codex, { agent: "codex", type: "turn.completed", cwd: "/work/herald", sessionId: "t" });
  assert.deepEqual(claude, { ...codex, agent: "claude" });
  assert.equal(parseCodexEvent({ type: "other" }), undefined);
  assert.equal(parseClaudeEvent({ hook_event_name: "PermissionRequest" }), undefined);
  assert.throws(() => parseClaudeEvent({ hook_event_name: "Stop" }));
  assert.equal(formatEvent(codex), "✅ Codex — Turn completed\nProject: herald");
});
test("credentials are saved with private permissions", t => {
  const file = join(fixture(t), "config.json");
  saveConfig(settings, file);
  assert.deepEqual(loadConfig(file), settings);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.throws(() => saveConfig({ telegram: { token: "bad", chatId: "456" } }, file));
});
test("Telegram request uses POST; failures do not expose tokens", async () => {
  await sendTelegram(settings, "hello", async (url, options) => {
    assert.equal(url, "https://api.telegram.org/bot123:fake_token/sendMessage");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { chat_id: "456", text: "hello" });
    return Response.json({ ok: true });
  });
  await assert.rejects(sendTelegram(settings, "hello", async () => {
    throw new Error("secret token 123:fake_token");
  }), error => !error.message.includes("fake_token"));
  await assert.rejects(sendTelegram(settings, "hello", async () => Response.json({ ok: false })));
});
test("CLI installs both integrations in an isolated environment", t => {
  const dir = fixture(t);
  const env = { ...process.env, XDG_CONFIG_HOME: dir, CODEX_HOME: join(dir, "codex"), CLAUDE_CONFIG_DIR: join(dir, "claude") };
  saveConfig(settings, join(dir, "herald", "config.json"));
  const run = (...args) => spawnSync(process.execPath, ["dist/cli.js", ...args], { env, encoding: "utf8" });
  assert.equal(run("install", "all").status, 0);
  const status = run("status");
  assert.match(status.stdout, /codex: installed/);
  assert.match(status.stdout, /claude: installed/);
  assert.equal(run("uninstall", "all").status, 0);
  assert.match(run("status").stdout, /codex: missing/);
});

test("CLI sends explicit tests and headless completion events without GUI prerequisites", t => {
  const dir = fixture(t);
  const capture = join(dir, "requests.jsonl");
  const mock = join(dir, "mock.mjs");
  writeFileSync(mock, `import { appendFileSync } from "node:fs";
globalThis.fetch = async (url, options) => {
  appendFileSync(${JSON.stringify(capture)}, options.body + "\\n");
  return Response.json({ok:true});
};`);
  saveConfig(settings, join(dir, "herald", "config.json"));
  const env = { ...process.env, XDG_CONFIG_HOME: dir, DISPLAY: "", WAYLAND_DISPLAY: "", CI: "true" };
  const run = (...args) => spawnSync(process.execPath, ["--import", mock, "dist/cli.cjs", ...args], { env, encoding: "utf8" });
  assert.equal(run("test").status, 0);
  assert.equal(run("notify", "codex", JSON.stringify({ type: "agent-turn-complete", cwd: "/work/herald" })).status, 0);
  const requests = readFileSync(capture, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].text, "Herald — test notification");
  assert.equal(requests[1].text, "✅ Codex — Turn completed\nProject: herald");
});
