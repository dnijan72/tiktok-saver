// What the caption writer can learn about a video beyond its TikTok caption: the text on
// screen, the tagged place, what's said in it, and the comments. Each part is optional;
// whatever TikTok doesn't return is left out.

const clean = (s, max) => String(s || "").replace(/\s+/g, " ").trim().slice(0, max);

// These come with the video page, so no extra request is needed.
export function pageContext(item) {
  const v = item.video || {};
  const poi = item.poi || {};
  const caps = (v.claInfo && v.claInfo.captionInfos) || [];
  const original = caps.find((c) => c && c.isOriginalCaption) || caps[0];
  const sub = (v.subtitleInfos || []).find((s) => s && s.Source === "ASR") || (v.subtitleInfos || [])[0];
  return {
    onScreen: (item.stickersOnItem || []).flatMap((s) => (s && s.stickerText) || []).map((t) => clean(t, 400)).filter(Boolean),
    place: clean([poi.name, poi.address].filter(Boolean).join(", "), 200),
    speechUrl: (original && original.url) || (sub && sub.Url) || "",
  };
}

export function speechFromVtt(vtt) {
  if (!/^\uFEFF?WEBVTT/.test(vtt || "")) return "";
  const lines = [];
  for (const block of vtt.split(/\r?\n\r?\n/)) {
    const rows = block.split(/\r?\n/);
    const at = rows.findIndex((r) => r.includes("-->"));
    if (at < 0) continue;
    const text = rows.slice(at + 1).join(" ").replace(/<[^>]*>/g, "").trim();
    if (text && text !== lines[lines.length - 1]) lines.push(text);
  }
  return clean(lines.join(" "), 3000);
}

// The creator's own comments and replies first (they know the story), then the most liked.
export function pickComments(list, handle, max = 20) {
  const all = [];
  for (const c of list || []) {
    if (!c) continue;
    for (const x of [c, ...(c.reply_comment || [])]) {
      const text = clean(x && x.text, 240);
      if (!/[\p{L}\p{N}]/u.test(text)) continue; // emoji only
      const creator = !!handle && !!x.user && x.user.unique_id === handle;
      all.push({ text, likes: Number(x.digg_count) || 0, creator, replyTo: x === c ? "" : clean(c.text, 120) });
    }
  }
  return all.sort((a, b) => b.creator - a.creator || b.likes - a.likes).slice(0, max);
}

async function get(url, post, fetchImpl) {
  const headers = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", Referer: "https://www.tiktok.com/" };
  if (post.cookies) headers.Cookie = post.cookies;
  const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res;
}

export async function readContext(post, fetchImpl = fetch) {
  const speech = async () => {
    if (!/^https:\/\//.test(post.speechUrl || "")) return "";
    return speechFromVtt(await (await get(post.speechUrl, post, fetchImpl)).text());
  };
  const comments = async () => {
    if (!post.id) return [];
    const url = "https://www.tiktok.com/api/comment/list/?aid=1988&count=30&cursor=0&aweme_id=" + encodeURIComponent(post.id);
    return pickComments((await (await get(url, post, fetchImpl)).json()).comments, post.handle);
  };
  const [s, c] = await Promise.all([speech().catch(() => ""), comments().catch(() => [])]);
  return { onScreen: post.onScreen || [], place: post.place || "", speech: s, comments: c };
}
