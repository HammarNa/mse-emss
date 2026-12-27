// mse-emss/src/source.js — the MSE MediaSource façade over one EMSS source.
//
// One instance per media: it owns the platform Source
// (tizentvwasm.ElementaryMediaStreamSource), the <video> binding, the pump
// (50 ms + playbackpositionchanged), the resume coordinator and the
// SourceBuffers (one per codec, see source-buffer.js).
//
// EMSS is MONO-INSTANCE: creating a source destroys the previous one.

import { Ev } from "./events.js";
import { MseEmssSourceBuffer } from "./source-buffer.js";
import { isTypeSupported } from "./capabilities.js";
import { coordSeek, coordPlain, alignTracks, stallSkip, stallAnchor } from "./coordinator.js";
import { numOf, keepBehindOf, keepAheadOf, platformOf, logOf } from "./options.js";

const r2 = (x) => Math.round((+x || 0) * 100) / 100;
const errstr = (e) => String((e && e.message) || e).slice(0, 160);

let MSCNT = 0;
export const SOURCES = [];
let CUR = null;

export class MseEmssSource extends Ev {
  constructor(video, opts) {
    super();
    this.opt = opts || {};
    this._video = video || null;          // null in install() mode: bound by video.src
    this._state = "closed";
    this._eosPending = false;
    this._sbs = [];
    this._url = null;
    this._opened = false;
    this._opening = false;
    this._destroyed = false;
    this._tracks = 0;
    this._emss = null;
    this._dur = undefined;               // duration asked by the page (MSE)
    this._cT = null; this._cP = null; this._cAt = 0;   // last resume point decided
    this._cWKey = null; this._cWAt = 0; this._cWN = 0;  // forward nudges
    this._cAN = 0; this._afN = 0;                        // alignments
    this._cWT = null;                                    // target traced in coord-wait
    this._cMark = null; this._cMarkAt = 0; this._skipAt = 0; this._skipN = 0;
    this._iv = null;
    this._anomC = {}; this._anomN = 0;
    this._platform = platformOf(this.opt);
    const T = this._platform;
    /* EMSS is mono-instance: a 2nd MediaSource must FIRST destroy the previous
     * one — otherwise both sources share the same wasm singleton. */
    if (CUR && CUR !== this) { try { CUR._destroy(true); } catch (e) {} }
    CUR = this;
    this._id = ++MSCNT;
    SOURCES.push(this);
    this._emit({ ev: "source-new", n: this._id });
    if (!T || !T.ElementaryMediaStreamSource) {
      this._emit({ ev: "source-no-emss" });
      return;
    }
    try {
      this._emss = new T.ElementaryMediaStreamSource("latency-mode-normal", "rendering-mode-media-element");
    } catch (e) {
      try { this._emss = new T.ElementaryMediaStreamSource("normal"); }
      catch (e2) { this._emit({ ev: "source-no-emss", m: errstr(e2) }); }
    }
    if (!this._emss) return;
    const self = this;
    try {
      this._emss.addEventListener("error", (e) => {
        self._emit({ ev: "source-error", code: e && e.error, m: errstr(e && (e.message || e.error)) });
      });
      /* playback position moves: the reader pushes what the buffer holds */
      this._emss.addEventListener("playbackpositionchanged", () => { self._tick(); });
    } catch (e) {}
    this._watch();
  }

  /* ---------- trace ---------- */
  _emit(o) {
    const lg = logOf(this.opt);
    if (!lg) return;
    try { lg(o); } catch (e) {}
  }
  /* Anomaly: counted per kind, kept in diagnostics(), emitted as ev "anomaly". */
  _anom(kind, o) {
    this._anomN++;
    this._anomC[kind] = (this._anomC[kind] | 0) + 1;
    const e = { ev: "anomaly", kind: kind, n: this._anomC[kind] };
    if (o) for (const k in o) {
      /* an event of the reader copied here (`append-full`, `eos-gap`…) keeps its
       * own `ev`/`kind`: without this the anomaly went out named like the event
       * and the journal (dev probe: `e.ev === "anomaly"`) never saw it as one */
      if (k === "ev" || k === "kind") continue;
      e[k] = (typeof o[k] === "number") ? Math.round(o[k] * 1000) / 1000 : o[k];
    }
    this._emit(e);
  }
  /* ---------- the element and the clock ---------- */
  _videoOf() {
    if (this._video) return this._video;
    try {
      if (typeof document !== "undefined" && document.querySelector) this._video = document.querySelector("video");
    } catch (e) {}
    return this._video;
  }
  _clock() {
    const v = this._videoOf();
    return (v && isFinite(v.currentTime)) ? +v.currentTime : 0;
  }

  get readyState() { return this._state; }
  get url() { return this._url; }
  get sourceBuffers() { return this._sbs.slice(); }
  get activeSourceBuffers() { return this._sbs.slice(); }
  get duration() { return this._dur === undefined ? NaN : this._dur; }
  set duration(v) { this._dur = Number(v); this._applyDur(); }

  /* emss.duration is written only AFTER open(): set on a non-opened source it
   * freezes the TV (measured 22/12). Kodi: source duration + 1 s. */
  _applyDur() {
    if (!this._opened || !this._emss || this._dur === undefined) return;
    try { this._emss.duration = (isFinite(this._dur) && this._dur > 0) ? this._dur + 1 : Infinity; } catch (e) {}
  }

  /* Attaching is asynchronous: the EMSS source goes to 'closed' once the platform
   * took it; that is the sourceopen of the MSE contract. */
  _watch() {
    const self = this;
    let n = 0;
    const iv = setInterval(() => {
      n++;
      if (self._destroyed || !self._emss) { clearInterval(iv); return; }
      const rs = self._emss.readyState;
      if (rs === "closed" && self._state === "closed") {
        clearInterval(iv);
        self._state = "open";
        self._emit({ ev: "source-open", rs: rs });
        self._fire("sourceopen", {});
        if (!self._iv) {
          const tickMs = numOf(self.opt, "tickMs");
          self._iv = setInterval(() => { self._tick(); }, tickMs);
        }
      } else if (n > 400) clearInterval(iv);
    }, 50);
  }

  /* ---------- the reader loop ----------
   * 50 ms + on every playbackpositionchanged:
   *   - each track pushes from ITS buffer up to ct + maxFeedAhead;
   *   - a clock REWIND alone is NOT treated as a seek (the platform always
   *     announces its own: trackclosed -> session -> seek -> trackopen);
   *   - bounded memory: anything played more than keepBehind seconds ago leaves
   *     the buffer (plus the page's remove(), which really removes). */
  _tick() {
    if (this._destroyed) return;
    const ct = this._clock();
    /* A jump of the clock (|Δ| > 2 s between two 50 ms ticks) IS a seek, whatever
     * the order of the platform's events: its 'seek' event can arrive after this
     * tick, and the "cursor lagging" detector below then compared the NEW ct with
     * the OLD cursor (bench seek-far 26/12: mse-stall sev error, ct 299.06,
     * nx 20.7, fr 2339 — a false alarm on the evening's only error entry). */
    const jump = isFinite(this._ctPrev) && Math.abs(ct - this._ctPrev) > 2;
    this._ctPrev = ct;
    /* position before the seek (give-up direction: backward / forward) */
    let anyPend = false;
    for (let q = 0; q < this._sbs.length; q++) {
      const rq = this._sbs[q]._reader;
      if (rq && rq._pendingSeek !== null) { anyPend = true; break; }
    }
    if (!anyPend) this._ctBefore = ct;
    const kb = keepBehindOf(this.opt), kaT = keepAheadOf(this.opt);
    for (let i = 0; i < this._sbs.length; i++) {
      const sb = this._sbs[i], r = sb._reader;
      if (!r) continue;
      r.tick();
      /* ANOMALY "cursor lagging": the reader has frames to serve but its cursor
       * stayed > 3 s behind the clock FOR 1.25 s (25 ticks). A seek whose 'seek'
       * event has not been dispatched yet must not be reported (`jump` above, and
       * the 25 ticks absorb a late event). Traced then once per 5 s. */
      const lagging = sb._buf.length && r._isOpen && r._pendingSeek === null && !jump && ct - r._next > 3;
      if (lagging) {
        sb._stkN = (sb._stkN | 0) + 1;
        if (sb._stkN === 25 || (sb._stkN > 25 && (sb._stkN - 25) % 100 === 0)) {
          this._anom("stall", { k: sb._kind, ct: r2(ct), nx: r2(r._next), fr: sb._buf.length, rs: r._isOpen });
        }
      } else if (sb._stkN) sb._stkN = 0;
      /* ANOMALY "seek target blocked": pending for more than 5 s. */
      if (r._pendingSeek !== null) {
        if (!sb._skAt) sb._skAt = Date.now();
        else if (Date.now() - sb._skAt > 5000 && !sb._skLog) {
          sb._skLog = 1;
          this._anom("seek-blocked", { k: sb._kind, tt: r2(r._pendingSeek), ct: r2(ct),
                                       has: sb._buf.covers(r._pendingSeek) ? 1 : 0 });
        }
      } else { sb._skAt = 0; sb._skLog = 0; }
      if (kb > 0 && ct - kb > 0) {
        const ev = sb._buf.evictBefore(ct - kb);
        if (ev.removed && !sb._evOnce) {
          sb._evOnce = 1;
          this._emit({ ev: "evict", k: sb._kind, n: ev.removed, before: r2(ct) });
        }
      }
      /* FORWARD bound (DEV flag keepAhead, default 0 = no trim). */
      if (sb._buf.length && kaT > 0) {
        let base = ct;
        if (r._pendingSeek !== null && r._pendingSeek > base) base = r._pendingSeek;
        const lim = base + kaT;
        const tr = sb._buf.end > lim + 1 ? sb._buf.trimAfter(lim) : null;
        if (tr && tr.removed) {
          sb._trN = (sb._trN | 0) + 1;
          if (sb._trN < 4 || sb._trN % 50 === 0) {
            this._emit({ ev: "trim-ahead", k: sb._kind, n: tr.removed,
                         mb: Math.round(tr.bytes / 1048576), at: r2(lim) });
            this._anom("trim-ahead", { k: sb._kind, n: tr.removed, mb: Math.round(tr.bytes / 1048576) });
          }
        }
      }
    }
    coordSeek(this, ct);
    alignTracks(this);
    stallSkip(this, ct);
    stallAnchor(this, ct);
  }
  /* open(): inits arrive through separate SourceBuffers: wait until EVERY created
   * SourceBuffer has its track (cap 1500 ms) before opening — the video init can
   * come well after the audio init (measured TV 23/12: fixed 250 ms ->
   * addVideoTrack refused, "only when ElementaryMediaStreamSource is in the closed
   * state", video track lost). */
  _maybeOpen() {
    if (this._opening || this._opened || this._destroyed || !this._emss) return;
    this._opening = true;
    this._tracks = 1;
    const self = this, t0 = Date.now();
    (function attempt() {
      if (self._destroyed || !self._emss) return;
      let missing = 0;
      for (let i = 0; i < self._sbs.length; i++) if (!self._sbs[i]._reader) missing++;
      if (missing && Date.now() - t0 < 1500) { setTimeout(attempt, 100); return; }
      self._opened = true;
      try {
        const p = self._emss.open();
        if (p && p.then) p.then(() => {
          self._emit({ ev: "emss-open", rs: self._emss.readyState });
          self._applyDur();
          self._tick();
        }, (e) => { self._emit({ ev: "source-open-error", m: errstr(e) }); });
      } catch (e) { self._emit({ ev: "source-open-error", m: errstr(e) }); }
    })();
  }

  addSourceBuffer(mime) {
    if (!isTypeSupported(mime, this.opt, (e) => this._emit(e)))
      throw new DOMException("Not supported: " + mime, "NotSupportedError");
    const sb = new MseEmssSourceBuffer(this, mime);
    this._sbs.push(sb);
    this._emit({ ev: "sb-add", mime: mime });
    return sb;
  }

  removeSourceBuffer(sb) {
    const i = this._sbs.indexOf(sb);
    if (i >= 0) this._sbs.splice(i, 1);
  }

  endOfStream() {
    const self = this;
    /* The page calls endOfStream() TWICE at the end of a video (TV 26/12: two
     * `eos`, two `source-ended`). The state only becomes "ended" once the tracks
     * are drained, so the second call used to re-arm the whole chain. */
    if (this._state === "ended" || this._eosPending) return;
    this._eosPending = true;
    this._emit({ ev: "eos", n: this._sbs.length });
    this._sbs.reduce((q, sb) => q.then(() => sb._end()), Promise.resolve()).then(() => {
      self._eosPending = false;
      if (self._destroyed) return;
      self._state = "ended";
      /* Where each track really ends. endOfStream() comes when the page sees the
       * duration covered, but a track may stop earlier — TV 26/12: video ended at
       * 314.80, audio at 309.72, so the last 5 s played silent (the page never
       * appended the audio tail after its own endOfStream). */
      const at = [];
      for (let i = 0; i < self._sbs.length; i++) {
        const st = self._sbs[i]._buf.stats();
        const rr = self._sbs[i]._reader;
        /* nx = where the track really stopped (the cursor the platform got) :
         * `end` alone is the buffer end and hid a drain that gave up (TV 27/12 :
         * buffer to 290.02, cursor 208.78 -> 81 s of silence, `end` looked fine) */
        at.push({ k: self._sbs[i]._kind, end: st.end === null ? null : r2(st.end),
                  nx: rr && isFinite(rr._next) ? r2(rr._next) : null });
      }
      const v = self._videoOf();
      self._emit({ ev: "eos-at", b: at, dur: v && isFinite(v.duration) ? r2(v.duration) : null });
      self._emit({ ev: "source-ended" });
      self._fire("sourceended", {});
    });
  }

  /* destroy() : timers, URL, SourceBuffers, EMSS (mono-instance). Also called when a
   * newer source is created or when the application revokes the object URL. */
  destroy() { this._destroy(false); }
  _destroy(silent) {
    if (this._destroyed) return;
    this._destroyed = true;
    this._state = "closed";
    if (this._iv) { clearInterval(this._iv); this._iv = null; }
    try { if (this._url) URL.revokeObjectURL(this._url); } catch (e) {}
    for (let i = 0; i < this._sbs.length; i++) { try { this._sbs[i]._destroy(); } catch (e) {} }
    try { if (this._emss && typeof this._emss.destroy === "function") this._emss.destroy(); } catch (e) {}
    if (!silent) this._emit({ ev: "source-destroy" });
    this._fire("sourceclose", {});
  }

  /* ---------- observability ---------- */
  stats() {
    const tracks = {};
    for (let i = 0; i < this._sbs.length; i++) {
      const sb = this._sbs[i];
      tracks[sb._kind] = sb._reader ? sb._reader.stats() : null;
    }
    return {
      id: this._id, state: this._state, opened: this._opened, dead: this._destroyed,
      duration: this._dur === undefined ? null : this._dur,
      ct: r2(this._clock()), readyState: this._videoOf() ? this._videoOf().readyState : undefined,
      tracks: tracks, anomalies: this._anomN | 0
    };
  }

  diagnostics() {
    const sb = [];
    for (let j = 0; j < this._sbs.length; j++) {
      const s = this._sbs[j], r = s._reader;
      sb.push({
        k: s._kind, mime: s._mime,
        tr: r ? r.trackId : 0, sess: r ? r._session : 0, open: r ? !!r._isOpen : false,
        mp4: !!s._mp4mode, be: s._backend ? 1 : 0, upd: s._updating, pend: s._pending | 0,
        fed: r ? r._fed : 0, ep: s._epoch,
        last: r ? r._lastDts : -1, lp: r ? r._lastPts : -1,
        inb: s._in ? s._in.length : 0,
        moof: !!s._moof, trN: s._trN | 0, erN: s._errN | 0, nk: r ? !!r._needKey : false,
        segOnce: !!s._segOnce, ended: !!s._ended, eot: !!s._eot,
        apN: s._apN | 0, abN: s._abN | 0, rmN: s._rmN | 0, qN: s._qN | 0,
        ueN: s._ueN | 0, updR: s._updR | 0, bufR: s._bufR | 0,
        awE: s._awE === undefined ? null : s._awE,
        /* the library: what the buffer keeps, where the cursor stands */
        fr: s._buf.length, by: s._buf.bytes,
        rg: s._buf.ranges().map((x) => [r2(x.start), r2(x.end)]),
        dmax: r2(s._buf.stats().maxDur),
        nx: r ? r2(r._next) : null,
        sk: r && r._pendingSeek !== null ? r2(r._pendingSeek) : null,
        er: r ? r._errors : null,
        /* non-mp4 demuxer: appends that produced nothing, and its own state */
        ns: s._nsN | 0,
        wst: s._backend && s._backend.stat ? s._backend.stat() : null
      });
    }
    return {
      id: this._id, state: this._state, dead: this._destroyed, opened: this._opened,
      anom: this._anomCounts(), nud: this._cWN | 0, aln: this._cAN | 0, af: this._afN | 0,
      url: this._url ? String(this._url).slice(-8) : null, sbs: sb
    };
  }
  _anomCounts() {
    const o = {};
    for (const k in this._anomC) if (Object.prototype.hasOwnProperty.call(this._anomC, k)) o[k] = this._anomC[k];
    return o;
  }
}

/* All sources created in the process (diagnostics, benches). */
export function sources() { return SOURCES.slice(); }

/* Marker used by install(): URL.createObjectURL recognises our sources. */
MseEmssSource.prototype.__mseEmss = true;



