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
  if (env.SLACK_CHANNEL_ID && ev.channel !== env.SLACK_CHANNEL_ID) return [];
  const links = tiktokLinks(ev.text);
  if (!links.length) return [];
  let rest = String(ev.text || "").replace(/<(https?:[^|>]+)(?:\|[^>]*)?>/g, "$1");
  for (const l of links) rest = rest.split(l).join(" ");
  const instagram = rest.includes("@") || /\b(ig|insta|instagram)\b/i.test(rest) ? manualInstagram(rest) || "" : "";
  return links.map((url) => ({ url, account: env.SLACK_ACCOUNT || "newyorkers", instagram, source: "slack", note: "" }));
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
