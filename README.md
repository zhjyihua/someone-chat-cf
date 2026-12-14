# SomeoneChat (Cloudflare)

Anonymous random 1-on-1 text chat with real-person matching. No registration.
Languages: English / 日本語 / 한국어 / 中文.

Runs on Cloudflare Workers + Durable Objects (free tier, no card):

- `src/index.js` — Worker + `Lobby` Durable Object (matching queue, relay, typing,
  report/ban; reports and bans persist in DO storage)
- `public/index.html` — the whole front end (4 languages, 9 themes)
- `wrangler.toml` — Worker config (assets + Durable Object binding)

## Deploy

Connect this repo in Cloudflare dashboard → Workers & Pages → Create → Import a repository
(Workers Builds). Build command: `npm install` (or leave default), deploy command:
`npx wrangler deploy`.

Set the `ADMIN_TOKEN` secret in the Worker's settings (Settings → Variables and Secrets)
to enable the moderation endpoints:

- `GET /admin/reports?token=...` — recent reports + active bans
- `POST /admin/ban?token=...` with `{"ip":"1.2.3.4","hours":24}`

Without `ADMIN_TOKEN`, admin endpoints return 404.

## Safety

- 18+ confirmation, re-checked server-side on join
- Contact-info filter (phone numbers, emails, URLs, messenger handles) blocks the message
- Report ends the chat and stores the last 20 messages for moderation review;
  3 reports against one IP → 24-hour ban
- Block prevents rematching with the same session
- Rate limits: ≤2 messages/sec, ≤500 chars, ≤3 connections per IP
- Messages are relayed in memory only and never stored, except report snapshots
