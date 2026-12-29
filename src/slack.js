// Slack Events API: when someone posts a TikTok link in a channel the TikTok Saver bot
// is in (#newsroom), start a background job for it. The job sends the push notification.
// In #newsroom-videos (SLACK_VIDEOS_CHANNEL_ID) links are left alone until someone adds a ✅.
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

// The Instagram handle in a Slack message, if there is one. Slack's own <@U123> mentions,
// <#C123> channels and links other than instagram.com don't count.
export function instagramFromSlack(text) {
  const t = String(text || "")
    .replace(/<[@#!][^>]*>/g, " ")
    .replace(/<mailto:[^>]*>/g, " ")
    .replace(/<(https?:[^|>]+)(?:\|[^>]*)?>/g, "$1")
    .replace(/https?:\/\/(?!(?:www\.)?instagram\.com)\S+/gi, " ");
  return t.includes("@") || /\b(ig|insta|instagram)\b|instagram\.com/i.test(t) ? manualInstagram(t) || "" : "";
}

// A ✅ in #newsroom-videos means the creator said yes, so anyone's counts except the bot's own.
// Returns the message it was put on, or null.
export function checkFromEvent(payload, env) {
  const ev = payload && payload.event;
  if (!ev || ev.type !== "reaction_added" || ev.reaction !== "white_check_mark") return null;
  const item = ev.item || {};
  if (!env.SLACK_VIDEOS_CHANNEL_ID || item.type !== "message" || item.channel !== env.SLACK_VIDEOS_CHANNEL_ID || !item.ts) return null;
  if ((payload.authorizations || []).some((a) => a && a.user_id && a.user_id === ev.user)) return null;
  return { channel: item.channel, ts: item.ts };
}

// Reads the checked message and its thread. The ✅ can sit on the link itself or on a reply under it.
// Returns { ts, links, instagram }: ts is the top message, instagram the newest handle a person gave.
export async function readChecked(env, where, fetchImpl = fetch) {
  const replies = async (ts) => {
    const messages = [];
    let cursor = "";
    for (let page = 0; page < 5; page++) {
      const j = await slackApi(env, "conversations.replies", new URLSearchParams({ channel: where.channel, ts, limit: "100", ...(cursor && { cursor }) }), fetchImpl);
      messages.push(...(j.messages || []));
      cursor = (j.response_metadata && j.response_metadata.next_cursor) || "";
      if (!cursor) break;
    }
    return messages;
  };
  let messages = await replies(where.ts);
  const ts = (messages[0] && messages[0].thread_ts) || where.ts;
  if (ts !== where.ts) messages = await replies(ts);
  const root = messages.find((m) => m.ts === ts) || messages[0] || {};
  const links = tiktokLinks(root.text);
  // Handles only count when it's clear which video they belong to.
  let instagram = "";
  if (links.length === 1) {
    const people = messages.filter((m) => m !== root && !m.bot_id).reverse();
    for (const m of [...people, root]) if ((instagram = instagramFromSlack(m.text))) break;
  }
  return { ts, links, instagram };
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
  const instagram = instagramFromSlack(ev.text);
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

  const check = checkFromEvent(payload, env);
  if (check) await createJob({ source: "slack", account: env.SLACK_ACCOUNT || "newyorkers", note: "", check, slack: check });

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

// The Slack message that carries an uploaded file. Slack shares uploads a moment after the
// upload call returns, so this looks a few times. Returns its ts, or "" if it never shows up.
async function messageWithFile(env, where, fileId, fetchImpl, wait) {
  for (let i = 0; i < 6; i++) {
    if (i) await wait(2000);
    let cursor = "";
    for (let page = 0; page < 5; page++) {
      const j = await slackApi(env, "conversations.replies", new URLSearchParams({ channel: where.channel, ts: where.ts, limit: "100", ...(cursor && { cursor }) }), fetchImpl);
      const m = (j.messages || []).find((x) => (x.files || []).some((f) => f.id === fileId));
      if (m) return m.ts;
      cursor = (j.response_metadata && j.response_metadata.next_cursor) || "";
      if (!cursor) break;
    }
  }
  return "";
}

// #newsroom-videos only: tag Instinct (SLACK_PREVIEW_TAG) under the finished video and ask it to
// add the post to Preview. Call it only after the video was posted. Returns what happened.
export async function askForPreview(env, where, { fileId, caption, account }, fetchImpl = fetch, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const tag = String(env.SLACK_PREVIEW_TAG || "").trim();
  if (!tag || !env.SLACK_VIDEOS_CHANNEL_ID || where.channel !== env.SLACK_VIDEOS_CHANNEL_ID) return "off";
  if (!fileId || !caption) return "not asked: no caption";
  const ts = await messageWithFile(env, where, fileId, fetchImpl, wait);
  if (!ts) return "not asked: the video never showed up in the thread";
  const { permalink } = await slackApi(env, "chat.getPermalink", new URLSearchParams({ channel: where.channel, message_ts: ts }), fetchImpl);
  await replyText(env, where, `<@${tag}> Please add this video to Preview as a draft for @${account || "newyorkers"}: ${permalink}\nUse the mp4 in that message, and its full text as the caption, including the 🎥 credit line. Don't schedule or publish it.`, fetchImpl);
  return "asked";
}
