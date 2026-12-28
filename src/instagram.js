// Find a creator's Instagram handle from their TikTok bio or their link-in-bio page (Linktree, Beacons, etc).

const RESERVED = new Set([
  "p", "reel", "reels", "tv", "explore", "accounts", "stories", "direct", "about", "legal",
  "developer", "web", "emails", "privacy", "help", "share", "s", "instagram",
]);

function clean(h) {
  h = String(h || "").replace(/^@/, "").replace(/[._]+$/, "").toLowerCase();
  if (!/^[a-z0-9._]{2,30}$/.test(h) || RESERVED.has(h)) return null;
  return h;
}

export function igFromText(text) {
  const t = String(text || "");
  // instagram.com/handle or instagr.am/handle
  let m = t.match(/(?:instagram\.com|instagr\.am)\/(?!p\/|reel\/|reels\/|explore\/|stories\/)([A-Za-z0-9._]{2,30})/i);
  if (m && clean(m[1])) return clean(m[1]);
  // "IG: handle", "ig - @handle", "insta @handle", "Instagram: handle", "📸 @handle"
  // A separator or @ is required, so "Insta is my main app" doesn't count.
  m = t.match(/(?:\big\b|\binsta(?:gram)?\b|📸|📷)(?:\s*(?:[:\-–—|/>→➡️👉]|➡)+\s*@?|\s*@)([A-Za-z0-9._]{2,30})/iu);
  if (m && clean(m[1])) return clean(m[1]);
  return null;
}

function normalizeLink(link) {
  link = String(link || "").trim();
  if (!link) return null;
  if (!/^https?:\/\//i.test(link)) link = "https://" + link;
  try {
    const u = new URL(link);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

// Pull an Instagram handle out of anything Dylan pastes: a bare "@name" or "name", an
// instagram.com link, or a whole text message ("hey it's @dee.shoots on insta, thanks!").
export function manualInstagram(value) {
  const v = String(value || "").replace(/<(https?:[^|>]+)(?:\|[^>]*)?>/g, "$1").trim();
  if (!v) return null;
  const fromText = igFromText(v);
  if (fromText) return fromText;
  // "@handle" anywhere, skipping emails (name@site.com) and TikTok profile links (tiktok.com/@name).
  for (const m of v.matchAll(/(^|[^A-Za-z0-9._/@])@([A-Za-z0-9._]{2,30})/g)) {
    const before = v.slice(Math.max(0, m.index - 12), m.index + m[1].length).toLowerCase();
    if (/tiktok\.com\/?$/.test(before)) continue;
    const h = clean(m[2]);
    if (h) return h;
  }
  // A single word on its own is taken as the handle.
  if (!/\s/.test(v) && !/^https?:/i.test(v)) return clean(v.replace(/^@/, "").split(/[/?]/)[0]);
  return null;
}

// Text around the TikTok link (when a whole message is pasted into the link box).
export function instagramNearLink(text, link) {
  const rest = String(text || "").replace(link, " ").replace(/https?:\/\/(?!(?:www\.)?instagram\.com)\S+/g, " ").trim();
  if (!rest) return null;
  return igFromText(rest) || (rest.includes("@") ? manualInstagram(rest) : null);
}

// Returns { handle, source } where source is "tiktok", "bio", "link" or null.
export async function findInstagram({ signature, bioLink, insId }, fetchImpl = fetch) {
  const linked = clean(insId);
  if (linked) return { handle: linked, source: "tiktok" };
  const fromBio = igFromText(signature);
  if (fromBio) return { handle: fromBio, source: "bio" };

  const links = [];
  const n = normalizeLink(bioLink);
  if (n) links.push(n);
  for (const m of String(signature || "").matchAll(/(?:https?:\/\/)?(?:linktr\.ee|beacons\.ai|stan\.store|campsite\.bio|lnk\.bio|linkin\.bio|bio\.link|hoo\.be|komi\.io)\/[A-Za-z0-9._\-/]+/gi)) {
    const l = normalizeLink(m[0]);
    if (l && !links.includes(l)) links.push(l);
  }

  for (const link of links.slice(0, 2)) {
    const direct = igFromText(link);
    if (direct) return { handle: direct, source: "link" };
    try {
      const res = await fetchImpl(link, {
        headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36" },
        redirect: "follow",
      });
      const html = (await res.text()).slice(0, 600000);
      const h = igFromText(html.replace(/\\\//g, "/"));
      if (h) return { handle: h, source: "link" };
    } catch {
      // ignore and try the next link
    }
  }
  return { handle: null, source: null };
}
