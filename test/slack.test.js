import { test } from "node:test";
import assert from "node:assert/strict";
import { handleSlack, jobsFromEvent, tiktokLinks, slackSignatureOk } from "../src/slack.js";

const SECRET = "8f742231b10e8888abcd99yyyzzz85a5";
async function sign(body, ts = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${body}`)));
  return { ts: String(ts), sig: "v0=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("") };
}
async function req(payload, opts = {}) {
  const body = JSON.stringify(payload);
  const { ts, sig } = await sign(body, opts.ts);
  const headers = { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": opts.badSig ? "v0=00" : sig };
  if (opts.retry) headers["x-slack-retry-num"] = "1";
  return new Request("https://x.dev/slack/events", { method: "POST", headers, body });
}
const msg = (text, extra = {}) => ({ type: "event_callback", event_id: "Ev1", event: { type: "message", channel: "C123", user: "U9", text, ...extra } });

test("finds TikTok links in Slack's <url|label> format", () => {
  assert.deepEqual(tiktokLinks("save this <https://www.tiktok.com/@a/video/1|tiktok.com/@a/video/1> and <https://vm.tiktok.com/ZMx/>"),
    ["https://www.tiktok.com/@a/video/1", "https://vm.tiktok.com/ZMx/"]);
  assert.deepEqual(tiktokLinks("no links here"), []);
});

test("turns a #newsroom post into a job, with the Instagram handle if mentioned", () => {
  const jobs = jobsFromEvent(msg("<https://www.tiktok.com/@a/video/1> creator is @dee.shoots on IG"), { SLACK_CHANNEL_ID: "C123" });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].url, "https://www.tiktok.com/@a/video/1");
  assert.equal(jobs[0].instagram, "dee.shoots");
  assert.equal(jobs[0].source, "slack");
  assert.equal(jobsFromEvent(msg("<https://www.tiktok.com/@a/video/1>"), { SLACK_CHANNEL_ID: "C123" })[0].instagram, "");
  assert.equal(jobsFromEvent(msg("https://www.tiktok.com/@a/video/1", { bot_id: "B1" }), {}).length, 0);
  assert.equal(jobsFromEvent(msg("https://www.tiktok.com/@a/video/1", { subtype: "message_changed" }), {}).length, 0);
  assert.equal(jobsFromEvent(msg("https://www.tiktok.com/@a/video/1"), { SLACK_CHANNEL_ID: "COTHER" }).length, 0);
});

test("checks Slack's signature and queues jobs", async () => {
  const created = [];
  const env = { SLACK_SIGNING_SECRET: SECRET, SLACK_CHANNEL_ID: "C123" };
  const create = async (i) => { created.push(i); return { id: "j" }; };
  let r = await handleSlack(await req({ type: "url_verification", challenge: "abc" }), env, create);
  assert.equal((await r.json()).challenge, "abc");
  r = await handleSlack(await req({ type: "url_verification", challenge: "abc" }), {}, create);
  assert.equal((await r.json()).challenge, "abc");
  r = await handleSlack(await req(msg("<https://www.tiktok.com/@a/video/1>"), { badSig: true }), env, create);
  assert.equal(r.status, 401);
  r = await handleSlack(await req(msg("<https://www.tiktok.com/@a/video/1>"), { ts: Math.floor(Date.now() / 1000) - 3600 }), env, create);
  assert.equal(r.status, 401);
  r = await handleSlack(await req(msg("<https://www.tiktok.com/@a/video/1>"), { retry: true }), env, create);
  assert.equal(created.length, 0);
  r = await handleSlack(await req(msg("<https://www.tiktok.com/@a/video/1>")), env, create);
  assert.equal(r.status, 200);
  assert.equal(created.length, 1);
  assert.equal(created[0].dedupe, true);
  assert.ok(await slackSignatureOk(SECRET, (await sign("x")).ts, "x", (await sign("x")).sig));
});

test("uploads the video into the original thread with the caption", async () => {
  const { replyWithVideo, replyText } = await import("../src/slack.js");
  const calls = [];
  const fake = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("files.getUploadURLExternal")) return new Response(JSON.stringify({ ok: true, upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F1" }));
    if (url.startsWith("https://files.slack.com/upload")) return new Response("OK - 3", { status: 200 });
    if (url.endsWith("files.completeUploadExternal")) return new Response(JSON.stringify({ ok: true, files: [{ id: "F1" }] }));
    if (url.endsWith("chat.postMessage")) return new Response(JSON.stringify({ ok: true }));
    return new Response(JSON.stringify({ ok: false, error: "unknown" }));
  };
  const env = { SLACK_BOT_TOKEN: "xoxb-test" };
  const where = { channel: "C123", ts: "1735420000.000100" };
  await replyWithVideo(env, where, new Uint8Array([1, 2, 3]), "tiktok-a-1.mp4", "Caption\n\n🎥: @dee.shoots", fake);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].init.headers.Authorization, "Bearer xoxb-test");
  assert.equal(String(calls[0].init.body), "filename=tiktok-a-1.mp4&length=3");
  const done = JSON.parse(calls[2].init.body);
  assert.deepEqual(done, { files: [{ id: "F1", title: "tiktok-a-1.mp4" }], channel_id: "C123", thread_ts: "1735420000.000100", initial_comment: "Caption\n\n🎥: @dee.shoots" });
  await replyText(env, where, "hi", fake);
  assert.equal(JSON.parse(calls[3].init.body).thread_ts, "1735420000.000100");
  const bad = async () => new Response(JSON.stringify({ ok: false, error: "missing_scope" }));
  await assert.rejects(replyText(env, where, "x", bad), /missing_scope/);
});

test("Slack jobs remember the thread to reply in", () => {
  const j = jobsFromEvent({ type: "event_callback", event: { type: "message", channel: "C9", ts: "111.222", text: "<https://www.tiktok.com/@a/video/1>" } }, { SLACK_CHANNEL_ID: "C9" });
  assert.deepEqual(j[0].slack, { channel: "C9", ts: "111.222" });
  const t = jobsFromEvent({ type: "event_callback", event: { type: "message", channel: "C9", ts: "333.444", thread_ts: "111.222", text: "<https://www.tiktok.com/@a/video/2>" } }, { SLACK_CHANNEL_ID: "C9" });
  assert.deepEqual(t[0].slack, { channel: "C9", ts: "111.222" });
});

test("paused when no channel is set", () => {
  assert.equal(jobsFromEvent(msg("<https://www.tiktok.com/@a/video/1>"), {}).length, 0);
});

test("does nothing for links or checks when switched off", async () => {
  const env = { SLACK_SIGNING_SECRET: SECRET, SLACK_CHANNEL_ID: "C123", SLACK_VIDEOS_CHANNEL_ID: "CVID" };
  const link = msg("<https://www.tiktok.com/@a/video/1>");
  const check = { type: "event_callback", event: { type: "reaction_added", user: "U1", reaction: "white_check_mark", item: { type: "message", channel: "CVID", ts: "1.1" } } };
  for (const [SLACK_BOT, count] of [[undefined, 2], ["off", 0]]) {
    const created = [];
    for (const p of [link, check]) assert.equal((await handleSlack(await req(p), { ...env, SLACK_BOT }, async (i) => created.push(i))).status, 200);
    assert.equal(created.length, count);
  }
});
