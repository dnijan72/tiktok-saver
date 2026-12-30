import { DurableObject } from "cloudflare:workers";
import { info } from "./info.js";
import { makeVapidKeys, sendPush } from "./push.js";
import { getPost, fetchVideo } from "./tiktok.js";
import { replyWithVideo, replyText, readChecked } from "./slack.js";
import { authUrl, exchangeCode, refreshAccess, findOrCreateFolder, uploadFile, accountFolderName, fileBase } from "./drive.js";

const KEEP_JOBS = 40;

// One instance ("main") holds the push subscriptions, the VAPID keys and recent jobs.
// Jobs run from the alarm so they finish even if the phone closes the app.
export class Jobs extends DurableObject {
  async vapid() {
    let v = await this.ctx.storage.get("vapid");
    if (!v) {
      v = await makeVapidKeys();
      await this.ctx.storage.put("vapid", v);
    }
    return v;
  }

  async publicKey() {
    return (await this.vapid()).publicKey;
  }

  async subscribe(sub) {
    if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) throw new Error("Bad subscription");
    const subs = (await this.ctx.storage.get("subs")) || {};
    subs[sub.endpoint] = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, at: Date.now() };
    await this.ctx.storage.put("subs", subs);
    return Object.keys(subs).length;
  }

  async create(input) {
    if (input.dedupe) {
      // Slack can deliver the same post twice; skip a link that already came in today.
      const order = ((await this.ctx.storage.get("order")) || []).slice(0, 20);
      const recent = await this.ctx.storage.get(order.map((id) => "job:" + id));
      for (const j of recent.values()) {
        if (j && j.input && !j.input.checkKey && j.input.url === input.url && Date.now() - j.createdAt < 24 * 3600 * 1000) return this.view(j);
      }
      delete input.dedupe;
    }
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const job = { id, status: "working", input, createdAt: Date.now() };
    await this.ctx.storage.put("job:" + id, job);
    const order = (await this.ctx.storage.get("order")) || [];
    order.unshift(id);
    const drop = order.splice(KEEP_JOBS);
    await this.ctx.storage.put("order", order);
    if (drop.length) await this.ctx.storage.delete(drop.map((d) => "job:" + d));
    await this.ctx.storage.setAlarm(Date.now());
    return this.view(job);
  }

  view(job) {
    if (!job) return null;
    const { input, ...rest } = job;
    return { ...rest, url: input && input.url, account: input && input.account, source: (input && input.source) || "app" };
  }

  async get(id) {
    return this.view(await this.ctx.storage.get("job:" + id));
  }

  async recent(n = 10) {
    const order = ((await this.ctx.storage.get("order")) || []).slice(0, n);
    const jobs = await this.ctx.storage.get(order.map((id) => "job:" + id));
    return order.map((id) => this.view(jobs.get("job:" + id))).filter(Boolean);
  }

  async alarm() {
    const order = (await this.ctx.storage.get("order")) || [];
    for (const id of order.slice().reverse()) {
      const job = await this.ctx.storage.get("job:" + id);
      if (!job || job.status !== "working") continue;
      if (Date.now() - job.createdAt > 10 * 60 * 1000) {
        job.status = "error";
        job.error = "Timed out. Try again.";
      } else {
        try {
          if (job.input.check && !(await this.openCheck(job))) {
            job.status = "skipped"; // this video was already sent back
            job.finishedAt = Date.now();
            await this.ctx.storage.put("job:" + id, job);
            continue;
          }
          job.result = await info(job.input, this.env);
          job.status = "done";
        } catch (e) {
          job.status = "error";
          job.error = String((e && e.message) || e);
        }
      }
      job.finishedAt = Date.now();
      await this.ctx.storage.put("job:" + id, job);
      // #newsroom saves are announced by the bot's reply in Slack, so no phone notification for those.
      const fromSlack = job.input && job.input.source === "slack";
      if (!fromSlack || this.env.SLACK_PUSH === "on") await this.notify(job);
      // Then into Google Drive for the Preview app (only when Drive is connected).
      if (job.status === "done" && (await this.ctx.storage.get("google"))) {
        job.drive = { status: "saving" };
        await this.ctx.storage.put("job:" + id, job);
        job.drive = await this.saveToDrive(job);
        await this.ctx.storage.put("job:" + id, job);
      }
      if (job.input && job.input.slack && this.env.SLACK_BOT !== "off" && this.env.SLACK_BOT_TOKEN && [this.env.SLACK_CHANNEL_ID, this.env.SLACK_VIDEOS_CHANNEL_ID].filter(Boolean).includes(job.input.slack.channel)) {
        job.slackReply = await this.replyInSlack(job);
        await this.ctx.storage.put("job:" + id, job);
        // Anything short of a posted video can be tried again by re-adding the ✅.
        if (job.input.checkKey && job.slackReply !== "video posted") await this.forgetCheck(job.input.checkKey);
      }
    }
  }

  // ---- Google Drive (for the Preview app) ----

  async googleStart(origin) {
    if (!this.env.GOOGLE_CLIENT_ID || !this.env.GOOGLE_CLIENT_SECRET) throw new Error("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET aren't set in Cloudflare yet.");
    const state = crypto.randomUUID();
    await this.ctx.storage.put("googleState", { state, at: Date.now() });
    return authUrl(this.env, origin, state);
  }

  async googleFinish(code, state, origin) {
    const saved = await this.ctx.storage.get("googleState");
    if (!saved || saved.state !== state || Date.now() - saved.at > 15 * 60 * 1000) throw new Error("That sign-in link expired. Go back to TikTok Saver and tap Connect Google Drive again.");
    await this.ctx.storage.delete("googleState");
    const t = await exchangeCode(this.env, origin, code);
    if (!t.refresh_token) throw new Error("Google didn't give a lasting sign-in. Remove TikTok Saver at myaccount.google.com/permissions, then connect again.");
    await this.ctx.storage.put("google", { refresh: t.refresh_token, connectedAt: Date.now() });
    await this.ctx.storage.put("googleAccess", { token: t.access_token, until: Date.now() + (t.expires_in - 120) * 1000 });
    await this.ctx.storage.delete("driveFolders");
    return true;
  }

  async googleStatus() {
    const g = await this.ctx.storage.get("google");
    const last = await this.ctx.storage.get("driveLastError");
    return { connected: !!g, connectedAt: g ? g.connectedAt : null, setUp: !!(this.env.GOOGLE_CLIENT_ID && this.env.GOOGLE_CLIENT_SECRET), lastError: last || null };
  }

  async googleDisconnect() {
    await this.ctx.storage.delete(["google", "googleAccess", "driveFolders", "driveLastError"]);
    return true;
  }

  async driveToken() {
    const cached = await this.ctx.storage.get("googleAccess");
    if (cached && cached.until > Date.now()) return cached.token;
    const g = await this.ctx.storage.get("google");
    if (!g) throw new Error("Google Drive isn't connected.");
    try {
      const t = await refreshAccess(this.env, g.refresh);
      await this.ctx.storage.put("googleAccess", { token: t.access_token, until: Date.now() + (t.expires_in - 120) * 1000 });
      return t.access_token;
    } catch (e) {
      if (/invalid_grant/i.test(String(e.message))) {
        await this.ctx.storage.delete(["google", "googleAccess", "driveFolders"]);
        throw new Error("Google Drive was disconnected (sign-in expired or removed). Tap Connect Google Drive in TikTok Saver.");
      }
      throw e;
    }
  }

  async driveFolder(token, account) {
    const name = accountFolderName(account);
    const folders = (await this.ctx.storage.get("driveFolders")) || {};
    if (!folders.root) folders.root = await findOrCreateFolder(token, "TikTok Saver", null);
    if (!folders[name]) folders[name] = await findOrCreateFolder(token, name, folders.root);
    await this.ctx.storage.put("driveFolders", folders);
    return { id: folders[name], path: "TikTok Saver/" + name };
  }

  // Video + caption into TikTok Saver/<@account>. Returns { status: "saved", ... } or { status: "error", error }.
  async saveToDrive(job) {
    try {
      const token = await this.driveToken();
      let folder;
      try {
        folder = await this.driveFolder(token, job.input.account);
      } catch (e) {
        // A folder Dylan deleted: forget the ids and make them again.
        await this.ctx.storage.delete("driveFolders");
        folder = await this.driveFolder(token, job.input.account);
      }
      const r = job.result || {};
      const caption = r.full || r.credit || "";
      const post = await getPost(job.input.url);
      const bytes = await fetchVideo(post);
      const base = fileBase(r, post.id);
      const video = await uploadFile(token, { name: base + ".mp4", mimeType: "video/mp4", bytes, parentId: folder.id, description: caption.slice(0, 4000) });
      if (caption) await uploadFile(token, { name: base + " caption.txt", mimeType: "text/plain", bytes: new TextEncoder().encode(caption), parentId: folder.id });
      await this.ctx.storage.delete("driveLastError");
      return { status: "saved", folder: folder.path, name: base + ".mp4", link: video.webViewLink || null, at: Date.now() };
    } catch (e) {
      const error = String((e && e.message) || e);
      await this.ctx.storage.put("driveLastError", { error, at: Date.now() });
      return { status: "error", error };
    }
  }

  // Finds the link behind a ✅ and claims it, so a second ✅ on the same video does nothing.
  async openCheck(job) {
    const { channel } = job.input.check;
    const found = await readChecked(this.env, job.input.check);
    job.input.slack = { channel, ts: found.ts };
    if (!found.links.length) throw new Error("I don't see a TikTok link here. Put the ✅ on the message with the link.");
    const checks = (await this.ctx.storage.get("checks")) || {};
    const fresh = found.links.map((url) => ({ url, key: channel + ":" + found.ts + ":" + url })).filter((l) => !checks[l.key]);
    if (!fresh.length) return false;
    for (const l of fresh) checks[l.key] = Date.now();
    const kept = Object.entries(checks).sort((a, b) => b[1] - a[1]).slice(0, 300);
    await this.ctx.storage.put("checks", Object.fromEntries(kept));
    const { check, ...input } = job.input;
    job.input = { ...input, url: fresh[0].url, instagram: found.instagram, checkKey: fresh[0].key };
    // More than one link in the message: each gets its own job.
    for (const l of fresh.slice(1)) await this.create({ ...input, url: l.url, instagram: "", checkKey: l.key });
    return true;
  }

  async forgetCheck(key) {
    const checks = (await this.ctx.storage.get("checks")) || {};
    delete checks[key];
    await this.ctx.storage.put("checks", checks);
  }

  // Post the video and caption back in the #newsroom thread it came from.
  async replyInSlack(job) {
    const where = job.input.slack;
    try {
      if (job.status !== "done") {
        await replyText(this.env, where, "Couldn't save this one: " + (job.error || "something went wrong."));
        return "error posted";
      }
      const r = job.result || {};
      const caption = r.full || r.credit || "";
      try {
        const post = await getPost(job.input.url);
        const bytes = await fetchVideo(post);
        const name = `tiktok-${(post.handle || "video").replace(/[^A-Za-z0-9._-]/g, "")}-${post.id || job.id}.mp4`;
        await replyWithVideo(this.env, where, bytes, name, caption);
        return "video posted";
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (/^Slack/.test(msg)) throw e;
        await replyText(this.env, where, caption + "\n\n(Couldn't attach the video: " + msg + ")");
        return "caption posted, no video";
      }
    } catch (e) {
      return "failed: " + String((e && e.message) || e);
    }
  }

  async notify(job) {
    const subs = (await this.ctx.storage.get("subs")) || {};
    const list = Object.values(subs);
    if (!list.length) return;
    const r = job.result || {};
    const who = r.instagram ? "@" + r.instagram : r.tiktok ? "tt/" + r.tiktok : "the video";
    const slack = job.input && job.input.source === "slack";
    const payload = job.status === "done"
      ? { title: slack ? "New TikTok from #newsroom ✅" : "Caption ready ✅", body: `Credit: ${who}. Tap to copy the caption and download the video.`, url: "/?job=" + job.id, tag: job.id }
      : { title: "TikTok Saver couldn't finish", body: job.error || "Something went wrong.", url: "/?job=" + job.id, tag: job.id };
    const vapid = await this.vapid();
    const subject = this.env.PUSH_SUBJECT || "https://tiktok-saver.dnijankin.workers.dev";
    let changed = false;
    for (const sub of list) {
      try {
        const status = await sendPush(sub, payload, vapid, subject);
        if (status === 404 || status === 410) { delete subs[sub.endpoint]; changed = true; }
      } catch {
        // keep the subscription; a later job may get through
      }
    }
    if (changed) await this.ctx.storage.put("subs", subs);
  }
}
