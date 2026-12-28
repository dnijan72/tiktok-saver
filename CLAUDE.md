# TikTok Saver – notes for Claude
- Owner: Dylan (NewYorkers.Co). Deployed from GitHub to Cloudflare Workers; push to `main` redeploys.
- `src/tiktok.js` – TikTok scraping (page JSON → tikwm fallback → oEmbed for metadata only). `src/instagram.js` – IG handle from bio or link-in-bio page. `src/caption.js` – Anthropic API caption + credit line. `src/page.js` – the mobile web page. `src/index.js` – routes and access-code check. `src/worker.js` – Cloudflare entry (exports the Jobs Durable Object). `src/jobs.js` – background jobs, push subscriptions, VAPID keys (generated and stored in the DO, no secret needed). `src/push.js` – Web Push encryption/VAPID. `src/assets.js` – icons, manifest, service worker. `src/slack.js` – Slack Events (#newsroom): signature check, TikTok links → background jobs (deduped), push notification; setup in SLACK.md.
- Caption rules mirror Dylan's style: real New Yorker voice, no hashtags, max 2 emojis total (1 in caption + credit), almost no em-dashes, no engagement question, never invent facts.
- Secrets live only in Cloudflare: ACCESS_TOKEN, ANTHROPIC_API_KEY, SLACK_SIGNING_SECRET, SLACK_BOT_TOKEN (lets the bot reply in the #newsroom thread with the video + caption). Never commit them.
- Credit format: Instagram `🎥: @handle` first; TikTok fallback `🎥: tt/username`.
- Run `npm test` before pushing.
