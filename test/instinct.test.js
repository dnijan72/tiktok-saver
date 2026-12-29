import { test } from "node:test";
import assert from "node:assert/strict";
import { info } from "../src/info.js";

test("skipping the caption makes no Claude, frame, or sound calls, and still gives the credit", async (t) => {
  const item = { id: "12345678", desc: "x", createTime: "1", author: { uniqueId: "maker", signature: "IG: @maker.ig" }, video: { duration: 5, playAddr: "https://v.test/a.mp4" } };
  const html = `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({ __DEFAULT_SCOPE__: { "webapp.video-detail": { itemInfo: { itemStruct: item } } } })}</script>`;
  const called = [];
  t.mock.method(globalThis, "fetch", async (u) => { called.push(String(u)); return new Response(html); });
  const never = () => { throw new Error("should not be used"); };
  const r = await info({ url: "https://www.tiktok.com/@maker/video/12345678", skipCaption: true }, { ANTHROPIC_API_KEY: "x", MEDIA: { input: never }, AI: { run: never } });
  assert.equal(r.full, "🎥: @maker.ig");
  assert.equal(r.captionError, null);
  assert.ok(!called.some((u) => /anthropic|comment|v\.test/.test(u)), called.join());
});
