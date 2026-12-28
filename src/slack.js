// Slack Events API: when someone posts a TikTok link in a channel the TikTok Saver bot
// is in (#newsroom), start a background job for it. The job sends the push notification.
import { manualInstagram } from "./instagram.js";

const enc = new TextEncoder();

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function slackSignatureOk(secret, timestamp, body, signature) {
  if (!secret || !timestamp || !signature) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 60 * 5) return false;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = "v0=" + hex(await crypto.subtle.sign("HMAC", key, enc.encode(`v0:${timestamp}:${body}`)));
  if (mac.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < mac.length; i++) diff |= mac.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

// All TikTok links in a Slack message. Slack wraps links as <url> or <url|label>.
export function tiktokLinks(text) {
  const out = [];
  for (const m of String(text || "").matchAll(/https?:\/\/[^\s"'<>|]*tiktok\.com\/[^\s"'<>|]*/gi)) {
    const u = m[0].replace(/[).,]+$/, "");
    if (!out.includes(u)) out.push(u);
  }
  return out.slice(0, 10);
}

// Turns one Slack event into job inputs (empty when it isn't a new message with a TikTok link).
export function jobsFromEvent(payload, env) {
  const ev = payload && payload.event;
  if (!ev || ev.type !== "message") return [];
  if (ev.bot_id || (ev.subtype && !["thread_broadcast", "file_share"].includes(ev.subtype))) return [];
  // Only the one channel set in SLACK_CHANNEL_ID. With none set, Slack saving is paused.
  if (!env.SLACK_CHANNEL_ID || ev.channel !== env.SLACK_CHANNEL_ID) return [];
  const links = tiktokLinks(ev.text);
  if (!links.length) return [];
  let rest = String(ev.text || "").replace(/<(https?:[^|>]+)(?:\|[^>]*)?>/g, "$1");
  for (const l of links) rest = rest.split(l).join(" ");
  const instagram = rest.includes("@") || /\b(ig|insta|instagram)\b/i.test(rest) ? manualInstagram(rest) || "" : "";
  const slack = { channel: ev.channel, ts: ev.thread_ts || ev.ts };
  return links.map((url) => ({ url, account: env.SLACK_ACCOUNT || "newyorkers", instagram, source: "slack", note: "", slack }));
}

// Returns a Response. Slack needs an answer within 3 seconds, so jobs are only queued here.
export async function handleSlack(request, env, createJob) {
  const body = await request.text();
  let payload = {};
  try { payload = JSON.parse(body); } catch { return new Response("bad request", { status: 400 }); }

  const signed = await slackSignatureOk(env.SLACK_SIGNING_SECRET, request.headers.get("x-slack-request-timestamp"), body, request.headers.get("x-slack-signature"));

  // Slack checks the URL once when the app is set up, possibly before the secret is in Cloudflare.
  if (payload.type === "url_verification") {
    if (env.SLACK_SIGNING_SECRET && !signed) return new Response("bad signature", { status: 401 });
    return new Response(JSON.stringify({ challenge: payload.challenge }), { headers: { "content-type": "application/json" } });
  }
  if (!env.SLACK_SIGNING_SECRET) return new Response("SLACK_SIGNING_SECRET isn't set", { status: 500 });
  if (!signed) return new Response("bad signature", { status: 401 });
  // Slack resends an event if we were slow; the first delivery already queued it.
  if (request.headers.get("x-slack-retry-num")) return new Response("ok");
  if (payload.type !== "event_callback") return new Response("ok");

  for (const input of jobsFromEvent(payload, env)) {
    await createJob({ ...input, dedupe: true });
  }
  return new Response("ok");
}

// ---- Replying in the thread with the saved video ----

async function slackApi(env, method, body, fetchImpl = fetch) {
  const isForm = body instanceof URLSearchParams;
  const res = await fetchImpl("https://slack.com/api/" + method, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + env.SLACK_BOT_TOKEN,
      "Content-Type": isForm ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8",
    },
    body: isForm ? body : JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({ ok: false, error: "HTTP " + res.status }));
  if (!j.ok) throw new Error("Slack " + method + ": " + (j.error || "failed"));
  return j;
}

export async function replyText(env, where, text, fetchImpl = fetch) {
  return slackApi(env, "chat.postMessage", { channel: where.channel, thread_ts: where.ts, text, unfurl_links: false }, fetchImpl);
}

// Upload the mp4 into the thread, with the caption as the message text.
export async function replyWithVideo(env, where, bytes, filename, caption, fetchImpl = fetch) {
  const start = await slackApi(env, "files.getUploadURLExternal", new URLSearchParams({ filename, length: String(bytes.length) }), fetchImpl);
  const up = await fetchImpl(start.upload_url, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: bytes });
  if (!up.ok) throw new Error("Slack upload: HTTP " + up.status);
  return slackApi(env, "files.completeUploadExternal", {
    files: [{ id: start.file_id, title: filename }],
    channel_id: where.channel,
    thread_ts: where.ts,
    initial_comment: caption,
  }, fetchImpl);
}
