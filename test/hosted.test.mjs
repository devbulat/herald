import { test } from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { issueToken, verifyToken, TOKEN_TTL } from "../dist/server/token.js";
import { handleRequest } from "../dist/server/index.js";
import { loadConfig, saveConfig, validateConfig } from "../dist/config.js";
import { notify, toNotification } from "../dist/providers/notify.js";
import { parseNotification } from "../dist/protocol.js";
import { DEFAULT_HERALD_API_URL, HostedAuthError } from "../dist/providers/herald.js";

test("official Herald API is configured by default", () => {
  assert.equal(DEFAULT_HERALD_API_URL, "https://herald-api.bulat-dev.workers.dev");
});

import { connectionExpiry, expiryDescription, DAY_SECONDS, EXPIRY_WARNING_SECONDS } from "../dist/connection.js";
import { warnIfExpiring, renewHostedToken } from "../dist/renewal.js";
import { deliverCompletion } from "../dist/completion.js";

const secret = "ab".repeat(32);
const webhookSecret = "fake_webhook_secret_for_testing_only_12345";
const chatId = 123456789;
const allow = { limit: async () => ({ success: true }) };
const env = { TOKEN_SIGNING_SECRET: secret, TELEGRAM_WEBHOOK_SECRET: webhookSecret,
  TELEGRAM_BOT_TOKEN: "123:fake_token", USER_RATE_LIMIT: allow, IP_RATE_LIMIT: allow };
const origin = "https://herald.test";
const post = (path, body, headers = {}) => new Request(origin + path, {
  method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body)
});
const privateStart = { message: { chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false }, text: "/start" } };

function mockTelegram(calls, ok = true) {
  return async (url, options) => {
    assert.equal(url, "https://api.telegram.org/bot123:fake_token/sendMessage");
    assert.equal(options.method, "POST");
    calls.push(JSON.parse(options.body));
    return Response.json({ ok }, { status: ok ? 200 : 403 });
  };
}

test("stateless token is verified, tampering, expiry and key rotation are rejected", async () => {
  const token = await issueToken(chatId, secret, 1000);
  assert.equal(await verifyToken(token, secret, 1001), chatId);
  assert.equal(await verifyToken(token, secret, 1000 + TOKEN_TTL), null);
  assert.equal(await verifyToken(token, "cd".repeat(32), 1001), null);
  const [version, payload, signature] = token.split(".");
  const altered = Buffer.from(JSON.stringify({ aud: "herald-notify", chatId: 999, exp: 1000 + TOKEN_TTL })).toString("base64url");
  assert.equal(await verifyToken([version, altered, signature].join("."), secret, 1001), null);
  assert.equal(await verifyToken([version, payload, signature.slice(0, 2) + "!" + signature.slice(3)].join("."), secret, 1001), null);
  await assert.rejects(issueToken(-1, secret));
  await assert.rejects(issueToken(chatId, "short"));
});
test("only authenticated private Telegram /start receives token", async () => {
  const calls = [];
  const fetcher = mockTelegram(calls);
  assert.equal((await handleRequest(post("/telegram/webhook", privateStart), env, fetcher)).status, 401);
  const headers = { "X-Telegram-Bot-Api-Secret-Token": webhookSecret };
  const group = { message: { ...privateStart.message, chat: { id: -1, type: "group" } } };
  assert.equal((await handleRequest(post("/telegram/webhook", group, headers), env, fetcher)).status, 200);
  assert.equal((await handleRequest(post("/telegram/webhook", { message: { ...privateStart.message, text: "hello" } }, headers), env, fetcher)).status, 200);
  assert.equal(calls.length, 0);
  assert.equal((await handleRequest(post("/telegram/webhook", privateStart, headers), env, fetcher)).status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].chat_id, chatId);
  const token = calls[0].text.match(/hr1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)[0];
  assert.equal(await verifyToken(token, secret), chatId);
  const entities = calls[0].entities;
  const text = calls[0].text;
  assert.deepEqual(entities.map(({ type, offset, length }) => ({ type, text: text.slice(offset, offset + length) })), [
    { type: "bold", text: "Welcome to Herald!" },
    { type: "code", text: token },
    { type: "bold", text: "Terminal commands:" },
    { type: "code", text: "herald status" },
    { type: "code", text: "herald renew" },
    { type: "code", text: "herald renew" },
  ]);
  for (let i = 1; i < entities.length; i++) {
    assert.ok(entities[i - 1].offset + entities[i - 1].length <= entities[i].offset);
  }
  assert.equal(calls[0].reply_markup, undefined);
  assert.match(calls[0].text, /365 days/);
  assert.match(calls[0].text, /herald status/);
  assert.match(calls[0].text, /herald renew/);
});
test("verified webhook to CLI to server to Telegram, no agent result is forwarded", async () => {
  const calls = [];
  const fetcher = mockTelegram(calls);
  const headers = { "X-Telegram-Bot-Api-Secret-Token": webhookSecret };
  await handleRequest(post("/telegram/webhook", privateStart, headers), env, fetcher);
  const token = calls[0].text.match(/hr1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)[0];
  const config = validateConfig({ provider: "herald", herald: { token, apiUrl: origin } });
  const localRequest = async (url, options) => handleRequest(new Request(url, options), env, fetcher);
  const event = toNotification({ agent: "codex", type: "turn.completed", cwd: "/private/company/herald", sessionId: "secret-id", message: "private data" });
  await notify(config, event, localRequest);
  assert.deepEqual(calls[1], { chat_id: chatId, text: "✅ Codex — Turn completed\nProject: herald", link_preview_options: { is_disabled: true } });
  await notify(config, { type: "test" }, localRequest);
  assert.equal(calls[2].text, "Herald — test notification");
});
test("notifications reject missing auth, invalid tokens, custom recipients, arbitrary messages and malformed projects", async () => {
  const calls = [];
  const fetcher = mockTelegram(calls);
  const event = { type: "turn.completed", agent: "claude", project: "herald" };
  assert.equal((await handleRequest(post("/notifications", event), env, fetcher)).status, 401);
  assert.equal((await handleRequest(post("/notifications", event, { Authorization: "Bearer invalid" }), env, fetcher)).status, 401);
  const headers = { Authorization: "Bearer " + await issueToken(chatId, secret) };
  for (const invalid of [{ ...event, chatId: 111 }, { ...event, text: "spam" }, { ...event, project: "/private/path" }, { ...event, project: "line\nbreak" }, { type: "test", message: "text" }, { ...event, project: "a".repeat(5000) }]) {
    assert.equal((await handleRequest(post("/notifications", invalid, headers), env, fetcher)).status, 400);
  }
  assert.equal(calls.length, 0);
});
test("limits and upstream errors do not create successful delivery receipts", async () => {
  const calls = [];
  const headers = { Authorization: "Bearer " + await issueToken(chatId, secret) };
  const deny = { limit: async () => ({ success: false }) };
  const request = () => post("/notifications", { type: "test" }, headers);
  const fetcher = mockTelegram(calls);
  assert.equal((await handleRequest(request(), { ...env, USER_RATE_LIMIT: deny }, fetcher)).status, 429);
  assert.equal((await handleRequest(request(), { ...env, IP_RATE_LIMIT: deny }, fetcher)).status, 429);
  assert.equal(calls.length, 0);
  const failed = await handleRequest(request(), env, mockTelegram(calls, false));
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { ok: false });
});
test("legacy custom bot config migrates in memory and hosted sender never exposes token in errors", async () => {
  const legacy = { telegram: { token: "123:fake_token", chatId: "456" } };
  const config = validateConfig(legacy);
  assert.deepEqual(config, { provider: "telegram", ...legacy });
  let customUrl;
  await notify(config, { type: "test" }, async url => { customUrl = url; return Response.json({ ok: true }); });
  assert.equal(customUrl, "https://api.telegram.org/bot123:fake_token/sendMessage");
  const token = await issueToken(chatId, secret);
  const hosted = validateConfig({ provider: "herald", herald: { token, apiUrl: origin } });
  await assert.rejects(notify(hosted, { type: "test" }, async () => { throw new Error(token); }), e => !e.message.includes(token));
  await assert.rejects(notify(hosted, { type: "test" }, async () => Response.json({ ok: false }, { status: 401 })), /expired or invalid/);
  assert.throws(() => validateConfig({ provider: "herald", herald: { token, apiUrl: "http://example.com/" } }));
  assert.throws(() => validateConfig({ provider: "herald", herald: { token, apiUrl: "https://example.com/path" } }));
  assert.throws(() => parseNotification({ type: "test", message: "private" }));
});

const nowSeconds = () => Math.floor(Date.now() / 1000);
const tokenExpiringIn = (seconds, now = nowSeconds()) => issueToken(chatId, secret, now - TOKEN_TTL + seconds);
const hostedConfig = token => validateConfig({ provider: "herald", herald: { token, apiUrl: origin } });
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "herald-renewal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "herald", "config.json");
}

test("new tokens last 365 days while old 90-day signed tokens remain valid until their expiry", async () => {
  const now = 1800000000;
  assert.equal(TOKEN_TTL, 365 * DAY_SECONDS);
  const old = await tokenExpiringIn(90 * DAY_SECONDS, now);
  assert.equal(await verifyToken(old, secret, now), chatId);
  assert.equal(await verifyToken(old, secret, now + 90 * DAY_SECONDS), null);
  const fresh = await issueToken(chatId, secret, now);
  assert.equal(connectionExpiry(fresh), now + TOKEN_TTL);
  assert.match(expiryDescription(fresh, now), /365 days remaining/);
  assert.match(expiryDescription(old, now + 89 * DAY_SECONDS), /1 day remaining.*renew soon/);
  assert.match(expiryDescription(old, now + 90 * DAY_SECONDS), /Expired.*herald renew/);
  assert.match(expiryDescription("invalid", now), /Unknown/);
});

test("server authenticates reminders, enforces the seven-day window and accepts only a fixed event", async () => {
  const calls = [];
  const fetcher = mockTelegram(calls);
  const send = async (token, event = { type: "token.expiring" }) => handleRequest(
    post("/notifications", event, { Authorization: "Bearer " + token }), env, fetcher);
  assert.equal((await send(await issueToken(chatId, secret))).status, 400);
  assert.equal((await send(await tokenExpiringIn(7 * DAY_SECONDS + 60))).status, 400);
  assert.equal((await send(await tokenExpiringIn(0))).status, 401);
  const near = await tokenExpiringIn(5 * DAY_SECONDS);
  assert.equal((await send(near, { type: "token.expiring", chatId: 1 })).status, 400);
  assert.equal((await send(near, { type: "token.expiring", exp: 1 })).status, 400);
  assert.equal((await send(near, { type: "token.expiring", text: "spam" })).status, 400);
  assert.equal(calls.length, 0);
  const denied = { limit: async () => ({ success: false }) };
  assert.equal((await handleRequest(post("/notifications", { type: "token.expiring" }, { Authorization: "Bearer " + near }),
    { ...env, USER_RATE_LIMIT: denied }, fetcher)).status, 429);
  assert.equal((await send(near)).status, 200);
  assert.equal(calls[0].chat_id, chatId);
  assert.match(calls[0].text, /expires in 5 days/);
  assert.match(calls[0].text, /herald renew/);
  assert.equal(calls[0].text.includes(near), false);
});

test("local warning is sent once per token even with simultaneous hooks, only after confirmed delivery", async t => {
  const file = fixture(t);
  const config = hostedConfig(await tokenExpiringIn(DAY_SECONDS));
  const calls = [];
  const request = async (url, options) => {
    assert.deepEqual(JSON.parse(options.body), { type: "token.expiring" });
    return handleRequest(new Request(url, options), env, mockTelegram(calls));
  };
  const fresh = hostedConfig(await issueToken(chatId, secret));
  assert.equal(await warnIfExpiring(fresh, request, file), false);
  const expired = hostedConfig(await tokenExpiringIn(-1));
  assert.equal(await warnIfExpiring(expired, request, file), false);
  assert.equal(await warnIfExpiring({ provider: "telegram", telegram: { token: "123:fake", chatId: "1" } }, request, file), false);
  await assert.rejects(warnIfExpiring(config, async () => Response.json({ ok: false }, { status: 502 }), file));
  assert.equal(calls.length, 0);
  const results = await Promise.all([warnIfExpiring(config, request, file), warnIfExpiring(config, request, file)]);
  assert.deepEqual(results.sort(), [false, true]);
  assert.equal(await warnIfExpiring(config, request, file), false);
  assert.equal(calls.length, 1);
  const markerNames = readdirSync(join(file, "..", "expiry-warnings"));
  assert.equal(markerNames.length, 1);
  assert.match(markerNames[0], /^[a-f0-9]{64}\.sent$/);
  assert.equal(readFileSync(join(file, "..", "expiry-warnings", markerNames[0]), "utf8"), "sent\n");
  const newToken = hostedConfig(await tokenExpiringIn(2 * DAY_SECONDS));
  assert.equal(await warnIfExpiring(newToken, request, file), true);
  assert.equal(calls.length, 2);
});

test("completion warns even when terminal is focused; warning failure never blocks normal completion", async t => {
  const file = fixture(t), calls = [], logs = [];
  const event = { agent: "claude", type: "turn.completed", cwd: "/work/herald" };
  const near = hostedConfig(await tokenExpiringIn(DAY_SECONDS));
  const request = async (_url, options) => {
    calls.push(JSON.parse(options.body));
    return Response.json({ ok: true });
  };
  await deliverCompletion(near, event, request, async () => true, file);
  assert.deepEqual(calls, [{ type: "token.expiring" }]);
  await deliverCompletion(near, event, request, async () => true, file);
  assert.equal(calls.length, 1);
  const other = hostedConfig(await tokenExpiringIn(2 * DAY_SECONDS));
  await deliverCompletion(other, event, async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    return body.type === "token.expiring" ? Response.json({ ok: false }, { status: 502 }) : Response.json({ ok: true });
  }, async () => false, file, message => logs.push(message));
  assert.ok(calls.some(c => c.type === "turn.completed"));
  assert.match(logs[0], /expiry reminder/);
});

test("renew validates the replacement with a test notification before saving and preserves the origin", async t => {
  const file = fixture(t);
  const before = hostedConfig(await tokenExpiringIn(-1));
  saveConfig(before, file);
  const fresh = await issueToken(chatId, secret);
  await assert.rejects(renewHostedToken(before, before.herald.token, fetch, file), /current token/);
  await assert.rejects(renewHostedToken(before, fresh, async () => Response.json({ ok: false }, { status: 401 }), file), HostedAuthError);
  assert.deepEqual(loadConfig(file), before);
  const calls = [];
  const renewed = await renewHostedToken(before, fresh, async (url, options) => {
    assert.equal(url, origin + "/notifications");
    assert.deepEqual(JSON.parse(options.body), { type: "test" });
    assert.equal(options.headers.Authorization, "Bearer " + fresh);
    assert.deepEqual(loadConfig(file), before);
    return handleRequest(new Request(url, options), env, mockTelegram(calls));
  }, file);
  assert.deepEqual(loadConfig(file), renewed);
  assert.equal(renewed.herald.apiUrl, origin);
  assert.equal(renewed.herald.token, fresh);
  assert.equal(calls.length, 1);
  await assert.rejects(renewHostedToken({ provider: "telegram" }, fresh, fetch, file), /only for Herald Bot/);
});

test("CLI status and doctor report expired connection without leaking the token, hooks or network requests", async t => {
  const file = fixture(t);
  const token = await tokenExpiringIn(-10);
  saveConfig(hostedConfig(token), file);
  const dir = join(file, "..", "..");
  const env = { ...process.env, XDG_CONFIG_HOME: dir, CODEX_HOME: join(dir, "codex"), CLAUDE_CONFIG_DIR: join(dir, "claude"), CI: "true" };
  for (const command of ["status", "doctor"]) {
    const result = spawnSync(process.execPath, ["dist/cli.cjs", command], { env, encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Connection token: Expired.*herald renew/);
    assert.ok(!result.stdout.includes(token));
  }
  const result = spawnSync(process.execPath, ["dist/cli.cjs", "renew"], { env, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /interactive terminal/);
  assert.equal(loadConfig(file).herald.token, token);
});
