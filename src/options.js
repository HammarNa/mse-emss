// mse-emss/src/options.js — options and their measured defaults.
//
// Every option is optional: the defaults ARE the constants measured on the
// S95B (doc/emss-mse.md §options). The options object is LIVE: it is read at
// call time, so a caller (or a bench) can change a value at any moment.

export const DEFAULTS = {
  log: null,                  // (ev) => void — structured trace sink (no-op when absent)
  platform: null,             // tizentvwasm (resolved lazily from globalThis)
  demux: null,                // { probe, createDemux, parseInit, parseSegment } (default: built-in)
  host: null,                 // { createObjectURL, revokeObjectURL } (default: URL.*)
  keepBehind: 15,             // seconds of already-played data kept in the buffer (memory)
  maxBufBytes: 150 * 1048576, // MSE §5.5.4 capacity per SourceBuffer; 0 = disabled
  keepAhead: 0,               // dev: trim ahead of ct (0 = never; a silent cut makes a hole)
  maxFeedAhead: 2.5,          // EMSS sink: at most ~2.5 s ahead of the clock (Kodi constant)
  drainMaxMs: 8000,           // end of stream: tolerance to a frozen clock / to a clock that gets nothing in
  fps: 30,                    // frame rate used when a frame carries no duration
  tickMs: 50,                 // pump period (also driven by playbackpositionchanged)
  seekWaitMs: 2000,           // coord: give-up on a BACKWARD seek (page will not fill the hole)
  seekWaitFwdMs: 10000,       // coord: give-up on a FORWARD seek (page is still loading it)
  seekNudgeMs: 2000,          // coord: wait for the page when the target is not covered yet
  minRun: 1.0,                // coord: a resume point must be covered by MIN_RUN on every track
  alignDownMax: 10,           // coord: a key <= target is accepted down to this distance (one GOP)
  maxGapSkip: 30,             // coord: beyond this the data we hold is too far away: wait for the page
  nudgeUpMax: 5,              // coord: small forward snap accepted without waiting
  stallSkipMs: 2500,          // net: ct stuck -> jump to the next served point after the hole
  stallAnchorMs: 2500,        // net: ct stuck but everything covered/pushed -> re-anchor on a key
  device: {                   // capabilities of the panel/decoder (drives isTypeSupported)
    width: 3840, height: 2160, framerate: 60, bitrate: 100000000,
    channels: { ac3: 6, other: 2 }
  },
  denyCodecs: null            // dev: array of codec prefixes to refuse (ex. ["av01"])
};

export function platformOf(opt) {
  const p = opt && opt.platform;
  if (p) return p;
  try { return (globalThis && globalThis.tizentvwasm) || null; } catch (e) { return null; }
}

export function logOf(opt) {
  const l = opt && opt.log;
  return (typeof l === "function") ? l : null;
}

export function numOf(opt, key) {
  const v = opt && opt[key];
  return (typeof v === "number" && isFinite(v) && v > 0) ? v : DEFAULTS[key];
}

export function keepBehindOf(opt) {
  const v = opt && opt.keepBehind;
  return (v > 0) ? +v : DEFAULTS.keepBehind;
}

export function keepAheadOf(opt) {
  const v = opt && opt.keepAhead;
  return (v === 0 || v === "0" || v === undefined) ? 0 : (v > 0 ? +v : 0);
}

export function quotaOf(opt) {
  const v = opt && opt.maxBufBytes;
  if (v === 0 || v === "0") return 0;
  return (v > 0) ? +v : DEFAULTS.maxBufBytes;
}

export function deviceOf(opt) {
  const d = (opt && opt.device) || {};
  const c = d.channels || {};
  return {
    width: d.width > 0 ? d.width : DEFAULTS.device.width,
    height: d.height > 0 ? d.height : DEFAULTS.device.height,
    framerate: d.framerate > 0 ? d.framerate : DEFAULTS.device.framerate,
    bitrate: d.bitrate > 0 ? d.bitrate : DEFAULTS.device.bitrate,
    channels: {
      ac3: c.ac3 > 0 ? c.ac3 : DEFAULTS.device.channels.ac3,
      other: c.other > 0 ? c.other : DEFAULTS.device.channels.other
    }
  };
}

export function denyOf(opt) {
  const d = opt && opt.denyCodecs;
  return (d && d.length) ? d : null;
}
