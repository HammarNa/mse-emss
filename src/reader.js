// mse-emss/src/reader.js — one EMSS track (video or audio) driven from an
// EmssFrameBuffer (ex tvui/js/emss-reader.js). This is the "reader half" of
// the EMSS player (doc/emss-player.md §5).
//
// EMSS only offers a SINK: appendPacketAsync(), in order, one session at a
// time, at most ~2.5 s ahead of the playback clock, first packet of a video
// session must be a key frame. MSE has a READER: the element pulls frames
// from the buffer as the clock advances, and a seek inside the buffer resolves
// locally. This class gives EMSS the reader MSE has.
//
//   mount(init)   create the EMSS track from a track description (codec string,
//                 extradata, geometry, sample rate) and wire the listeners
//   tick()        push buffered frames while they are within maxFeedAhead of
//                 the playback clock (back-pressure: BUFFER_FULL -> retry)
//   seek          the platform gives the target: track event 'seek'
//                 (event.newTime) — we reposition the read cursor on the key
//                 frame at/before it, inside the buffer. Nothing else is asked
//                 to the page's player.
//   endOfTrack()  appendEndOfTrack* on end of stream (a later seek revives)
//
// Platform constants (measured; see doc/emss-vector.md):
//   MAX_FEED_AHEAD = 2.5 s   (Kodi MediaBackendWasm.h:131)
//   strictly increasing DTS   (MediaPipelineWasm.cpp) -> dts = last + 1e-6
//   key frame first           (video, per session)
//   new session on every seek (old-session packets are dropped by the backend)

import { avcCToAnnexB, avccToAnnexB } from "./demux/mp4demux.js";

const MAX_FEED_AHEAD = 2.5;
/* Beyond this distance between the resume key and the target, the key is not a
 * reasonable resume point (GOP measured on the TV: 5.5 s): we wait for closer
 * bytes rather than pushing minutes of history to the platform. */
const MAX_KEY_BACK = 30;
/* Time left to the façade to move the clock to a common point when the seek target
 * was not covered at seek time (see _resolveSeek: "waited"). Past that delay, or
 * without a façade (EmssPlayer alone), the reader takes the normal path
 * (key <= target). */
const SEEK_WAIT_MS = 1000;
/* End of stream: how long the drain tolerates a clock that does not move (pause,
 * stall) or a clock that moves without anything getting in (platform refusing for
 * good) before it ends the track with what was pushed. It is NO LONGER a total
 * duration (TV 27/12: YouTube calls endOfStream() as soon as ITS buffered range
 * covers the duration — eos at ct 190 on a 290 s video; the platform only takes
 * audio ~ct + 2.5 s, so a fixed 8 s deadline pushed 11 s and appendEndOfTrack
 * froze the audio track at 208.78: 81 s of silence, on the 8 videos of the ring).
 * DRAIN_CAP bounds the whole wait to (remaining x DRAIN_CAP + drainMaxMs);
 * DRAIN_BACKOFF_MS is the retry period while the clock stands still. */
const DRAIN_MAX_MS = 8000;
const DRAIN_CAP = 1.6;
const DRAIN_BACKOFF_MS = 1000;
const DTS_EPS = 1e-6;
const EMPTY = new Uint8Array(0);

const V_CODECS = /^(av01\.|vp09\.|avc1\.|avc3\.|hev1\.|hvc1\.)/i;
const A_CODECS = /^(mp4a\.40\.(2|5|29)|ac-3|ec-3|opus)$/i;

function r2(x) { return Math.round((+x || 0) * 100) / 100; }
function errstr(e) { return String((e && e.message) || e).slice(0, 160); }
function hex2(n) { return ("0" + (n & 0xff).toString(16)).slice(-2); }
function pad2(n) { return ("0" + (+n || 0)).slice(-2); }

/* tizen_emss.js appendResult(): FULL (buffer full/overflow), STALE (session),
 * NEEDS_KEY_FRAME, FAILED. Same table as tvui/js/emss.js classifyAppend(). */
export function classifyAppend(m) {
  const s = String(m || "");
  if (/buffer full|buffer overflow/i.test(s)) return "FULL";
  if (/Invalid session|wrong session_id/i.test(s)) return "STALE";
  if (/keyframe/i.test(s)) return "NEEDS_KEY_FRAME";
  return "FAILED";
}

/* Canonical codec string for the EMSS mimeType: drops the optional trailing
 * fields some players add (av01.0.12M.08.0.110.09.16.09.0 -> av01.0.12M.08),
 * maps hvc1 -> hev1 (EMSS refuses hvc1: ConfigInvalidCodecError) and fills the
 * short YouTube forms (vp9, vp9.2). */
export function normalizeCodec(c) {
  c = String(c || "").trim().replace(/^"|"$/g, "");
  let m;
  if ((m = /^av01\.(\d+)\.(\d+)([MH])\.(\d+)/i.exec(c)))
    return "av01." + m[1] + "." + pad2(m[2]) + m[3].toUpperCase() + "." + m[4];
  if ((m = /^vp0?9\.(\d+)\.(\d+)\.(\d+)/i.exec(c)))
    return "vp09." + pad2(m[1]) + "." + pad2(m[2]) + "." + pad2(m[3]);
  if (/^vp9$/i.test(c)) return "vp09.00.00.08";
  if (/^vp9\.2$/i.test(c)) return "vp09.02.00.10";
  if ((m = /^(avc1|avc3)\.([0-9a-f]{6})/i.exec(c))) return m[1].toLowerCase() + "." + m[2].toLowerCase();
  /* HEVC: case matters — "L"/"H" (tier) and the space letter (A/B/C) must stay
   * uppercase, otherwise EMSS answers ConfigInvalidCodecError (measured TV 24/12:
   * "hev1.1.6.l60" refused after going through toLowerCase()). hvc1 -> hev1. */
  if ((m = /^(hvc1|hev1)\.([ABC]?)(\d+)\.([0-9a-f]+)\.([LH])(\d+)$/i.exec(c)))
    return "hev1." + m[2].toUpperCase() + m[3] + "." + m[4].toUpperCase() + "." + m[5].toUpperCase() + m[6];
  if (/^hvc1\./i.test(c)) return "hev1." + c.slice(5);
  return c.toLowerCase();
}

/* MSE codec string from the codec configuration record when the init gave no
 * usable string (avcC -> avc1.PPCCLL, vpcC -> vp09.PP.LL.DD, av1C -> av01.P.LLT.DD). */
export function codecFromExtradata(info) {
  const x = (info && info.extradata) || EMPTY;
  const codec = String((info && info.codec) || "").toLowerCase();
  if ((codec === "avc1" || codec === "avc3") && x.length >= 4) return codec + "." + hex2(x[1]) + hex2(x[2]) + hex2(x[3]);
  if (codec === "vp09" && x.length >= 7) {
    const bd = x[6] >> 4;
    return "vp09." + pad2(x[4]) + "." + pad2(x[5]) + "." + pad2(bd);
  }
  if (codec === "av01" && x.length >= 3) {
    const tier = (x[2] & 0x80) ? "H" : "M";
    const bd = (x[2] & 0x40) ? ((x[2] & 0x20) ? 12 : 10) : 8;
    return "av01." + ((x[1] >> 5) & 7) + "." + pad2(x[1] & 0x1f) + tier + "." + pad2(bd);
  }
  return codec;
}

export class EmssTrackReader {
  /* opts:
   *   kind          'v' (video) | 'a' (audio)
   *   buffer        EmssFrameBuffer — coded frames on the presentation timeline
   *   source        tizentvwasm.ElementaryMediaStreamSource (created by the player)
   *   platform      tizentvwasm (injected: the Node bench uses a fake)
   *   clock         () => seconds — playback position (video.currentTime)
   *   log           (ev) => void — structured trace (optional)
   *   maxFeedAhead  seconds allowed ahead of the clock (default 2.5)
   *   fps           frame rate used when a frame has no duration (default 30)
   *   startAt       timeline position to start from (default 0) */
  constructor(opts) {
    opts = opts || {};
    this.kind = opts.kind === "a" ? "a" : "v";
    this.buffer = opts.buffer;
    this.source = opts.source || null;
    this.platform = opts.platform || (typeof tizentvwasm !== "undefined" ? tizentvwasm : null);
    this.clock = opts.clock || function () { return 0; };
    this.log = opts.log || function () {};
    this.maxFeedAhead = opts.maxFeedAhead > 0 ? opts.maxFeedAhead : MAX_FEED_AHEAD;
    this.drainMaxMs = opts.drainMaxMs > 0 ? opts.drainMaxMs : DRAIN_MAX_MS;
    /* the façade can move the element clock to a common point (nudge): when a seek
     * target was not covered, it gets SEEK_WAIT_MS to do so. */
    this.canNudge = !!opts.canNudge;
    this.fps = opts.fps > 0 ? opts.fps : 30;

    this.init = null;
    this._track = null;
    this._trackId = 0;
    this._session = 0;
    this._isOpen = false;
    this._next = opts.startAt > 0 ? +opts.startAt : 0;   // pts of the next frame to push
    this._needKey = this.kind === "v";
    this._lastDts = -1;
    this._lastPts = -1;
    this._pendingSeek = null;
    this._seekWait = false;                            // target was not buffered when the seek came
    this._waitAt = 0;
    this._clampUp = false;                             // resume at/after the target (nudge)
    this._defer = false;                               // facade coordinates the resume point
    this._plain = false;                               // facade gave up: normal path, no wait
    this._refillAt = null;                             // pts the cursor was placed on
    this._eot = false;
    this._awaitSeek = false;                            // close seen: the platform expects data again
    this._destroyed = false;
    this._pumping = false;
    this._pumpPromise = null;
    this._again = false;
    this._avc = null;                                    // { extra, nalLen } when H.264
    this._fed = 0;
    this._skipped = 0;
    this._fullN = 0;                                   // consecutive FULL retries on one frame
    this._errors = { full: 0, stale: 0, needKey: 0, refused: 0 };
    this._once = {};
  }

  get trackId() { return this._trackId; }
  get session() { return this._session; }
  get isOpen() { return this._isOpen; }

  _logOnce(name, o) {
    if (this._once[name]) return;
    this._once[name] = true;
    o = o || {}; o.ev = name; o.k = this.kind;
    this.log(o);
  }

  /* ---------- mounting ---------- */

  /* init: { codec, codecString, width, height, channels, rate, extradata,
   *         annexb, timescale, duration, fps } — the shape parseInit() and the
   * demuxers' init event give (see emss-player.js _mount). */
  mount(init) {
    if (this._trackId || this._destroyed) return this;
    if (!this.source) throw new Error("EmssTrackReader.mount: no EMSS source");
    if (!this.platform) throw new Error("EmssTrackReader.mount: no platform (tizentvwasm)");
    this.init = init = init || {};
    return this.kind === "v" ? this._mountVideo(init) : this._mountAudio(init);
  }

  _mountVideo(init) {
    const T = this.platform;
    let vc = normalizeCodec(init.codecString || init.codec || "");
    if (!V_CODECS.test(vc)) vc = normalizeCodec(codecFromExtradata(init));
    const mime = 'video/mp4; codecs="' + vc + '"';
    let extra = init.extradata || EMPTY;
    if (/^avc[13]\./i.test(vc)) {
      /* H.264: EMSS wants Annex-B (SPS/PPS as extradata, start codes on key frames) */
      if (!init.annexb) {
        const av = avcCToAnnexB(extra);
        this._avc = { extra: av.extra, nalLen: av.nalLen };
        extra = av.extra;
      }
    } else if (/^av01\./i.test(vc)) {
      extra = EMPTY;              // measured: AV1 decodes with empty extradata (in-band OBU)
    }
    const cfg = { mimeType: mime, extradata: extra, width: init.width | 0, height: init.height | 0,
                  framerateNum: init.fps > 0 ? init.fps : this.fps, framerateDen: 1 };
    try {
      const r = T.ElementaryMediaTrack.ValidateVideoConfig(cfg, "latency-mode-normal", "rendering-mode-media-element");
      this.log({ ev: "validate-video", k: this.kind, mime: mime, r: String(r), w: cfg.width, h: cfg.height });
    } catch (e) { this.log({ ev: "validate-video-error", k: this.kind, m: errstr(e) }); }
    let tk;
    try { tk = this.source.addVideoTrack(cfg); }
    catch (e) { this.log({ ev: "track-add-error", k: this.kind, mime: mime, m: errstr(e) }); throw e; }
    this._attach(tk, { mime: mime, extra: extra.length });
    return this;
  }

  _mountAudio(init) {
    const T = this.platform;
    let ac = normalizeCodec(init.codecString || init.codec || "");
    if (!A_CODECS.test(ac)) ac = (String(init.codec).toLowerCase() === "mp4a") ? "mp4a.40.2" : normalizeCodec(init.codec);
    const mime = 'audio/mp4; codecs="' + ac + '"';
    /* ChannelLayout (elementary_audio_track_config.h): layouts above stereo carry the
     * real channel count; unknown -> stereo (historical behaviour). */
    const LAYOUTS = { 1: "ChannelLayoutMono", 2: "ChannelLayoutStereo", 3: "ChannelLayout2Point1",
                      6: "ChannelLayout5_1", 8: "ChannelLayout7_1" };
    const layout = LAYOUTS[init.channels | 0] || "ChannelLayoutStereo";
    const rate = init.rate > 0 ? init.rate : 44100;
    /* Sample format: a COMPRESSED codec has its own SampleFormat
     * (SampleFormat::kAc3 / kEac3 in elementary_audio_track_config.h, JS names checked
     * in library_tizen_emss.js) — PlanarF32 does not fit an AC-3/E-AC-3 bitstream. */
    const fmts = /^ac-3$/i.test(ac) ? ["SampleFormatAc3"]
               : /^ec-3$/i.test(ac) ? ["SampleFormatEac3"]
               : ["SampleFormatPlanarF32", "SampleFormatS16"];
    let tk = null, used = "";
    for (let i = 0; i < fmts.length && !tk; i++) {
      const cfg = { mimeType: mime, extradata: init.extradata || EMPTY, sampleFormat: fmts[i],
                    channelLayout: layout, samplesPerSecond: rate };
      try {
        if (T.ElementaryMediaTrack && T.ElementaryMediaTrack.ValidateAudioConfig) {
          const r = T.ElementaryMediaTrack.ValidateAudioConfig(cfg);
          this.log({ ev: "validate-audio", k: this.kind, f: fmts[i], r: String(r), layout: layout, rate: rate });
        }
      } catch (e) { /* validation is advisory */ }
      try { tk = this.source.addAudioTrack(cfg); used = fmts[i]; }
      catch (e) { this.log({ ev: "track-add-error", k: this.kind, f: fmts[i], m: errstr(e) }); }
    }
    if (!tk) { this.log({ ev: "no-audio-track", k: this.kind }); return this; }   // video-only fallback
    this._attach(tk, { mime: mime, fmt: used, ch: init.channels | 0, rate: rate });
    return this;
  }

  _attach(tk, info) {
    this._track = tk;
    this._trackId = tk.trackId;
    this._session = tk.sessionId || 0;
    this._isOpen = !!tk.isOpen;
    this._needKey = this.kind === "v";
    this._wire(tk);
    this.log({ ev: "track-add", k: this.kind, id: this._trackId, sess: this._session,
               open: this._isOpen, mime: info && info.mime, fmt: info && info.fmt,
               x: info && info.extra });
  }

  /* Platform track events (elementary_media_track_listener.h).
   *
   * Seek sequence: trackclosed(kTrackSeeking) -> sessionidchanged -> seek(newTime)
   * -> trackopen. The 'seek' event carries the target; when it does not arrive
   * (or a platform only reopens the track), the clock is the target: a close
   * followed by an open means the platform dropped its queue and expects data
   * again at the new position. */
  _wire(tk) {
    const on = (t, fn) => { try { tk.addEventListener(t, fn); } catch (e) {} };
    on("trackopen", (e) => {
      this._isOpen = true;
      if (e && e.sessionId !== undefined && e.sessionId !== null) this._session = e.sessionId;
      this._lastDts = -1;
      this.log({ ev: "trackopen", k: this.kind, sess: this._session });
      if (this._awaitSeek) {                       // reopened without a 'seek' event
        this._awaitSeek = false;
        this._onSeek(+this.clock() || 0, "trackopen");
      }
      this.tick();
    });
    on("trackclosed", (e) => {
      this._isOpen = false;
      this._awaitSeek = true;
      this.log({ ev: "trackclosed", k: this.kind, reason: e && e.reason });
    });
    on("sessionidchanged", (e) => {
      const id = e && e.sessionId;
      if (id === undefined || id === null) return;
      this._session = id;
      this._lastDts = -1;
      this._awaitSeek = true;
      this.log({ ev: "session", k: this.kind, sess: id });
    });
    on("seek", (e) => { this._awaitSeek = false; this._onSeek(e && e.newTime, "seek"); });
    on("appenderror", (e) => {
      this.log({ ev: "append-error", k: this.kind, m: errstr(e && (e.message || e.error || e)) });
    });
  }

  /* Element-free seek (no <video> attached): same code path as the platform's
   * 'seek' event (the platform gives the target there too). */
  seek(t, src) { this._onSeek(t, src); }

  /* ---------- seek ---------- */

  /* Track event 'seek' (event.newTime): the platform's own seek sequence is
   *   trackclosed(kTrackSeeking) -> sessionidchanged -> seek(newTime) -> trackopen
   * and "a source of media data should use this event to seek to the new
   * playback position" (elementary_media_track_listener.h). We therefore take
   * the target from here — not from video.currentTime — and reposition the
   * read cursor on the key frame at/before it, inside the buffer. */
  _onSeek(t, src) {
    if (this._destroyed) return;
    const x = +t;
    if (!isFinite(x)) return;
    /* `src === "nudge"`: the façade moved the clock to a point served by every track.
     * We then restart on the data FROM the target on (clamp up): restarting on an
     * earlier key would make the platform place itself on that key again (measured TV
     * 23/12: OnSeek(41.24) then key pushed at 35 -> ct 41.24 -> 35, freeze). Same rule
     * when the platform re-emits a seek on the target of a nudge in progress. */
    const same = this._pendingSeek !== null && Math.abs(x - this._pendingSeek) < 0.05;
    this._clampUp = (src === "nudge") || (src === "align") || (this._clampUp && same);
    /* Coordination by the façade (coordinator.js coordSeek): a seek emitted by the
     * platform is deferred while it chooses the COMMON resume point of both tracks
     * (the platform places itself on the first packet received — measured TV 23/12).
     * The façade resolves it with seek(P, "nudge"); with no common point, seek(T, "plain"). */
    this._defer = this.canNudge && src !== "nudge" && src !== "align" && src !== "plain";
    this._plain = src === "plain";
    this._seekWait = false; this._waitAt = 0;
    this._seekAt = Date.now();                           // for track alignment (façade)
    this._refillAt = null;
    this._pendingSeek = x;
    this._lastDts = -1;
    this._needKey = this.kind === "v";
    this._eot = false;                                   // a seek after endOfStream revives the track
    const evn = src === "seek" ? "seek" : (src === "nudge" || src === "align") ? "seek-nudge" : src === "plain" ? "seek-plain" : "seek-fallback";
    this.log({ ev: evn, k: this.kind, t: r2(x), sess: this._session, src: src || "seek", pt: src === "nudge" || src === "align" ? 1 : 0 });
    this.tick();
  }

  /* Try to place the cursor for the pending seek. Returns true when placed
   * (or when there is nothing pending). While the target is not buffered the
   * track stays in "seeking": nothing is pushed, exactly like an element that
   * waits for data at a position it cannot serve yet. */
  _resolveSeek() {
    if (this._pendingSeek === null) return true;
    const t = this._pendingSeek;
    const b = this.buffer;
    if (this._defer) {
      /* the façade has not chosen the common point yet: nothing is pushed */
      this._seekWait = true;
      if (!this._waitAt) this._waitAt = Date.now();
      this._logSeekWait(t, "coord");
      return false;
    }
    if (this._clampUp) {
      /* resume on the data FROM the target on (video key / audio frame) */
      const f0 = this.kind === "v" ? b.keyAtOrAfter(t) : b.frameAtOrAfter(t);
      if (!f0) { this._logSeekWait(t, "no-key-after"); return false; }
      this._next = f0.pts;
      this._refillAt = f0.pts;
      this._needKey = false;
      this._pendingSeek = null; this._clampUp = false;
      this._defer = false; this._plain = false;
      this.log({ ev: "refill", k: this.kind, at: r2(f0.pts), t: r2(t), key: !!f0.key });
      return true;
    }
    if (!b.covers(t)) {
      this._seekWait = true;
      if (!this._waitAt) this._waitAt = Date.now();
      this._logSeekWait(t, "not-buffered");
      return false;                                      // not buffered: wait for an append
    }
    if (this._seekWait) {
      /* The target was NOT covered at seek time. Restarting on the key <= target
       * would make the platform place itself on that key, behind, while the other
       * track restarts at the target (measured: ct 41.24 -> 35, freeze). We let the
       * façade move the clock to a common point (nudge); without a façade
       * (EmssPlayer alone), the normal path resumes after SEEK_WAIT_MS. */
      if (!this.canNudge || this._plain || Date.now() - (this._waitAt || 0) >= SEEK_WAIT_MS) this._seekWait = false;
      else { this._logSeekWait(t, "waited"); return false; }
    }
    let f = b.lastKeyAtOrBefore(t);
    if (!f && this.kind === "a") f = b.frameAtOrBefore(t);   // audio frames are all key frames
    if (!f) { this._logSeekWait(t, "no-key"); return false; }
    if (t - f.pts > MAX_KEY_BACK) {
      /* no reasonable resume point near the target (hole in the buffer, very old
       * key): wait for the page's bytes (anomaly traced once, never in a loop) */
      this._logSeekWait(t, "key-far", f.pts);
      return false;
    }
    this._next = f.pts;
    this._refillAt = f.pts;
    this._needKey = false;
    this._pendingSeek = null; this._seekWait = false; this._waitAt = 0;
    this._defer = false; this._plain = false;
    this.log({ ev: "refill", k: this.kind, at: r2(f.pts), t: r2(t), key: !!f.key });
    return true;
  }

  /* Seek anomaly: traced once per (reason, target) — the target stays pending while
   * the page has not appended closer data. */
  _logSeekWait(t, why, at) {
    const key = why + "@" + r2(t);
    if (this._once[key]) return;
    this._once[key] = true;
    this.log({ ev: "seek-wait", why: why, k: this.kind, tt: r2(t), at: at === undefined ? null : r2(at) });
  }

  /* ---------- the reader loop ---------- */

  _alive() {
    return !this._destroyed && this._trackId > 0 && this._isOpen && !this._eot;
  }

  /* Push buffered frames while they are within maxFeedAhead of the clock.
   * Safe to call at any time (interval, playbackpositionchanged, append,
   * trackopen, seek): re-entrant calls coalesce into the running pump.
   * Returns a promise resolving to the number of packets pushed. */
  tick() {
    if (this._destroyed) return Promise.resolve(0);
    if (this._pumping) { this._again = true; return this._pumpPromise; }
    this._pumping = true;
    const self = this;
    this._pumpPromise = (async () => {
      let n = 0;
      try {
        do { self._again = false; n += await self._feed(); } while (self._again && !self._destroyed);
      } catch (e) {
        self.log({ ev: "pump-error", k: self.kind, m: errstr(e) });
      } finally { self._pumping = false; }
      return n;
    })();
    return this._pumpPromise;
  }

  async _feed() {
    let pushed = 0;
    if (this._destroyed) return 0;
    this._resolveSeek();                                 // may clear _pendingSeek
    if (!this._alive() || this._pendingSeek !== null) return 0;
    for (;;) {
      if (!this._alive() || this._pendingSeek !== null) return pushed;
      const f = this._needKey ? this.buffer.keyAtOrAfter(this._next) : this.buffer.frameAtOrAfter(this._next);
      if (!f) return pushed;                             // nothing left to serve: wait for an append
      const ct = +this.clock() || 0;
      if (f.pts > ct + this.maxFeedAhead) return pushed;  // platform buffer would be full
      const r = await this._push(f);
      if (r === "ok") { pushed++; continue; }
      if (r === "wait") return pushed;                   // BUFFER_FULL: the next tick offers the same frame again
      if (r === "skip") continue;                        // cursor already advanced by _push
      return pushed;                                     // 'stop': session changed, wait for the seek sequence
    }
  }

  /* One packet to the platform. Returns:
   *   'ok'    accepted, cursor advanced
   *   'wait'  BUFFER_FULL (back-pressure) — the same frame is offered again
   *   'skip'  refused for good this session — frame skipped, cursor advanced
   *   'stop'  STALE session — wait for sessionidchanged / seek / trackopen */
  async _push(f) {
    const dur = f.dur > 0 ? f.dur : (this.kind === "v" ? 1 / this.fps : 0);
    const dts = (this._lastDts >= 0 && f.dts <= this._lastDts) ? this._lastDts + DTS_EPS : f.dts;
    const pkt = { pts: f.pts, dts: dts, duration: dur,
                  isKeyFrame: this.kind === "v" ? !!f.key : true, isEncrypted: false };
    if (this._session) pkt.sessionId = this._session;
    let data = f.data;
    if (this._avc) data = avccToAnnexB(data, this._avc.nalLen, f.key ? this._avc.extra : null);
    try {
      /*@dev*/ const __p0 = (typeof performance !== "undefined" && performance.now) ? performance.now() : 0; /*@/dev*/
      await this.platform.SideThreadElementaryMediaTrack.appendPacketAsync(this._trackId, pkt, data);
      /*@dev*/ try { const A = globalThis.__mseMs; if (A && A.push) { A.push.ms += (performance.now() - __p0); A.push.n++; A.push.bytes += data.length || 0; } } catch (e2) {} /*@/dev*/
    } catch (e) {
      const m = errstr(e);
      const cls = classifyAppend(m);
      if (cls === "FULL") this._errors.full++;
      else if (cls === "STALE") this._errors.stale++;
      else if (cls === "NEEDS_KEY_FRAME") this._errors.needKey++;
      else this._errors.refused++;
      this._logOnce("append-" + cls.toLowerCase(), { k: this.kind, pts: r2(f.pts), m: m.slice(0, 100) });
      if (cls === "FULL") {
        this._fullN = (this._fullN | 0) + 1;
        if (this._fullN > 40 && (this._fullN % 100) === 0) {
          this.log({ ev: "full-stuck", k: this.kind, pts: r2(f.pts), n: this._fullN, ct: r2(this.clock()) });
        }
        return "wait";
      }
      if (cls === "STALE") return "stop";
      if (cls === "NEEDS_KEY_FRAME") this._needKey = true;
      this._skipped++;
      this._next = f.pts + DTS_EPS;
      return "skip";
    }
    if (this._fullN) this._fullN = 0;
    this._lastDts = dts;
    this._lastPts = f.pts;
    this._fed++;
    this._next = f.pts + DTS_EPS;
    this._needKey = false;
    return "ok";
  }


  /* ---------- end of stream ---------- */

  /* Everything still buffered goes to the platform, beyond maxFeedAhead too.
   * The page calls endOfStream() as soon as ITS buffered range reaches the
   * duration — often before the last seconds played (measured TV 26/12: eos at
   * ct 312.4 on a 314.8 s video, 2.4 s left; TV 27/12: eos at ct 190 on a 290 s
   * video). Without this drain the frames past ct + maxFeedAhead were never
   * pushed: appendEndOfTrack froze the track there and YouTube jumped to the next
   * video with the tail missing.
   * The platform paces the sink (FULL beyond ~ct + maxFeedAhead, the window slides
   * as the clock advances), so the drain is paced by the CLOCK, not by a duration:
   * it waits as long as the clock moves, backs off while it stands still, and only
   * gives up on a pending seek, a lost session, a destroy, a track revived by
   * resume()/seek, a clock that runs without anything getting in for drainMaxMs,
   * or the DRAIN_CAP ceiling. What it could not push is traced as `eos-gap` (the
   * track is closed at the cursor and plays silent up to the end of the buffer).
   * Called by endOfTrack() (which already set _eot: the tick pump is stopped,
   * nothing else pushes). Returns the frames pushed. */
  async drainToEnd(maxMs) {
    const stall = maxMs > 0 ? maxMs : this.drainMaxMs;
    const end = this.buffer ? this.buffer.end : NaN;     // last buffered pts (NaN: empty)
    const ct0 = +this.clock() || 0;
    const capMs = (isFinite(end) && end > ct0 ? end - ct0 : 60) * DRAIN_CAP * 1000 + stall;
    const t0 = Date.now();
    let lastCt = ct0, lastMove = t0, lastProg = t0;
    let n = 0, wait = 100, paused = false;
    for (;;) {
      if (this._destroyed || this._trackId <= 0 || !this._isOpen) break;
      if (this._pendingSeek !== null) break;            // a seek will place the cursor
      if (!this._eot) break;                            // resume()/seek revived the track
      const f = this._needKey ? this.buffer.keyAtOrAfter(this._next) : this.buffer.frameAtOrAfter(this._next);
      if (!f) break;                                    // the buffer is empty from _next on
      const r = await this._push(f);
      if (r === "ok" || r === "skip") { n++; lastProg = Date.now(); wait = 100; continue; }
      if (r === "stop") break;                          // session lost
      /* FULL: the platform is ahead of the clock. */
      const now = Date.now(), ct = +this.clock() || 0;
      if (ct > lastCt + 1e-3) {
        /* The clock moves (the platform's window slides). When it had been still
         * for at least the tolerance, the window starts afresh: lastProg must not
         * carry that stillness over, or the drain gives up on the FIRST move after
         * it — the clock has only just started moving again. */
        const still = now - lastMove;
        lastCt = ct; lastMove = now; wait = 100;
        if (paused || still > stall) { lastProg = now; paused = false; }
      } else if (now - lastMove > stall) paused = true;
      const moving = !paused;
      if (moving && now - lastProg > stall) { this._eosGap(f.pts, end); break; }
      if (now - t0 >= capMs) { this._eosGap(f.pts, end); break; }
      await new Promise((res) => setTimeout(res, wait));
      if (wait < DRAIN_BACKOFF_MS) wait = Math.min(wait * 2, DRAIN_BACKOFF_MS);
    }
    return n;
  }

  /* End of stream with frames left: the track is closed at `nx` while the page
   * appended up to `end` -> the tail plays silent. Traced once (anomaly + event),
   * never a silent loss. */
  _eosGap(nx, end) {
    if (this._eosGapDone) return;
    this._eosGapDone = true;
    const left = isFinite(end) ? r2(end - nx) : null;
    this.log({ ev: "eos-gap", k: this.kind, nx: r2(nx),
               end: isFinite(end) ? r2(end) : null, left: left });
  }

  /* appendEndOfTrack* for this session. Sets _eot: nothing more is pushed until
   * a seek reopens a session (_onSeek clears it). The buffered frames are drained
   * first (see drainToEnd). */
  async endOfTrack() {
    if (this._eot || !this._trackId || this._destroyed) return;
    this._eot = true;
    const ST = this.platform && this.platform.SideThreadElementaryMediaTrack;
    if (!ST) return;
    let drained = 0;
    try { drained = await this.drainToEnd(); } catch (e) {}
    if (this._destroyed) return;
    /* A seek or a new append revived the track while the drain was waiting
     * (resume() / _onSeek clear _eot): the stream is not ended any more. */
    if (!this._eot) return;
    try {
      if (typeof ST.appendEndOfTrackAsync === "function") await ST.appendEndOfTrackAsync(this._trackId, this._session);
      else if (typeof ST.appendEndOfTrackSync === "function") ST.appendEndOfTrackSync(this._trackId, this._session);
      this.log({ ev: "end-of-track", k: this.kind, sess: this._session, fed: this._fed, drained: drained });
    } catch (e) {
      this.log({ ev: "end-of-track-error", k: this.kind, m: errstr(e) });
    }
  }

  /* ---------- housekeeping ---------- */

  /* A new append after endOfTrack (MSE: appendBuffer after endOfStream returns the
   * source to 'open'): feeding resumes where it stopped, without a new session. */
  resume() {
    this._eot = false;
    this.tick();
    return this;
  }

  /* Forget the read position (new timeline, e.g. after the buffer was cleared). */
  reset() {
    this._next = 0;
    this._lastDts = -1;
    this._lastPts = -1;
    this._needKey = this.kind === "v";
    this._pendingSeek = null;
    this._eot = false;
    this._awaitSeek = false;
    this._once = {};
    this._eosGapDone = false;
  }

  destroy() {
    this._destroyed = true;
    this._trackId = 0;
    this._track = null;
    this._isOpen = false;
  }

  stats() {
    const b = this.buffer ? this.buffer.stats() : null;
    return {
      k: this.kind, trackId: this._trackId, session: this._session, open: this._isOpen,
      fed: this._fed, skipped: this._skipped, eot: this._eot,
      next: r2(this._next), lastPts: r2(this._lastPts), lastDts: r2(this._lastDts),
      needKey: this._needKey, seek: this._pendingSeek === null ? null : r2(this._pendingSeek),
      buffer: b, errors: this._errors
    };
  }
}

