<p align="center">
  <img src="assets/logo.png" width="200" alt="Herald logo">
</p>

# Herald

The voice of your agents. A small local CLI that sends a Telegram notification when Codex CLI or Claude Code finishes a turn. No background process, MCP, or database. Use the shared Herald Bot or your own Telegram bot.

**Completion notifications only.** Herald tells you when an agent finishes responding; it does not send the agent’s actual response, prompts, code, or conversation transcript. Each notification contains the agent name, completion status, and project directory name only.

## Installation

Requirements: Node.js 20+, npm, Git, macOS or Linux.

Install directly from the public GitHub repository:

```bash
npm install -g github:devbulat/herald
herald init
```

To update, repeat the install command. The default branch is used unless you specify a commit or tag with `#<ref>`.

### Install from source (development)

```bash
npm ci
npm run compile
npm link
herald init
```

The repository includes a bundled JavaScript CLI in `dist/cli.cjs`, so direct Git installation does not need TypeScript or a build step. When changing the source, run `npm run compile` and commit the updated `dist/cli.cjs` file together with it.

Or build and install the package locally with `npm run compile && npm pack` and `npm install -g ./herald-agent-notify-0.2.6.tgz`. The npm package has not been published. The intended package name is herald-agent-notify; the CLI command is herald.

## Telegram setup

### Herald Bot (recommended)

Choose **Herald Bot** in `herald init`:

1. Open [@AgentHeraldBot](https://t.me/AgentHeraldBot) in Telegram.
2. Press Start and copy the connection token.
3. Paste it into the CLI, explicitly select one or both agents (Space to toggle, Enter to confirm), and receive a test notification. No agents are preselected.

No BotFather setup or chat ID lookup is required. New connection tokens expire after 365 days; existing 90-day tokens keep their original expiry. Send `/start` to the bot and run `herald renew` to replace your token without reinstalling any hooks. The signed token includes your Telegram chat ID and expiry. Keep it private: anyone with the token can send fixed-format Herald notifications to your chat until it expires. Issuing a new token does not revoke older tokens. You can block the bot to stop messages.

The CLI uses the official Herald API by default; no server URL or BotFather token is needed. To use a self-hosted Herald API, run `herald init --api-url https://<your-worker>.<your-account>.workers.dev` or set `HERALD_API_URL`.

### Custom Telegram Bot (direct, no Herald server)

Choose **Custom Telegram Bot** in `herald init`.

1. Create a dedicated bot using [@BotFather](https://t.me/BotFather) and copy its token.
2. Open the new bot in Telegram and send it `/start`.
3. To obtain your chat ID, read updates from the bot locally:
   ```bash
   read -rs TOKEN
   curl -fsS "https://api.telegram.org/bot${TOKEN}/getUpdates"
   unset TOKEN
   ```
   Enter your bot token when prompted. Find `message.chat.id` in the result. Do not share the token or output.
4. Run `herald init`, enter the token and chat ID, and select agents. The token input is masked. Setup sends one test message before saving settings.
5. Restart agent sessions and run a prompt.

## Commands

| Command | Description |
| --- | --- |
| `herald init` | Configure Telegram interactively and install integrations |
| `herald install [codex\|claude\|all]` | Install integrations (default: all) |
| `herald uninstall [codex\|claude\|all]` | Remove Herald's integrations, preserve Telegram config |
| `herald status` | Show local configuration, token expiry and which agents are connected to Herald |
| `herald renew` | Replace the Herald Bot token without changing agent integrations |
| `herald doctor` | Explain terminal focus detection and whether completion would notify (local only) |
| `herald test` | Send a test message |

## Connection token renewal

With Herald Bot, `herald status` and `herald doctor` show the expiry encoded in the local token. The server remains authoritative for validity; `herald test` verifies delivery. On the first completion event in the last 7 days before expiry, Herald attempts to send a Telegram reminder even if the originating terminal is focused. A confirmed reminder is remembered locally per token and installation (no database). Failed deliveries can retry at subsequent completions; another machine or a lost response may produce another reminder. No background scheduling is used, so there is no reminder if an agent never completes a turn during that window.

When a token expires, agent work continues, but the hosted API rejects notifications. Send `/start` to [@AgentHeraldBot](https://t.me/AgentHeraldBot), then run `herald renew` and paste the new token. Renewal sends a test notification before saving the new credential; it leaves your existing hooks and API origin unchanged. Custom Telegram Bot mode does not use Herald connection tokens or renewal reminders.

## Smart delivery by default

Herald keeps the existing completion hooks. It skips a completion notification only if the screen is awake and unlocked, the originating terminal is in the foreground, and the originating tab/pane can be identified as focused. No additional Herald settings are required. All focus checks run locally.

| Terminal | macOS | Linux (X11) |
| --- | --- | --- |
| Ghostty | AppleScript (1.4.0+) | Generic fallback |
| Terminal.app | AppleScript | — |
| iTerm2 | AppleScript | — |
| WezTerm | CLI (local GUI socket) | CLI (local GUI socket) |
| Kitty | Existing local remote-control socket | Existing local remote-control socket |
| Alacritty, Warp, GNOME Terminal, Konsole and other recognized terminals | Generic fallback where available | Generic fallback where available |

The terminal-specific adapters can distinguish tabs and split panes. If a probe fails, is unsupported, or cannot determine the focused session, Herald falls back to OS foreground and process-tree checks: it suppresses only when the originating TTY is the sole identifiable TTY associated with the active terminal. If an adapter positively identifies a different focused pane, Herald always sends.

- macOS: built-in system tools; the AppleScript adapters may request macOS Automation permission. If permission is denied or the installed terminal version lacks the API, the generic fallback still runs. Accessibility permission is not required.
- Linux: X11 desktops with systemd-logind, `xprop` and `xset`. Wayland, unsupported desktops, missing tools and uncertain state fall back to sending notifications.
- Kitty's adapter uses only an existing local socket. Herald never changes Kitty's remote-control permissions or configuration.
- Locked screens, background terminals, remote SSH sessions, multiplexers (tmux/screen) and ambiguous multi-tab terminals without usable adapters always notify.
- `herald test` and setup test messages always send. Existing hooks and configuration do not need to be changed.

Run `herald doctor` from the terminal where you run your agent to see the screen state, foreground app, active adapter/fallback, focus decision and reason. It does not send a test notification or print credentials. The result describes the current terminal at the time of the check; run it again after switching focus if diagnosing a different situation.

These checks are best effort. Unknown state favors sending an extra notification rather than missing one.

## Integration details

- Codex: adds a top-level managed `notify` entry to `$CODEX_HOME/config.toml` (defaults to `~/.codex/config.toml`). It refuses to overwrite an existing `notify` setting. The JSON event arrives as a command-line argument.
- Claude Code: appends a `Stop` command hook to `$CLAUDE_CONFIG_DIR/settings.json` (defaults to `~/.claude/settings.json`). Existing keys and hooks are preserved, but JSON indentation can change. The event arrives through stdin.
- Both integrations use absolute paths to Node and Herald. If you move or reinstall either at a different path, uninstall before moving or remove the old Herald entry manually and run install again.
- Status reports agents as connected or not connected to Herald; third-party Codex notifications are not an error. Uninstall reports which Herald integrations were disconnected and keeps Telegram configuration. It is safe to run again. Uninstall only removes recognized, unmodified entries owned by Herald. If you modify a managed entry, remove it manually; Herald does not overwrite it. Do not edit agent settings concurrently with install/uninstall.
- Hooks run for a completed response, not proof that all requested work succeeded. Claude Stop can also run if another stop hook subsequently asks Claude to continue.
- Only the agent name, completion status and project directory basename are sent. No prompts, model responses, code, full paths or transcripts. Hosted mode sends these fields and the signed connection token to the Herald API, which verifies the token and relays the notification to Telegram. Custom mode sends directly to Telegram and never contacts Herald API. Provider credentials are stored locally at `$XDG_CONFIG_HOME/herald/config.json` (default: `~/.config/herald/config.json`), with file mode 0600. Telegram needs network access; notification failures do not block normal agent execution.

## Hosted server (Cloudflare Worker)

The shared bot is backed by a stateless Cloudflare Worker with two POST routes: `/telegram/webhook` issues a signed token for a private `/start` chat; `/notifications` verifies the token and sends a fixed-format message. It uses no database. Cloudflare rate-limit bindings restrict requests approximately per location; Telegram applies its own rate limits.

For deployment, see [server setup](docs/server.md) and [privacy information](PRIVACY.md).

## Development

```bash
npm ci
npm test
```

Tests use temporary config files and a mocked Telegram request; no bot token or live agent sessions are required. Live Telegram delivery and agent behavior should be verified locally with `herald test` and real CLI sessions.

## Scope

Agent notifications cover turn completion only (plus test notifications and hosted connection expiry reminders). No separate analytics or telemetry. The shared API receives the limited fields needed to deliver alerts. No published npm release yet.

Official integration docs: [Codex notifications](https://learn.chatgpt.com/docs/config-file/config-advanced), [Claude Code hooks](https://code.claude.com/docs/en/hooks), [Telegram Bot API](https://core.telegram.org/bots/api).

## License

MIT — see [LICENSE](LICENSE). Bundled dependencies are covered by their respective licenses in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
