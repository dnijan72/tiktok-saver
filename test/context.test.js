import { test } from "node:test";
import assert from "node:assert/strict";
import { pageContext, speechFromVtt, pickComments, readContext } from "../src/context.js";
import { buildPrompt, writeCaption } from "../src/caption.js";

const VTT = "WEBVTT\n\n00:00:00.100 --> 00:00:01.000\nBro is on the\n\n00:00:01.000 --> 00:00:02.000\n<c>4 train</c>\n";
const COMMENTS = [
  { text: "😂😂", digg_count: 9000, user: { unique_id: "x" } },
  { text: "this is Jersey", digg_count: 5, user: { unique_id: "y" }, reply_comment: [{ text: "no it's 125th", digg_count: 1, user: { unique_id: "maker" } }] },
  { text: "the whole sidewalk stopped", digg_count: 300, user: { unique_id: "z" } },
];

test("reads on-screen text, place and transcript address from the page", () => {
  const c = pageContext({ stickersOnItem: [{ stickerText: ["The LIRR\ntoday "] }], poi: { name: "Woodside", address: "New York" }, video: { claInfo: { captionInfos: [{ url: "https://a.test/es" }, { url: "https://a.test/en", isOriginalCaption: true }] } } });
  assert.deepEqual(c, { onScreen: ["The LIRR today"], place: "Woodside, New York", speechUrl: "https://a.test/en" });
  assert.deepEqual(pageContext({}), { onScreen: [], place: "", speechUrl: "" });
});

test("turns TikTok's subtitles into plain speech", () => {
  assert.equal(speechFromVtt(VTT), "Bro is on the 4 train");
  assert.equal(speechFromVtt("<html>blocked</html>"), "");
});

test("comments: the creator first, then most liked, no emoji-only ones", () => {
  assert.deepEqual(pickComments(COMMENTS, "maker").map((c) => c.text), ["no it's 125th", "the whole sidewalk stopped", "this is Jersey"]);
});

test("missing comments or transcript never block the caption", async () => {
  const post = { id: "1", handle: "maker", speechUrl: "https://a.test/v", onScreen: ["hi"], place: "" };
  assert.deepEqual(await readContext(post, async () => new Response("no", { status: 403 })), { onScreen: ["hi"], place: "", speech: "", comments: [] });
  const ok = await readContext(post, async (u) => new Response(u.includes("comment") ? JSON.stringify({ comments: COMMENTS }) : VTT));
  assert.equal(ok.speech, "Bro is on the 4 train");
  assert.equal(ok.comments.length, 3);
});

test("the prompt carries the context, and Reel examples only for @newyorkers", () => {
  const video = { desc: "#nyc", handle: "maker", context: { onScreen: ["The LIRR today"], speech: "wow", comments: pickComments(COMMENTS, "maker") } };
  const a = buildPrompt({ account: "newyorkers", ...video });
  for (const s of ["The LIRR today", "wow", '[the creator] "no it\'s 125th"', "[300 likes]"]) assert.ok(a.prompt.includes(s), s);
  assert.ok(a.system.includes("Quick U-turn"));
  assert.ok(!buildPrompt({ account: "nysports", ...video }).system.includes("Quick U-turn"));
});

test("hashtags are stripped but numbers like #1 stay; a cut-off caption is an error", async (t) => {
  const reply = (o) => t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(o)));
  reply({ stop_reason: "end_turn", content: [{ type: "text", text: "The #1 slice in Queens #nyc #pizza" }] });
  assert.equal(await writeCaption({ ANTHROPIC_API_KEY: "x" }, { account: "newyorkers" }), "The #1 slice in Queens");
  t.mock.restoreAll();
  reply({ stop_reason: "max_tokens", content: [{ type: "text", text: "The" }] });
  await assert.rejects(writeCaption({ ANTHROPIC_API_KEY: "x" }, { account: "newyorkers" }), /didn't finish/);
});
