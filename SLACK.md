# Slack: auto-save TikToks posted in #newsroom

When someone posts a TikTok link in #newsroom, TikTok Saver starts a job for it (caption + credit,
Instagram handle taken from the message if it's mentioned) and sends Dylan a push notification.
The bot only reads channels it's invited to. With `SLACK_BOT_TOKEN` set, it replies in the post's thread with the saved video and the caption.

## 1. Create the Slack app (from this manifest)
api.slack.com/apps → **Create New App** → **From a manifest** → pick the workspace → paste:

```yaml
display_information:
  name: TikTok Saver
  description: Saves TikToks posted in #newsroom to TikTok Saver.
  background_color: "#000000"
features:
  bot_user:
    display_name: TikTok Saver
    always_online: false
oauth_config:
  scopes:
    bot:
      - channels:history
      - groups:history
      - chat:write
      - files:write
      - reactions:read
settings:
  event_subscriptions:
    request_url: https://tiktok-saver.dnijankin.workers.dev/slack/events
    bot_events:
      - message.channels
      - message.groups
      - reaction_added
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: false
```

→ **Create**. Then **Install to Workspace** → **Allow** (some workspaces need an admin to approve).

## 2. Give Cloudflare the signing secret
In the Slack app: **Basic Information → App Credentials → Signing Secret → Show**, copy it.
Cloudflare → tiktok-saver → Settings → Variables and Secrets → add Secret `SLACK_SIGNING_SECRET`.
(Optional: `SLACK_CHANNEL_ID` to only accept one channel; `SLACK_ACCOUNT` to change the caption voice from `newyorkers`.)

## 3. Let it post the video back (optional)
Slack app → **OAuth & Permissions** → copy **Bot User OAuth Token** (starts with `xoxb-`).
Cloudflare → add Secret `SLACK_BOT_TOKEN`. After adding scopes to an existing app, Slack asks you to **reinstall** it.

## 4. Invite the bot to the channel
In #newsroom: `/invite @TikTok Saver`

## 5. #newsroom-videos
Links posted there wait for a ✅ from anyone on the team (the creator said yes). The bot then replies in that
thread with the video, caption, and credit. An Instagram handle written in the thread wins over the TikTok bio.
The channel is set by `SLACK_VIDEOS_CHANNEL_ID` in `wrangler.jsonc`. If something fails, take the ✅ off and add it again.

Under each finished video, the bot also tags Instinct (`SLACK_PREVIEW_TAG` in `wrangler.jsonc`, a Slack member ID) and
asks it to add the video to Preview as a draft. Instinct has to be in the channel: `/invite @Instinct`. Nothing is
asked when the video or the caption failed. Set the ID to `""` to turn this off.

Check: `GET /api/health` shows `"slack": true`.
