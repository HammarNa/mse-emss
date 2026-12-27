// mse-emss/src/source-buffer.js — the MSE SourceBuffer façade over one EMSS track.
//
// One instance per codec (video, audio): it takes the application's container
// bytes exactly as it would push them to a native SourceBuffer, demuxes them,
// stores coded frames in an EmssFrameBuffer, and drives one EmssTrackReader that
// feeds the EMSS track at the pace of the playback clock.
//
// MSE surface reproduced: appendBuffer / abort / remove / changeType,
// timestampOffset, appendWindowStart/End, mode, updating, buffered, events
// "update"/"updateend". Capacity rule (§5.5.4): evict what was already played,
// then throw a synchronous QuotaExceededError.

import { Ev } from "./events.js";
import { EmssFrameBuffer } from "./buffer.js";
import { EmssTrackReader } from "./reader.js";
import { probe, createDemux } from "./demux/mediademux.js";
import { parseInit, parseSegment, parseMoofSamples, avcCToAnnexB, avccToAnnexB } from "./demux/mp4demux.js";
import { isTypeSupported } from "./capabilities.js";
import { numOf, keepBehindOf, keepAheadOf, quotaOf } from "./options.js";

const r2 = (x) => Math.round((+x || 0) * 100) / 100;
const errstr = (e) => String((e && e.message) || e).slice(0, 160);
/*@dev*/
/* dev: per-step wall time of the append path (ms), read by diag.js (window.__mseMs.step). */
function __now() { return (typeof performance !== "undefined" && performance.now) ? performance.now() : 0; }
function __step(n, ms) { try { const A = globalThis.__mseMs; if (A && A.step) A.step[n] += ms; } catch (e) {} }
/*@/dev*/
function cat(a, b) {
  if (!a || !a.length) return b;
  if (!b || !b.length) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0); out.set(b, a.length);
  return out;
}
function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
function fourcc(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }
function hexs(u8, n) {
  let s = "";
  for (let i = 0; i < n && i < u8.length; i++) s += ("0" + u8[i].toString(16)).slice(-2);
  return s;
}
function codecOf(mime) {
  const m = /codecs\s*=\s*"?([^";]+)"?/i.exec(mime || "");
  return m ? m[1] : "";
}
function demuxOf(ms) {
  if (ms._demux) return ms._demux;
  const d = ms.opt && ms.opt.demux;
  ms._demux = d || { probe, createDemux, parseInit, parseSegment, parseMoof: parseMoofSamples,
                     avcCToAnnexB, avccToAnnexB };
  return ms._demux;
}
/* Reader events that also count as anomalies (kept in the source counters). */
const READER_ANOM = {
  "append-full": 1, "append-stale": 1, "append-needs_key_frame": 1, "append-failed": 1,
  "append-error": 1, "pump-error": 1, "end-of-track-error": 1, "track-add-error": 1,
  "validate-video-error": 1, "no-audio-track": 1, "full-stuck": 1, "seek-wait": 1,
  "eos-gap": 1
};
export class MseEmssSourceBuffer extends Ev {
  constructor(ms, mime) {
    super();
    this._ms = ms;
    this._mime = mime;
    this._kind = /^audio\//i.test(mime) ? "a" : "v";
    this._buf = new EmssFrameBuffer({ onDrop: (f) => this._releaseArena(f) });   // coded frames (see buffer.js)
    this._arenaPool = [];                // segment buffers back from the frames (see _newArena)
    this._ar = null;                     // segment arena being filled (moof at 0)
    this._arTbl = null;                  // its moof table
    this._reader = null;                 // EmssTrackReader (see reader.js)
    this._in = new Uint8Array(0);        // bytes waiting for a complete box
    this._inCap = null;                  // capacity buffer of `_in` (2x growth, see _inAdd)
    this._moof = null;                   // moof waiting for its mdat
    this._moofTbl = null;                // sample table of `_moof` (parseMoof, once)
    this._chain = Promise.resolve();
    this._updating = false;
    this._pending = 0;                   // appends queued
    this._info = null;
    this._timescale = 0;
    this._epoch = 0;                     // bumped on every parser reset
    this._apN = 0; this._abN = 0; this._rmN = 0; this._ueN = 0;
    this._ended = false;
    this._eot = false;
    this._tsOff = 0;
    this._mode = "segments";
    this._segDbg = 0; this._apDbg = 0; this._bdDbg = 0; this._beDbg = 0;
    this._nsN = 0; this._nsDbg = 0;      // non-mp4 demuxer: appends that produced nothing
    this._mdatFed = 0; this._mpDbg = 0;  // partial mdat: samples already fed / trace count
  }
  _emit(o) { this._ms._emit(o); }
  _anom(kind, o) { this._ms._anom(kind, o); }

  /* MSE properties a player may write before an append. timestampOffset and the
   * append window are really applied (when frames enter the buffer). */
  get timestampOffset() { return this._tsOff; }
  set timestampOffset(v) {
    this._tsOff = +v;
    this._emit({ ev: "timestamp-offset", k: this._kind, v: this._tsOff, ep: this._epoch });
  }
  get mode() { return this._mode; }
  set mode(v) {
    this._mode = String(v);
    this._emit({ ev: "mode", k: this._kind, v: this._mode });
  }
  /* The player reads the append window and compares it before EVERY append:
   * without these two properties it believes it must rewrite them every time. */
  get appendWindowStart() {
    this._aws = (this._aws | 0) + 1;
    return this._awS === undefined ? 0 : this._awS;
  }
  set appendWindowStart(v) {
    this._awS = +v;
    this._emit({ ev: "append-window", k: this._kind, a: this._awS, b: this._awE });
  }
  get appendWindowEnd() { return this._awE === undefined ? Infinity : this._awE; }
  set appendWindowEnd(v) {
    this._awE = +v;
    this._emit({ ev: "append-window", k: this._kind, a: this._awS, b: this._awE });
  }
  get updating() {
    this._updR = (this._updR | 0) + 1;
    return this._updating;
  }
  /* buffered = what our BUFFER can serve (MSE contract). Fallback: what the
   * platform announces on the element, then empty. */
  get buffered() {
    this._bufR = (this._bufR | 0) + 1;
    const rs = this._buf.ranges();
    if (rs.length) {
      return {
        length: rs.length,
        start(i) { return rs[i].start; },
        end(i) { return rs[i].end; }
      };
    }
    const v = this._ms._videoOf();
    try { if (v && v.buffered && v.buffered.length) return v.buffered; } catch (e) {}
    return { length: 0, start() { return 0; }, end() { return 0; } };
  }
  /* SourceBuffer capacity, at the entry of appendBuffer (MSE 2 §5.5.4 Prepare
   * Append): evict first ("coded frame eviction algorithm"), then throw
   * QuotaExceededError if there is still not enough room — the exception is
   * SYNCHRONOUS and the append is not started (no update, no updateend), as in a
   * browser. Eviction only touches what was already played (never ahead: the page
   * does not refill what we drop). */
  _quotaCheck(n) {
    const opt = this._ms.opt;
    const q = quotaOf(opt);
    if (!(q > 0)) return;
    const ct = this._ms._clock();
    const kb = keepBehindOf(opt);
    const used = () => this._buf.bytes + (this._in ? this._in.length : 0);
    if (used() + n <= q) return;
    if (kb > 0 && ct - kb > 0) { try { this._buf.evictBefore(ct - kb); } catch (e) {} }
    if (used() + n <= q) return;
    if (ct > 0) { try { this._buf.evictBefore(ct); } catch (e) {} }
    const u = used();
    if (u + n <= q) return;
    this._qN = (this._qN | 0) + 1;
    this._emit({ ev: "quota", k: this._kind, need: n, by: u, q: q, ct: r2(ct), ep: this._epoch, n: this._qN });
    this._anom("quota", { k: this._kind, need: n, by: u, q: q, ct: ct });
    const fmt = (b) => b >= 1048576 ? Math.round(b / 1048576) + " Mo" : Math.round(b / 1024) + " Ko";
    throw new DOMException("Quota exceeded (" + fmt(u) + " / " + fmt(q) + ")", "QuotaExceededError");
  }

  appendBuffer(data) {
    let u8;
    if (data instanceof ArrayBuffer) u8 = new Uint8Array(data);
    else if (data && data.buffer) u8 = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else {
      this._emit({ ev: "append-type-error", k: this._kind, t: Object.prototype.toString.call(data) });
      throw new TypeError("appendBuffer: ArrayBuffer expected");
    }
    const self = this;
    /*@dev*/ const __t0 = (typeof performance !== "undefined" && performance.now) ? performance.now() : 0; /*@/dev*/
    /* Re-append after endOfStream: the stream resumes (MSE contract — the state
     * returns to 'open'), otherwise _ended/_eot block the rest. */
    if (this._ended || this._eot) {
      this._ended = false; this._eot = false;
      if (this._ms && this._ms._state === "ended") { this._ms._state = "open"; this._ms._fire("sourceopen", {}); }
      if (this._ms) this._ms._eosPending = false;
      if (this._reader) this._reader.resume();
      this._emit({ ev: "resume", k: this._kind });
    }
    /* Capacity (MSE §5.5.4): eviction then synchronous QuotaExceededError. Before
     * `_updating`: if it throws, nothing was started (no update, no updateend). */
    this._quotaCheck(u8.length);
    /* MSE: appendBuffer while updating = InvalidStateError. But after a seek the
     * player often chains abort() then appendBuffer before the previous chain
     * returned: here we serialize through _chain instead of dropping bytes. */
    if (!this._updating) { this._updating = true; this._fire("update", {}); }
    this._apN = (this._apN | 0) + 1;
    if (this._apDbg < 6 || this._apN % 40 === 0) {
      this._apDbg++;
      this._emit({ ev: "append", k: this._kind, n: u8.length, ep: this._epoch, pend: this._pending | 0, ap: this._apN });
    }
    const ep = this._epoch;
    this._pending = (this._pending | 0) + 1;
    this._chain = this._chain.then(() => {
      /* Bytes appended BEFORE the reset (seek/abort) belong to the abandoned stream. */
      if (self._epoch !== ep) return null;
      /*@dev*/ const __w0 = __now(); const __wr = self._push(u8); __step("push", __now() - __w0); return __wr; /*@/dev*/
      return self._push(u8);
    }).catch((e) => {
      /* An error here (allocation, parsing) must NEVER kill the track: the
       * abandoned bytes are dropped, `_in` and `_moof` emptied, and the resync of
       * _pushMp4 finds the next box. Traced once per second. */
      const inb = self._in ? self._in.length : 0, mo = !!self._moof;
      try { self._in = new Uint8Array(0); self._inCap = null; self._moof = null; self._moofTbl = null;
            self._ar = null; self._arTbl = null; } catch (e2) {}
      self._errN = (self._errN | 0) + 1;
      const now = Date.now();
      if (!self._errAt || now - self._errAt > 1000) {
        self._emit({ ev: "push-error", k: self._kind, m: errstr(e), inb: inb, moof: mo, n: self._errN });
        self._errAt = now; self._errN = 0;
      }
      self._anom("push-error", { k: self._kind, m: errstr(e), inb: inb });
    }).then(() => {
      /*@dev*/ try { const A = globalThis.__mseMs; if (A && A.append) { A.append.ms += (performance.now() - __t0); A.append.n++; A.append.bytes += u8.length; } } catch (e) {} /*@/dev*/
      self._pending = Math.max(0, (self._pending | 0) - 1);
      if (self._pending) return;
      self._updating = false;
      if (!self._ended) { self._ueN = (self._ueN | 0) + 1; self._fire("updateend", {}); }
    });
  }
  /* Parser reset (abort, stream change): pending bytes and demuxer state belong
   * to the abandoned stream, and `_epoch` cuts the processing of bytes still
   * queued. The frame BUFFER stays: MSE loses nothing on abort(), and it is what
   * lets the reader serve the position again after a seek. */
  _reset(why) {
    this._epoch++;
    this._in = new Uint8Array(0);
    this._inCap = null;
    this._moof = null;
    this._moofTbl = null;
    this._ar = null; this._arTbl = null;   // frames keep their arena; this one is abandoned
    this._probeBuf = null;
    if (this._backend && typeof this._backend.reset === "function") {
      try { this._backend.reset(); } catch (e) {}
    }
    this._segDbg = 0; this._apDbg = 0; this._mdatFed = 0; this._mpDbg = 0;
    this._emit({ ev: "reset", k: this._kind, why: why, ep: this._epoch });
  }

  abort() {
    this._abN = (this._abN | 0) + 1;
    this._emit({ ev: "abort", k: this._kind, ep: this._epoch, upd: this._updating, pend: this._pending });
    this._reset("abort");
  }

  /* remove(start, end): REAL removal of the frames overlapping [start, end) (a
   * straddling frame goes away as a whole: the reader resumes on a key frame).
   * A removal covering the playback position leaves the reader with no data at
   * ct: we hand it ct as a target again, it will wait for re-appended bytes. */
  remove(start, end) {
    const a = +start, b = +end;
    const ct = this._ms._clock();
    this._rmN = (this._rmN | 0) + 1;
    let r = { removed: 0, bytes: 0 };
    if (isFinite(a) && isFinite(b)) r = this._buf.remove(a, b);
    this._emit({ ev: "remove", k: this._kind, a: a, b: b, ct: r2(ct), ep: this._epoch, rm: r.removed });
    if (!isFinite(a) || !isFinite(b)) return;
    if (b > a && ct >= a - 0.5 && ct <= b + 0.5 && this._reader) this._reader.seek(ct);
  }

  changeType(mime) {
    if (!isTypeSupported(mime, this._ms.opt, (e) => this._emit(e)))
      throw new DOMException("Not supported: " + mime, "NotSupportedError");
    this._mime = mime;
    this._kind = /^audio\//i.test(mime) ? "a" : "v";
    this._reset("changeType");
    /* Another mime = maybe another CONTAINER (video/mp4 -> video/webm on a codec
     * change): probe again, otherwise WebM bytes are read as MP4 boxes. */
    this._mp4mode = false; this._backend = null; this._probeBuf = null;
    this._emit({ ev: "change-type", mime: mime });
  }

  _destroy() {
    if (this._reader) { try { this._reader.destroy(); } catch (e) {} }
    this._reader = null;
    try { this._buf.clear(); } catch (e) {}
  }

  /* Container routing: on the first bytes ask probe() (mp4 | webm | ts | adts…).
   * mp4 keeps the historical path (box reassembler); the others go through their
   * pushed demuxer (demux-webm.js / demux-ts.js / ADTS). */
  _push(u8) {
    const ep = this._epoch;
    if (!this._backend && !this._mp4mode) {
      this._probeBuf = cat(this._probeBuf || new Uint8Array(0), u8);
      if (this._probeBuf.length < 16) return null;
      const c = (probe(this._probeBuf)) || "mp4";
      const pre = this._probeBuf;
      this._probeBuf = null;
      this._emit({ ev: "container", k: this._kind, c: c, mime: this._mime, b: hexs(pre, 24) });
      if (c !== "mp4") this._backend = createDemux(c);
      if (!this._backend) { this._mp4mode = true; return this._pushMp4(pre, ep); }
      return this._runEvents(this._backend.push(pre), ep);
    }
    if (this._mp4mode) return this._pushMp4(u8, ep);
    if (!this._backend) return null;
    const evs = this._backend.push(u8);
    if (this._beDbg < 8) {
      this._beDbg++;
      this._emit({ ev: "demux-events", k: this._kind, n: evs.length,
                   s: this._backend.stat ? this._backend.stat() : null, b: hexs(u8, 16) });
    }
    /* A non-mp4 demuxer that emits NOTHING while bytes keep coming: it is
     * waiting for the rest of an element, or skipping what it does not recognise
     * (the page appended mid-cluster). A silent demuxer is a track that never
     * grows — TV 26/12: after a far seek the WebM audio stopped at 161.92 s
     * while the page kept appending (9.8 KB, 22.9 KB, 32 KB x3, 275 B…); the
     * video then froze at ct 161.87 for 110 s with NO anomaly at all. */
    if (u8.length && !evs.length) {
      this._nsN = (this._nsN | 0) + 1;
      if ((this._nsDbg | 0) < 6 || this._nsN % 40 === 0) {
        this._nsDbg = (this._nsDbg | 0) + 1;
        this._emit({ ev: "demux-silent", k: this._kind, n: this._nsN, nb: u8.length,
                     s: this._backend.stat ? this._backend.stat() : null, b: hexs(u8, 16) });
      }
    }
    return this._runEvents(evs, ep);
  }

  _runEvents(list, ep) {
    if (ep === undefined) ep = this._epoch;
    if (!list || !list.length) return null;
    for (let i = 0; i < list.length; i++) {
      if (this._ms._destroyed || this._epoch !== ep) return null;   // reset in progress
      this._ev(list[i], ep);
    }
    return null;
  }

  /* Events of a non-mp4 demuxer: init (same shape as parseInit) or samples.
   * A muxed container (ts, webm, mkv) carries both tracks: each SourceBuffer
   * keeps only its own (e.kind). */
  _ev(e, ep) {
    if (e.kind && e.kind !== this._kind) return;
    if (e.t === "resync") {
      this._emit({ ev: "demux-resync", k: this._kind, drop: e.dropped | 0 });
      return;
    }
    if (e.t === "init") {
      this._applyInit({
        codec: e.codec || "", codecString: e.codec || "", width: e.width | 0, height: e.height | 0,
        channels: e.channels | 0, rate: e.rate | 0, timescale: 1, duration: e.duration || 0,
        extradata: e.extradata || new Uint8Array(0), annexb: !!e.annexb
      });
      return;
    }
    if (e.t === "samples") this._feed(e.samples || [], e.ts || 1, ep);
  }
  /* MP4 reassembler: players append in 32-64 KB chunks that cut boxes anywhere.
   * A box is only handed over when complete. */
  /* `_in` grows by doubling: appending a chunk never copies what is already
   * there (a 4K mdat arrives in ~20 appends of ~1 MB: cat() copied the whole
   * pending box on every append — TV 27/12, see parseMoofSamples). */
  _inAdd(u8) {
    const cur = this._in;
    let cap = this._inCap;
    const same = !!(cap && cur.buffer === cap.buffer);
    let start = same ? (cur.byteOffset - cap.byteOffset) : 0;
    const n = cur.length, need = n + u8.length;
    if (same && n === 0) start = 0;               // empty: reuse the buffer from the front
    if (!same || start + need > cap.length) {
      const size = Math.max(need * 2, 65536);
      const nb = new Uint8Array(size);
      if (n) nb.set(cur, 0);
      this._inCap = cap = nb;
      start = 0;
    }
    cap.set(u8, start + n);
    this._in = cap.subarray(start, start + need);
  }
  /* Drop the first `off` bytes of `_in` (a view on the capacity buffer: no copy). */
  _inDrop(off) {
    if (off <= 0) return;
    if (!this._inCap || this._in.buffer !== this._inCap.buffer) { this._in = this._in.slice(off); return; }
    const cur = this._in;
    this._in = off >= cur.length ? cur.subarray(cur.length) : cur.subarray(off);
  }
  _pushMp4(u8, ep) {
    if (ep === undefined) ep = this._epoch;
    /* The announced mdat is being filled into its arena: the bytes go straight
     * into it (no _in accumulation, no per-frame copy); whatever follows the
     * end of that mdat in `u8` is left to the normal path. */
    if (this._ar) {
      const rest = this._fillArena(u8, ep);
      if (!rest || !rest.length) return null;
      u8 = rest;
    }
    /* whole segment in one append (the 2160p shape): straight into an arena */
    const w = this._wholeSegment(u8, ep);
    if (w !== undefined) {
      if (!w || !w.length) return null;
      u8 = w;
    }
    /*@dev*/ const __a0 = __now(); /*@/dev*/
    this._inAdd(u8);
    /*@dev*/ __step("add", __now() - __a0); /*@/dev*/
    let off = 0;
    const work = [];
    let dropped = 0, nres = 0;
    let part = null;                 // mdat still arriving (see _partialMdat)
    while (this._in.length - off >= 8) {
      const h = boxHdr(this._in, off), avail = this._in.length - off;
      if (h && h.size >= 8 && printable4(h.type) && h.size <= avail + waitFor(h)) {
        if (h.size > avail) {                            // incomplete box: wait
          /* …but a 4K segment's mdat is announced at 16-30 MB and YouTube appends
           * it in pieces: the moof is in hand, so the samples it describes are cut
           * out of the bytes already there (a reader that waits for the whole box
           * shows nothing to the player, which then stops appending: measured TV
           * 25/12, a 28.6 MB mdat stopped at 18.2 MB -> zero frames, frozen). */
          if (h.type === "mdat" && this._moof) part = { hdr: h.hl, size: h.size };
          break;
        }
        work.push({ type: h.type, bytes: this._in.subarray(off, off + h.size) });
        off += h.size;
        continue;
      }
      /* RESYNC: invalid header = misaligned stream (reset in the middle of a box,
       * truncated segment...): look for the next plausible box and drop what
       * precedes it. Without it `_in` grew without end (measured TV 24/12: 125 MB). */
      let j = -1;
      const bb = this._in;
      for (let k = off + 1; k + 8 <= bb.length; k++) {
        const ti = ((bb[k + 4] << 24) | (bb[k + 5] << 16) | (bb[k + 6] << 8) | bb[k + 7]) >>> 0;
        if (!ANCHORI[ti]) continue;
        const h2 = boxHdr(bb, k);
        if (h2 && h2.size >= 8 && h2.size <= (bb.length - k) + waitFor(h2)) { j = k; break; }
      }
      if (j < 0) break;                                  // nothing usable for now
      dropped += j - off; nres++;
      off = j;
    }
    if (dropped) {
      this._emit({ ev: "resync", k: this._kind, drop: dropped, n: nres, rest: this._in.length - off,
                   head: hexs(this._in, 16) });
      this._anom("resync", { k: this._kind, drop: dropped });
    }
    if (off > 0) this._inDrop(off);
    /* `_in` never grows without end: when what remains does NOT begin with a
     * plausible header and exceeds RESYNC_W, keep only the tail. A valid but
     * incomplete header is kept (box in progress). */
    let bok = false;
    if (this._in.length > RESYNC_W) {
      const hh = boxHdr(this._in, 0);
      bok = !!(hh && hh.size >= 8 && printable4(hh.type) && hh.size <= this._in.length + waitFor(hh));
    }
    if (!bok && this._in.length > RESYNC_W) {
      const d = this._in.length - 16;
      const hh = boxHdr(this._in, 0);
      /* what was thrown away: the announced box (if any) says WHY — a legible
       * type with an absurd size is a real box we refused, garbage is garbage. */
      this._emit({ ev: "resync", k: this._kind, drop: d, hard: 1, moof: !!this._moof,
                   ep: this._epoch, type: hh && printable4(hh.type) ? hh.type : "",
                   size: hh ? hh.size : -1, head: hexs(this._in, 24) });
      this._inDrop(d);
      this._anom("resync", { k: this._kind, drop: d, hard: 1 });
    }
    for (let i = 0; i < work.length; i++) {
      if (this._ms._destroyed || this._epoch !== ep) return null;   // reset during the segment
      this._box(work[i].type, work[i].bytes, ep);
    }
    /* the partial mdat starts at 0 of `_in` now (the boxes before it were sliced
     * off): feed the samples whose data is complete. */
    if (part && !this._ms._destroyed && this._epoch === ep) {
      const a = this._arenaStart(part);
      if (a) return this._partialArena(ep);
      return this._partialMdat(part.hdr, ep);
    }
    return null;
  }

  /* ---- segment arenas ------------------------------------------------------
   * A frame's data is a VIEW into one buffer holding [moof][mdat] for the whole
   * segment, instead of a copy per frame. Measured on the TV 27/12 (2160p60
   * HDR): an append of 20 MB spent 164 ms of the renderer thread in
   * Uint8Array.slice() per frame (90 fresh allocations, ~0.1 GB/s) — one 200 ms
   * long task every 1.4 s, fps 45-50; the same bytes memcpy'ed into a recycled
   * buffer cost ~20 ms. The arena goes back to `_arenaPool` when the last frame
   * pointing into it leaves the buffer (buffer.js onDrop -> _releaseArena). */
  _newArena(size) {
    const pool = this._arenaPool;
    let best = -1;
    for (let i = 0; i < pool.length; i++)
      if (pool[i].length >= size && (best < 0 || pool[i].length < pool[best].length)) best = i;
    if (best >= 0) { const b = pool.splice(best, 1)[0]; return { buf: b, n: 0, fill: 0, end: size }; }
    pool.length = 0;                  // none fits: they would only clog the pool
    return { buf: new Uint8Array(size), n: 0, fill: 0, end: size };
  }
  _releaseArena(f) {
    const a = f && f.arena;
    if (!a) return;
    f.arena = null;
    if (a.n > 0 && --a.n === 0 && a.buf) {
      const pool = this._arenaPool, b = a.buf;
      if (b.length <= ARENA_MAX) {
        if (pool.length < ARENA_POOL) pool.push(b);
        else {
          /* full: keep the bigger one (segments vary 14-21 MB in 4K) */
          let sm = 0;
          for (let i = 1; i < pool.length; i++) if (pool[i].length < pool[sm].length) sm = i;
          if (b.length > pool[sm].length) pool[sm] = b;
        }
      }
      a.buf = null;
    }
  }
  /* The mdat announced (part.size) arrives in pieces and its moof is in hand:
   * take an arena of the exact size, copy [moof][bytes received so far] into it
   * and let the next appends fill it (null = not applicable, old path). */
  _arenaStart(part) {
    const moof = this._moof;
    if (!moof || !part || !(part.size > 0) || part.size > ARENA_MAX) return null;
    const D = demuxOf(this._ms);
    if (!D.parseMoof) return null;                 // custom demux: historical path
    if (!this._moofTbl) {
      /*@dev*/ const __m0 = __now(); /*@/dev*/
      const t = D.parseMoof(moof);
      /*@dev*/ __step("moof", __now() - __m0); /*@/dev*/
      if (t.error) return null;
      this._moofTbl = t;
    }
    const moofLen = moof.length, got = Math.min(this._in.length, part.size);
    /*@dev*/ const __a0 = __now(); /*@/dev*/
    const a = this._newArena(moofLen + part.size);
    a.buf.set(moof, 0);
    if (got > 0) a.buf.set(this._in.subarray(0, got), moofLen);
    /*@dev*/ __step("ar", __now() - __a0); /*@/dev*/
    a.fill = moofLen + got;
    a.moofLen = moofLen;
    this._ar = a; this._arTbl = this._moofTbl;
    this._moof = null; this._moofTbl = null;
    /* `_in` is free again. Keep its capacity buffer only when it is SMALL (the
       moof-sized one, reused by every segment): a big one would sit there for
       nothing now that the mdat lives in the arena (measured TV 27/12: keeping a
       20 MB `_inCap` cost 40 MB of RSS). */
    if (this._inCap && this._inCap.length > 1048576) { this._inCap = null; this._in = new Uint8Array(0); }
    else this._in = this._in.subarray(this._in.length);
    return a;
  }
  /* Fast path for a segment that arrives in ONE append (2160p60: 16-30 MB in a
   * single appendBuffer): copy [moof][mdat] straight into an arena — one memcpy
   * instead of two (_in, then the arena). Returns the bytes after the segment,
   * `null` when it does not apply (caller falls back to the normal path). */
  _wholeSegment(u8, ep) {
    if (this._in.length || u8.length < 16) return undefined;
    const h1 = boxHdr(u8, 0);
    if (!h1 || h1.type !== "moof" || h1.size < 8 || h1.size > u8.length) return undefined;
    const o2 = h1.size;
    if (o2 + 8 > u8.length) return undefined;
    const h2 = boxHdr(u8, o2);
    if (!h2 || h2.type !== "mdat" || h2.size < 8 || o2 + h2.size > u8.length) return undefined;
    const D = demuxOf(this._ms);
    if (!D.parseMoof) return undefined;
    const moof = u8.subarray(0, o2);
    /*@dev*/ const __m0 = __now(); /*@/dev*/
    const tbl = D.parseMoof(moof);
    /*@dev*/ __step("moof", __now() - __m0); /*@/dev*/
    if (tbl.error) return undefined;
    const total = o2 + h2.size;
    /*@dev*/ const __a0 = __now(); /*@/dev*/
    const a = this._newArena(total);
    a.buf.set(u8.subarray(0, total), 0);
    a.fill = a.end = total;
    /*@dev*/ __step("ar", __now() - __a0); /*@/dev*/
    this._arenaFeed(tbl, a, ep, true);
    return total < u8.length ? u8.subarray(total) : null;
  }
  /* Bytes of the announced mdat: copy what fits into the arena, feed the samples
   * that became complete; returns what is left of `u8` once the mdat is closed. */
  _fillArena(u8, ep) {
    const a = this._ar;
    const take = Math.min(a.end - a.fill, u8.length);
    /*@dev*/ const __a0 = __now(); /*@/dev*/
    if (take > 0) { a.buf.set(u8.subarray(0, take), a.fill); a.fill += take; }
    /*@dev*/ __step("ar", __now() - __a0); /*@/dev*/
    if (a.fill >= a.end) {                          // mdat complete: last samples
      const tbl = this._arTbl;
      this._ar = null; this._arTbl = null;
      this._arenaFeed(tbl, a, ep, true);
      return take < u8.length ? u8.subarray(take) : null;
    }
    this._partialArena(ep);
    return take < u8.length ? u8.subarray(take) : null;
  }
  _partialArena(ep) {
    const a = this._ar;
    if (!a || this._epoch !== ep) return null;
    this._feedTbl(this._arTbl, a.buf, 0, a.fill, ep, true, a);
    return null;
  }

  _box(type, bytes, ep) {
    if (type === "moov") return this._init(bytes);
    /* the moof is copied (a few KB): `bytes` is a view on `_in`, which is reused */
    if (type === "moof") {
      if (this._moof) this._mdatFed = 0;         // previous moof never got its mdat
      this._moof = bytes.slice(); this._moofTbl = null; return;
    }
    if (type === "mdat") {
      if (!this._moof) {
        this._emit({ ev: "no-moof", k: this._kind });
        this._anom("no-moof", { k: this._kind });
        return;
      }
      const moof = this._moof, tbl = this._moofTbl;
      this._moof = null; this._moofTbl = null;
      /* Table path (built-in mp4 demux): the samples are cut where they lie —
       * no copy of the segment (see _feedTbl). A custom demux keeps the
       * historical concatenation. */
      const D = demuxOf(this._ms);
      if (tbl) return this._segmentTbl(tbl, moof, bytes, ep);
      if (D.parseMoof) {
        /*@dev*/ const __m0 = __now(); /*@/dev*/
        const t = D.parseMoof(moof);
        /*@dev*/ __step("moof", __now() - __m0); /*@/dev*/
        if (!t.error) return this._segmentTbl(t, moof, bytes, ep);
      }
      const seg = cat(moof, bytes);              // moof at offset 0 (dataOffset relative to the moof)
      return this._segment(seg, ep);
    }
    return;                                    // ftyp, styp, sidx, ssix, prft, emsg, free, skip…
  }

  /* MSE init = ftyp + moov (no sidx): one track per SourceBuffer. */
  _init(moovBytes) {
    const info = demuxOf(this._ms).parseInit(moovBytes);
    if (info.error) {
      this._emit({ ev: "init-error", k: this._kind, m: info.error });
      this._anom("init-err", { k: this._kind, m: info.error });
      return;
    }
    this._applyInit(info);
  }
  /* Track creation from a track description (mp4 or demuxer): all the
   * codec/extradata/mime knowledge lives in the reader (EmssTrackReader.mount). */
  _applyInit(info) {
    /* 2nd init on the same SourceBuffer (quality change / new track): EMSS does
     * not change track on an open source. Same format -> keep going; otherwise
     * report and touch nothing. */
    if (this._info) {
      const same = this._info.codec === info.codec &&
                   this._info.width === info.width && this._info.height === info.height;
      this._emit({ ev: "reinit", k: this._kind, same: !!same, codec: info.codec,
                   w: info.width, h: info.height });
      if (same) this._timescale = info.timescale || 1;
      return;
    }
    this._info = info;
    this._timescale = info.timescale || 1;
    this._emit({ ev: "init", k: this._kind, codec: info.codec, tid: info.trackId,
                 w: info.width, h: info.height, ch: info.channels, rate: info.rate,
                 ts: info.timescale, dur: r2(info.duration), x: info.extradata.length });
    if (!this._ms._emss) return;
    const self = this;
    if (this._reader) return;
    const r = new EmssTrackReader({
      kind: this._kind,
      buffer: this._buf,
      source: this._ms._emss,
      platform: this._ms._platform,
      clock: () => self._ms._clock(),
      log: (e) => { self._rlog(e); },
      maxFeedAhead: numOf(this._ms.opt, "maxFeedAhead"),
      drainMaxMs: numOf(this._ms.opt, "drainMaxMs"),
      fps: numOf(this._ms.opt, "fps"),
      canNudge: true
    });
    this._reader = r;
    r.mount({
      codec: info.codec, codecString: info.codecString || codecOf(this._mime),
      width: info.width | 0, height: info.height | 0,
      channels: info.channels | 0, rate: info.rate | 0,
      timescale: info.timescale || 1, duration: info.duration || 0,
      extradata: info.extradata, annexb: !!info.annexb
    });
    if (!r.trackId) { this._reader = null; return; }       // track refused by the platform
    this._ms._maybeOpen();
  }

  /* Reader log (emss-reader.js) -> the library event stream (neutral names). The
   * reader's own event names are kept; its seek target `t` is exposed as `tt`
   * (so it never collides with a timestamp). */
  _rlog(e) {
    if (!e) return;
    /* A seek announced by the platform: the page will re-append on ANOTHER time
     * base. The WebM/TS demuxers hold sampling state that must be reset — the page
     * calls abort() for video but NOT for audio (measured TV 24/12, journal 54).
     * NOT for MP4 though: emptying `_in` in the middle of a box loses the end of
     * the segment being appended (11 MB dropped). */
    if (e.ev === "seek" && !this._mp4mode) this._reset("seek");
    const o = {};
    for (const k in e) { if (k === "ev" || k === "t") continue; o[k] = e[k]; }
    if (e.t !== undefined) o.tt = e.t;
    o.ev = e.ev;
    this._emit(o);
    if (READER_ANOM[e.ev]) this._anom(e.ev, e);
  }
  /* A segment (moof + mdat) -> samples -> frame buffer. `_mdatFed` = how many of
   * its samples the partial path (_partialMdat) already fed: only the
   * remainder is fed here (no duplicate). */
  _segment(seg, ep) {
    const r = demuxOf(this._ms).parseSegment(seg);
    if (r.error) {
      this._emit({ ev: "segment-error", k: this._kind, m: r.error });
      this._anom("seg-err", { k: this._kind, m: r.error });
      return;
    }
    if (this._segDbg < 4) {                       // first 4 segments of the epoch
      this._segDbg++;
      const s0 = (r.samples || [])[0];
      this._emit({ ev: "segment", k: this._kind, n: (r.samples || []).length, ep: this._epoch,
                   t0: s0 ? r2(s0.dts / (this._timescale || 1)) : null, key: s0 ? !!s0.key : null });
    }
    const fed = this._mdatFed | 0;
    this._mdatFed = 0;
    this._feed((r.samples || []).slice(fed), this._timescale || 1, ep);
  }

  /* An mdat that is still arriving: the moof is in hand, so the samples it
   * describes are cut out of the bytes already received (parseSegment marks a
   * sample whose data runs past them `trunc`). The complete ones are fed now,
   * the rest waits in `_in` for the next append; when the box is complete
   * `_segment` feeds only the remainder (`_mdatFed`). */
  /* Samples of a moof table that are complete in `src` (the mdat box as received;
   * `total` = length of the moof + bytes in hand): `_mdatFed` = how many the
   * partial path already handed over, only the rest is fed. The data are views on
   * `src` and _feed() copies each frame (a frame must not pin the segment). */
  _feedTbl(tbl, src, base, total, ep, part, arena) {
    const samples = tbl.samples || [];
    let k = 0;
    while (k < samples.length && samples[k].off - base + samples[k].size <= total) k++;
    const fed = this._mdatFed | 0;
    if (k <= fed) return 0;
    this._mdatFed = k;
    if (part && this._mpDbg < 6) {
      this._mpDbg++;
      this._emit({ ev: "mdat-part", k: this._kind, got: k, of: samples.length, avail: total - base });
    }
    const out = new Array(k - fed);
    for (let i = fed; i < k; i++) {
      const s = samples[i], o = s.off - base;
      const f = { dts: s.dts, dur: s.dur, key: s.key, data: src.subarray(o, o + s.size) };
      if (arena) f.arena = arena;                 // a view: the arena keeps the bytes
      out[i - fed] = f;
    }
    if (arena) arena.n += out.length;
    this._feed(out, this._timescale || 1, ep, !!arena);
    return k;
  }
  /* Feed a segment that lives in an arena ([moof][mdat] at 0): the samples
   * `_mdatFed` does not cover yet are cut where they lie. */
  _arenaFeed(tbl, a, ep, done) {
    const samples = tbl.samples || [];
    if (done && this._segDbg < 4) {               // first 4 segments of the epoch
      this._segDbg++;
      const s0 = samples[0];
      this._emit({ ev: "segment", k: this._kind, n: samples.length, ep: this._epoch,
                   t0: s0 ? r2(s0.dts / (this._timescale || 1)) : null, key: s0 ? !!s0.key : null });
    }
    this._feedTbl(tbl, a.buf, 0, a.fill, ep, !done, a);
    if (done) this._mdatFed = 0;
    return null;
  }
  /* A complete segment in one append: [moof][mdat] is copied once into an arena
   * from the pool (one memcpy, no per-frame allocation) and fed from there. */
  _segmentTbl(tbl, moof, bytes, ep) {
    const moofLen = moof ? moof.length : 0;
    const a = this._newArena(moofLen + bytes.length);
    if (moof) a.buf.set(moof, 0);
    a.buf.set(bytes, moofLen);
    a.fill = a.end = moofLen + bytes.length;
    return this._arenaFeed(tbl, a, ep, true);
  }
  _partialMdat(hdr, ep) {
    if (this._epoch !== ep || !this._moof) return null;
    const avail = this._in.length;
    if (avail <= hdr) return null;                 // header alone: no payload yet
    const D = demuxOf(this._ms);
    /* Built-in mp4 demux: the moof table is read ONCE (moof and mdat lengths are
     * announced in the moof), and the complete samples are cut straight out of
     * `_in` — no concatenation, no re-parse per append (TV 27/12: a 17 MB mdat
     * in ~20 pieces cost 2.6 cores of WebView in 2160p60 HDR). */
    if (D.parseMoof) {
      if (!this._moofTbl) {
        /*@dev*/ const __m0 = __now(); /*@/dev*/
        const t = D.parseMoof(this._moof);
        /*@dev*/ __step("moof", __now() - __m0); /*@/dev*/
        if (t.error) {
          if (this._mpDbg < 6) {
            this._mpDbg++;
            this._emit({ ev: "segment-error", k: this._kind, m: t.error, part: 1 });
            this._anom("seg-err", { k: this._kind, m: t.error });
          }
          this._moofTbl = { samples: [], bad: 1 };
          return null;
        }
        this._moofTbl = t;
      }
      if (this._moofTbl.bad) return null;
      this._feedTbl(this._moofTbl, this._in, this._moof.length, this._moof.length + avail, ep, true);
      return null;
    }
    const seg = cat(this._moof, this._in);         // moof at 0, then the mdat box as received
    const r = D.parseSegment(seg);
    if (r.error) {
      this._emit({ ev: "segment-error", k: this._kind, m: r.error, part: 1 });
      this._anom("seg-err", { k: this._kind, m: r.error });
      return null;
    }
    const samples = r.samples || [];
    let k = 0;
    while (k < samples.length && !samples[k].trunc) k++;   // complete ones are a prefix
    const fed = this._mdatFed | 0;
    if (k <= fed) return null;
    this._mdatFed = k;
    if (this._mpDbg < 6) {
      this._mpDbg++;
      this._emit({ ev: "mdat-part", k: this._kind, got: k, of: samples.length, avail: avail });
    }
    this._feed(samples.slice(fed, k), this._timescale || 1, ep);
    return null;
  }

  /* Demuxed samples -> frames in SECONDS on the MediaSource timeline -> buffer.
   * No packet is pushed here: the reader (EmssTrackReader) does it at the pace
   * of the clock, and the overlap / append-window / timestampOffset rules are
   * the buffer's. The timeline is the MEDIA one, taken as it comes: the player
   * commands (its clock is the reference), nothing is rebased. */
  _feed(samples, ts, ep, owned) {
    if (!samples || !samples.length) return null;
    if (this._ms._destroyed || this._epoch !== ep) return null;
    if (!this._segOnce) {
      this._segOnce = true;
      this._emit({ ev: "segment-first", k: this._kind, n: samples.length,
                   t0: r2(samples[0].dts / ts), dur: r2(samples[0].dur / ts), key: !!samples[0].key });
    }
    const out = [];
    /*@dev*/ const __f0 = __now(); /*@/dev*/
    for (let i = 0; i < samples.length; i++) {
      const sm = samples[i];
      let pts = sm.dts / ts;
      if (pts < 0) pts = 0;                      // audio pre-roll: the platform dislikes PTS < 0
      /* `owned`: the data is a view into an ARENA (one buffer for the segment,
       * released when its last frame goes: see _newArena) — no copy. Otherwise
       * (custom demux, webm/ts backends) the frame is COPIED: `sm.data` may be a
       * view on a buffer the demuxer reuses. */
      let dta = sm.data;
      if (!owned && dta && dta.length) dta = dta.slice();
      const f = { pts: pts, dts: pts, dur: sm.dur / ts, key: !!sm.key, data: dta };
      if (sm.arena) f.arena = sm.arena;
      out.push(f);
    }
    /*@dev*/ __step("copy", __now() - __f0); const __b0 = __now(); /*@/dev*/
    const r = this._buf.append(out, {
      timestampOffset: this._tsOff,
      appendWindowStart: this._awS === undefined ? -Infinity : this._awS,
      appendWindowEnd: this._awE === undefined ? Infinity : this._awE
    });
    /*@dev*/ __step("buf", __now() - __b0); /*@/dev*/
    if ((r.overlap || r.window) && this._bdDbg < 4) {
      this._bdDbg++;
      this._emit({ ev: "feed-drop", k: this._kind, add: r.added, ov: r.overlap, win: r.window });
    }
    /* ANOMALY: a whole batch dropped (the page appends a range we believe we
     * already hold). Traced with the requested pts range, once per 2 s.
     * A batch is only "all dropped" when it SPANS something: one duplicated
     * audio frame (at == to, n 1) fired mse-bufdrop-all as an error five times
     * in one minute of playback (TV 26/12). */
    if (r.overlap && !r.added) {
      const last = out[out.length - 1];
      const span = out.length > 1 ? (last.pts + (last.dur || 0) - out[0].pts) : 0;
      const now = Date.now();
      if (span > 0.5 && (!this._ovAt || now - this._ovAt > 2000)) {
        this._ovAt = now;
        this._anom("bufdrop-all", { k: this._kind, ov: r.overlap, at: r2(out[0].pts),
                                    to: r2(last.pts), n: out.length, span: r2(span) });
      }
    }
    /* ANOMALY: a frame duration capped by the buffer = a demuxer gave a giant gap
     * (position jump without reset): the hole looked buffered (freeze 23/12). */
    if (r.dur) {
      this._anom("dur-big", { k: this._kind, n: r.dur, at: r2(out[0].pts),
                              dmax: r2(this._buf.stats().maxDur) });
    }
    if (this._reader) this._reader.tick();
    return r;
  }

  /* End of stream: flush the demuxer into the buffer, then appendEndOfTrack* of
   * the track (a later seek revives it: doc/emss-player.md §5.3). */
  async _end() {
    if (this._ended || this._eot) return;
    this._ended = true;
    try { await this._chain; } catch (e) {}
    if (this._backend && this._backend.flush) {
      try { this._runEvents(this._backend.flush(), this._epoch); } catch (e) {}
    }
    if (this._reader) {
      try { await this._reader.endOfTrack(); } catch (e) {}
      /* the drain can outlive the track (a seek, a destroy, a newer source):
       * _reader is null by then — reading it threw in _end() (TV suite 27/12) */
      this._eot = !!(this._reader && this._reader._eot);
    }
  }
}

/* ---------- MP4 boxes: header, resync anchors, bounds ---------- */
/* Box header at offset i: { size, type } or null when unreadable (size 1 = large
 * size, 0 = until the end of the buffer). */
function boxHdr(b, i) {
  if (b.length - i < 8) return null;
  let size = u32(b, i);
  const type = fourcc(b, i + 4);
  let hl = 8;
  if (size === 1) {
    if (b.length - i < 16) return null;
    size = u32(b, i + 8) * 4294967296 + u32(b, i + 12);
    hl = 16;
  } else if (size === 0) size = b.length - i;
  const anc = !!ANCHORI[((b[i + 4] << 24) | (b[i + 5] << 16) | (b[i + 6] << 8) | b[i + 7]) >>> 0];
  return { size: size, type: type, hl: hl, anc: anc };
}
function printable4(s) {
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c < 0x20 || c > 0x7e) return false; }
  return true;
}
/* Resync anchors (fourcc as integers, to scan fast): a plausible size AND a known
 * box type. moof mdat styp sidx moov ftyp free prft emsg ssix */
const ANCHORI = { 1836019558: 1, 1835295092: 1, 1937013104: 1, 1936286840: 1,
                  1836019574: 1, 1718909296: 1, 1718773093: 1, 1886545524: 1,
                  1701671783: 1, 1936943480: 1 };
const MAX_WAIT = 32 * 1048576;            // beyond this, an unknown box announcing a size will never arrive
/* A box we RECOGNISE (moof/mdat/styp/sidx…) announces far more: a 2160p60 segment
 * is ONE mdat of 40-60 MB at 90 Mbps. Measured TV 26/12: the mdat was announced
 * ~55 MB while only ~2 MB had arrived -> the header failed the MAX_WAIT test, the
 * anchor scan found nothing in the payload, and `resync hard` threw the whole
 * segment away — 11 times, 34.9 MB in 51 s, 50 s frozen at ct 894.51. The bound
 * only exists to stop an endless wait on an absurd size. */
const MAX_WAIT_BIG = 128 * 1048576;
const RESYNC_W = 1048576;                 // beyond this, a stream with no header is dropped
/* Segment arenas (see _newArena): a buffer is pooled for reuse only up to this
 * size (a 2160p60 segment is 10-30 MB) and at most this many are kept — the
 * rest goes back to the JS heap. */
const ARENA_MAX = 64 * 1048576;
const ARENA_POOL = 2;
/* How long a box of this header may still be incomplete and be waited for. */
function waitFor(h) { return h && h.anc ? MAX_WAIT_BIG : MAX_WAIT; }





