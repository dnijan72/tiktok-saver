// Google Drive: every finished save goes into "TikTok Saver/<@account>" in Dylan's Drive, so the
// Preview app can pick it up (+ → Google Drive). Uses the drive.file scope: TikTok Saver can only
// see files and folders it created itself. The refresh token lives in the Jobs Durable Object.

const SCOPE = "https://www.googleapis.com/auth/drive.file";
const ROOT_FOLDER = "TikTok Saver";
const ACCOUNTS = { newyorkers: "@newyorkers", newyorklocals: "@newyorklocals", nysports: "@nysports", apartmentsnyc: "@apartmentsnyc" };

export function redirectUri(origin) {
  return origin.replace(/\/$/, "") + "/google/callback";
}

export function authUrl(env, origin, state) {
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(origin),
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return "https://accounts.google.com/o/oauth2/v2/auth?" + q;
}

async function tokenCall(params, fetchImpl) {
  const res = await fetchImpl("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error("Google sign-in: " + (j.error_description || j.error || "HTTP " + res.status));
  return j;
}

// Code from the consent screen → { refresh_token, access_token, expires_in }.
export function exchangeCode(env, origin, code, fetchImpl = fetch) {
  return tokenCall({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: redirectUri(origin), grant_type: "authorization_code" }, fetchImpl);
}

export function refreshAccess(env, refreshToken, fetchImpl = fetch) {
  return tokenCall({ refresh_token: refreshToken, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, grant_type: "refresh_token" }, fetchImpl);
}

export function accountFolderName(account) {
  return ACCOUNTS[account] || ACCOUNTS.newyorkers;
}

// "2026-12-30 @dee.shoots 7312345678901234567" (no characters Drive or Preview would choke on).
export function fileBase(result, postId, date = new Date()) {
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(date); // YYYY-MM-DD, New York
  const who = result && result.instagram ? "@" + result.instagram : result && result.tiktok ? "tt-" + result.tiktok : "tiktok";
  return `${day} ${who} ${postId || ""}`.replace(/[\\/:*?"<>|]+/g, "-").trim();
}

async function driveJson(token, url, init = {}, fetchImpl = fetch) {
  const res = await fetchImpl(url, { ...init, headers: { Authorization: "Bearer " + token, ...(init.headers || {}) } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("Google Drive: " + ((j.error && j.error.message) || "HTTP " + res.status));
  return j;
}

export async function findOrCreateFolder(token, name, parentId, fetchImpl = fetch) {
  const q = [`name = '${name.replace(/'/g, "\\'")}'`, "mimeType = 'application/vnd.google-apps.folder'", "trashed = false", parentId ? `'${parentId}' in parents` : "'root' in parents"].join(" and ");
  const found = await driveJson(token, "https://www.googleapis.com/drive/v3/files?fields=files(id,name)&q=" + encodeURIComponent(q), {}, fetchImpl);
  if (found.files && found.files[0]) return found.files[0].id;
  const made = await driveJson(token, "https://www.googleapis.com/drive/v3/files?fields=id", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", ...(parentId ? { parents: [parentId] } : {}) }),
  }, fetchImpl);
  return made.id;
}

// Resumable upload: works for any size up to the Worker's memory, one PUT after the session starts.
export async function uploadFile(token, { name, mimeType, bytes, parentId, description }, fetchImpl = fetch) {
  const start = await fetchImpl("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,webViewLink", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": mimeType,
      "X-Upload-Content-Length": String(bytes.length),
    },
    body: JSON.stringify({ name, mimeType, parents: [parentId], ...(description ? { description } : {}) }),
  });
  const session = start.headers.get("location");
  if (!start.ok || !session) throw new Error("Google Drive upload didn't start (HTTP " + start.status + ")");
  const put = await fetchImpl(session, { method: "PUT", headers: { "Content-Type": mimeType }, body: bytes });
  const j = await put.json().catch(() => ({}));
  if (!put.ok) throw new Error("Google Drive upload failed: " + ((j.error && j.error.message) || "HTTP " + put.status));
  return j;
}
