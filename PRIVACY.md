# Herald privacy information

Herald has two notification modes.

## Hosted Herald Bot

When you send `/start`, our Worker receives the Telegram update, extracts your private chat ID and issues a signed connection token containing that ID and an expiry. It does not maintain a user database or conversation history. The token is stored on your device. A notification request sends the token, event type, agent name and short project directory name to our Worker. The Worker validates the token and forwards a fixed-format alert to Telegram. Test and connection-expiry reminder requests send only the fixed event type and token. The Worker derives the expiry from the verified token and stores no user reminder history. A local token fingerprint records successful reminder delivery.

Herald does not send or accept your agent's response, prompt, code, full project path or transcript. It does not implement analytics. Cloudflare and Telegram process requests and may retain operational data according to their own policies; Telegram stores messages in your chat. Do not put confidential information in project directory names, as those names are included in notifications.

## Custom Telegram Bot

The CLI sends alerts directly to Telegram using your own bot token and chat ID. This mode does not contact the hosted Herald API.

## Local attention checks

Herald checks the local display, session and foreground terminal state to avoid sending completion notifications when the user is already looking at the terminal. Window, process and display information is processed locally and never included in network requests.

## Credentials and control

Local configuration is protected with file mode 0600 on supported systems. New hosted connection tokens expire after 365 days; existing tokens keep their original expiry. Run `herald renew` to update the token without changing integrations. Renewing a token does not revoke previous tokens. Block the hosted bot to stop delivery or switch to your own bot. Delete the local configuration file to remove your stored credentials, and use `herald uninstall` to remove integration hooks.

To ask privacy questions, contact the project maintainers via the repository: https://github.com/devbulat/herald.
