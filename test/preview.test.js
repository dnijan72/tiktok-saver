import { test } from "node:test";
import assert from "node:assert/strict";
import { askForPreview } from "../src/slack.js";

const env = { SLACK_VIDEOS_CHANNEL_ID: "CVID", SLACK_PREVIEW_TAG: "UINST", SLACK_BOT_TOKEN: "x" };
const where = { channel: "CVID", ts: "1.1" };
const video = { fileId: "F1", caption: "A caption.", account: "newyorkers" };
const wait = async () => {};

// Slack stand-in. The file shows up in the thread on the given look (0 = never).
function slack(showsOn = 1) {
  const calls = [];
  let looks = 0;
  const fake = async (url, init) => {
    const method = url.split("/").pop();
    calls.push({ method, body: init.body });
    const ok = (o) => new Response(JSON.stringify({ ok: true, ...o }));
    if (method === "conversations.replies") {
      looks++;
      const old = { ts: "1.5", files: [{ id: "F0" }] };
      return ok({ messages: [{ ts: "1.1" }, old, ...(showsOn && looks >= showsOn ? [{ ts: "2.2", files: [{ id: "F1" }] }] : [])] });
    }
    if (method === "chat.getPermalink") return ok({ permalink: "https://x.slack.com/p" + init.body.get("message_ts") });
    return ok({});
  };
  return { calls, fake, posts: () => calls.filter((c) => c.method === "chat.postMessage").map((c) => JSON.parse(c.body)) };
}

test("tags Instinct in the thread with a link to the video's message", async () => {
  const s = slack(3); // Slack is slow to share the upload
  assert.equal(await askForPreview(env, where, video, s.fake, wait), "asked");
  const [p, ...rest] = s.posts();
  assert.equal(rest.length, 0);
  assert.equal(p.channel, "CVID");
  assert.equal(p.thread_ts, "1.1");
  assert.match(p.text, /^<@UINST> /);
  assert.match(p.text, /draft for @newyorkers: https:\/\/x\.slack\.com\/p2\.2\n/);
});

test("asks nothing without a caption, a video, a tag, or in another channel", async () => {
  const s = slack();
  await askForPreview(env, where, { ...video, caption: "" }, s.fake, wait);
  await askForPreview(env, where, { ...video, fileId: undefined }, s.fake, wait);
  await askForPreview({ ...env, SLACK_PREVIEW_TAG: "" }, where, video, s.fake, wait);
  await askForPreview(env, { ...where, channel: "CNEWS" }, video, s.fake, wait);
  assert.equal(s.calls.length, 0);
});

test("asks nothing when the upload never shows up in the thread", async () => {
  const s = slack(0);
  assert.match(await askForPreview(env, where, video, s.fake, wait), /never showed up/);
  assert.equal(s.posts().length, 0);
});
