// Lets Claude "watch" the video: still frames from across it (Cloudflare Media Transformations,
// env.MEDIA) and, when TikTok has no transcript, the speech as text (Workers AI Whisper, env.AI).
// Every step is optional: on any failure the caption is written from whatever is left.

import { tryDownload, DESKTOP_UA } from "./tiktok.js";

const FRAME_WIDTH = 540;
const MAX_SPEECH_SECONDS = 180;
const TIME_LIMIT = 75_000;

// Whole seconds spread evenly over the video: 4 frames for short clips, up to 10 for long ones.
export function frameTimes(duration) {
  const d = Math.min(Math.max(Number(duration) || 8, 1), 600);
  const n = Math.min(10, Math.max(4, Math.round(d / 4)));
  return [...new Set(Array.from({ length: n }, (_, i) => Math.floor(((i + 0.5) / n) * d)))];
}

const base64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(s);
};

async function mediaBytes(result) {
  const res = await result.response();
  if (!res.ok) throw new Error("Media HTTP " + res.status);
  return new Uint8Array(await res.arrayBuffer());
}

async function getFrames(env, bytes, duration) {
  const times = frameTimes(duration);
  const frames = [];
  let firstError = null;
  const worker = async () => {
    for (let time = times.shift(); time !== undefined; time = times.shift()) {
      try {
        const jpg = await mediaBytes(env.MEDIA.input(new Response(bytes).body)
          .transform({ width: FRAME_WIDTH, fit: "scale-down" })
          .output({ mode: "frame", time: time + "s", format: "jpg" }));
        if (jpg[0] !== 0xff || jpg[1] !== 0xd8) throw new Error("not a jpg");
        frames.push({ time, data: base64(jpg) });
      } catch (e) {
        firstError = firstError || e;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (!frames.length && firstError) throw firstError;
  return frames.sort((a, b) => a.time - b.time);
}

async function getSpeech(env, bytes, duration) {
  const parts = [];
  const end = Math.min(Number(duration) || 60, MAX_SPEECH_SECONDS);
  for (let at = 0; at < end; at += 60) {
    // Cloudflare allows 1 to 60 seconds of audio per request.
    const length = Math.max(1, Math.min(60, Math.ceil(end - at)));
    const m4a = await mediaBytes(env.MEDIA.input(new Response(bytes).body).output({ mode: "audio", time: at + "s", duration: length + "s" }));
    const r = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: base64(m4a), vad_filter: true, condition_on_previous_text: false });
    if (r && r.text) parts.push(r.text.trim());
  }
  return parts.join(" ").slice(0, 3000);
}

async function smallCopy(post) {
  const headers = { "User-Agent": DESKTOP_UA, Referer: "https://www.tiktok.com/", Origin: "https://www.tiktok.com", Accept: "*/*", Range: "bytes=0-" };
  if (post.cookies) headers.Cookie = post.cookies;
  const urls = (post.watchUrls && post.watchUrls.length ? post.watchUrls : post.videoUrls || []).slice(0, 3);
  let error = "no video address";
  for (const u of urls) {
    const r = await tryDownload(u, headers);
    if (r.bytes) return r.bytes;
    error = r.error;
  }
  throw new Error("download: " + error);
}

// Returns { frames: [{ time, data }], speech, error }. Never throws.
export async function watchVideo(env, post, { needSpeech = true, timeLimit = TIME_LIMIT } = {}) {
  const out = { frames: [], speech: "", error: null };
  if (!env.MEDIA) return out;
  const note = (step) => (e) => { out.error = out.error || step + ": " + String((e && e.message) || e).slice(0, 200); };
  const work = async () => {
    const bytes = await smallCopy(post);
    await Promise.all([
      getFrames(env, bytes, post.duration).then((f) => { out.frames = f; }).catch(note("frames")),
      needSpeech && env.AI ? getSpeech(env, bytes, post.duration).then((s) => { out.speech = s; }).catch(note("speech")) : null,
    ]);
  };
  let timer;
  const limit = new Promise((_, no) => { timer = setTimeout(() => no(new Error("took too long")), timeLimit); });
  await Promise.race([work(), limit]).catch(note("watch"));
  clearTimeout(timer);
  if (out.error) console.log("watching the video failed", post.url, out.error);
  return { ...out }; // a copy, so late results can't change it
}
