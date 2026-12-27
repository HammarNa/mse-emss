// mse-emss/test/mse_emss_test.mjs — Node bench of the mse-emss library.
//
// The library source is imported as real ES modules (../src/index.js); the flat
// bundle is covered by vector_bundle_test.mjs. Everything is injected through the
// options:
//   platform  fake EMSS (tracks applying the platform rules: session, key frame
//             first in a session, buffer full beyond ct + 2.5 s)
//   demux     fake boxes whose payload is JSON
//   <video>   currentTime only
// install(OPTS) patches window.MediaSource / URL.createObjectURL, exactly as it
// does in a real page. Library event names are mapped to the historical vec-*
// names so the checks read the same trace as the vector bench did.
//
// Usage: node test/mse_emss_test.mjs   (exit code 1 on failure)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { install, attach, uninstall, available, isTypeSupported, sources, MseEmssSource }
  from '../src/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/* --- fake boxes: the JSON is in the payload, the demux stub reads it back --- */
const enc = new TextEncoder(), dec = new TextDecoder();
function box(type, obj) {
  const body = enc.encode(JSON.stringify(obj));
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}
function parseBox(u8) {
  const size = new DataView(u8.buffer, u8.byteOffset).getUint32(0);
  const type = String.fromCharCode(u8[4], u8[5], u8[6], u8[7]);
  return { type, obj: JSON.parse(dec.decode(u8.subarray(8, size))) };
}
function cat2(a, b) { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; }

/* --- fake <video> --- */
const video = { currentTime: 0, buffered: null, paused: false, src: '' };

/* --- fake EMSS: same rules as the platform (doc/emss-player.md §8) --- */
const appended = [];                       // {k, id, pts, dts, dur, key, sess}
const tracks = {};
let tid = 0;
function mkTrack(kind) {
  const h = {};
  const tr = {
    trackId: ++tid, sessionId: 1, kind, isOpen: true, needKey: kind === 'v',
    addEventListener(t, fn) { (h[t] = h[t] || []).push(fn); },
    _fire(t, e) { (h[t] || []).forEach((f) => f(e || {})); },
    close(reason) { this.isOpen = false; this._fire('trackclosed', { reason: reason || 'kTrackSeeking' }); },
    open(sess) { this.isOpen = true; if (sess) this.sessionId = sess; this.needKey = this.kind === 'v'; this._fire('trackopen', { sessionId: this.sessionId }); },
    setSession(id) { this.sessionId = id; this._fire('sessionidchanged', { sessionId: id }); },
    seek(t) { this._fire('seek', { newTime: t }); }
  };
  tracks[kind] = tr;
  return tr;
}
class FakeEMSS {
  constructor() { this.readyState = 'closed'; this.duration = Infinity; this.tracks = []; }
  addEventListener() {}
  addVideoTrack() { const t = mkTrack('v'); this.tracks.push(t); return t; }
  addAudioTrack() { const t = mkTrack('a'); this.tracks.push(t); return t; }
  open() { this.readyState = 'open'; return Promise.resolve(); }
  destroy() { this.readyState = 'closed'; }
}
let fullAhead = Infinity;                  // simulated full buffer (ct + fullAhead)
class FakeTrack {
  static async appendPacketAsync(id, pkt, data) {
    const tr = Object.values(tracks).find((t) => t.trackId === id);
    if (!tr) throw new Error('wrong track id');
    if (pkt.sessionId !== undefined && pkt.sessionId !== tr.sessionId) throw new Error('Invalid session');
    if (tr.kind === 'v' && tr.needKey && !pkt.isKeyFrame) throw new Error('Expects keyframe');
    if (pkt.pts > video.currentTime + fullAhead) throw new Error("Platform's packet buffer overflow.");
    appended.push({ k: tr.kind, id, pts: pkt.pts, dts: pkt.dts, dur: pkt.duration,
                    key: !!pkt.isKeyFrame, sess: pkt.sessionId, sz: data.length });
    if (tr.kind === 'v' && pkt.isKeyFrame) tr.needKey = false;
  }
  static async appendEndOfTrackAsync() {}
}

const log = [];                            // vec-* events (all)
let couSeq = 0;
globalThis.tizentvwasm = {
  ElementaryMediaStreamSource: FakeEMSS,
  ElementaryMediaTrack: { ValidateVideoConfig: () => 'ConfigSupported', ValidateAudioConfig: () => 'ConfigSupported' },
  SideThreadElementaryMediaTrack: FakeTrack
};
globalThis.document = { querySelector: () => video };
URL.createObjectURL = function () { return 'blob:emss-' + (++couSeq); };

/* ---------- library events: neutral names -> historical vec-* names ---------- */
const EVMAP = {
  'source-new': 'vec-newms', 'source-no-emss': 'vec-noemss', 'source-error': 'vec-emsse',
  'source-open': 'vec-sourceopen', 'emss-open': 'vec-emss-open',
  'source-open-error': 'vec-emss-open-err', 'sb-add': 'vec-sb', 'url-created': 'vec-url',
  'source-destroy': 'vec-destroy', 'eos': 'vec-eos', 'source-ended': 'vec-sourceended',
  'eos-at': 'vec-eos-at',
  'resume': 'vec-resume', 'append': 'vec-ap', 'append-type-error': 'vec-aptype',
  'push-error': 'vec-err', 'reset': 'vec-reset', 'abort': 'vec-abort', 'remove': 'vec-rm',
  'change-type': 'vec-changeType', 'timestamp-offset': 'vec-tsoff', 'mode': 'vec-mode',
  'append-window': 'vec-aw', 'quota': 'vec-quota', 'container': 'vec-container',
  'demux-events': 'vec-be', 'resync': 'vec-resync', 'no-moof': 'vec-nomoof',
  'init': 'vec-init', 'init-error': 'vec-init-err', 'reinit': 'vec-reinit',
  'segment': 'vec-seg', 'segment-error': 'vec-seg-err', 'segment-first': 'vec-seg0',
  'feed-drop': 'vec-bufdrop', 'trim-ahead': 'vec-trim',
  'coord-nudge': 'vec-seek-nudge', 'coord-align': 'vec-align',
  'coord-align-fallback': 'vec-alignf', 'coord-skip': 'vec-skip', 'coord-anchor': 'vec-anchor',
  'anomaly': 'vec-anom', 'handler-error': 'vec-ev-err', 'capability-probe': 'vec-sup',
  'track-add': 'vec-add', 'validate-video': 'vec-val-v', 'validate-audio': 'vec-val-a',
  'validate-video-error': 'vec-val-v-err', 'track-add-error': 'vec-add-err',
  'trackopen': 'vec-trackopen', 'trackclosed': 'vec-trackclose', 'session': 'vec-sess',
  'seek': 'vec-seek', 'seek-fallback': 'vec-seekf', 'seek-nudge': 'vec-seek-n',
  'seek-plain': 'vec-seek-p', 'refill': 'vec-refill', 'append-full': 'vec-full',
  'append-stale': 'vec-stale', 'append-needs_key_frame': 'vec-needkey',
  'append-failed': 'vec-refused', 'append-error': 'vec-appenderr',
  'end-of-track': 'vec-eot', 'end-of-track-error': 'vec-eot-err',
  'full-stuck': 'vec-full-stuck', 'seek-wait': 'vec-seekwait', 'no-audio-track': 'vec-no-audio',
  'eos-gap': 'vec-eos-gap'
};
function mapEvent(e) {
  const o = {};
  for (const k in e) o[k] = e[k];
  o.ev = EVMAP[e.ev] || e.ev;
  return o;
}

/* live options object: the sections mutate __hubVecCfg (keepAhead, maxBufBytes) */
const OPTS = {
  keepBehind: 30, keepAhead: 0, maxBufBytes: 0,
  demux: {
    probe: () => 'mp4',
    parseInit(b) { const x = parseBox(b); return x.obj; },
    parseSegment(seg) { const x = parseBox(seg); return { samples: x.obj.samples.map((s) => ({ ...s, data: new Uint8Array(s.n || 8) })) }; },
    avcCToAnnexB: () => ({ extra: new Uint8Array(0), nalLen: 4 }),
    avccToAnnexB: (d) => d
  },
  log: (e) => { log.push(mapEvent(e)); }
};
globalThis.window = {
  parent: { postMessage: () => {} },
  __hubVecCfg: OPTS,           /* the sections mutate this live options object */
  __hubVecDiag: () => JSON.stringify(sources().map((s) => s.diagnostics()))
};
install(OPTS);
const MS = globalThis.window.MediaSource;

/* ---------- harness ---------- */
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('   ok   ' + name); }
  else { fail++; console.log('   FAIL ' + name + (detail !== undefined ? '  ' + JSON.stringify(detail) : '')); }
}
function section(t) { console.log('\n== ' + t); }
const sleep = (n) => new Promise((r) => setTimeout(r, n));
const r3 = (x) => Math.round(x * 1000) / 1000;
function ptsOf(list, kind) { return list.filter((a) => !kind || a.k === kind).map((a) => r3(a.pts)); }
function lastOf(list, kind) { const l = list.filter((a) => !kind || a.k === kind); return l[l.length - 1]; }
function evs(name) { return log.filter((d) => d.ev === name); }
const VINIT = { codec: 'av01', codecString: 'av01.0.13M.08', width: 3840, height: 2160, timescale: 1000,
                duration: 60, extradata: [], annexb: false, trackId: 1 };
const AINIT = { codec: 'mp4a', codecString: 'mp4a.40.2', channels: 2, rate: 48000, timescale: 48000,
                duration: 60, extradata: [], annexb: false, trackId: 2 };
/* segments: dts in timescale units (1000 video, 48000 audio) */
function vseg(t, dur, key, n) { return cat2(box('moof', { samples: [{ dts: t * 1000, dur: dur * 1000, key: !!key, n: n || 16 }] }), box('mdat', {})); }
function aseg(t, dur, n) { return cat2(box('moof', { samples: [{ dts: Math.round(t * 48000), dur: Math.round(dur * 48000), key: true, n: n || 8 }] }), box('mdat', {})); }
async function ap(sb, ...boxes) { for (const b of boxes) sb.appendBuffer(b.slice().buffer); await sleep(150); }
function dump(tag) {
  const f = (l) => l.map((p) => `${p.pts.toFixed(2)}${p.key ? '*' : ''}->${p.dts.toFixed(2)}`).join(' ');
  console.log(`   --- ${tag}\n       V: ${f(appended.filter((a) => a.k === 'v'))}\n       A: ${f(appended.filter((a) => a.k === 'a'))}`);
}
/* the platform seek sequence (elementary_media_track_listener.h):
 * trackclosed(kTrackSeeking) -> sessionidchanged -> seek(newTime) -> trackopen */
async function platformSeek(kind, t, sess, withSeekEv) {
  video.currentTime = t;
  const tr = tracks[kind];
  tr.close('kTrackSeeking');
  tr.setSession(sess);
  if (withSeekEv !== false) tr.seek(t);
  tr.open(sess);
  await sleep(150);
}

/* ================= 1. playback 0 -> 2 s ================= */
section("1. playback 0 -> 2 s: the façade fills the buffer, the reader pushes up to ct + 2.5 s");
const ms = new MS();
const sbv = ms.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
const sba = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
const opened = new Promise((res) => ms.addEventListener('sourceopen', () => res(true)));
const url = URL.createObjectURL(ms);
video.src = url;
await opened;
await ap(sbv, box('moov', VINIT));
await ap(sba, box('moov', AINIT));
await sleep(400);                              // EMSS open(): 250 ms
check("EMSS source opened (sourceopen)", ms.readyState === 'open', ms.readyState);
check("video track mounted", !!sbv._reader && sbv._reader.trackId > 0, sbv._reader && sbv._reader.trackId);
check("audio track mounted", !!sba._reader && sba._reader.trackId > 0, sba._reader && sba._reader.trackId);
check("emss.open() called", ms._opened && ms._emss.readyState === 'open', ms._emss.readyState);
check("video mime av01.0.13M.08", ms._emss.tracks[0] && sbv._reader.init.codecString === 'av01.0.13M.08', sbv._reader.init.codecString);

await ap(sbv, vseg(0, 0.5, true), vseg(0.5, 0.5, false), vseg(1, 0.5, false), vseg(1.5, 0.5, false));
await ap(sba, aseg(0, 0.5), aseg(0.5, 0.5), aseg(1, 0.5), aseg(1.5, 0.5));
dump('lecture 0->2 s');
check("video 0..1.5 pushed", JSON.stringify(ptsOf(appended, 'v')) === JSON.stringify([0, 0.5, 1, 1.5]), ptsOf(appended, 'v'));
check("audio 0..1.5 pushed", JSON.stringify(ptsOf(appended, 'a')) === JSON.stringify([0, 0.5, 1, 1.5]), ptsOf(appended, 'a'));
check("video buffer = 4 frames, 2 s", sbv._buf.length === 4 && Math.abs(sbv._buf.end - 2) < 1e-6, sbv._buf.stats());
check("buffered (MSE) = [0, 2]", sbv.buffered.length === 1 && Math.abs(sbv.buffered.end(0) - 2) < 1e-6, sbv.buffered.length);
check("one push per frame (no duplicate)", appended.filter((a) => a.k === 'v').length === 4, appended.length);
check("log: mp4 container probed on both tracks", evs('vec-container').length === 2);


/* ================= 2. REWIND inside the buffer, NO new byte =================
 * The case that froze the vector (§17): the reader sends no byte to the new
 * position. Here the platform does its seek sequence and the reader serves the
 * buffered frames again. */
section("2. rewind 0.4 s INSIDE the buffer: the platform seeks, NO appendBuffer, the track restarts");
{
  const nAp = evs('vec-ap').length, nApp = appended.length;
  await platformSeek('v', 0.4, 2);
  await platformSeek('a', 0.4, 2);
  await sleep(200);
  dump('apres recul 0,4 s (aucun octet)');
  const v = appended.slice(nApp).filter((p) => p.k === 'v'), a = appended.slice(nApp).filter((p) => p.k === 'a');
  check("no new appendBuffer (the reader sends nothing)", evs('vec-ap').length === nAp, evs('vec-ap').length - nAp);
  check("video served again from the buffer (0 / 0.5 / 1 / 1.5)", JSON.stringify(v.map((p) => r3(p.pts))) === JSON.stringify([0, 0.5, 1, 1.5]), v.map((p) => p.pts));
  check("video restarts on the key frame <= 0.4 (0.0)", v[0].pts === 0 && v[0].key === true, v[0]);
  check("audio served again too", a.length === 4, a.length);
  check("packets in the new session (2)", appended.slice(nApp).every((p) => p.sess === 2), appended.slice(nApp).map((p) => p.sess));
  check("no 'keyframe' refusal (restart on a key)", sbv._reader._errors.needKey === 0, sbv._reader._errors);
  check("log: vec-seek + vec-refill traced", evs('vec-seek').length >= 2 && evs('vec-refill').length >= 2,
        [evs('vec-seek').length, evs('vec-refill').length]);
  check("an announced seek is not replayed by the guard (no vec-seekf)", evs('vec-seekf').length === 0, evs('vec-seekf').length);
  check("the seek target is in the trace (tt)", evs('vec-seek')[0] && Math.abs(evs('vec-seek')[0].tt - 0.4) < 1e-6, evs('vec-seek')[0]);
  check("the buffer is intact (4 frames)", sbv._buf.length === 4, sbv._buf.length);
}

/* ================= 3. the reader re-appends at the new position ================= */
section("3. after the rewind the reader re-appends: overlap -> the buffered data wins");
{
  const nApp = appended.length;
  sbv.abort();
  await ap(sbv, vseg(0.4, 0.5, true, 20), vseg(0.9, 0.5, false));
  const bd = evs('vec-bufdrop');
  check("overlapping frames refused (MSE rule)", bd.length >= 1 && bd[0].ov >= 1, bd[0]);
  check("buffer unchanged (4 frames)", sbv._buf.length === 4, sbv._buf.length);
  check("no duplicate packet pushed", appended.length === nApp, appended.length - nApp);
  check("still a single range [0, 2]", sbv._buf.ranges().length === 1 && Math.abs(sbv._buf.end - 2) < 1e-6, sbv._buf.ranges());
}

/* ================= 4. seek WITHOUT a 'seek' event (clock fallback) ================= */
section("4. close -> session -> open WITHOUT a seek event: fallback on the clock");
{
  const nApp = appended.length;
  await platformSeek('a', 0.4, 3, false);       // no 'seek': the platform announces nothing more
  await sleep(200);
  const a = appended.slice(nApp).filter((p) => p.k === 'a');
  check("audio served again from the buffer by the fallback", a.length === 4, a.length);
  check("fallback traced (vec-seekf)", evs('vec-seekf').length >= 1, evs('vec-seekf').length);
  check("fallback: session 3", a.every((p) => p.sess === 3), a.map((p) => p.sess));
  check("fallback: restart on the key frame <= 0.4", a[0].pts === 0, a[0].pts);
}

/* ================= 6. real remove() then seek into the hole ================= */
section("6. remove(a,b) really removes; seek in the hole -> wait -> resolution");
{
  video.currentTime = 0.6; await sleep(120);
  sbv.remove(0, 2);
  check("remove(0,2) empties the buffer", sbv._buf.length === 0, sbv._buf.length);
  const rm = evs('vec-rm');
  check("remove traced with the number of frames removed", rm.length >= 1 && rm[rm.length - 1].rm === 4, rm[rm.length - 1]);
  const nApp = appended.length;
  await sleep(150);
  check("nothing is pushed while the hole is not filled", appended.length === nApp, appended.length - nApp);
  check("the seek target stays pending", sbv._reader._pendingSeek !== null, sbv._reader._pendingSeek);
  await ap(sbv, vseg(0.6, 0.5, true, 24), vseg(1.1, 0.5, false, 24));
  const v = appended.slice(nApp).filter((p) => p.k === 'v');
  check("bytes arrived, the seek resolves", sbv._reader._pendingSeek === null, sbv._reader._pendingSeek);
  check("restart on key frame 0.6 then 1.1", JSON.stringify(v.map((p) => r3(p.pts))) === JSON.stringify([0.6, 1.1]), v.map((p) => p.pts));
}

/* ================= 7. endOfStream then re-append ================= */
section("7. endOfStream then re-append: the track resumes (MSE contract)");
{
  ms.endOfStream();
  await sleep(200);
  check("EOS: state ended", evs('vec-eos').length >= 1 && ms.readyState === 'ended', ms.readyState);
  check("EOS traced per track", evs('vec-eot').length >= 2, evs('vec-eot').length);
  const nApp = appended.length;
  await ap(sbv, vseg(2, 0.5, true, 28));
  check("re-append: the source goes back to open", ms.readyState === 'open', ms.readyState);
  check("re-append: the track resumes (2.0 pushed)",
        appended.slice(nApp).some((p) => p.k === 'v' && Math.abs(p.pts - 2) < 1e-6), appended.slice(nApp).map((p) => p.pts));
}

/* ================= 8. media timeline kept as it comes (no rebase) ================= */
section("8. media timeline kept: video at 18.0 s / audio at 20.0 s -> pts untouched");
{
  video.currentTime = 18;               // the player resumed at 18 s on the media timeline
  const ms2 = new MS();
  const bv = ms2.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const ba = ms2.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o2 = new Promise((res) => ms2.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms2);
  await o2;
  await ap(bv, box('moov', VINIT));
  await ap(ba, box('moov', AINIT));
  await sleep(400);
  const nApp = appended.length;
  await ap(bv, vseg(18, 0.5, true, 30), vseg(18.5, 0.5, false, 30));
  await ap(ba, aseg(20, 0.5, 15));
  await sleep(150);
  const v2 = appended.slice(nApp).filter((p) => p.k === 'v'), a2 = appended.slice(nApp).filter((p) => p.k === 'a');
  check("video kept at 18 / 18.5 (no rebase)", JSON.stringify(v2.map((p) => r3(p.pts))) === JSON.stringify([18, 18.5]), v2.map((p) => p.pts));
  check("audio kept at 20 (media timeline)", a2.length === 1 && Math.abs(a2[0].pts - 20) < 1e-6, a2.map((p) => p.pts));
  const d = JSON.parse(window.__hubVecDiag());
  const last = d[d.length - 1];
  check("diag: the last source exposes fr / nx (buffer, cursor)",
        !!last && last.sbs.length === 2 && last.sbs[0].fr === 2 && typeof last.sbs[0].nx === 'number', last && last.sbs[0]);
}

/* ================= 9. POSITION JUMP (the 23/12 freeze gets plugged) ================= */
section("9. position jump: giant duration capped, hole visible, rewind into the hole = wait, restart on a nearby key");
{
  video.currentTime = 0;
  const ms3 = new MS();
  const sv = ms3.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const o3 = new Promise((res) => ms3.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms3);
  await o3;
  await ap(sv, box('moov', VINIT));
  await sleep(400);
  for (const b of evs('vec-anom')) log.splice(log.indexOf(b), 1);        // tokens from before
  /* media timeline kept: the frame at 30 s stays at 30, the jump lands at 799 */
  await ap(sv, vseg(30, 751, true, 16));          // 1 frame at 30 s, duration = the jump (751 s)
  await ap(sv, vseg(799, 0.5, true, 16));         // the reader jumped to 799
  await ap(sv, vseg(799.5, 0.5, false, 16));
  const an = evs('vec-anom');
  check("anomaly dur-big traced", an.some((e) => e.kind === 'dur-big'), an);
  const dg = JSON.parse(window.__hubVecDiag());
  const d = dg[dg.length - 1].sbs[0];
  check("max buffer duration capped (1 s)", d.dmax === 1, d.dmax);
  check("2 ranges: the hole 31..799 is visible to the page", d.rg.length === 2, d.rg);
  check("buffered (MSE) = 2 ranges", sv.buffered.length === 2, sv.buffered.length);
  const n0 = appended.length;
  await platformSeek('v', 764.87, 4);            // rewind INTO the hole (31..799)
  const v = appended.slice(n0).filter((p) => p.k === 'v');
  check("no frame pushed at 30 s (aberrant key refused)", v.length === 0, v.map((p) => p.pts));
  check("the target stays pending", sv._reader._pendingSeek !== null && Math.abs(sv._reader._pendingSeek - 764.87) < 0.01, sv._reader._pendingSeek);
  check("anomaly seek-wait traced", evs('vec-seekwait').length >= 1, evs('vec-seekwait'));
  await ap(sv, vseg(764, 0.5, true, 16), vseg(764.5, 0.5, false, 16));   // the page re-appends there (media 764)
  const v2 = appended.slice(n0).filter((p) => p.k === 'v');
  check("bytes arrived, restart on key 764", v2.length > 0 && Math.abs(v2[0].pts - 764) < 1e-6, v2.map((p) => p.pts));
  check("target resolved", sv._reader._pendingSeek === null, sv._reader._pendingSeek);
}

/* ================= 10. NUDGE: audio hole + blocked `seeking` (23/12 evening freeze) =================
 * MSE spec §2.4.3 Seeking: the element waits for an appendBuffer covering the target
 * (no clamp). The page never appends the hole -> the façade seeks the element again
 * to the first common servable point (what the page would do if it read buffered).
 * Everything happens on video.currentTime + the platform sequence. */
section("10. audio hole 1..70, rewind to 66.15: the façade nudges the clock to the common key (70)");
{
  video.currentTime = 0;
  const ms4 = new MS();
  const sv = ms4.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa = ms4.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o4 = new Promise((res) => ms4.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms4);
  await o4;
  await ap(sv, box('moov', VINIT));
  await ap(sa, box('moov', AINIT));
  await sleep(400);
  await ap(sv, vseg(0, 1, true), vseg(1, 1, false));                 // t0 = 0 for both tracks
  await ap(sa, aseg(0, 1), aseg(1, 1));
  await ap(sv, vseg(64, 1, true), vseg(65, 1, false), vseg(66, 1, false), vseg(67, 1, false),
            vseg(68, 1, false), vseg(69, 1, false), vseg(70, 1, true), vseg(71, 1, false));
  await ap(sa, aseg(70, 1), aseg(71, 1));                            // audio jumps 1 -> 70: the hole is never appended
  video.currentTime = 70;                                            // playback is "advanced"
  await sleep(250);
  const nApp = appended.length, nN0 = evs('vec-seek-nudge').length;
  await platformSeek('v', 66.15, 3);                                 // REWIND into the hole
  await platformSeek('a', 66.15, 3);
  /* the target is not covered by audio: the page gets seekNudgeMs (2 s)
   * (MSE spec §2.4.3: the element waits for an appendBuffer covering the target) */
  await sleep(2100);
  const v3 = appended.slice(nApp).filter((p) => p.k === 'v');
  check("video restarts on the common key 70 (audio does not serve 64)", v3.length >= 1 && v3[0].pts === 70 && v3[0].key === true, v3.map((p) => p.pts));
  const nd = evs('vec-seek-nudge').slice(nN0);
  check("nudge traced (66.15 -> 70, video key covered by audio)", nd.length === 1 && Math.abs(nd[0].from - 66.15) < 0.01 && Math.abs(nd[0].to - 70) < 0.01, nd);
  check("anomaly seek-nudge counted", evs('vec-anom').some((e) => e.kind === 'seek-nudge'), evs('vec-anom').map((e) => e.kind));
  check("the element clock moves to 70", Math.abs(video.currentTime - 70) < 0.01, video.currentTime);
  check("audio resolved on 70 (clamp up)", sa._reader._pendingSeek === null && sa._reader._next >= 70, sa._reader._pendingSeek);
  const a3 = appended.filter((p) => p.k === 'a' && p.sess === 3).map((p) => r3(p.pts));
  check("audio restarts at frame 70 (without waiting for a platform sequence)", a3.includes(70), a3.slice(0, 6));
  await platformSeek('a', 70, 4);                                   // the platform restarts from there
  await platformSeek('v', 70, 4);
  await sleep(250);
  check("audio resolved (target 70 served by the buffer)", sa._reader._pendingSeek === null, sa._reader._pendingSeek);
  const a4 = appended.filter((p) => p.k === 'a' && p.sess === 4).map((p) => r3(p.pts));
  check("audio restarted from buffered frame 70", a4.length >= 1 && a4[0] === 70, a4);
  /* hole larger than maxGapSkip (30 s) on both sides: no nudge, we wait for the page */
  await platformSeek('a', 32, 5);
  await platformSeek('v', 32, 5);
  await sleep(2400);
  check("hole > 30 s: no second nudge (wait for the page)", evs('vec-seek-nudge').length === nN0 + 1, evs('vec-seek-nudge').length - nN0);
}

/* ================= 11. open() waits for the 2nd track =================
 * Measured TV 23/12: audio init, then video init more than 250 ms later -> the old
 * fixed-250 ms open() made addVideoTrack fail ("only when ... closed"). */
section("11. open() waits until every SourceBuffer has its track (late video init)");
{
  video.currentTime = 0;
  const ms5 = new MS();
  const sv5 = ms5.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa5 = ms5.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o5 = new Promise((res) => ms5.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms5);
  await o5;
  await ap(sv5, box('moov', VINIT));
  await sleep(600);                                            // well beyond the former 250 ms
  check("not opened while a SourceBuffer has no track", ms5._opened === false && !!sv5._reader, ms5._opened);
  await ap(sa5, box('moov', AINIT));
  await sleep(300);
  check("opened as soon as the 2nd track is mounted", ms5._opened === true && ms5._emss.readyState === 'open', ms5._opened);
  check("both tracks are mounted", !!sv5._reader && !!sa5._reader, [!!sv5._reader, !!sa5._reader]);
}

/* ================= 12. the "advance then rewind" freeze: BOTH tracks restart on the key =================
 * Measured TV 23/12 evening: target 34.57 -> video restarts on its key 30.93, audio on
 * target 34.56; the platform places itself on the first packet (30.93) and audio,
 * beyond ct + 2.5 s, is no longer pushed -> rs 2, freeze. So the façade chooses a common
 * point (video key covered by audio) and both tracks restart there. */
section("12. rewind: video restarts on its key (30) and audio TOO (advance/rewind freeze)");
{
  video.currentTime = 0;
  const ms6 = new MS();
  const sv6 = ms6.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa6 = ms6.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o6 = new Promise((res) => ms6.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms6);
  await o6;
  await ap(sv6, box('moov', VINIT));
  await ap(sa6, box('moov', AINIT));
  await sleep(400);
  await ap(sv6, vseg(0, 0.5, true), vseg(0.5, 0.5, false));          // t0 = 0 for both tracks
  await ap(sa6, aseg(0, 0.5), aseg(0.5, 0.5));
  await ap(sv6, vseg(30, 1, true), vseg(31, 1, false), vseg(32, 1, false), vseg(33, 1, false),
            vseg(34, 1, false), vseg(35, 1, false), vseg(36, 1, true));
  await ap(sa6, aseg(30, 1), aseg(31, 1), aseg(32, 1), aseg(33, 1), aseg(34, 1), aseg(35, 1), aseg(36, 1));
  video.currentTime = 36;
  await sleep(300);
  const nApp = appended.length, nAl = evs('vec-align').length;
  await platformSeek('v', 34.57, 7);
  await sleep(220);
  check("the element clock is moved to the key (30): otherwise the platform drops packets arriving behind it", Math.abs(video.currentTime - 30) < 0.01, video.currentTime);
  await platformSeek('a', 34.57, 7);
  await sleep(250);
  const v6 = appended.slice(nApp).filter((p) => p.k === 'v');
  const a6 = appended.slice(nApp).filter((p) => p.k === 'a');
  check("video restarts on key 30 (<= 34.57)", v6.length >= 1 && v6[0].pts === 30 && v6[0].key === true, v6.slice(0, 3).map((p) => p.pts));
  check("audio restarts AT 30 TOO (not 34.57)", a6.length >= 1 && Math.abs(a6[0].pts - 30) < 1e-6, a6.slice(0, 3).map((p) => p.pts));
  const al = evs('vec-align').slice(-1)[0];
  check("alignment traced (34.57 -> 30)", evs('vec-align').length === nAl + 1 && Math.abs(al.from - 34.57) < 0.01 && Math.abs(al.to - 30) < 1e-6, al);
  check("no nudge (no forward jump)", evs('vec-seek-nudge').every((e) => Math.abs(e.from - 34.57) > 0.01), evs('vec-seek-nudge').map((e) => e.from));
  check("both tracks resolved (cursor placed)", sv6._reader._pendingSeek === null && sa6._reader._pendingSeek === null,
        [sv6._reader._pendingSeek, sa6._reader._pendingSeek]);
}

/* ================= 13. advance toward an unbuffered zone =================
 * Measured TV 23/12: +30 s on a video where the only buffered key was 19 s behind
 * -> the façade aligned on that key (19 s backward jump), then append-full and freeze.
 * Rule: a key <= target is accepted only when close (alignDownMax) or the target is
 * covered; otherwise we WAIT for the page (MSE spec §2.4.3: the element waits for an
 * appendBuffer covering the target). */
section("13. advance outside the buffer: no backward jump to a distant key, we wait for the page");
{
  video.currentTime = 0;
  const ms7 = new MS();
  const sv7 = ms7.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa7 = ms7.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o7 = new Promise((res) => ms7.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms7);
  await o7;
  await ap(sv7, box('moov', VINIT));
  await ap(sa7, box('moov', AINIT));
  await sleep(400);
  await ap(sv7, vseg(0, 0.5, true), vseg(0.5, 0.5, false));
  await ap(sa7, aseg(0, 0.5), aseg(0.5, 0.5));
  await ap(sv7, vseg(20, 1, true), vseg(21, 1, false));
  await ap(sa7, aseg(20, 1), aseg(21, 1));
  video.currentTime = 21;
  await sleep(300);
  const nApp = appended.length, nAl = evs('vec-align').length;
  await platformSeek('v', 35, 8);
  await platformSeek('a', 35, 8);
  await sleep(2600);
  check("no backward jump (no align to key 20, 15 s behind)", evs('vec-align').length === nAl, evs('vec-align').slice(-2));
  check("nothing is pushed: we wait for the page", appended.length === nApp, appended.length - nApp);
  check("the target stays pending", sv7._reader._pendingSeek !== null && sa7._reader._pendingSeek !== null,
        [sv7._reader._pendingSeek, sa7._reader._pendingSeek]);
  await ap(sv7, vseg(35, 1, true, 16), vseg(36, 1, false, 16));
  await ap(sa7, aseg(35, 1), aseg(36, 1));
  await sleep(300);
  const v7 = appended.slice(nApp).filter((p) => p.k === 'v');
  const a7 = appended.slice(nApp).filter((p) => p.k === 'a');
  check("bytes arrive at the target: video restarts at 35", v7.length >= 1 && v7[0].pts === 35 && v7[0].key === true, v7.slice(0, 2).map((p) => p.pts));
  check("audio restarts at 35 (both tracks at the same point)", a7.length >= 1 && Math.abs(a7[0].pts - 35) < 1e-6, a7.slice(0, 2).map((p) => p.pts));
}

/* ================= 14. hole in the buffer: hole jump (TV freeze, 23/12 night) =================
 * The page switches quality (VP9) and re-appends from the next segment: hole
 * 5..15 on both tracks, ct stuck at 5 -> final rs 2. After stallSkipMs the
 * façade jumps to the point served after the hole (key 15, covered by audio). */
section("14. hole in the buffer: after STALL_SKIP_MS the façade jumps to the point served after the hole");
{
  video.currentTime = 0;
  const ms8 = new MS();
  const sv8 = ms8.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa8 = ms8.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o8 = new Promise((res) => ms8.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms8);
  await o8;
  await ap(sv8, box('moov', VINIT));
  await ap(sa8, box('moov', AINIT));
  await sleep(400);
  await ap(sv8, vseg(0, 0.5, true), vseg(0.5, 0.5, false), vseg(1, 0.5, false), vseg(1.5, 0.5, false),
            vseg(2, 0.5, false), vseg(2.5, 0.5, false), vseg(3, 0.5, false), vseg(3.5, 0.5, false),
            vseg(4, 0.5, false), vseg(4.5, 0.5, false));
  await ap(sa8, aseg(0, 0.5), aseg(0.5, 0.5), aseg(1, 0.5), aseg(1.5, 0.5), aseg(2, 0.5),
            aseg(2.5, 0.5), aseg(3, 0.5), aseg(3.5, 0.5), aseg(4, 0.5), aseg(4.5, 0.5));
  await ap(sv8, vseg(15, 0.5, true), vseg(15.5, 0.5, false), vseg(16, 0.5, false));
  await ap(sa8, aseg(15, 0.5), aseg(15.5, 0.5), aseg(16, 0.5));
  video.currentTime = 5;
  await sleep(500);
  const nApp = appended.length;
  check("the hole is visible (2 ranges)", sv8._buf.ranges().length === 2, sv8._buf.ranges());
  check("nothing is pushed at 15 while ct does not move", appended.slice(nApp).length === 0, appended.slice(nApp).length);
  const nS = evs('vec-skip').length;
  await sleep(3200);
  const sk = evs('vec-skip').slice(-1)[0];
  check("hole jump traced (5 -> 15)", evs('vec-skip').length === nS + 1 && Math.abs(sk.from - 5) < 0.01 && Math.abs(sk.to - 15) < 1e-6, sk);
  check("anomaly stall-skip counted", evs('vec-anom').some((e) => e.kind === 'stall-skip'), evs('vec-anom').map((e) => e.kind));
  check("the element clock jumps to 15", Math.abs(video.currentTime - 15) < 0.01, video.currentTime);
  await sleep(300);
  const v8 = appended.slice(nApp).filter((p) => p.k === 'v');
  check("video restarts from key 15", v8.length >= 1 && v8[0].pts === 15 && v8[0].key === true, v8.slice(0, 3).map((p) => p.pts));
}

/* ================= 15. the page is still loading: do not release coordination too early =========
 * Measured TV 23/12: +30 s -> the page loads the 4K video (VP9, ~14 MB) and audio is
 * already there. Releasing coordination after 2 s sent audio to the target (56.4) and
 * video to its key 5 s earlier (51.2) -> playhead on the key, freeze. We wait while no
 * common point exists; when the video arrives, both tracks restart on the common key. */
section("15. target covered by audio only: we wait for the video (no release at 2 s)");
{
  video.currentTime = 0;
  const ms9 = new MS();
  const sv9 = ms9.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa9 = ms9.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o9 = new Promise((res) => ms9.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms9);
  await o9;
  await ap(sv9, box('moov', VINIT));
  await ap(sa9, box('moov', AINIT));
  await sleep(400);
  await ap(sv9, vseg(0, 0.5, true), vseg(0.5, 0.5, false), vseg(1, 0.5, false), vseg(1.5, 0.5, false),
            vseg(2, 0.5, false));
  await ap(sa9, aseg(0, 0.5), aseg(0.5, 0.5), aseg(1, 0.5), aseg(1.5, 0.5), aseg(2, 0.5));
  await ap(sa9, aseg(20, 1), aseg(21, 1), aseg(22, 1), aseg(23, 1), aseg(24, 1), aseg(25, 1),
            aseg(26, 1), aseg(27, 1));                  // audio is ahead, video is not
  const nApp = appended.length, nAl = evs('vec-align').length, nSP = evs('vec-seek-p').length;
  await platformSeek('v', 25, 9);
  await platformSeek('a', 25, 9);
  await sleep(2600);
  check("no release at 2 s (no vec-seek-p since this seek)", evs('vec-seek-p').length === nSP, evs('vec-seek-p').slice(nSP));
  check("no track starts before the video", appended.slice(nApp).filter((p) => p.sess === 9).length === 0,
        appended.slice(nApp).slice(-3).map((p) => p.pts));
  check("both targets stay pending", sv9._reader._pendingSeek !== null && sa9._reader._pendingSeek !== null,
        [sv9._reader._pendingSeek, sa9._reader._pendingSeek]);
  await ap(sv9, vseg(20, 1, true, 16), vseg(21, 1, false, 16), vseg(22, 1, false, 16),
            vseg(23, 1, false, 16), vseg(24, 1, false, 16), vseg(25, 1, false, 16));
  await sleep(400);
  const al = evs('vec-align').slice(-1)[0];
  check("video arrives: alignment on the common key 20", evs('vec-align').length === nAl + 1 && Math.abs(al.to - 20) < 1e-6, al);
  const v9 = appended.slice(nApp).filter((p) => p.k === 'v' && p.sess === 9);
  const a9 = appended.slice(nApp).filter((p) => p.k === 'a' && p.sess === 9);
  check("video restarts from key 20", v9.length >= 1 && v9[0].pts === 20 && v9[0].key === true, v9.slice(0, 3).map((p) => p.pts));
  check("audio restarts AT 20 TOO (not 25)", a9.length >= 1 && Math.abs(a9[0].pts - 20) < 1e-6, a9.slice(0, 3).map((p) => p.pts));
}

/* ================= 16. rewind into a hole NOBODY covers: wait, do not jump =========
 * Measured TV 23/12: after +40 s, the page had only appended a block from 57.2; a
 * rewind to 43.05 (hole 33->57.2 on both tracks) was "nudged" forward (key 63.2)
 * = lost rewind. Rule: if NO track covers the target, the page will reload it
 * -> we wait (MSE spec §2.4.3). */
section("16. rewind into an uncovered hole: we wait for the page, no forward jump");
{
  video.currentTime = 0;
  const msA = new MS();
  const svA = msA.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const saA = msA.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const oA = new Promise((res) => msA.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(msA);
  await oA;
  await ap(svA, box('moov', VINIT));
  await ap(saA, box('moov', AINIT));
  await sleep(400);
  await ap(svA, vseg(0, 0.5, true), vseg(0.5, 0.5, false), vseg(1, 0.5, false), vseg(1.5, 0.5, false));
  await ap(saA, aseg(0, 0.5), aseg(0.5, 0.5), aseg(1, 0.5), aseg(1.5, 0.5));
  await ap(svA, vseg(57, 1, true, 16), vseg(58, 1, false, 16), vseg(59, 1, false, 16),
            vseg(60, 1, false, 16), vseg(61, 1, false, 16), vseg(62, 1, false, 16),
            vseg(63, 1, false, 16), vseg(64, 1, false, 16));
  await ap(saA, aseg(57, 1), aseg(58, 1), aseg(59, 1), aseg(60, 1), aseg(61, 1),
            aseg(62, 1), aseg(63, 1), aseg(64, 1));
  video.currentTime = 63;
  await sleep(300);
  const nApp = appended.length, nN = evs('vec-seek-nudge').length, nAl = evs('vec-align').length;
  await platformSeek('v', 43.05, 10);
  await platformSeek('a', 43.05, 10);
  await sleep(2600);
  check("no forward jump (no nudge)", evs('vec-seek-nudge').length === nN, evs('vec-seek-nudge').slice(-1));
  check("no alignment either", evs('vec-align').length === nAl, evs('vec-align').slice(-1));
  check("nothing is pushed: the page must reload", appended.slice(nApp).filter((p) => p.sess === 10).length === 0,
        appended.slice(nApp).slice(-2).map((p) => [p.k, p.pts]));
  check("the target stays pending on both tracks", svA._reader._pendingSeek !== null && saA._reader._pendingSeek !== null,
        [svA._reader._pendingSeek, saA._reader._pendingSeek]);
  await ap(svA, vseg(43, 1, true, 16), vseg(44, 1, false, 16), vseg(45, 1, false, 16), vseg(46, 1, false, 16));
  await ap(saA, aseg(43, 1), aseg(44, 1), aseg(45, 1), aseg(46, 1));
  await sleep(400);
  const vA = appended.slice(nApp).filter((p) => p.k === 'v' && p.sess === 10);
  const aA = appended.slice(nApp).filter((p) => p.k === 'a' && p.sess === 10);
  check("the page delivered: video restarts on key 43", vA.length >= 1 && vA[0].pts === 43 && vA[0].key === true, vA.slice(0, 3).map((p) => p.pts));
  check("audio restarts at 43 too", aA.length >= 1 && Math.abs(aA[0].pts - 43) < 1e-6, aA.slice(0, 3).map((p) => p.pts));
}

/* ================= 17. rewind into a VIDEO hole (audio covers): 2 s give-up, nearest ==
 * TV trace 23/12 (the "-20 s"): video hole 12..24, continuous audio 0..30, target 20.2.
 * The page never appends the hole; the old give-up (10-30 s) was visible on screen.
 * Journal 53: on a REWIND the give-up is 2 s -> restart at the nearest servable point
 * (key 24, 3.8 s away, rather than key 0, 20 s away). */
section("17. VIDEO hole (audio covers): 2 s give-up, restart at the nearest point (24)");
{
  video.currentTime = 0;
  const ms8 = new MS();
  const sv8 = ms8.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa8 = ms8.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o8 = new Promise((res) => ms8.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms8);
  await o8;
  await ap(sv8, box('moov', VINIT));
  await ap(sa8, box('moov', AINIT));
  await sleep(400);
  await ap(sv8, vseg(0, 1, true), vseg(1, 1, false), vseg(2, 1, false), vseg(3, 1, false),
             vseg(4, 1, false), vseg(5, 1, false), vseg(6, 1, false), vseg(7, 1, false),
             vseg(8, 1, false), vseg(9, 1, false), vseg(10, 1, false), vseg(11, 1, false));
  await ap(sv8, vseg(24, 1, true), vseg(25, 1, false), vseg(26, 1, false), vseg(27, 1, false),
             vseg(28, 1, false), vseg(29, 1, false));
  const aud = [];
  for (let t = 0; t <= 30; t++) aud.push(aseg(t, 1));
  await ap(sa8, ...aud);
  video.currentTime = 30;
  await sleep(300);
  const nApp8 = appended.length, nN8 = evs('vec-seek-nudge').length;
  await platformSeek('v', 20.2, 10);                 // rewind into the video hole
  await platformSeek('a', 20.2, 10);
  await sleep(2700);                                 // > 2 s give-up
  const nd8 = evs('vec-seek-nudge').slice(nN8);
  check("give-up at 2 s: nudge to the nearest point (24, not 0)",
        nd8.length === 1 && Math.abs(nd8[0].from - 20.2) < 0.01 && Math.abs(nd8[0].to - 24) < 0.01, nd8);
  check("the element clock moves to 24", Math.abs(video.currentTime - 24) < 0.01, video.currentTime);
  const v8 = appended.slice(nApp8).filter((p) => p.k === 'v' && p.sess === 10);
  const a8 = appended.slice(nApp8).filter((p) => p.k === 'a' && p.sess === 10);
  check("video restarts from key 24", v8.length >= 1 && v8[0].pts === 24 && v8[0].key === true, v8.slice(0, 3).map((p) => p.pts));
  check("audio restarts at 24", a8.length >= 1 && Math.abs(a8[0].pts - 24) < 1e-6, a8.slice(0, 3).map((p) => p.pts));
  check("targets resolved", sv8._reader._pendingSeek === null && sa8._reader._pendingSeek === null,
        [sv8._reader._pendingSeek, sa8._reader._pendingSeek]);
}

/* ================= 18. directional give-up: 2 s backward, 10 s forward =====================
 * Journal 53: page activity (appends far ahead) no longer extends the wait; on a
 * rewind we resume at 2 s, on an ADVANCE we leave 10 s to the page (it loads the part). */
section("18. directional give-up: 2 s backward (even with an active page), 10 s forward");
{
  video.currentTime = 0;
  const ms9 = new MS();
  const sv9 = ms9.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa9 = ms9.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o9 = new Promise((res) => ms9.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms9);
  await o9;
  await ap(sv9, box('moov', VINIT));
  await ap(sa9, box('moov', AINIT));
  await sleep(400);
  await ap(sv9, vseg(0, 1, true), vseg(1, 1, false), vseg(2, 1, false), vseg(3, 1, false));
  await ap(sv9, vseg(24, 1, true), vseg(25, 1, false), vseg(26, 1, false), vseg(27, 1, false));
  const aud9 = [];
  for (let t = 0; t <= 30; t++) aud9.push(aseg(t, 1));
  await ap(sa9, ...aud9);
  video.currentTime = 30;
  await sleep(300);
  const nN9 = evs('vec-seek-nudge').length;
  await platformSeek('v', 20.2, 12);
  await platformSeek('a', 20.2, 12);
  await sleep(800);
  await ap(sv9, vseg(31, 1, true, 1));            // the page appends FAR AHEAD: no longer extends
  await sleep(300);
  check("at 1.1 s: no restart yet", evs('vec-seek-nudge').length === nN9, evs('vec-seek-nudge').slice(-1));
  await sleep(1500);
  const nd9 = evs('vec-seek-nudge').slice(nN9);
  check("at 2 s despite page activity: nudge to 24",
        nd9.length === 1 && Math.abs(nd9[0].to - 24) < 0.01, nd9);

  /* advance: target outside the buffer, the page is loading -> it gets its 10 s */
  video.currentTime = 0;
  const ms10 = new MS();
  const sv10 = ms10.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa10 = ms10.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o10 = new Promise((res) => ms10.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms10);
  await o10;
  await ap(sv10, box('moov', VINIT));
  await ap(sa10, box('moov', AINIT));
  await sleep(400);
  await ap(sv10, vseg(0, 1, true), vseg(1, 1, false));
  await ap(sa10, aseg(0, 1), aseg(1, 1));
  await ap(sv10, vseg(20, 1, true), vseg(21, 1, false));
  await ap(sa10, aseg(20, 1), aseg(21, 1));
  video.currentTime = 1;
  await sleep(300);
  const nN10 = evs('vec-seek-nudge').length, nAl10 = evs('vec-align').length;
  await platformSeek('v', 35, 13);
  await platformSeek('a', 35, 13);
  await sleep(2700);
  check("forward: still pending at 2.7 s (10 s left to the page)",
        evs('vec-seek-nudge').length === nN10 && evs('vec-align').length === nAl10,
        [evs('vec-seek-nudge').slice(nN10), evs('vec-align').slice(nAl10)]);
  await ap(sv10, vseg(35, 1, true, 16), vseg(36, 1, false, 16));
  await ap(sa10, aseg(35, 1), aseg(36, 1));
  await sleep(400);
  const v10 = appended.filter((p) => p.k === 'v' && p.sess === 13);
  check("the page delivered: video restarts at 35", v10.length >= 1 && v10[0].pts === 35 && v10[0].key === true, v10.slice(0, 3).map((p) => p.pts));
}

/* ================= 19. key stuck at the end of a range = dead end (TV 23/12, journal 51) ====
 * Target 12.5 in a video hole (8..20); the last key <= target is 7.5 with 0.5 s of
 * video after it. Before the minRun rule the façade aligned at once on 7.5 (5 s gap
 * <= alignDownMax) -> restart, rs 2 within the same second. Rule: a resume point must
 * have minRun (1 s) of data on ALL tracks (canPlayFrom). */
section("19. key stuck at the end of a range (run < 1 s): refused, no dead end");
{
  video.currentTime = 0;
  const ms11 = new MS();
  const sv11 = ms11.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa11 = ms11.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o11 = new Promise((res) => ms11.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms11);
  await o11;
  await ap(sv11, box('moov', VINIT));
  await ap(sa11, box('moov', AINIT));
  await sleep(400);
  /* video: 0..8 with a key at 7.5 (0.5 s of run), hole 8..20, then 20..25 */
  await ap(sv11, vseg(0, 1, true), vseg(1, 1, false), vseg(2, 1, false), vseg(3, 1, false),
             vseg(4, 1, false), vseg(5, 1, false), vseg(6, 1, false), vseg(7, 0.5, false),
             vseg(7.5, 0.5, true),
             vseg(20, 1, true), vseg(21, 1, false), vseg(22, 1, false), vseg(23, 1, false), vseg(24, 1, false));
  const a11 = [];
  for (let t = 0; t <= 35; t++) a11.push(aseg(t, 1));
  await ap(sa11, ...a11);
  video.currentTime = 6;
  await sleep(250);
  const nAl11 = evs('vec-align').length, nN11 = evs('vec-seek-nudge').length, nApp11 = appended.length;
  await platformSeek('v', 12.5, 12);
  await platformSeek('a', 12.5, 12);
  await sleep(1200);
  check("key 7.5 (0.5 s of run) is refused: no alignment", evs('vec-align').length === nAl11, evs('vec-align').slice(-1));
  check("no nudge either", evs('vec-seek-nudge').length === nN11, evs('vec-seek-nudge').slice(-1));
  check("nothing is pushed: the page must deliver", appended.slice(nApp11).filter((p) => p.sess === 12).length === 0,
        appended.slice(nApp11).slice(-2).map((p) => [p.k, p.pts]));
  await ap(sv11, vseg(10, 1, true, 16), vseg(11, 1, false, 16), vseg(12, 1, false, 16),
            vseg(13, 1, false, 16), vseg(14, 1, false, 16));
  await sleep(500);
  const v11 = appended.slice(nApp11).filter((p) => p.k === 'v' && p.sess === 12);
  const a11b = appended.slice(nApp11).filter((p) => p.k === 'a' && p.sess === 12);
  check("video restarts from key 10 (<= 12.5)", v11.length >= 1 && v11[0].pts === 10 && v11[0].key === true,
        v11.slice(0, 3).map((p) => p.pts));
  check("audio restarts at 10", a11b.length >= 1 && Math.abs(a11b[0].pts - 10) < 1e-6, a11b.slice(0, 3).map((p) => p.pts));
}

/* ================= 20. video in a hole, audio going on: audio alone is not enough =========
 * Measured TV 23/12: after aligning on 17.85 the video stopped at 17.97, audio went
 * on -> ct stuck at 17.9, rs 2, and _stallSkip saw no hole (one track covered).
 * Rule: hole = at least one track not covering ct + 0.5. */
section("20. video in a hole + continuous audio: after STALL_SKIP_MS the façade jumps (jump to key 20)");
{
  video.currentTime = 0;
  const ms12 = new MS();
  const sv12 = ms12.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa12 = ms12.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o12 = new Promise((res) => ms12.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms12);
  await o12;
  await ap(sv12, box('moov', VINIT));
  await ap(sa12, box('moov', AINIT));
  await sleep(400);
  await ap(sv12, vseg(0, 1, true), vseg(1, 1, false), vseg(2, 1, false), vseg(3, 1, false),
             vseg(4, 1, false), vseg(5, 1, false), vseg(6, 1, false), vseg(7, 1, false),
             vseg(8, 1, false), vseg(9, 1, false),
             vseg(20, 1, true), vseg(21, 1, false), vseg(22, 1, false), vseg(23, 1, false));
  const a12 = [];
  for (let t = 0; t <= 30; t++) a12.push(aseg(t, 1));
  await ap(sa12, ...a12);
  video.currentTime = 9.8;
  await sleep(600);
  const nS12 = evs('vec-skip').length, nApp12 = appended.length;
  await sleep(3200);
  const sk12 = evs('vec-skip').slice(-1)[0];
  check("hole jump traced (to key 20)", evs('vec-skip').length === nS12 + 1 && sk12 && Math.abs(sk12.to - 20) < 1e-6, sk12);
  check("the element clock jumps to 20", Math.abs(video.currentTime - 20) < 0.01, video.currentTime);
  const v12 = appended.slice(nApp12).filter((p) => p.k === 'v');
  check("video restarts from key 20", v12.length >= 1 && v12[0].pts === 20 && v12[0].key === true, v12.slice(0, 3).map((p) => p.pts));
}


/* ================= 21. misaligned stream: resynchronisation =================
 * Measured TV 24/12: the video track's `_in` reached 125 MB, "Array buffer allocation
 * failed" on every append -> no more picture. The stream was misaligned (reset in the
 * middle of a box) and the old loop broke with off = 0, `_in` growing without end. Here:
 * junk bytes then a valid segment -> resync on the next moof, `_in` bounded, frames pushed. */
section("21. misaligned stream: resync on the next box, _in bounded, frames resume");
{
  video.currentTime = 0;
  const ms21 = new MS();
  const sv21 = ms21.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa21 = ms21.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o21 = new Promise((res) => ms21.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms21);
  await o21;
  await ap(sv21, box('moov', VINIT));
  await ap(sa21, box('moov', AINIT));
  await sleep(400);
  const nR21 = evs('vec-resync').length, nApp21 = appended.length;
  const junk = new Uint8Array(12);
  new DataView(junk.buffer).setUint32(0, 0x7ffffff0);          // huge announced size
  'junk'.split('').forEach((c, i) => { junk[4 + i] = c.charCodeAt(0); });
  await ap(sv21, cat2(junk, vseg(1, 1, true)));
  await sleep(300);
  const rs21 = evs('vec-resync').slice(-1)[0];
  check("resync traced (12 bytes dropped)", evs('vec-resync').length === nR21 + 1 && rs21 && rs21.drop === 12, rs21);
  check("_in stays bounded", sv21._in.length < 4096, sv21._in.length);
  check("anomaly resync counted", evs('vec-anom').some((e) => e.kind === 'resync'), evs('vec-anom').map((e) => e.kind).slice(-3));
  const v21 = appended.slice(nApp21).filter((p) => p.k === 'v');
  /* first video frame of the stream = dts 1 s -> pts 1 (media timeline, no rebase) */
  check("the frame of the valid segment is pushed (key, pts 1)", v21.length >= 1 && v21[0].pts === 1 && v21[0].key === true, v21.slice(0, 3).map((p) => p.pts));
  /* 33 MB with no usable header -> only the tail (16 bytes) is kept */
  const nB21 = evs('vec-resync').length;
  await ap(sv21, new Uint8Array(33 * 1048576));
  await sleep(200);
  check("beyond MAX_WAIT, _in is dropped (16-byte tail)", sv21._in.length <= 16, sv21._in.length);
  const hard = evs('vec-resync').slice(-1)[0];
  check("hard resync traced", evs('vec-resync').length === nB21 + 1 && hard && hard.hard === 1, hard);
}

/* ================= 28. partial mdat: samples fed as the mdat arrives =================
 * Measured TV 25/12: a 4K HDR segment (AV1) carries one mdat of 28.6 MB; YouTube
 * appends it in pieces and stops at 18.2 MB, waiting for the picture. The reader
 * waited for the complete box -> zero frames -> frozen. Here the mdat is announced
 * 200 bytes, 120 arrive: the first sample (100 bytes) is fed at once, the second
 * only when the box completes (no duplicate). */
section("28. partial mdat: complete samples fed while the mdat arrives, remainder at completion");
{
  video.currentTime = 0;
  const ms28 = new MS();
  const sv28 = ms28.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const o28 = new Promise((res) => ms28.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms28);
  await o28;
  await ap(sv28, box('moov', VINIT));
  await sleep(400);

  const origPS = OPTS.demux.parseSegment;
  OPTS.demux.parseSegment = (seg) => {
    const x = parseBox(seg);
    const moofLen = new DataView(seg.buffer, seg.byteOffset, 4).getUint32(0);
    const avail = Math.max(0, seg.length - moofLen - 8);
    let pos = 0;
    return { samples: x.obj.samples.map((s) => {
      const n = s.n || 8;
      const sm = { ...s, data: new Uint8Array(n), trunc: (pos + n) > avail };
      pos += n;
      return sm;
    }) };
  };
  const nApp28 = appended.length;
  const moof = box('moof', { samples: [{ dts: 0, dur: 500, key: true, n: 100 }, { dts: 500, dur: 500, key: false, n: 100 }] });
  const mdatHead = (declared, have) => {          // mdat box: `declared` payload bytes announced, `have` given
    const out = new Uint8Array(8 + have);
    new DataView(out.buffer).setUint32(0, 8 + declared);
    out[4] = 0x6d; out[5] = 0x64; out[6] = 0x61; out[7] = 0x74;
    return out;
  };
  await ap(sv28, moof, mdatHead(200, 120));
  await sleep(200);
  const v28 = appended.slice(nApp28).filter((p) => p.k === 'v');
  check("mdat incomplete: the first complete sample is fed", v28.length === 1 && Math.abs(v28[0].pts) < 1e-6, v28.map((p) => p.pts));
  check("mdat-part traced", evs('mdat-part').length === 1 && evs('mdat-part')[0].got === 1, evs('mdat-part'));
  check("_in keeps the mdat (header + 120 bytes; the moof was consumed)", sv28._in.length === 128 && sv28._moof !== null, sv28._in.length);

  await ap(sv28, new Uint8Array(80));                   // the missing payload
  await sleep(200);
  const v28b = appended.slice(nApp28).filter((p) => p.k === 'v');
  check("mdat complete: only the remainder is fed (2 frames, no duplicate)", v28b.length === 2 && Math.abs(v28b[1].pts - 0.5) < 1e-6, v28b.map((p) => p.pts));
  check("_in empty and moof consumed", sv28._in.length === 0 && sv28._moof === null, sv28._in.length);
  await ap(sv28, vseg(1, 1, true));                     // a following normal segment
  await sleep(200);
  const v28c = appended.slice(nApp28).filter((p) => p.k === 'v');
  check("the next segment goes through", v28c.length === 3 && Math.abs(v28c[2].pts - 1) < 1e-6, v28c.map((p) => p.pts));
  OPTS.demux.parseSegment = origPS;
}

/* ================= 29. 4K segment: a 55 MB mdat announced, 1.5 MB in hand =================
 * Measured TV 26/12 (journal 12:24:01 -> 12:25:13): 2160p60 AV1 at ~90 Mbps -> ONE mdat
 * announced ~55 MB while YouTube had appended 1-2 MB. The header failed the MAX_WAIT
 * test (32 MiB), the anchor scan found nothing in the payload and `resync hard` threw
 * the segment away — 11 times, 34.9 MB in 51 s -> 50 s frozen at ct 894.51. A
 * RECOGNISED box (moof/mdat/styp/sidx…) is waited for up to MAX_WAIT_BIG instead. */
section("29. 4K mdat announced 55 MB, 1.5 MB arrived: waited for (no resync), samples fed as they come");
{
  video.currentTime = 0;
  const ms29 = new MS();
  const sv29 = ms29.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const o29 = new Promise((res) => ms29.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms29);
  await o29;
  await ap(sv29, box('moov', VINIT));
  await sleep(400);

  const origPS = OPTS.demux.parseSegment;
  OPTS.demux.parseSegment = (seg) => {
    const x = parseBox(seg);
    const moofLen = new DataView(seg.buffer, seg.byteOffset, 4).getUint32(0);
    const avail = Math.max(0, seg.length - moofLen - 8);
    let pos = 0;
    return { samples: x.obj.samples.map((s) => {
      const n = s.n || 8;
      const sm = { ...s, data: new Uint8Array(n), trunc: (pos + n) > avail };
      pos += n;
      return sm;
    }) };
  };
  const MB = 1048576, have = Math.round(1.5 * MB);
  const head = new Uint8Array(8 + have);
  new DataView(head.buffer).setUint32(0, 8 + 55 * MB);         // the box announces 55 MB
  head.set([0x6d, 0x64, 0x61, 0x74], 4);                      // 'mdat'
  const moof29 = box('moof', { samples: [{ dts: 0, dur: 500, key: true, n: 400 },
                                         { dts: 500, dur: 500, key: false, n: 2 * MB }] });
  const nR29 = evs('vec-resync').length, nApp29 = appended.length;
  await ap(sv29, moof29, head);
  await sleep(200);
  check("no resync on a 55 MB mdat: a recognised header is waited for",
        evs('vec-resync').length === nR29, evs('vec-resync').slice(-1));
  check("the mdat stays in _in (header + 1.5 MB), the moof is in hand",
        sv29._in.length === 8 + have && sv29._moof !== null, sv29._in.length);
  const v29 = appended.slice(nApp29).filter((p) => p.k === 'v');
  check("the complete sample is fed while the mdat is still arriving",
        v29.length === 1 && Math.abs(v29[0].pts) < 1e-6, v29.map((p) => p.pts));
  /* junk is still junk: an unknown type with an absurd size is dropped as before */
  const sv29b = ms29.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  await ap(sv29b, box('moov', AINIT));
  await sleep(200);
  const nJ29 = evs('vec-resync').length;
  const junk29 = new Uint8Array(1200000);
  new DataView(junk29.buffer).setUint32(0, 0x7ffffff0);
  junk29.set([0x6a, 0x75, 0x6e, 0x6b], 4);                    // 'junk'
  await ap(sv29b, junk29);
  await sleep(200);
  check("junk (unknown type, absurd size) is still dropped",
        evs('vec-resync').length === nJ29 + 1 && sv29b._in.length <= 16, evs('vec-resync').slice(-1));
  OPTS.demux.parseSegment = origPS;
}

/* ================= 29b. arena: a frame is a VIEW into the segment buffer =================
 * TV 27/12 (2160p60 HDR): an append of 20 MB spent 164 ms of the renderer thread in
 * Uint8Array.slice() per frame (90 fresh allocations). With a table from the moof
 * (parseMoof) the segment is copied ONCE into an arena [moof][mdat] and the frames
 * are views into it; the buffer goes back to the pool when the last frame leaves. */
section("29b. arena (parseMoof): frames are views into one buffer, pooled when the last frame goes");
{
  video.currentTime = 0;
  const msA = new MS();
  const svA = msA.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const oA = new Promise((res) => msA.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(msA);
  await oA;
  await ap(svA, box('moov', VINIT));
  await sleep(300);

  /* the fake table: offsets from the segment start (moof), samples laid out after the 8-byte mdat header */
  OPTS.demux.parseMoof = (moof) => {
    const x = parseBox(moof), moofLen = moof.length;
    let off = moofLen + 8;
    const samples = x.obj.samples.map((s) => {
      const n = s.n || 8;
      const sm = { dts: s.dts, dur: s.dur, key: !!s.key, off: off, size: n };
      off += n;
      return sm;
    });
    return { samples };
  };
  const nA = appended.length;
  const moofA = box('moof', { samples: [{ dts: 0, dur: 500, key: true, n: 100 }, { dts: 500, dur: 500, key: false, n: 100 }] });
  const headA = new Uint8Array(8 + 120);              // mdat announced 200 payload bytes, 120 given
  new DataView(headA.buffer).setUint32(0, 8 + 200);
  headA.set([0x6d, 0x64, 0x61, 0x74], 4);
  await ap(svA, moofA, headA);
  await sleep(200);
  const vA = appended.slice(nA).filter((p) => p.k === 'v');
  check("arena: the first complete sample is fed while the mdat arrives", vA.length === 1 && Math.abs(vA[0].pts) < 1e-6, vA.map((p) => p.pts));
  check("arena: open, filled with [moof][mdat received]", !!svA._ar && svA._ar.fill === moofA.length + 128, svA._ar && svA._ar.fill);
  await ap(svA, new Uint8Array(80));                  // the missing payload
  await sleep(200);
  const vB = appended.slice(nA).filter((p) => p.k === 'v');
  check("arena: the remainder is fed on completion (no duplicate)", vB.length === 2 && Math.abs(vB[1].pts - 0.5) < 1e-6, vB.map((p) => p.pts));
  const fr = svA._buf.frames();
  check("arena: closed, every frame is a view into the SAME buffer", svA._ar === null && fr.length === 2 &&
        fr.every((f) => f.arena && f.data.buffer === fr[0].data.buffer),
        fr.map((f) => [f.data.length, f.data.byteOffset]));
  check("arena: the buffer is the segment (moof + mdat, not a per-frame copy)",
        fr[0].data.buffer.byteLength === moofA.length + 208, fr[0].data.buffer.byteLength);
  svA._buf.evictBefore(10);                           // played out: every frame leaves
  check("arena: pooling the buffer when the last frame goes", svA._arenaPool.length === 1 && svA._buf.length === 0,
        [svA._arenaPool.length, svA._buf.length]);
  delete OPTS.demux.parseMoof;
}

/* ================= 30. bufdrop-all: a batch, not one duplicated frame =================
 * TV 26/12: `mse-bufdrop-all` fired 5 times in one minute of playback with at == to
 * — a single duplicated audio frame (overlap 1, added 0). The anomaly is meant for
 * a whole range re-appended (the page appends what we already hold). */
section("30. bufdrop-all: one duplicated frame raises nothing, a 5 s batch still does");
{
  video.currentTime = 0;
  const ms30 = new MS();
  const sa30 = ms30.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o30 = new Promise((res) => ms30.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms30);
  await o30;
  await ap(sa30, box('moov', AINIT));
  await sleep(300);
  const cnt30 = () => evs('vec-anom').filter((e) => e.kind === 'bufdrop-all').length;
  const n0 = cnt30();
  await ap(sa30, aseg(0, 0.5, 8));                     // one audio frame, buffered
  await sleep(200);
  check("the frame is buffered (no anomaly yet)", cnt30() === n0, evs('vec-anom').slice(-2));
  await ap(sa30, aseg(0, 0.5, 8));                     // the same frame again: 1 overlap, 0 added
  await sleep(200);
  check("a duplicated single frame raises no bufdrop-all", cnt30() === n0, evs('vec-anom').slice(-2));
  /* a real batch: 10 frames = 5 s, re-appended */
  const moof10 = box('moof', { samples: Array.from({ length: 10 }, (_, i) =>
    ({ dts: Math.round(i * 0.5 * 48000), dur: Math.round(0.5 * 48000), key: true, n: 8 })) });
  const seg10 = cat2(moof10, box('mdat', {}));
  await ap(sa30, seg10);
  await sleep(200);
  const n1 = cnt30();
  check("the 5 s batch is buffered once", n1 === n0, evs('vec-anom').slice(-2));
  await ap(sa30, seg10);
  await sleep(200);
  check("the same 5 s batch re-appended does raise bufdrop-all", cnt30() === n1 + 1, evs('vec-anom').slice(-2));
}

/* ================= 31. endOfStream with a buffer deeper than maxFeedAhead =================
 * TV 26/12: the page calls endOfStream() as soon as ITS buffered range reaches the
 * duration — 2.4 s before the end on a 314.8 s video. `endOfTrack()` used to call
 * appendEndOfTrack right away: frames beyond ct + maxFeedAhead were never pushed,
 * the platform stopped at ct+2.5 and YouTube moved to the next video. The reader
 * now drains everything that is still buffered before ending the track. */
section("31. endOfStream with 5 s buffered ahead: everything is pushed before appendEndOfTrack");
{
  video.currentTime = 0;
  const ms31 = new MS();
  const sv31 = ms31.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const o31 = new Promise((res) => ms31.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms31);
  await o31;
  await ap(sv31, box('moov', VINIT));
  await sleep(300);
  const seg20 = cat2(box('moof', { samples: Array.from({ length: 20 }, (_, i) =>
    ({ dts: i * 250, dur: 250, key: i === 0, n: 16 })) }), box('mdat', {}));
  const nApp31 = appended.length;
  await ap(sv31, seg20);
  await sleep(250);
  const before31 = ptsOf(appended.slice(nApp31), 'v');
  check("before eos the reader stops at ct + 2.5 (0 .. 2.5 pushed, not the 5 s segment)",
        before31.length === 11 && Math.abs(before31[before31.length - 1] - 2.5) < 1e-6, before31);
  const r31 = sv31._reader;
  check("the reader cursor stands at 2.5: the 9 frames past it are still to push",
        Math.abs(r31._lastPts - 2.5) < 1e-6 && r31._next > 2.5 && r31._next < 2.5 + 1e-3,
        [r31._lastPts, r31._next]);
  const nEot31 = evs('vec-eot').length;
  const nEos31 = evs('vec-eos').length, nEnd31 = evs('vec-sourceended').length;
  ms31.endOfStream();
  ms31.endOfStream();                       // the page calls it TWICE at the end of a video (TV 26/12)
  await sleep(400);
  const after31 = ptsOf(appended.slice(nApp31), 'v');
  check("eos: the 9 remaining frames are pushed (0 .. 4.75, in order, no duplicate)",
        after31.length === 20 && Math.abs(after31[after31.length - 1] - 4.75) < 1e-6
        && new Set(after31).size === 20, after31);
  check("a second endOfStream() while draining is ignored (one eos, one source-ended)",
        evs('vec-eos').length === nEos31 + 1 && evs('vec-sourceended').length === nEnd31 + 1,
        [evs('vec-eos').length - nEos31, evs('vec-sourceended').length - nEnd31]);
  const eot31 = evs('vec-eot').slice(-1)[0];
  check("end-of-track traced with drained = 9, after the frames",
        evs('vec-eot').length === nEot31 + 1 && eot31 && eot31.drained === 9, eot31);
  check("source-ended follows the drain", evs('vec-sourceended').length >= 1 && ms31.readyState === 'ended', ms31.readyState);
  const eat31 = evs('vec-eos-at').slice(-1)[0];
  check("eos-at traced: the track ends at 5.0 s (20 frames of 0.25 s)",
        !!eat31 && eat31.b.length === 1 && eat31.b[0].k === 'v'
        && Math.abs(eat31.b[0].end - 5) < 0.02, eat31);

  /* FULL back-pressure: the platform refuses beyond ct + 2.5 -> the drain waits for
   * the clock to advance instead of ending the track on a half-pushed buffer. */
  video.currentTime = 0;
  fullAhead = 2.5;
  const ms32 = new MS();
  const sv32 = ms32.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const o32 = new Promise((res) => ms32.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms32);
  await o32;
  await ap(sv32, box('moov', VINIT));
  await sleep(300);
  const nApp32 = appended.length;
  await ap(sv32, seg20);
  await sleep(200);
  check("FULL: the reader stops at 2.5 as before", ptsOf(appended.slice(nApp32), 'v').length === 11,
        ptsOf(appended.slice(nApp32), 'v'));
  const nEot32 = evs('vec-eot').length;
  ms32.endOfStream();
  await sleep(400);
  check("FULL: the drain waits, the track is NOT ended yet",
        evs('vec-eot').length === nEot32 && ptsOf(appended.slice(nApp32), 'v').length === 11,
        [evs('vec-eot').length - nEot32, ptsOf(appended.slice(nApp32), 'v').length]);
  video.currentTime = 2;
  await sleep(400);
  const mid32 = ptsOf(appended.slice(nApp32), 'v');
  check("FULL: the clock advances -> the drain pushes the next frames (up to 4.5)",
        mid32.length === 19 && Math.abs(mid32[mid32.length - 1] - 4.5) < 1e-6 && evs('vec-eot').length === nEot32, mid32);
  video.currentTime = 4;
  await sleep(400);
  const end32 = ptsOf(appended.slice(nApp32), 'v');
  const eot32 = evs('vec-eot').slice(-1)[0];
  check("FULL: the last frame (4.75) is out and the track ends with drained = 9",
        end32.length === 20 && eot32 && eot32.drained === 9 && evs('vec-eot').length === nEot32 + 1,
        [end32.length, eot32]);
  fullAhead = Infinity;

  /* nothing left in the buffer: the drain pushes nothing (unchanged path) */
  video.currentTime = 0;
  const ms33 = new MS();
  const sv33 = ms33.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const o33 = new Promise((res) => ms33.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms33);
  await o33;
  await ap(sv33, box('moov', VINIT));
  await sleep(300);
  const nApp33 = appended.length;
  await ap(sv33, vseg(0, 0.25, true, 16));
  await sleep(200);
  const nEot33 = evs('vec-eot').length;
  ms33.endOfStream();
  await sleep(300);
  const eot33 = evs('vec-eot').slice(-1)[0];
  check("eos with nothing left: drained = 0, the frame was already pushed",
        eot33 && eot33.drained === 0 && evs('vec-eot').length === nEot33 + 1
        && ptsOf(appended.slice(nApp33), 'v').length === 1, eot33);
}

/* ================= 31b. the drain is paced by the clock, not by a duration =================
 * TV 27/12: the page ends the stream while its buffer covers the duration, long
 * before playback reaches the end (eos at ct 190 on a 290 s video). The platform
 * takes audio only ~ct + 2.5 s, so a drain bounded by a fixed duration (8 s) pushed
 * ~11 s and appendEndOfTrack froze the audio track there: 81 s of silence, on the
 * 8 videos of the ring. The drain now lasts as long as the clock advances. */
section("31b. FULL + clock still advancing past drainMaxMs: the drain waits and pushes the tail");
{
  video.currentTime = 0;
  fullAhead = 2.5;
  const ms34 = new MS();
  const sv34 = ms34.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const o34 = new Promise((res) => ms34.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms34);
  await o34;
  await ap(sv34, box('moov', VINIT));
  await sleep(300);
  const seg20b = cat2(box('moof', { samples: Array.from({ length: 20 }, (_, i) =>
    ({ dts: i * 250, dur: 250, key: i === 0, n: 16 })) }), box('mdat', {}));
  const nApp34 = appended.length;
  await ap(sv34, seg20b);
  await sleep(200);
  const r34 = sv34._reader;
  r34.drainMaxMs = 400;                      // short tolerance: a fixed deadline would give up
  const nEot34 = evs('vec-eot').length;
  ms34.endOfStream();
  await sleep(600);                          // > drainMaxMs, clock still at 0
  const frozen = ptsOf(appended.slice(nApp34), 'v').length;
  check("clock frozen: the drain waits (11 frames pushed, no end-of-track yet)",
        frozen === 11 && evs('vec-eot').length === nEot34 && evs('vec-eos-gap').length === 0,
        [frozen, evs('vec-eot').length - nEot34, evs('vec-eos-gap').length]);
  /* the clock advances in small steps for ~1.6 s (> 4 x drainMaxMs, the old 8 s
   * deadline scaled down): a frame gets in at every step, the drain must survive */
  for (let i = 0; i < 16; i++) { video.currentTime += 0.125; await sleep(100); }
  const mid34 = ptsOf(appended.slice(nApp34), 'v');
  check("clock advancing past drainMaxMs: the drain is still there (frames up to 4.5, no end)",
        mid34.length === 19 && Math.abs(mid34[mid34.length - 1] - 4.5) < 1e-6
        && evs('vec-eot').length === nEot34 && evs('vec-eos-gap').length === 0,
        [mid34.length, mid34[mid34.length - 1], evs('vec-eot').length - nEot34, evs('vec-eos-gap').length]);
  video.currentTime = 4;
  await sleep(400);
  const end34 = ptsOf(appended.slice(nApp34), 'v');
  const eot34 = evs('vec-eot').slice(-1)[0];
  check("the last frame (4.75) is out, the track ends with drained = 9, no eos-gap",
        end34.length === 20 && eot34 && eot34.drained === 9
        && evs('vec-eot').length === nEot34 + 1 && evs('vec-eos-gap').length === 0, [end34.length, eot34]);
  fullAhead = Infinity;
}

/* ================= 31c. clock frozen (paused) at eos: the track is NOT closed =================
 * The drain waits while the clock stands still (pause): it only backs off. Closing
 * the track on a paused eos is exactly the 27/12 freeze when the user resumes. */
section("31c. FULL + clock frozen at eos: the drain waits, resumes with the clock");
{
  video.currentTime = 0;
  fullAhead = 2.5;
  const ms35 = new MS();
  const sv35 = ms35.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const o35 = new Promise((res) => ms35.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms35);
  await o35;
  await ap(sv35, box('moov', VINIT));
  await sleep(300);
  const seg20c = cat2(box('moof', { samples: Array.from({ length: 20 }, (_, i) =>
    ({ dts: i * 250, dur: 250, key: i === 0, n: 16 })) }), box('mdat', {}));
  const nApp35 = appended.length;
  await ap(sv35, seg20c);
  await sleep(200);
  sv35._reader.drainMaxMs = 300;
  const nEot35 = evs('vec-eot').length;
  ms35.endOfStream();
  await sleep(1500);                         // 5 x drainMaxMs with the clock frozen
  check("paused eos: no end-of-track, no eos-gap, the buffer is kept",
        evs('vec-eot').length === nEot35 && evs('vec-eos-gap').length === 0
        && ptsOf(appended.slice(nApp35), 'v').length === 11,
        [evs('vec-eot').length - nEot35, evs('vec-eos-gap').length, ptsOf(appended.slice(nApp35), 'v').length]);
  video.currentTime = 3;                     // the user resumes: the drain takes over again
  await sleep(500);
  const mid35 = ptsOf(appended.slice(nApp35), 'v');
  check("resume: the drain pushes again (up to the last frame 4.75)",
        mid35.length === 20 && Math.abs(mid35[mid35.length - 1] - 4.75) < 1e-6, mid35);
  const eot35 = evs('vec-eot').slice(-1)[0];
  check("resume: the track ends with drained = 9, no eos-gap",
        eot35 && eot35.drained === 9 && evs('vec-eot').length === nEot35 + 1
        && evs('vec-eos-gap').length === 0, eot35);
  fullAhead = Infinity;
}

/* ================= 31d. the platform never takes anything again: give up + trace =================
 * A drain that gives up must SAY how much of the tail was lost (it used to close
 * the track silently: the journal only showed a generic mse-lag). */
section("31d. FULL forever while the clock runs: the drain gives up and traces eos-gap");
{
  video.currentTime = 0;
  fullAhead = -100;                          // the platform refuses everything
  const ms36 = new MS();
  const sv36 = ms36.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const o36 = new Promise((res) => ms36.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms36);
  await o36;
  await ap(sv36, box('moov', VINIT));
  await sleep(300);
  const seg20d = cat2(box('moof', { samples: Array.from({ length: 20 }, (_, i) =>
    ({ dts: i * 250, dur: 250, key: i === 0, n: 16 })) }), box('mdat', {}));
  const nApp36 = appended.length;
  await ap(sv36, seg20d);
  await sleep(200);
  sv36._reader.drainMaxMs = 300;
  const nEot36 = evs('vec-eot').length;
  ms36.endOfStream();
  for (let i = 0; i < 12; i++) { video.currentTime += 0.3; await sleep(100); }
  const gap36 = evs('vec-eos-gap').slice(-1)[0];
  const eot36 = evs('vec-eot').slice(-1)[0];
  check("nothing gets in for drainMaxMs: the drain gives up, the track ends",
        evs('vec-eot').length === nEot36 + 1 && eot36 && eot36.drained === 0, eot36);
  check("eos-gap traced: k, cursor, buffer end and the missing tail in seconds",
        !!gap36 && gap36.k === 'v' && gap36.nx === 0 && Math.abs(gap36.end - 5) < 0.02
        && Math.abs(gap36.left - 5) < 0.02, gap36);
  check("eos-gap counted as an anomaly (mse-eos-gap in the journal)",
        evs('vec-anom').filter((a) => a.kind === 'eos-gap').length >= 1,
        evs('vec-anom').slice(-3));
  check("no frame was accepted", ptsOf(appended.slice(nApp36), 'v').length === 0,
        ptsOf(appended.slice(nApp36), 'v').length);
  fullAhead = Infinity;
}

/* ================= 32. seek 0.2 ms before the video key =================
 * TV 26/12: seek to 157.4 -> align on the video key 154.3212 -> the element reports
 * 154.321 (rounded), i.e. 0.2 ms BEFORE the key. covers(154.321) was false, so the
 * coordinator waited `seekNudgeMs` (2 s) before nudging: 2 s of the 5-6 s a far seek
 * costs, traced by coord-wait cov:[{a:1},{v:0}]. The audio already covered it. */
section("32. seek 0.2 ms before the video key: nudge at once, no seekNudgeMs wait");
{
  video.currentTime = 0;
  const ms32 = new MS();
  const sv32 = ms32.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa32 = ms32.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o32 = new Promise((res) => ms32.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms32);
  await o32;
  await ap(sv32, box('moov', VINIT));
  await ap(sa32, box('moov', AINIT));
  await sleep(400);
  /* a GOP on video from the key 20.0002, audio frames covering 20.0 */
  await ap(sv32, vseg(20.0002, 0.5, true), vseg(20.5002, 0.5, false), vseg(21.0002, 0.5, false));
  await ap(sa32, aseg(19.5, 0.5), aseg(20, 0.5), aseg(20.5, 0.5), aseg(21, 0.5));
  await sleep(200);
  const nApp32 = appended.length, nW32 = evs('coord-wait').length;
  await platformSeek('v', 20, 3);                        // the platform reports the seek ROUNDED
  await platformSeek('a', 20, 3);
  await sleep(500);                                      // < seekNudgeMs (2000 ms)
  const v32 = appended.slice(nApp32).filter((p) => p.k === 'v');
  check("no coord-wait: the video covers the target with the 20 ms slack",
        evs('coord-wait').length === nW32, evs('coord-wait').slice(nW32));
  check("within 500 ms (not after seekNudgeMs = 2 s) the video restarts on the key at 20.0002",
        v32.length >= 1 && Math.abs(v32[0].pts - 20.0002) < 0.005, v32.map((p) => p.pts));
  check("the reader placed its cursor on the key (refill at 20.0002, no longer pending)",
        sv32._reader._pendingSeek === null && Math.abs(sv32._reader._refillAt - 20.0002) < 0.005,
        [sv32._reader._pendingSeek, sv32._reader._refillAt]);
  /* sanity: a target far from any buffered data still waits (nothing to serve) */
  await platformSeek('v', 300, 4);
  await platformSeek('a', 300, 4);
  await sleep(400);
  check("300 s away from any buffered data: still waiting for the page (nothing pushed)",
        appended.slice(nApp32).filter((p) => p.sess === 4).length === 0,
        appended.slice(nApp32).filter((p) => p.sess === 4).map((p) => p.pts));
}

/* ================= 33. the clock jumps before the 'seek' event =================
 * bench seek-far 26/12: `mse-stall` sev error at ct 299.06 with nx 20.7 — the tick
 * compared the NEW clock with the OLD cursor because the platform's 'seek' event
 * had not been dispatched yet (the only error entry of the evening). A clock jump
 * is a seek; a lag that lasts (1.25 s) is still reported. */
section("33. clock jump before the platform's seek event: no false stall; a lasting lag is still traced");
{
  video.currentTime = 0;
  const ms33 = new MS();
  const sv33 = ms33.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa33 = ms33.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o33 = new Promise((res) => ms33.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms33);
  await o33;
  await ap(sv33, box('moov', VINIT));
  await ap(sa33, box('moov', AINIT));
  await sleep(400);
  await ap(sv33, vseg(0, 1, true), vseg(1, 1, false), vseg(2, 1, false));
  await ap(sa33, aseg(0, 1), aseg(1, 1), aseg(2, 1));
  await sleep(300);                                      // the reader pushed 0..2.5, cursor at ~2.5
  const stallN = () => evs('vec-anom').filter((e) => e.kind === 'stall').length;
  const nSt33 = stallN();
  video.currentTime = 20;                                // the page moves the clock: no 'seek' event (yet)
  await sleep(600);
  check("a clock jump without its seek event is not reported as a stall",
        stallN() === nSt33, evs('vec-anom').filter((e) => e.kind === 'stall'));
  await sleep(1100);                                     // 1.7 s stuck: the cursor really lags
  check("a lag that lasts (25 ticks = 1.25 s) is still traced as a stall",
        stallN() > nSt33, evs('vec-anom').filter((e) => e.kind === 'stall').slice(-2));
  await platformSeek('v', 20, 7);
  await platformSeek('a', 20, 7);
  await sleep(200);
}

/* ================= 22. error in _push: the chain survives =================
 * A failed allocation (or a throwing parser) must not leave `_in` occupied forever:
 * we empty it, trace (once/s), and the next append goes through. */
section("22. error in _push (allocation): _in emptied, the chain survives, the next append goes through");
{
  video.currentTime = 0;
  const ms22 = new MS();
  const sv22 = ms22.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa22 = ms22.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o22 = new Promise((res) => ms22.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms22);
  await o22;
  await ap(sv22, box('moov', VINIT));
  await ap(sa22, box('moov', AINIT));
  await sleep(400);
  sv22._in = new Uint8Array(50000);
  const orig = sv22._push;
  sv22._push = function () { throw new Error('Array buffer allocation failed'); };
  const nErr22 = evs('vec-err').length;
  await ap(sv22, vseg(0, 1, true));
  await sleep(200);
  const er = evs('vec-err').slice(-1)[0];
  check("vec-err traced with inb and moof", evs('vec-err').length === nErr22 + 1 && er.inb === 50000 && er.moof === false, er);
  check("_in emptied after the error", sv22._in.length === 0, sv22._in.length);
  check("anomaly push-error counted", evs('vec-anom').some((e) => e.kind === 'push-error'), evs('vec-anom').map((e) => e.kind).slice(-3));
  check("updateend emitted (updating false)", sv22._updating === false, sv22._updating);
  sv22._push = orig;
  const nApp22 = appended.length;
  await ap(sv22, vseg(0, 1, true));
  await sleep(250);
  check("the next append goes through normally", appended.slice(nApp22).filter((p) => p.k === 'v').length >= 1,
        appended.slice(nApp22).slice(-2).map((p) => p.pts));
}

/* ================= 23. forward memory bound (keepAhead) =================
 * The page appends ~200 s ahead (TV measure: by 600-690 MB for a 368 MB heap).
 * The façade keeps only keepAhead seconds beyond ct (or the pending seek target);
 * `buffered` follows, so the page sees what is left. */
section("23. forward memory bound: the façade keeps only keepAhead seconds after ct");
{
  globalThis.window.__hubVecCfg.keepAhead = 10;
  video.currentTime = 0;
  const ms23 = new MS();
  const sv23 = ms23.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa23 = ms23.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o23 = new Promise((res) => ms23.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms23);
  await o23;
  await ap(sv23, box('moov', VINIT));
  await ap(sa23, box('moov', AINIT));
  await sleep(400);
  const vs23 = [], as23 = [];
  for (let t = 0; t < 60; t++) { vs23.push(vseg(t, 1, t === 0)); as23.push(aseg(t, 1)); }
  await ap(sv23, ...vs23);
  await ap(sa23, ...as23);
  await sleep(400);
  check("video bounded to ct + 10 s", sv23._buf.end <= 11.01, sv23._buf.end);
  check("audio bounded too", sa23._buf.end <= 11.01, sa23._buf.end);
  check("trim traced (vec-trim)", evs('vec-trim').length >= 1, evs('vec-trim').slice(-1)[0]);
  check("anomaly trim-ahead counted", evs('vec-anom').some((e) => e.kind === 'trim-ahead'), evs('vec-anom').map((e) => e.kind).slice(-3));
  check("buffered (MSE) follows the trim", sv23.buffered.length === 1 && sv23.buffered.end(0) <= 11.01, [sv23.buffered.length, sv23.buffered.end(0)]);
  globalThis.window.__hubVecCfg.keepAhead = 0;
}


/* ================= 24. platform stall: re-anchor =================
 * Measured TV 24/12: ct 38.2 frozen, rs 2, element buffered [34.6 ; 38.3] U [40 ; 40.7],
 * nx 40.72 (everything pushed, zero error), all tracks cover ct -> neither a hole nor a
 * pending seek. A seek to a nearby key restarts playback. The façade does it alone
 * after stallAnchorMs. */
section("24. platform stall (rs 2, ct frozen, everything covered and pushed): re-anchor on a nearby key");
{
  video.currentTime = 0;
  const ms24 = new MS();
  const sv24 = ms24.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa24 = ms24.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o24 = new Promise((res) => ms24.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms24);
  await o24;
  await ap(sv24, box('moov', VINIT));
  await ap(sa24, box('moov', AINIT));
  await sleep(400);
  /* media timeline kept: frames 5..15.5 s; keys at 5, 10, 15 */
  const vs24 = [], as24 = [];
  for (let t = 5; t < 16; t += 0.5) { vs24.push(vseg(t, 0.5, t % 5 === 0)); as24.push(aseg(t, 0.5)); }
  await ap(sv24, ...vs24);
  await ap(sa24, ...as24);
  await sleep(500);
  video.currentTime = 6;                       // ct = 6 (rebased timeline), nearby key = 5
  video.readyState = 2;                        // HAVE_CURRENT_DATA: the symptom
  await sleep(900);
  check("everything is covered and pushed ahead (stall conditions)",
        sv24._buf.covers(6.5) && sa24._buf.covers(6.5) && sv24._reader._next - 6 >= 1, sv24._reader._next);
  const nAn24 = evs('vec-anchor').length;
  check("no re-anchor yet (too early)", nAn24 === 0, nAn24);
  await sleep(3000);
  const an = evs('vec-anchor').slice(-1)[0];
  check("re-anchor traced (6 -> key 5)", evs('vec-anchor').length === nAn24 + 1 && an && Math.abs(an.from - 6) < 0.01 && Math.abs(an.to - 5) < 1e-6, an);
  check("anomaly stall-anchor counted", evs('vec-anom').some((e) => e.kind === 'stall-anchor'), evs('vec-anom').map((e) => e.kind).slice(-3));
  check("the element clock is moved to key 5", Math.abs(video.currentTime - 5) < 0.01, video.currentTime);
  video.readyState = 4;
}


/* ================= 25. changeType: the container probe is redone =================
 * A codec change (video/mp4 -> video/webm) keeps the same SourceBuffer: if `_mp4mode`
 * survived, WebM bytes were read as MP4 boxes (no header -> _in grows, O(_in) scan on
 * every append: WebView thread saturated). */
section("25. changeType: the container probe is redone (mp4 -> webm)");
{
  video.currentTime = 0;
  const ms25 = new MS();
  const sv25 = ms25.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const sa25 = ms25.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
  const o25 = new Promise((res) => ms25.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms25);
  await o25;
  await ap(sv25, box('moov', VINIT));
  await ap(sa25, box('moov', AINIT));
  await sleep(400);
  await ap(sv25, vseg(0, 1, true));
  await ap(sa25, aseg(0, 1));
  await sleep(200);
  check("video in mp4 mode (probe done)", sv25._mp4mode === true && !sv25._backend, [sv25._mp4mode, !!sv25._backend]);
  const nCid = evs('vec-container').length;
  sv25.changeType('video/webm; codecs="vp09.00.31.08"');
  check("changeType resets the probe", sv25._mp4mode === false && !sv25._backend && sv25._probeBuf === null,
        [sv25._mp4mode, !!sv25._backend, sv25._probeBuf]);
  await ap(sv25, vseg(1, 1, false));
  await sleep(200);
  const cs = evs('vec-container');
  check("new probe: vec-container emitted again", cs.length === nCid + 1 && cs[cs.length - 1].k === 'v', cs.slice(-1)[0]);
}


/* ================= 26. SourceBuffer capacity: QuotaExceededError (MSE 2 §5.5.4) ====
 * A browser has a capacity per SourceBuffer; when eviction is not enough, appendBuffer
 * throws QuotaExceededError (synchronous, no update, no updateend). That is the signal
 * that stops the page filling 600 MB without end (measured TV 24/12: "Array buffer
 * allocation failed", video track dead). */
section("26. capacity: QuotaExceededError at append, evict what was played first");
{
  globalThis.window.__hubVecCfg.maxBufBytes = 0;
  video.currentTime = 0;
  const ms26 = new MS();
  const sv26 = ms26.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  const o26 = new Promise((res) => ms26.addEventListener('sourceopen', () => res(true)));
  URL.createObjectURL(ms26);
  await o26;
  await ap(sv26, box('moov', VINIT));
  await sleep(400);
  const segL = vseg(0, 1, true).length;
  globalThis.window.__hubVecCfg.maxBufBytes = 130;      // 4 frames (64 B) + 1 segment (74 B) = 138 > 130
  for (let i = 0; i < 4; i++) await ap(sv26, vseg(i, 1, i === 0));
  check("4 segments pass under the quota", sv26._buf.length === 4, sv26._buf.stats());
  const ue0 = sv26._ueN | 0;
  let threw = null;
  try { sv26.appendBuffer(vseg(4, 1, false).slice().buffer); } catch (e) { threw = e; }
  check("append beyond the quota -> QuotaExceededError", !!threw && threw.name === 'QuotaExceededError', threw && threw.name);
  check("nothing started: not updating, no updateend", sv26._updating === false && (sv26._ueN | 0) === ue0 && sv26._buf.length === 4,
        [sv26._updating, sv26._ueN, sv26._buf.length]);
  check("buffer unchanged after the refusal", sv26._buf.length === 4 && sv26._qN === 1, [sv26._buf.length, sv26._qN]);
  const qe = evs('vec-quota').slice(-1)[0];
  check("vec-quota traced (need/by/q)", !!qe && qe.k === 'v' && qe.q === 130 && qe.n === 1, qe);
  check("anomaly quota counted", evs('vec-anom').some((e) => e.kind === 'quota'), evs('vec-anom').map((e) => e.kind).slice(-3));
  /* what was ALREADY PLAYED leaves before any refusal: ct moves -> append goes through */
  video.currentTime = 3.5;
  let threw2 = null;
  try { sv26.appendBuffer(vseg(4, 1, false).slice().buffer); } catch (e2) { threw2 = e2; }
  await sleep(200);
  check("ct moves -> eviction of what was played, append accepted", !threw2 && sv26._qN === 1 && sv26._buf.length >= 2 && sv26._buf.start >= 3 - 1e-6,
        [threw2 && threw2.name, sv26._qN, sv26._buf.stats()]);
  check("quota disabled (0): no more refusal", (function () { globalThis.window.__hubVecCfg.maxBufBytes = 0; return true; })());
}


/* ================= 27. library API: available / isTypeSupported / attach / install ================= */
section('27. library API: available, isTypeSupported, attach(video), install() binding');
{
  check('available() true with tizentvwasm present', available() === true);
  check('available() false without a platform option', available({ platform: {} }) === false);
  check('isTypeSupported av01 mp4 accepted', isTypeSupported('video/mp4; codecs="av01.0.13M.08"') === true);
  check('isTypeSupported muxed codecs refused', isTypeSupported('video/mp4; codecs="avc1.640028,mp4a.40.2"') === false);
  check('isTypeSupported 8K width refused (device limit)', isTypeSupported('video/mp4; codecs="av01.0.13M.08"; width=7680; height=4320') === false);
  check('isTypeSupported 4K width accepted', isTypeSupported('video/mp4; codecs="av01.0.13M.08"; width=3840; height=2160') === true);
  check('isTypeSupported ac-3 6 channels accepted', isTypeSupported('audio/mp4; codecs="ac-3"; channels=6') === true);
  check('isTypeSupported ac-3 8 channels refused', isTypeSupported('audio/mp4; codecs="ac-3"; channels=8') === false);
  check('isTypeSupported hevc L60 accepted', isTypeSupported('video/mp4; codecs="hev1.1.6.L60"') === true);
  check('install() replaced window.MediaSource (isTypeSupported static)',
        !!window.MediaSource && window.MediaSource.isTypeSupported('video/webm; codecs="vp09.00.20.08"') === true);
  check('source has the library marker (__mseEmss)', MseEmssSource.prototype.__mseEmss === true);

  /* attach(video, opts): bound to this element, URL created and set on video.src */
  video.currentTime = 0;
  const v2 = { currentTime: 0, buffered: null, paused: false, src: '', readyState: 4 };
  const src2 = attach(v2, OPTS);
  check('attach() returns an MSE-compatible source',
        typeof src2.addSourceBuffer === 'function' && typeof src2.endOfStream === 'function' && src2.readyState === 'closed',
        src2.readyState);
  check('attach() created the platform URL and set video.src',
        typeof src2.url === 'string' && src2.url.indexOf('blob:emss-') === 0 && v2.src === src2.url, [src2.url, v2.src]);
  check('attach() bound the source to THIS element', src2._video === v2);
  check('attach() clock reads THIS element only', (v2.currentTime = 12.5) > 0 && src2._clock() === 12.5 && src2._clock() !== video.currentTime,
        [src2._clock(), video.currentTime]);
  v2.currentTime = 0;
  const o2 = new Promise((res) => src2.addEventListener('sourceopen', () => res(true)));
  const sb2 = src2.addSourceBuffer('video/mp4; codecs="av01.0.13M.08"');
  check('addSourceBuffer on an attached source (MSE surface)', !!sb2 && typeof sb2.appendBuffer === 'function');
  await o2;
  check('attached source opens (sourceopen)', src2.readyState === 'open', src2.readyState);
  await ap(sb2, box('moov', VINIT));
  check('track mounted on the attached source', !!sb2._reader && sb2._reader.trackId > 0, sb2._reader && sb2._reader.trackId);
  const n3 = appended.length;
  await ap(sb2, vseg(0, 0.5, true, 16), vseg(0.5, 0.5, false, 16));
  check('attached source plays (frames pushed to EMSS)', appended.slice(n3).filter((p) => p.k === 'v').length >= 1,
        appended.slice(n3).map((p) => p.pts));

  /* mono-instance: a new attach() destroys the previous source */
  let closed2 = 0;
  src2.addEventListener('sourceclose', () => { closed2++; });
  const v3 = { currentTime: 0, buffered: null, paused: false, src: '' };
  const src3 = attach(v3, OPTS);
  check('mono-instance: a new attach() destroys the previous source', src2._destroyed === true && src3._destroyed === false,
        [src2._destroyed, src3._destroyed]);
  check('destroyed source fired sourceclose', closed2 === 1, closed2);

  /* attach() without EMSS must fail explicitly */
  let threw = null;
  try { attach({ currentTime: 0 }, { platform: {} }); } catch (e) { threw = e; }
  check('attach() without EMSS throws', !!threw, threw && threw.message);
  src3.destroy();
  check('destroy() releases the source', src3._destroyed === true);
  check('explicit destroy() traced (vec-destroy)', evs('vec-destroy').length >= 1, evs('vec-destroy').length);
  check('uninstall() restores the original MediaSource', (uninstall(), window.MediaSource === undefined || !window.MediaSource.__mseEmss),
        typeof window.MediaSource);
}

console.log('\n' + (fail ? fail + ' FAILURE(S) / ' + (pass + fail) : 'OK - ' + pass + ' checks'));
process.exit(fail ? 1 : 0);
