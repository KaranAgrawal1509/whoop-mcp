# WHOOP MCP

Ask Claude about your own WHOOP data: recovery, HRV, sleep, workouts, strain and steps.

> "How's my recovery today?"
> "Which days did I push hardest this month, and how did I recover afterwards?"

You run your own private copy with your own WHOOP app, so your data never passes through this
project or its authors. It is read-only and can't change anything in WHOOP.

This is an unofficial project. It is not affiliated with or endorsed by WHOOP or Anthropic.

## Pick a version

| | [Local](#local) | [Cloudflare](#cloudflare) |
|---|---|---|
| Works in | Claude Code on your computer | Claude on the web, desktop and phone |
| Runs on | Your Mac or Linux computer | Your own Cloudflare account (built for the free plan) |
| Needs | Python 3.11+ | Node.js 22+ and a Cloudflare account |

## First: create a WHOOP app

1. Sign in at https://developer-dashboard.whoop.com and create an app. WHOOP asks for a contact
   email and a privacy policy link.
2. Select all the `read:` scopes.
3. Add this redirect URL: `http://localhost:3000/callback`
4. Keep the Client ID and Client Secret handy. Never share the secret or commit it to git.

## Local

```sh
cd local
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python whoop_mcp.py login
claude mcp add --scope user whoop -- "$PWD/.venv/bin/python" "$PWD/whoop_mcp.py"
```

Start a new Claude Code session and ask about your recovery. To disconnect, run
`.venv/bin/python whoop_mcp.py logout`.

Your credentials and tokens are saved in `~/.config/whoop-mcp`. They are not encrypted, but only
your user account can read them.

## Cloudflare

1. In `cloudflare/wrangler.jsonc`, fill in `OWNER_ID`, `WHOOP_CLIENT_ID` and `TIMEZONE`.
2. Deploy, then store your Client Secret when asked for it:
   ```sh
   cd cloudflare
   npm install
   npx wrangler login
   npx wrangler deploy
   npx wrangler secret put WHOOP_CLIENT_SECRET
   ```
   The deploy prints your server's address, like `https://whoop-mcp.YOUR-NAME.workers.dev`. A new
   address can take a few minutes to start working.
3. In your WHOOP app, add a second redirect URL: your server's address followed by `/callback`.
4. In Claude, open https://claude.ai/customize/connectors and add a custom connector. The URL is
   your server's address followed by `/mcp`.
5. Click **Connect** and approve access in WHOOP. It then works in the Claude phone app too.

Claude has to reconnect every 30 days.

If WHOOP shows "Request Header Or Cookie Too Large", clear your browser's cookies for `whoop.com`
and connect again.

## Tools

| Tool | What it returns |
|---|---|
| `get_daily_summary` | One row per day: recovery, HRV, resting heart rate, sleep and strain |
| `get_recovery` | Recovery, HRV, resting heart rate, blood oxygen, skin temperature |
| `get_sleep` | Sleeps and naps with stages, sleep need and efficiency |
| `get_workouts` | Sport, strain, heart rate, calories, distance and heart rate zones |
| `get_cycles` | Day strain, calories, steps and heart rate |
| `get_profile` | First name, height, weight and max heart rate |

WHOOP's API doesn't give personal apps access to blood work (Advanced Labs).

## Security

The Cloudflare version:

- accepts only the WHOOP account in `OWNER_ID`
- hands access only to Claude's official callback addresses
- keeps your WHOOP token in private storage in your Cloudflare account
- doesn't store your health data; it fetches it from WHOOP when Claude asks

Anyone who gets into your Claude or Cloudflare account could reach your data, so turn on
two-factor authentication for both. The code has automated tests but no independent security review.

## Tests

The tests use a fake WHOOP, so they need no account.

```sh
cd local && .venv/bin/pip install pytest && .venv/bin/python -m pytest
cd cloudflare && npm install && npm test
```

Nothing here is medical advice.

## License

[MIT](LICENSE)
