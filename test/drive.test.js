import { test } from "node:test";
import assert from "node:assert/strict";
import { authUrl, exchangeCode, refreshAccess, findOrCreateFolder, uploadFile, accountFolderName, fileBase } from "../src/drive.js";
import worker from "../src/index.js";

const env = { GOOGLE_CLIENT_ID: "cid.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret" };

test("consent link asks only for drive.file, offline, with state", () => {
  const u = new URL(authUrl(env, "https://tiktok-saver.dnijankin.workers.dev", "st-1"));
  assert.equal(u.origin + u.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(u.searchParams.get("scope"), "https://www.googleapis.com/auth/drive.file");
  assert.equal(u.searchParams.get("access_type"), "offline");
  assert.equal(u.searchParams.get("prompt"), "consent");
  assert.equal(u.searchParams.get("redirect_uri"), "https://tiktok-saver.dnijankin.workers.dev/google/callback");
  assert.equal(u.searchParams.get("state"), "st-1");
});

test("token exchange and refresh", async () => {
  const seen = [];
  const fake = async (url, init) => {
    seen.push(String(init.body));
    if (String(init.body).includes("bad")) return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }), { status: 400 });
    return new Response(JSON.stringify({ access_token: "ya29.x", refresh_token: "1//r", expires_in: 3599 }));
  };
  const t = await exchangeCode(env, "https://x.dev", "code-1", fake);
  assert.equal(t.refresh_token, "1//r");
  assert.match(seen[0], /grant_type=authorization_code/);
  assert.match(seen[0], /redirect_uri=https%3A%2F%2Fx.dev%2Fgoogle%2Fcallback/);
  assert.equal((await refreshAccess(env, "1//r", fake)).access_token, "ya29.x");
  await assert.rejects(refreshAccess(env, "bad", fake), /expired or revoked/);
});

test("folder names and file names", () => {
  assert.equal(accountFolderName("nysports"), "@nysports");
  assert.equal(accountFolderName(undefined), "@newyorkers");
  const d = new Date("2026-12-31T03:00:00Z"); // still Dec 30 in New York
  assert.equal(fileBase({ instagram: "dee.shoots" }, "7312345678901234567", d), "2026-12-30 @dee.shoots 7312345678901234567");
  assert.equal(fileBase({ tiktok: "subwaycam" }, "1", d), "2026-12-30 tt-subwaycam 1");
});

test("finds an existing folder, or makes one inside the parent", async () => {
  const calls = [];
  let exists = true;
  const fake = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", body: init.body });
    if ((init.method || "GET") === "GET") return new Response(JSON.stringify({ files: exists ? [{ id: "F_OLD", name: "@newyorkers" }] : [] }));
    return new Response(JSON.stringify({ id: "F_NEW" }));
  };
  assert.equal(await findOrCreateFolder("tok", "@newyorkers", "ROOT", fake), "F_OLD");
  assert.match(decodeURIComponent(calls[0].url), /'ROOT' in parents/);
  exists = false;
  assert.equal(await findOrCreateFolder("tok", "TikTok Saver", null, fake), "F_NEW");
  assert.match(decodeURIComponent(calls[1].url), /'root' in parents/);
  assert.deepEqual(JSON.parse(calls[2].body), { name: "TikTok Saver", mimeType: "application/vnd.google-apps.folder" });
});

test("resumable upload: start a session, then PUT the bytes", async () => {
  const calls = [];
  const fake = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("uploadType=resumable")) return new Response("", { status: 200, headers: { location: "https://www.googleapis.com/upload/drive/v3/files?upload_id=abc" } });
    return new Response(JSON.stringify({ id: "VID", webViewLink: "https://drive.google.com/file/d/VID/view" }));
  };
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const r = await uploadFile("tok", { name: "a.mp4", mimeType: "video/mp4", bytes, parentId: "F1", description: "Caption" }, fake);
  assert.equal(r.id, "VID");
  assert.equal(calls[0].init.headers["X-Upload-Content-Length"], "4");
  assert.deepEqual(JSON.parse(calls[0].init.body), { name: "a.mp4", mimeType: "video/mp4", parents: ["F1"], description: "Caption" });
  assert.equal(calls[1].init.method, "PUT");
  assert.equal(calls[1].init.body, bytes);
  const noSession = async () => new Response("", { status: 403 });
  await assert.rejects(uploadFile("tok", { name: "a.mp4", mimeType: "video/mp4", bytes, parentId: "F1" }, noSession), /didn't start/);
});

test("Drive routes need the access code; callback shows Google's error", async () => {
  const r = await worker.fetch(new Request("https://x.dev/api/google/start", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "nope" }) }), { ACCESS_TOKEN: "code" });
  assert.equal(r.status, 401);
  const cb = await worker.fetch(new Request("https://x.dev/google/callback?error=access_denied"), {});
  assert.match(await cb.text(), /Not connected[\s\S]*access_denied/);
});
