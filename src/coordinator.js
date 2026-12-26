// mse-emss/src/coordinator.js — resume coordination, for ALL tracks at once.
//
// This is the part that does not exist in a plain MSE façade but is required by
// this platform: the platform places its playhead on the FIRST packet received
// after OnSeek, so both tracks must restart at the SAME point, and that point
// must be a video key frame. Every decision below comes from TV measurements
// (doc/emss-vector.md §18, journal 43-56).
//
//   coordSeek      a platform seek is pending: choose the common resume point P
//                  (video key frame covered by every track), move the element
//                  clock to P, and tell each reader seek(P, "nudge").
//   coordPlain     no common point: each track resumes on its own (key <= target).
//   alignTracks    safety net: re-align a track that restarted later than another.
//   stallSkip      ct stuck and a track has a hole -> jump after the hole.
//   stallAnchor    ct stuck, everything covered and pushed -> re-anchor on a key.
//
// A backward seek whose target is inside the buffer therefore asks NOTHING to
// the application: the platform closes/announces/reopens and the reader replays
// the buffered frames from the key frame.

import { numOf } from "./options.js";

const r2 = (x) => Math.round((+x || 0) * 100) / 100;

/* Usable resume: every track covers [c, c + minRun]. Measured TV 23/12
 * (journal 51): a key at 17.85 while the video range ended at 17.97 (0.12 s of
 * run left) -> rs 2 within the same second (dead end). */
export function canPlayFrom(src, sbs, c) {
  const minRun = numOf(src.opt, "minRun");
  for (let j = 0; j < sbs.length; j++) {
    const b = sbs[j]._buf;
    if (!b || !b.length) return false;
    if (!b.covers(c) || !b.covers(c + minRun)) return false;
  }
  return true;
}

/* Candidate resume points: the VIDEO key frames around the target (video only
 * restarts on a key frame), nearest first; with no video track, the audio frames.
 * A candidate is kept by the caller only when EVERY track covers it. */
export function seekCandidates(src, target) {
  const sbs = src._sbs;
  const maxGap = numOf(src.opt, "maxGapSkip");
  let i, strict = null, k, n;
  const out = [];
  for (i = 0; i < sbs.length; i++) if (sbs[i]._kind === "v") strict = sbs[i];
  if (!strict) for (i = 0; i < sbs.length; i++) if (sbs[i]._buf && sbs[i]._buf.length) strict = sbs[i];
  if (!strict || !strict._buf || !strict._buf.length) return out;
  const b = strict._buf, video = strict._kind === "v";
  k = video ? b.keyAtOrAfter(target) : b.frameAtOrAfter(target);
  for (n = 0; k && k.pts - target <= maxGap && n < 60; n++) {
    out.push(k.pts);
    k = video ? b.keyAtOrAfter(k.pts + 1e-4) : b.frameAtOrAfter(k.pts + 1e-4);
  }
  k = video ? b.lastKeyAtOrBefore(target) : b.frameAtOrBefore(target);
  for (n = 0; k && target - k.pts <= maxGap && n < 60; n++) {
    out.push(k.pts);
    k = video ? b.lastKeyAtOrBefore(k.pts - 1e-4) : b.frameAtOrBefore(k.pts - 1e-4);
  }
  out.sort((x, y) => Math.abs(x - target) - Math.abs(y - target));
  return out;
}
export function coordSeek(src, ct) {
  const v = src._videoOf();
  if (!v) return;
  const sbs = src._sbs;
  const maxGap = numOf(src.opt, "maxGapSkip");
  const alignDownMax = numOf(src.opt, "alignDownMax");
  const nudgeUpMax = numOf(src.opt, "nudgeUpMax");
  const seekNudgeMs = numOf(src.opt, "seekNudgeMs");
  const giveupBack = numOf(src.opt, "seekWaitMs");
  const giveupFwd = numOf(src.opt, "seekWaitFwdMs");
  let i, r, target = null, at = 0;
  for (i = 0; i < sbs.length; i++) {
    r = sbs[i]._reader;
    if (!r || r._pendingSeek === null || !r._defer) continue;
    if (target === null || r._pendingSeek > target) target = r._pendingSeek;
    if ((r._waitAt || 0) > at) at = r._waitAt;
  }
  if (target === null) return;
  let covered = true, someCovered = false, vCovers = false;
  /* The platform hands the seek time back ROUNDED (TV 26/12: the align target was
   * a video key at 154.3212, the element reported 154.321): the buffer then does
   * not "cover" the target, which is 0.2 ms BEFORE a key frame that is right
   * there. Waiting seekNudgeMs (2 s) for a race of rounding is a 2 s stall on
   * every far seek. A frame starting within COV_SLACK of the target is the answer
   * the page would never bring more precisely. */
  const COV_SLACK = 0.02;
  for (i = 0; i < sbs.length; i++) {
    const s3 = sbs[i];
    if (!s3._reader) continue;
    if (s3._buf && (s3._buf.covers(target) || s3._buf.covers(target + COV_SLACK))) {
      someCovered = true;
      if (s3._kind === "v") vCovers = true;
    } else covered = false;
  }
  let P = null;
  const known = (src._cT !== null && Math.abs(src._cT - target) < 0.05 &&
                 Date.now() - (src._cAt || 0) < 4000);
  if (known) {
    P = src._cP;                                // decision already made for this target
  } else {
    const cands = seekCandidates(src, target);
    let down = null, up = null;
    for (i = 0; i < cands.length; i++) {
      const c = cands[i];
      if (Math.abs(c - target) > maxGap) continue;
      if (!canPlayFrom(src, sbs, c)) continue;   // no dead end (minRun)
      if (c <= target + 0.05) { if (down === null || c > down) down = c; }
      else if (up === null || c < up) up = c;
    }
    /* Directional give-up: 2 s backward (the page will not deliver the hole),
     * 10 s forward (it is loading the requested part). */
    const lim = (src._ctBefore !== undefined && target < src._ctBefore - 0.5) ? giveupBack : giveupFwd;
    const giveup = (Date.now() - at) >= lim;
    const downNormal = (down !== null && (target - down <= alignDownMax || covered));
    const upNormal = (up !== null && someCovered && vCovers && up - target <= nudgeUpMax);
    const downOk = downNormal || (down !== null && giveup);
    const upOk = upNormal || (up !== null && someCovered && giveup);
    /* Normal rule: a rewind stays a rewind -> the key <= target first. Only at
     * give-up do we take the NEAREST point (before or after). */
    if (downNormal) P = down;
    else if (upNormal) P = up;
    else if (downOk && upOk) P = (target - down <= up - target) ? down : up;
    else if (downOk) P = down;
    else if (upOk) P = up;
  }
  if (P === null) {
    const lim2 = (src._ctBefore !== undefined && target < src._ctBefore - 0.5) ? giveupBack : giveupFwd;
    if (Date.now() - at >= lim2) coordPlain(src, target);
    return;
  }
  if (!covered && Date.now() - at < seekNudgeMs) {
    /* Waiting for the page to bring the target. Traced once per target with the
     * track(s) that miss it: TV 26/12 a far seek sat here 2 s with
     * cov:[{a:1},{v:0}] — the video buffer missed the target by a rounding (see
     * COV_SLACK above), and when nobody covers it really is the page's turn. */
    if (src._cWT !== target) {
      src._cWT = target;
      const cov = [];
      for (i = 0; i < sbs.length; i++)
        if (sbs[i]._reader && sbs[i]._buf) cov.push({ k: sbs[i]._kind, c: sbs[i]._buf.covers(target) ? 1 : 0 });
      src._emit({ ev: "coord-wait", tt: r2(target), ms: Date.now() - at, cov: cov });
    }
    return;                                          // the page brings the target
  }
  src._cWT = null;
  const moved = Math.abs(P - ct) > 0.05;
  const mayWrite = moved && !(src._cWKey === target && Date.now() - (src._cWAt || 0) < 2500);
  if (known) {
    src._cAt = Date.now();                        // same decision: nothing to trace again
  } else {
    src._cT = target; src._cP = P; src._cAt = Date.now();
    if (P > target + 0.05) {
      src._cWN = (src._cWN | 0) + 1;
      src._emit({ ev: "coord-nudge", from: r2(target), to: r2(P), ct: r2(ct), n: src._cWN });
      src._anom("seek-nudge", { from: target, to: P, ct: ct, n: src._cWN });
    } else if (Math.abs(P - target) > 0.05) {
      src._cAN = (src._cAN | 0) + 1;
      src._emit({ ev: "coord-align", from: r2(target), to: r2(P), ct: r2(ct), n: src._cAN });
      if (src._cAN <= 20) src._anom("align", { from: target, to: P, ct: ct });
    }
  }
  /* We MOVE the element clock to P (both directions): the platform, left at the
   * target, drops packets arriving behind it and does not reopen a clean session
   * (measured TV 23/12: align 100.6 -> 73.47 without write = rs 2, 6 s freeze);
   * with the write it redoes its seek sequence on P. */
  if (mayWrite) {
    src._cWKey = target; src._cWAt = Date.now();
    try { v.currentTime = P; } catch (e) {}
  }
  for (i = 0; i < sbs.length; i++) {
    r = sbs[i]._reader;
    if (r && r._pendingSeek !== null && r._defer) { try { r.seek(P, "nudge"); } catch (e) {} }
  }
}
/* The façade found no common point: readers take the normal path (key <= target;
 * wait if the target is not covered). */
export function coordPlain(src, t) {
  src._cT = null; src._cAt = 0;
  for (let i = 0; i < src._sbs.length; i++) {
    const r = src._sbs[i]._reader;
    if (r && r._pendingSeek !== null && r._defer) { try { r.seek(t, "plain"); } catch (e) {} }
  }
}

/* AFTER-THE-FACT ALIGNMENT (safety net): if a track still restarted further than
 * the other right after a seek, bring it back to the earliest resume point. */
export function alignTracks(src) {
  const sbs = src._sbs;
  let i, r, mn = null;
  const now = Date.now();
  for (i = 0; i < sbs.length; i++) {
    r = sbs[i]._reader;
    if (!r || r._refillAt === null || now - (r._seekAt || 0) > 4000) continue;
    if (mn === null || r._refillAt < mn) mn = r._refillAt;
  }
  if (mn === null) return;
  for (i = 0; i < sbs.length; i++) {
    r = sbs[i]._reader;
    if (!r || r._refillAt === null || now - (r._seekAt || 0) > 4000) continue;
    if (r._refillAt <= mn + 1.0) continue;
    /* Loop measured TV 24/12: if this track's buffer does NOT cover mn, the
     * "align" seek restarts on the next frame -> only align what is servable,
     * and at most once every 500 ms. */
    if (!sbs[i]._buf.covers(mn)) continue;
    if (now - (sbs[i]._alAt || 0) < 500) continue;
    sbs[i]._alAt = now;
    src._afN = (src._afN | 0) + 1;
    src._emit({ ev: "coord-align-fallback", k: sbs[i]._kind, from: r2(r._refillAt), to: r2(mn) });
    if (src._afN <= 10) src._anom("align-filet", { k: sbs[i]._kind, from: r._refillAt, to: mn });
    try { r.seek(mn, "align"); } catch (e) {}
  }
}

/* ANCHOR AFTER PLATFORM STALL. ct no longer advances AND YET: every track covers
 * ct + 0.5 (not a hole -> stallSkip sees nothing), no seek pending, readers have
 * pushed >= 1 s ahead of the clock, and the element is in HAVE_CURRENT_DATA
 * (rs 2). Measured TV 24/12: a seek to a nearby key restarts playback at once. */
export function stallAnchor(src, ct) {
  const v = src._videoOf();
  const sbs = src._sbs;
  let i;
  if (!v || !sbs.length || v.paused || v.readyState !== 2) { src._anMark = null; return; }
  if (src._anAt && Date.now() - src._anAt < 5000) return;
  for (i = 0; i < sbs.length; i++) {
    const r = sbs[i]._reader;
    if (!r || !r._isOpen || r._pendingSeek !== null) { src._anMark = null; return; }
    if (!sbs[i]._buf.covers(ct + 0.5)) { src._anMark = null; return; }
    if (!(r._next - ct >= 1.0)) { src._anMark = null; return; }
  }
  const anchorMs = numOf(src.opt, "stallAnchorMs");
  if (src._anMark === null || src._anMark === undefined || Math.abs(ct - src._anMark) > 0.25) {
    src._anMark = ct; src._anMarkAt = Date.now(); return;
  }
  if (Date.now() - (src._anMarkAt || 0) < anchorMs) return;
  const cands = seekCandidates(src, ct);
  let P = null;
  for (i = 0; i < cands.length && P === null; i++) {
    if (Math.abs(cands[i] - ct) < 0.3) continue;          // same position = HTML no-op
    if (canPlayFrom(src, sbs, cands[i])) P = cands[i];
  }
  if (P === null) return;
  src._anAt = Date.now(); src._anchorN = (src._anchorN | 0) + 1;
  src._emit({ ev: "coord-anchor", from: r2(ct), to: r2(P), n: src._anchorN, rs: v.readyState });
  src._anom("stall-anchor", { from: ct, to: P, n: src._anchorN });
  try { v.currentTime = P; } catch (e) {}
  for (i = 0; i < sbs.length; i++) {
    const rr = sbs[i]._reader;
    if (rr) { try { rr.seek(P, "nudge"); } catch (e) {} }
  }
  src._anMark = null;
}

/* HOLE JUMP (stall recovery, hls.js style). The page switches quality and
 * re-appends from the NEXT segment without ever filling the hole; when ct has not
 * moved for stallSkipMs, nothing is left to play at ct, and a common resume point
 * exists AFTER the hole, we jump there. */
export function stallSkip(src, ct) {
  const v = src._videoOf();
  const sbs = src._sbs;
  let i;
  if (!v || !sbs.length || v.paused) { src._cMark = null; return; }
  if (src._skipAt && Date.now() - src._skipAt < 3000) return;
  let hole = false;
  for (i = 0; i < sbs.length; i++) {
    const r = sbs[i]._reader;
    if (!r || !r._isOpen || r._pendingSeek !== null) { src._cMark = null; return; }
    if (!sbs[i]._buf.length) { src._cMark = null; return; }
    /* there is still data to play at ct on ALL tracks: not a hole. */
    if (!sbs[i]._buf.covers(ct + 0.5)) hole = true;
  }
  if (!hole) { src._cMark = null; return; }
  if (src._cMark === null || Math.abs(ct - src._cMark) > 0.25) {
    src._cMark = ct; src._cMarkAt = Date.now(); return;
  }
  if (Date.now() - (src._cMarkAt || 0) < numOf(src.opt, "stallSkipMs")) return;
  const maxGap = numOf(src.opt, "maxGapSkip");
  const cands = seekCandidates(src, ct + 0.5).filter((c) => c > ct + 0.5).sort((a, b) => a - b);
  let P = null;
  for (i = 0; i < cands.length && P === null; i++) {
    if (cands[i] - ct > maxGap) break;
    if (canPlayFrom(src, sbs, cands[i])) P = cands[i];
  }
  if (P === null) return;
  src._skipAt = Date.now(); src._skipN = (src._skipN | 0) + 1;
  src._emit({ ev: "coord-skip", from: r2(ct), to: r2(P), n: src._skipN });
  src._anom("stall-skip", { from: ct, to: P, n: src._skipN });
  try { v.currentTime = P; } catch (e) {}
  for (i = 0; i < sbs.length; i++) {
    const rr = sbs[i]._reader;
    if (rr) { try { rr.seek(P, "nudge"); } catch (e) {} }
  }
  src._cMark = null;
}


