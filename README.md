# Project Balbasaur

## Cloudflare deployment

`cloudflare/worker.js` runs the same parsing, Discord invite and email code on Cloudflare Workers (free plan),
with a D1 table (`cloudflare/schema.sql`) as the queue and a one-minute cron for retries.

- Deploy: `npx wrangler deploy` (settings and course-to-channel mapping are in `wrangler.toml`).
- Secrets: `npx wrangler secret put NAME` for WEBHOOK_TOKEN, SMTP_USER, SMTP_PASS, DISCORD_BOT_TOKEN,
  MAIL_FROM_EMAIL, SUPPORT_EMAIL.
- Learnyst webhook URL: `https://algocamp-welcome.riyabansal98.workers.dev/webhook/learnyst?token=<WEBHOOK_TOKEN>`
- Check the queue: `/status?token=<WEBHOOK_TOKEN>`.
