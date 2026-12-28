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
  const jobs = jobsFromEvent(msg("<https://www.tiktok.com/@a/video/1> creator is @dee.shoots on IG"), {});
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].url, "https://www.tiktok.com/@a/video/1");
  assert.equal(jobs[0].instagram, "dee.shoots");
  assert.equal(jobs[0].source, "slack");
  assert.equal(jobsFromEvent(msg("<https://www.tiktok.com/@a/video/1>"), {})[0].instagram, "");
  assert.equal(jobsFromEvent(msg("https://www.tiktok.com/@a/video/1", { bot_id: "B1" }), {}).length, 0);
  assert.equal(jobsFromEvent(msg("https://www.tiktok.com/@a/video/1", { subtype: "message_changed" }), {}).length, 0);
  assert.equal(jobsFromEvent(msg("https://www.tiktok.com/@a/video/1"), { SLACK_CHANNEL_ID: "COTHER" }).length, 0);
});

test("checks Slack's signature and queues jobs", async () => {
  const created = [];
  const env = { SLACK_SIGNING_SECRET: SECRET };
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
