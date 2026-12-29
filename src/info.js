import { getPost, getProfile } from "./tiktok.js";
import { findInstagram, manualInstagram, instagramNearLink } from "./instagram.js";
import { extractLink } from "./tiktok.js";
import { writeCaption, creditLine } from "./caption.js";
import { readContext } from "./context.js";
import { watchVideo } from "./watch.js";

// Reads the TikTok, finds the credit and writes the caption. Used by /api/info and by background jobs.
export async function info(body, env) {
  const post = await getPost(body.url);
  let { signature, bioLink } = post;
  let near = null;
  try { near = instagramNearLink(body.url, extractLink(body.url)); } catch {}
  const manual = manualInstagram(body.instagram) || near;
  let ig = manual ? { handle: manual, source: "manual" } : await findInstagram({ signature, bioLink, insId: post.insId });
  if (!ig.handle) {
    // The video page often leaves out the bio link; the profile page has it.
    const profile = await getProfile(post.handle);
    signature = signature || profile.signature;
    bioLink = bioLink || profile.bioLink;
    ig = await findInstagram({ signature: profile.signature || signature, bioLink: profile.bioLink || bioLink, insId: profile.insId });
  }
  const credit = creditLine(ig.handle, post.handle);

  let caption = "";
  let captionError = null;
  let captionUsed = null;
  if (body.skipCaption) {
    // Claude wrote the caption in chat; only the video and credit are needed.
  } else if (env.ANTHROPIC_API_KEY) {
    try {
      const context = await readContext(post);
      const seen = await watchVideo(env, post, { needSpeech: !context.speech });
      context.speech = context.speech || seen.speech;
      captionUsed = { frames: seen.frames.length, watchError: seen.error, onScreen: context.onScreen.length, place: !!context.place, speech: !!context.speech, comments: context.comments.length };
      caption = await writeCaption(env, { context, frames: seen.frames, account: body.account, desc: post.desc, nickname: post.nickname, handle: post.handle, note: body.note, coverUrl: post.coverUrl, postedAt: post.postedAt });
    } catch (e) {
      captionError = String(e.message || e);
    }
  } else {
    captionError = "ANTHROPIC_API_KEY isn't set in Cloudflare yet.";
  }

  return {
    ok: true,
    caption,
    credit,
    full: [caption, credit].filter(Boolean).join("\n\n"),
    tiktok: post.handle,
    tiktokName: post.nickname,
    instagram: ig.handle,
    instagramFoundIn: ig.source, // "manual", "tiktok", "bio", "link" or null
    tiktokCaption: post.desc,
    bio: signature,
    bioLink,
    hasVideo: !!post.videoUrl,
    via: post.via,
    url: post.url,
    captionError,
    captionUsed, // what the caption writer had to go on, for debugging weak captions
  };
}
