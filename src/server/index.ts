import { DAY_SECONDS, EXPIRY_WARNING_SECONDS, TOKEN_LIFETIME_DAYS } from "../connection.js";
import { issueToken, verifyTokenClaims } from "./token.js";
import { formatNotification, parseNotification } from "../protocol.js";
import { object } from "../types.js";

interface RateLimiter { limit(options: { key: string }): Promise<{ success: boolean }> }
export interface Env {
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  TOKEN_SIGNING_SECRET: string;
  USER_RATE_LIMIT: RateLimiter;
  IP_RATE_LIMIT: RateLimiter;
}
const encoder = new TextEncoder();
function json(status: number, ok: boolean): Response {
  return Response.json({ ok }, { status, headers: { "Cache-Control": "no-store" } });
}
async function boundedJson(request: Request, max: number): Promise<unknown> {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > max || !request.body) throw new Error("Invalid request size.");
  const reader = request.body.getReader();
  let bytes = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > max) { await reader.cancel(); throw new Error("Request too large."); }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } finally { reader.releaseLock(); }
}
async function secretMatches(actual: string | null, expected: string): Promise<boolean> {
  if (!actual || typeof expected !== "string" || expected.length < 32 || actual.length > 256) return false;
  const [a, b] = await Promise.all([actual, expected].map(value => crypto.subtle.digest("SHA-256", encoder.encode(value))));
  const first = new Uint8Array(a!);
  const second = new Uint8Array(b!);
  let mismatch = 0;
  for (let i = 0; i < first.length; i++) mismatch |= first[i]! ^ second[i]!;
  return mismatch === 0;
}
type TelegramEntity = { type: "bold" | "code"; offset: number; length: number };

async function telegram(env: Env, chatId: number, text: string, fetcher: typeof fetch, entities?: TelegramEntity[]): Promise<boolean> {
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(env.TELEGRAM_BOT_TOKEN ?? "")) return false;
  try {
    const res = await fetcher(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId, text, link_preview_options: { is_disabled: true },
        ...(entities?.length ? { entities } : {}),
      }),
      signal: AbortSignal.timeout(5000), redirect: "error",
    });
    if (!res.ok) return false;
    return (await res.json() as { ok?: boolean }).ok === true;
  } catch { return false; }
}

export async function handleRequest(request: Request, env: Env, fetcher: typeof fetch = fetch): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (request.method === "GET" && path === "/health") return json(200, true);
  if (request.method !== "POST" || (path !== "/telegram/webhook" && path !== "/notifications")) return json(404, false);

  try {
    if (path === "/telegram/webhook") {
      if (!await secretMatches(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.TELEGRAM_WEBHOOK_SECRET)) return json(401, false);
      let update: Record<string, unknown>;
      try { update = object(await boundedJson(request, 65536)); } catch { return json(400, false); }
      if (!update.message) return json(200, true);
      let message: Record<string, unknown>, chat: Record<string, unknown>, from: Record<string, unknown>;
      try { message = object(update.message); chat = object(message.chat); from = object(message.from); }
      catch { return json(200, true); }
      if (chat.type !== "private" || typeof chat.id !== "number" || !Number.isSafeInteger(chat.id) ||
          chat.id <= 0 || from.id !== chat.id || from.is_bot === true || message.text !== "/start") return json(200, true);
      if (!(await env.USER_RATE_LIMIT.limit({ key: "start:" + chat.id })).success) return json(200, true);
      const token = await issueToken(chat.id, env.TOKEN_SIGNING_SECRET);
      const intro = "Welcome to Herald!\n\nCopy this connection token into herald init:\n\n";
      const text = intro + token +
        `\n\nKeep it private. It is valid for ${TOKEN_LIFETIME_DAYS} days. Anyone with this token can send Herald alerts to your chat until expiry.\n\nTerminal commands:\nherald status — check connection and token expiry.\nherald renew — update your connection token. Send /start here to get a new token, then run herald renew. No need to reinstall hooks.`;
      // Telegram entity offsets and JavaScript string indices both use UTF-16.
      // Keep the token, commands and headings separate, without Markdown escaping.
      const entities: TelegramEntity[] = [{ type: "code", offset: intro.length, length: token.length }];
      for (const match of text.matchAll(/Welcome to Herald!|Terminal commands:|herald status|herald renew/g)) {
        entities.push({ type: match[0].startsWith("herald ") ? "code" : "bold", offset: match.index!, length: match[0].length });
      }
      entities.sort((a, b) => a.offset - b.offset);
      const sent = await telegram(env, chat.id, text, fetcher, entities);
      return json(sent ? 200 : 502, sent);
    }
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    if (!(await env.IP_RATE_LIMIT.limit({ key: ip })).success) return json(429, false);
    const authorization = request.headers.get("Authorization") ?? "";
    if (!authorization.startsWith("Bearer ")) return json(401, false);
    const now = Math.floor(Date.now() / 1000);
    const claims = await verifyTokenClaims(authorization.slice(7), env.TOKEN_SIGNING_SECRET, now);
    if (claims === null) return json(401, false);
    let event;
    try { event = parseNotification(await boundedJson(request, 2048)); } catch { return json(400, false); }
    let text: string;
    if (event.type === "token.expiring") {
      const remaining = claims.exp - now;
      // Never trust a client-supplied expiry or accept expired credentials.
      if (remaining <= 0 || remaining > EXPIRY_WARNING_SECONDS) return json(400, false);
      const days = Math.ceil(remaining / DAY_SECONDS);
      text = `⚠️ Herald connection expiring\n\nYour connection token expires in ${days} day${days === 1 ? "" : "s"} or less.\n\nSend /start here, then run herald renew in your terminal. Use herald status to check the expiry.`;
    } else text = formatNotification(event);
    if (!(await env.USER_RATE_LIMIT.limit({ key: "notify:" + claims.chatId })).success) return json(429, false);
    const sent = await telegram(env, claims.chatId, text, fetcher);
    return json(sent ? 200 : 502, sent);
  } catch { return json(500, false); }
}

export default { fetch(request: Request, env: Env): Promise<Response> { return handleRequest(request, env); } };
