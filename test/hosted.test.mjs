import { test } from "node:test";
import assert from "node:assert/strict";
import { issueToken, verifyToken, TOKEN_TTL } from "../dist/server/token.js";
import { handleRequest } from "../dist/server/index.js";
import { validateConfig } from "../dist/config.js";
import { notify, toNotification } from "../dist/providers/notify.js";
import { parseNotification } from "../dist/protocol.js";
import { DEFAULT_HERALD_API_URL } from "../dist/providers/herald.js";

test("official Herald API is configured by default", () => {
  assert.equal(DEFAULT_HERALD_API_URL, "https://herald-api.bulat-dev.workers.dev");
});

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
  const entity = calls[0].entities[0];
  assert.deepEqual(entity, { type: "code", offset: calls[0].text.indexOf(token), length: token.length });
  assert.equal(calls[0].text.slice(entity.offset, entity.offset + entity.length), token);
  assert.deepEqual(calls[0].reply_markup, { inline_keyboard: [[{ text: "Copy token", copy_text: { text: token } }]] });
  const longestToken = await issueToken(Number.MAX_SAFE_INTEGER, secret);
  assert.ok(longestToken.length <= 256);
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
