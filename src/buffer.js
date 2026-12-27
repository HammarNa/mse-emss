// mse-emss/src/buffer.js — coded-frame buffer with Media Source semantics (ex tvui/js/emss-buffer.js).
//
// Pure store: no EMSS, no DOM, no timer (unit-tested in Node by
// emss_player_test.mjs). It is the "buffer half" of the EMSS player
// (doc/emss-player.md §4); the other half is the reader (emss-reader.js).
//
// A frame is a plain object:
//   { pts, dts, dur, key, data }
//     pts/dts/dur  seconds, on the player's presentation timeline (0-based)
//     key          true = random access point (video; always true for audio)
//     data         Uint8Array — coded frame bytes
//
// MSE rules reproduced here (the ones the reader depends on):
//   timestampOffset   added to every timestamp at append time
//   appendWindow      frames outside [start, end) are dropped at append time
//   overlap           a new frame overlapping buffered data is DROPPED
//                     (the data already buffered wins — MSE overlap rule)
//   remove(a, b)      really removes the frames overlapping [a, b]
//   buffered          merged ranges of what is stored right now
//
// Deliberately small: ordered by pts, ranges, lookups by time, eviction.

const EPS = 1e-9;
const JOIN_GAP = 1e-6;                   // frames touching each other merge into one range
const EMPTY = new Uint8Array(0);
/* No audio/video frame lasts more than this. A demuxer that computes a duration as
 * "next timestamp - this one" produces a giant value across a discontinuity (the page
 * appends the new position without resetting the demuxer): measured on the TV 23/12,
 * one frame got dur = 751 s -> _endAt() made the whole hole look buffered, covers()
 * said yes and the reader refilled 735 s behind the clock (freeze). */
export const MAX_FRAME_DUR = 1.0;

export class EmssFrameBuffer {
  constructor(opts) {
    opts = opts || {};
    this._f = [];                        // frames, sorted by pts, never overlapping
    this._bytes = 0;
    this._refused = { overlap: 0, window: 0, dur: 0 };
    this._maxDur = 0;                    // largest stored frame duration (diagnostic)
    /* optional (f) => void: called for EVERY frame that leaves the store (refused
     * at append, removed, evicted, trimmed, cleared). The SourceBuffer uses it to
     * release the segment buffer a frame's data points into (see _arena). */
    this._onDrop = (typeof opts.onDrop === "function") ? opts.onDrop : null;
  }

  _drop(f) { if (this._onDrop && f) this._onDrop(f); }
  _dropAll(list) { for (let i = 0; i < list.length; i++) this._drop(list[i]); }

  get length() { return this._f.length; }
  get bytes() { return this._bytes; }
  get start() { return this._f.length ? this._f[0].pts : NaN; }
  get end() { return this._f.length ? this._endAt(this._f.length - 1) : NaN; }

  /* End of frame i's coverage. A frame ends where the NEXT one starts: some demuxers
   * (MPEG-TS) give a duration larger than the real frame spacing, and that must not
   * turn the next frame into an "overlap". */
  _endAt(i) {
    const f = this._f[i];
    const e = f.pts + (f.dur > 0 ? f.dur : 0);
    const n = this._f[i + 1];
    return (n && n.pts < e) ? n.pts : e;
  }


  /* The frames themselves (ordered). Read-only by contract: mutate through
   * append() / remove() / evictBefore(). */
  frames() { return this._f; }

  /* ---------- lookups ---------- */

  /* First index whose pts >= t (binary search). */
  _lowerBound(t) {
    let lo = 0, hi = this._f.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this._f[mid].pts < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  /* First frame with pts >= t, or null. */
  frameAtOrAfter(t) {
    const i = this._lowerBound(+t - EPS);
    return i < this._f.length ? this._f[i] : null;
  }

  /* Last frame with pts <= t, or null. */
  frameAtOrBefore(t) {
    const i = this._lowerBound(+t + EPS) - 1;
    return i >= 0 ? this._f[i] : null;
  }

  /* First KEY frame with pts >= t, or null (video: the reader may only resume
   * on a random access point). */
  keyAtOrAfter(t) {
    for (let i = this._lowerBound(+t - EPS); i < this._f.length; i++)
      if (this._f[i].key) return this._f[i];
    return null;
  }

  /* Last KEY frame with pts <= t, or null — where a seek to t must restart. */
  lastKeyAtOrBefore(t) {
    for (let i = this._lowerBound(+t + EPS) - 1; i >= 0; i--)
      if (this._f[i].key) return this._f[i];
    return null;
  }

  /* Is t inside what we can serve right now? (MSE: "t is in buffered".) */
  covers(t) {
    const x = +t;
    const at = this._lowerBound(x);
    if (at > 0 && this._endAt(at - 1) >= x - EPS) return true;
    if (at < this._f.length && this._f[at].pts <= x + EPS && this._endAt(at) >= x - EPS) return true;
    return false;
  }

  /* Merged ranges: [{ start, end }] — what `buffered` reports. */
  ranges() {
    const out = [];
    for (let i = 0; i < this._f.length; i++) {
      const f = this._f[i], end = this._endAt(i);
      const last = out[out.length - 1];
      if (last && f.pts <= last.end + JOIN_GAP) { if (end > last.end) last.end = end; }
      else out.push({ start: f.pts, end: end });
    }
    return out;
  }

  /* ---------- mutation ---------- */

  /* Append coded frames. opts:
   *   timestampOffset    seconds added to pts and dts (MSE SourceBuffer.timestampOffset)
   *   appendWindowStart  drop frames ending at/before start (default -Infinity)
   *   appendWindowEnd    drop frames starting at/after end    (default +Infinity)
   * Frames are inserted in pts order; a frame overlapping stored data is refused.
   * Returns { added, overlap, window }. */
  append(frames, opts) {
    opts = opts || {};
    const off = +opts.timestampOffset || 0;
    const winS = opts.appendWindowStart === undefined ? -Infinity : +opts.appendWindowStart;
    const winE = opts.appendWindowEnd === undefined ? Infinity : +opts.appendWindowEnd;
    const out = { added: 0, overlap: 0, window: 0, dur: 0 };
    if (!frames || !frames.length) return out;
    for (let i = 0; i < frames.length; i++) {
      const src = frames[i];
      const pts = src.pts + off;
      let dur = src.dur > 0 ? src.dur : 0;
      if (dur > MAX_FRAME_DUR) { this._refused.dur++; out.dur = (out.dur || 0) + 1; dur = MAX_FRAME_DUR; }
      if (dur > this._maxDur) this._maxDur = dur;
      if (pts < winS - EPS || pts >= winE - EPS) { out.window++; this._refused.window++; this._drop(src); continue; }
      const at = this._lowerBound(pts);
      const prev = at > 0 ? this._f[at - 1] : null;
      const next = at < this._f.length ? this._f[at] : null;
      /* overlap = the frame starts inside stored data, or shares a timestamp
       * (a frame ends where the next starts: see _endAt) */
      if ((prev && this._endAt(at - 1) > pts + EPS) || (next && next.pts - pts < EPS)) {
        out.overlap++; this._refused.overlap++;
        this._drop(src);
        continue;
      }
      const f = { pts: pts, dts: src.dts + off, dur: dur, key: !!src.key, data: src.data || EMPTY,
                  arena: src.arena || null };
      this._f.splice(at, 0, f);
      this._bytes += f.data.length;
      out.added++;
    }
    return out;
  }

  /* MSE remove(a, b): drop every frame overlapping [a, b) (a frame straddling
   * the boundary goes away as a whole — the reader re-fetches from a key frame).
   * Returns { removed, bytes }. */
  remove(a, b) {
    const s = +a, e = +b;
    if (!(e > s)) return { removed: 0, bytes: 0 };
    const keep = [];
    let removed = 0, bytes = 0;
    for (let i = 0; i < this._f.length; i++) {
      const f = this._f[i];
      if (f.pts < e - EPS && this._endAt(i) > s + EPS) { removed++; bytes += f.data.length; this._drop(f); }
      else keep.push(f);
    }
    if (removed) { this._f = keep; this._bytes -= bytes; }
    return { removed: removed, bytes: bytes };
  }

  /* Memory policy: drop everything that ends at/before t (already played).
   * Returns { removed, bytes }. */
  evictBefore(t) {
    const cut = +t;
    if (!(cut > 0) || !this._f.length) return { removed: 0, bytes: 0 };
    let i = 0, bytes = 0;
    while (i < this._f.length && this._endAt(i) <= cut) { bytes += this._f[i].data.length; this._drop(this._f[i]); i++; }
    if (i) { this._f.splice(0, i); this._bytes -= bytes; }
    return { removed: i, bytes: bytes };
  }

  /* Memory policy, forward side: drop everything that starts at/after t (not played yet).
   * The page appends far ahead (measured 200 s / ~600 MB in 4K -> the TV WebView heap is
   * 368 MB: "Array buffer allocation failed"); the facade keeps only KEEP_AHEAD seconds.
   * Same caveat as evictBefore: this is a real removal, so `buffered` shrinks with it. */
  trimAfter(t) {
    const cut = +t;
    if (!this._f.length) return { removed: 0, bytes: 0 };
    const keep = [];
    let removed = 0, bytes = 0;
    for (let i = 0; i < this._f.length; i++) {
      const f = this._f[i];
      if (f.pts >= cut - EPS) { removed++; bytes += f.data.length; this._drop(f); }
      else keep.push(f);
    }
    if (removed) { this._f = keep; this._bytes -= bytes; }
    return { removed: removed, bytes: bytes };
  }

  clear() { this._dropAll(this._f); this._f = []; this._bytes = 0; }

  stats() {
    const r = this.ranges();
    return {
      frames: this._f.length, bytes: this._bytes, ranges: r.length,
      start: this._f.length ? this._f[0].pts : null,
      end: this._f.length ? this._endAt(this._f.length - 1) : null,
      maxDur: this._maxDur,
      refused: { overlap: this._refused.overlap, window: this._refused.window, dur: this._refused.dur | 0 }
    };
  }
}

