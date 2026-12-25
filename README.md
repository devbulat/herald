<p align="center">
  <img src="assets/logo.png" width="200" alt="Herald logo">
</p>

# Herald

The voice of your agents. A small local CLI that sends a Telegram notification when Codex CLI or Claude Code finishes a turn. No server, background process, MCP, or database.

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

Or build and install the package locally with `npm run compile && npm pack` and `npm install -g ./herald-agent-notify-0.1.0.tgz`. The npm package has not been published. The intended package name is herald-agent-notify; the CLI command is herald.

## Telegram setup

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
| `herald status` | Show local configuration and integration status |
| `herald test` | Send a test message |

## Integration details

- Codex: adds a top-level managed `notify` entry to `$CODEX_HOME/config.toml` (defaults to `~/.codex/config.toml`). It refuses to overwrite an existing `notify` setting. The JSON event arrives as a command-line argument.
- Claude Code: appends a `Stop` command hook to `$CLAUDE_CONFIG_DIR/settings.json` (defaults to `~/.claude/settings.json`). Existing keys and hooks are preserved, but JSON indentation can change. The event arrives through stdin.
- Both integrations use absolute paths to Node and Herald. If you move or reinstall either at a different path, uninstall before moving or remove the old Herald entry manually and run install again.
- Uninstall only removes recognized, unmodified entries owned by Herald. If you modify a managed entry, remove it manually; Herald does not overwrite it. Do not edit agent settings concurrently with install/uninstall.
- Hooks run for a completed response, not proof that all requested work succeeded. Claude Stop can also run if another stop hook subsequently asks Claude to continue.
- Only the agent name and project directory basename are sent. No prompts, model responses, code, full paths or transcripts. The bot token and numeric chat ID are stored locally at `$XDG_CONFIG_HOME/herald/config.json` (default: `~/.config/herald/config.json`), with file mode 0600. Telegram needs network access; notification failures do not block normal agent execution.

## Development

```bash
npm ci
npm test
```

Tests use temporary config files and a mocked Telegram request; no bot token or live agent sessions are required. Live Telegram delivery and agent behavior should be verified locally with `herald test` and real CLI sessions.

## Scope

One notification type: turn completed. More event types and providers can be added later. No remote telemetry, no published npm release yet.

Official integration docs: [Codex notifications](https://learn.chatgpt.com/docs/config-file/config-advanced), [Claude Code hooks](https://code.claude.com/docs/en/hooks), [Telegram Bot API](https://core.telegram.org/bots/api).
