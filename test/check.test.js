import { test } from "node:test";
import assert from "node:assert/strict";
import { checkFromEvent, readChecked, instagramFromSlack, jobsFromEvent } from "../src/slack.js";
import { postedLine, coverImage } from "../src/caption.js";

const env = { SLACK_CHANNEL_ID: "CNEWS", SLACK_VIDEOS_CHANNEL_ID: "CVID", SLACK_BOT_TOKEN: "x" };
const ev = (o = {}, item = {}) => ({ authorizations: [{ user_id: "UBOT" }], event: { type: "reaction_added", user: "UNOIMY", reaction: "white_check_mark", item: { type: "message", channel: "CVID", ts: "2.2", ...item }, ...o } });
const LINK = "<https://www.tiktok.com/@a/video/12345678>";

test("only a ✅ from a person in #newsroom-videos counts", () => {
  assert.deepEqual(checkFromEvent(ev(), env), { channel: "CVID", ts: "2.2" });
  assert.equal(checkFromEvent(ev({ reaction: "+1" }), env), null);
  assert.equal(checkFromEvent(ev({ user: "UBOT" }), env), null);
  assert.equal(checkFromEvent(ev({}, { channel: "CNEWS" }), env), null);
  assert.equal(checkFromEvent(ev(), {}), null);
});

test("a link posted in #newsroom-videos waits; #newsroom still answers right away", () => {
  const m = (channel) => ({ event: { type: "message", channel, user: "U1", ts: "1.1", text: LINK } });
  assert.equal(jobsFromEvent(m("CVID"), env).length, 0);
  assert.equal(jobsFromEvent(m("CNEWS"), env).length, 1);
});

test("Slack mentions and emails aren't Instagram handles", () => {
  assert.equal(instagramFromSlack("<@U05Q3DSS31U> approved!"), "");
  assert.equal(instagramFromSlack("mail <mailto:a@b.com|a@b.com>"), "");
  assert.equal(instagramFromSlack(LINK), "");
  assert.equal(instagramFromSlack("<@U05Q3DSS31U> said yes, IG is @dee.shoots"), "dee.shoots");
  assert.equal(instagramFromSlack("<https://www.instagram.com/dee.shoots/>"), "dee.shoots");
  assert.equal(instagramFromSlack(LINK + "\nHi yes, but can you tag my Instagram account @katechiarello"), "katechiarello");
});

test("a ✅ on a reply finds the link on top and the newest handle a person gave", async () => {
  const thread = [
    { ts: "1.1", thread_ts: "1.1", bot_id: "BINSTINCT", text: LINK },
    { ts: "1.5", thread_ts: "1.1", text: "ig @old.one" },
    { ts: "2.0", thread_ts: "1.1", bot_id: "B1", text: "🎥: @from.bot" },
    { ts: "2.2", thread_ts: "1.1", text: "she said yes, tag @new.one" },
  ];
  const fake = async (url, init) => {
    const ts = init.body.get("ts");
    return new Response(JSON.stringify({ ok: true, messages: ts === "1.1" ? thread : thread.filter((m) => m.ts === ts) }));
  };
  assert.deepEqual(await readChecked(env, { channel: "CVID", ts: "2.2" }, fake), { ts: "1.1", links: [LINK.slice(1, -1)], instagram: "new.one", fromInstinct: false });
});

test("Instinct's posts are told apart from Benji's by app, not by user", async () => {
  const read = (root) => readChecked(env, { channel: "CVID", ts: "1.1" }, async () => new Response(JSON.stringify({ ok: true, messages: [{ ts: "1.1", user: "UBENJI", text: LINK, ...root }] })));
  assert.equal((await read({ bot_id: "B0D0NR5CAQ6", app_id: "A0AB2JKV29L" })).fromInstinct, true);
  assert.equal((await read({})).fromInstinct, false);
  assert.equal((await read({ bot_id: "B1", app_id: "AOTHER" })).fromInstinct, false);
});

test("tells Claude whether the video is from today, New York time", () => {
  const now = Date.parse("2026-12-29T03:00:00Z"); // Dec 28, 10 PM in New York
  assert.equal(postedLine(Date.parse("2026-12-28T22:28:42Z"), now), "\nPosted: today");
  assert.match(postedLine(Date.parse("2026-12-27T15:00:00Z"), now), /December 27, 2026 \(today is December 28, 2026\)/);
  assert.equal(postedLine(0, now), "");
});

test("a bad cover never blocks the caption", async () => {
  assert.equal(await coverImage("", fetch), null);
  assert.equal(await coverImage("https://x.test/a", async () => { throw new Error("down"); }), null);
  assert.equal(await coverImage("https://x.test/a", async () => new Response("<html>")), null);
  const jpg = await coverImage("https://x.test/a", async () => new Response(new Uint8Array([0xff, 0xd8, 1, 2])));
  assert.equal(jpg.source.media_type, "image/jpeg");
});
