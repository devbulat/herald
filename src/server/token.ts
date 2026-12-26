import { DAY_SECONDS, TOKEN_LIFETIME_DAYS } from "../connection.js";
const prefix = "hr1";
export const TOKEN_TTL = TOKEN_LIFETIME_DAYS * DAY_SECONDS;
const encoder = new TextEncoder();

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
function decode(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - value.length % 4) % 4)), c => c.charCodeAt(0));
}
function validChatId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
async function key(secret: string): Promise<CryptoKey> {
  // Use a random 32-byte hex key, not an easily guessed password.
  if (!/^[a-fA-F0-9]{64}$/.test(secret)) throw new Error("Invalid signing key.");
  const bytes = Uint8Array.from(secret.match(/../g)!, value => parseInt(value, 16));
  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
export async function issueToken(chatId: number, secret: string, now = Math.floor(Date.now() / 1000)): Promise<string> {
  if (!validChatId(chatId)) throw new Error("Invalid chat ID.");
  const payload = encode(encoder.encode(JSON.stringify({ aud: "herald-notify", chatId, exp: now + TOKEN_TTL })));
  const message = prefix + "." + payload;
  const signature = await crypto.subtle.sign("HMAC", await key(secret), encoder.encode(message));
  return message + "." + encode(new Uint8Array(signature));
}
export async function verifyTokenClaims(token: string, secret: string, now = Math.floor(Date.now() / 1000)): Promise<{ chatId: number; exp: number } | null> {
  if (!/^hr1\.[A-Za-z0-9_-]{1,256}\.[A-Za-z0-9_-]{43}$/.test(token)) return null;
  try {
    const [version, payload, signature] = token.split(".") as [string, string, string];
    const bytes = decode(signature);
    if (encode(bytes) !== signature) return null;
    const valid = await crypto.subtle.verify("HMAC", await key(secret), bytes, encoder.encode(version + "." + payload));
    if (!valid) return null;
    const data = JSON.parse(new TextDecoder().decode(decode(payload)));
    if (data.aud !== "herald-notify" || !validChatId(data.chatId) || !Number.isSafeInteger(data.exp) ||
        data.exp <= now || data.exp > now + TOKEN_TTL) return null;
    return { chatId: data.chatId, exp: data.exp };
  } catch { return null; }
}

export async function verifyToken(token: string, secret: string, now = Math.floor(Date.now() / 1000)): Promise<number | null> {
  return (await verifyTokenClaims(token, secret, now))?.chatId ?? null;
}
