# Deploy the shared Herald bot

The server is a stateless Cloudflare Worker. No database, queue, domain purchase, or daemon is required. This guide assumes a dedicated bot created via BotFather (the official project bot is @AgentHeraldBot).

## Deploy

1. Sign in to Cloudflare with Wrangler:

   ```bash
   npx wrangler login
   ```

2. In the repository root add the three Worker secrets. Wrangler prompts interactively; never save the Telegram bot token in git, logs, or the CLI bundle.

   ```bash
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TOKEN_SIGNING_SECRET
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   ```

   Generate a random signing secret with `openssl rand -hex 32` (64 hex characters). Generate another independent random 32-byte hex secret for the Telegram webhook. Retain the webhook secret securely for step 4.

3. Deploy and copy the actual HTTPS origin returned by Wrangler:

   ```bash
   npx wrangler deploy
   ```

   Verify `GET /health` returns `{"ok":true}`. If this account already uses rate-limit namespaces 1001 and 1002, pick unique numeric IDs in `wrangler.toml`. Observability is disabled to avoid application request logging; platform and Telegram may still process operational metadata.

4. Register the Telegram webhook. Use your actual bot token, origin and the same webhook secret as step 2. The following interactive script reads secrets without echoing them and calls Telegram directly:

   ```bash
   python3 - <<'PY'
   import getpass, json, urllib.request
   token = getpass.getpass("Telegram bot token: ")
   secret = getpass.getpass("Telegram webhook secret: ")
   origin = input("Worker HTTPS origin: ").strip().rstrip("/")
   if not origin.startswith("https://"):
       raise SystemExit("Expected an HTTPS origin.")
   body = json.dumps({"url": origin + "/telegram/webhook", "secret_token": secret,
                      "allowed_updates": ["message"]}).encode()
   request = urllib.request.Request("https://api.telegram.org/bot" + token + "/setWebhook",
       data=body, headers={"Content-Type": "application/json"}, method="POST")
   try:
       with urllib.request.urlopen(request, timeout=10) as response:
           result = json.load(response)
       print("Webhook configured." if result.get("ok") else "Webhook was not configured.")
   except Exception:
       raise SystemExit("Webhook setup failed; verify settings.")
   PY
   ```

   This replaces any existing webhook for that bot. Do not use the shared bot with another polling service.

5. Open @AgentHeraldBot and send `/start`. It should send an `hr1.…` connection token. Install the CLI and test:

   ```bash
   herald init --api-url https://<actual-worker>.<account>.workers.dev
   herald test
   ```

6. The official Herald API origin is configured in `src/providers/herald.ts`. Regular users do not need the API URL flag; use it for self-hosted or test deployments. If the official origin changes, update that constant, run `npm run compile`, and commit the bundle.

## Security and limits

- Signed, 365-day HMAC-SHA256 tokens (existing 90-day tokens keep their original expiry) encode a private chat ID and expiry. No per-user revocation is possible without state; rotating the signing secret revokes all tokens. Blocking the bot stops Telegram delivery.
- Expiry reminders use the same authenticated and rate-limited endpoint; only a verified token expiring within 7 days can request one. The CLI records successful delivery locally, not on the Worker.
- Never use an arbitrary supplied chat ID for notification routing: the chat ID comes exclusively from the verified token. Webhook requests require the configured Telegram secret and only private user-originated `/start` messages issue tokens.
- Only fixed event types are accepted. Project names are bounded and sanitized; no prompts, full paths, code or agent responses are accepted. Requests have body limits.
- Per-chat and per-IP rate limits are approximate and per Cloudflare location. They reduce abuse but do not guarantee a global hard cap. Keep the Worker on the Free plan if you want the free daily quota to be a hard cost boundary. Telegram may return rate limits independently.
- No application database or message history. Avoid adding logs containing Authorization headers, message bodies, bot tokens, or webhook secrets.

Run all local tests with `npm test`. They simulate Telegram and the Worker bindings without real credentials.

References: [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/), [rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/), [Telegram webhooks](https://core.telegram.org/bots/api#setwebhook).
