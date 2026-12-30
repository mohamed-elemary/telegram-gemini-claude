# Telegram: Gemini + Claude in one chat

One bot, two models:

- **Gemini** through a free Google AI Studio API key.
- **Claude** through the Claude Code CLI on this machine, using a Claude subscription login. No paid Anthropic API.

No npm dependencies. One file: `bot.js`. Node 20+.

## Commands

| In Telegram | What happens |
| --- | --- |
| `any text` | answers with the default model |
| `/both text` | both models answer, one message each |
| `/claude text` | Claude only |
| `/gemini text` | Gemini only |
| `/mode` | pick the default with buttons |
| `/reset` | forget the conversation |
| `/status` | check keys and the Claude login |
| `/id` | your Telegram user id |

## Environment

Copy `.env.example` to `.env` and fill it:

- `TELEGRAM_BOT_TOKEN` from @BotFather
- `GEMINI_API_KEY` from aistudio.google.com/apikey
- `CLAUDE_OAUTH_TOKEN` from `claude setup-token` (one year, needs Pro/Max/Team/Enterprise)
- `ALLOWED_USER_IDS` so nobody else can burn your Claude subscription
- `PUBLIC_URL` only on a host that needs a webhook (Render). Empty = long polling.

## Run

```bash
npm start
node bot.js --selftest   # checks the pure logic, no network
```

## Deploy

- **Render / any PaaS:** `render.yaml` or the `Dockerfile`. Needs `PUBLIC_URL` set to the public URL.
- **A real VM:** `sudo bash setup-vm.sh` (installs Node 22, the Claude CLI, and a systemd service).

## Notes

- Claude runs with every tool removed (`--disallowedTools '*'`) in a throwaway temp folder: it can only answer, it cannot touch files.
- `ANTHROPIC_API_KEY` is stripped from the child process so usage never lands on paid API billing.
- Conversation history is kept in memory per chat and passed into each call. Restarting the bot clears it.
