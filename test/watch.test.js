import { test } from "node:test";
import assert from "node:assert/strict";
import { frameTimes, watchVideo } from "../src/watch.js";
import { watchUrlsFromItem } from "../src/tiktok.js";
import { writeCaption } from "../src/caption.js";

const mp4 = () => { const b = new Uint8Array(60000); b.set(new TextEncoder().encode("ftyp"), 4); return b; };
const JPG = new Uint8Array([0xff, 0xd8, 1]);
const post = { url: "u", watchUrls: ["https://v.test/a.mp4"], duration: 70 };
function fakeEnv(over = {}) {
  const asked = [];
  const output = (o) => { asked.push(o); return { response: async () => { if (over[o.mode]) return over[o.mode](o); return new Response(o.mode === "frame" ? JPG : new Uint8Array([1])); } }; };
  return { asked, MEDIA: { input: () => ({ output, transform: () => ({ output }) }) }, AI: { run: async () => ({ text: "hey now" }) } };
}
const video = (t) => t.mock.method(globalThis, "fetch", async () => new Response(mp4()));

test("frames are spread over the whole video", () => {
  assert.deepEqual(frameTimes(6), [0, 2, 3, 5]);
  assert.equal(frameTimes(243).length, 10);
  assert.ok(frameTimes(243).at(-1) < 243);
  assert.deepEqual(frameTimes(1), [0]);
  assert.ok(frameTimes(0).length >= 4);
});

test("picks the smallest H.264 copy", () => {
  const r = (CodecType, Bitrate, u) => ({ CodecType, Bitrate, PlayAddr: { UrlList: [u] } });
  assert.deepEqual(watchUrlsFromItem({ video: { bitrateInfo: [r("h264", 9, "https://a/9"), r("h265_hvc1", 1, "https://a/1"), r("h264", 5, "https://a/5")] } }), ["https://a/5", "https://a/9"]);
  assert.deepEqual(watchUrlsFromItem({}), []);
});

test("gets frames in order, and speech in 60-second pieces", async (t) => {
  video(t);
  const env = fakeEnv();
  const r = await watchVideo(env, post);
  assert.equal(r.error, null);
  assert.deepEqual(r.frames.map((f) => f.time), frameTimes(70));
  assert.equal(r.speech, "hey now hey now");
  assert.deepEqual(env.asked.filter((o) => o.mode === "audio").map((o) => o.time + " " + o.duration), ["0s 60s", "60s 10s"]);
  const quiet = fakeEnv();
  assert.equal((await watchVideo(quiet, post, { needSpeech: false })).speech, "");
  assert.ok(!quiet.asked.some((o) => o.mode === "audio"));
});

test("one step failing, a slow step, or no setup never blocks the caption", async (t) => {
  video(t);
  const noSound = await watchVideo(fakeEnv({ audio: () => { throw new Error("no audio track"); } }), post);
  assert.equal(noSound.frames.length, 10);
  assert.match(noSound.error, /speech: no audio track/);
  const noFrames = await watchVideo(fakeEnv({ frame: () => new Response("limit", { status: 429 }) }), post);
  assert.deepEqual([noFrames.frames.length, noFrames.speech], [0, "hey now hey now"]);
  const slow = await watchVideo(fakeEnv({ frame: () => new Promise(() => {}) }), post, { timeLimit: 30 });
  assert.match(slow.error, /took too long/);
  assert.deepEqual((await watchVideo({}, post)).frames, []);
});

test("frames go to Claude with their times; refused images fall back to text", async (t) => {
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (u, i) => {
    bodies.push(JSON.parse(i.body));
    return bodies.length === 1 ? new Response("bad image", { status: 400 }) : new Response(JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] }));
  });
  assert.equal(await writeCaption({ ANTHROPIC_API_KEY: "x" }, { frames: [{ time: 3, data: "AA==" }] }), "ok");
  assert.equal(bodies[0].messages[0].content[0].text, "Video frame at 3 seconds:");
  assert.equal(bodies[0].messages[0].content[1].source.data, "AA==");
  assert.equal(typeof bodies[1].messages[0].content, "string");
});
