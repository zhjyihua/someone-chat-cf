# SomeoneChat (Cloudflare)

Anonymous random 1-on-1 text chat with real-person matching. No registration.
Languages: English / 日本語 / 한국어 / 中文.

**Live demo:** https://someonechat.hu-chat.workers.dev

Runs on Cloudflare Workers + Durable Objects (free tier, no card):

- `src/index.js` — Worker + `Lobby` Durable Object (matching queue, relay, typing,
  report/ban; reports and bans persist in DO storage)
- `public/index.html` — the whole front end (4 languages, 18 themes)
- `wrangler.toml` — Worker config (assets + Durable Object binding)

## Features

- Real-person random matching (no bots), text-only chat
- Nickname + age profile, 4 UI languages (EN / 日本語 / 한국어 / 中文）, 18 themes
- Emoji reactions, quote replies, typing indicator, next / end chat
- Refresh-resume: reconnecting keeps your place in the queue or chat
- Moderation: report, block, IP bans (see Safety)
- Share to X (text), add-to-home-screen prompt (PWA-friendly)
- Messages are relayed in memory only and never stored (except report snapshots)

## Local development

```sh
npm install
npx wrangler dev
```

Create a `.dev.vars` file with `ADMIN_TOKEN=<your-local-token>` if you want to
test the moderation endpoints locally. Never commit `.dev.vars`.

## License

MIT

## Deploy

Connect this repo in Cloudflare dashboard → Workers & Pages → Create → Import a repository
(Workers Builds). Build command: `npm install` (or leave default), deploy command:
`npx wrangler deploy`.

Set the `ADMIN_TOKEN` secret in the Worker's settings (Settings → Variables and Secrets)
to enable the moderation endpoints. Use a random value of at least 32 characters,
different from any local `.dev.vars` value.

The token is accepted **only** via request header (`x-admin-token` or
`Authorization: Bearer <token>`). Query-string tokens (`?token=...`) are rejected —
they leak into logs, browser history and Referer headers. Repeated failed attempts
from one IP are rate-limited (429), and admin responses are sent with
`Cache-Control: no-store`.

```sh
# Recent reports + active bans
curl -H "x-admin-token: $ADMIN_TOKEN" https://<your-host>/admin/reports

# Ban an IP for 24 hours
curl -X POST -H "x-admin-token: $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"ip":"1.2.3.4","hours":24}' https://<your-host>/admin/ban
```

Without `ADMIN_TOKEN`, admin endpoints return 404.

## Safety

- 18+ confirmation, re-checked server-side on join
- Contact-info filter (phone numbers, emails, URLs, messenger handles) blocks the message
- Report ends the chat and stores the last 20 messages for moderation review;
  reports from 3 distinct IPs within 24 hours against one IP → 24-hour ban
  (the counter resets when a ban triggers). Reporting also permanently
  excludes that pair from being matched together again
- Block prevents rematching with the same person (persisted by client ID)
- Rate limits: ≤2 messages/sec, ≤500 chars, ≤3 connections per IP
- Messages are relayed in memory only and never stored, except report snapshots
