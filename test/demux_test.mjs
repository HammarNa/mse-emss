// mse-emss/test/demux_test.mjs — Node bench of the container demuxers.
//
// The real ES modules (src/demux/*.js) are run on the fixtures of
// test/fixtures/demux/ (short ffmpeg clips, 320x180, 2 s):
//   probe -> backend -> {t:'init'} / {t:'samples'}       (mp4: parseInit / parseSegment)
// What is checked is the demuxer contract (containers, codecs, the codec
// strings a Tizen TV reports), plus the robustness rules: arbitrary chunking,
// monotonic dts, sane durations, reset() and the WebM backward jump.
//
// Usage: node test/demux_test.mjs   (exit code 1 on failure)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { probe, createDemux } from "../src/demux/mediademux.js";
import { parseInit, parseSegment } from "../src/demux/mp4demux.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(HERE, "fixtures/demux");

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("   ok   " + name); }
  else { fail++; console.log("   FAIL " + name + (detail !== undefined ? "  " + JSON.stringify(detail) : "")); }
}
function section(t) { console.log("\n== " + t); }
const r3 = (x) => Math.round(x * 1000) / 1000;
const sorted = (o) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));

/* ---------- mp4: the box path (parseInit / parseSegment), as source-buffer does ---------- */
function readMp4(u8) {
  const inits = [], samples = [];
  let off = 0, moof = null;
  while (off + 8 <= u8.length) {
    const size = ((u8[off] << 24) | (u8[off + 1] << 16) | (u8[off + 2] << 8) | u8[off + 3]) >>> 0;
    const type = String.fromCharCode(u8[off + 4], u8[off + 5], u8[off + 6], u8[off + 7]);
    if (size < 8) break;
    const box = u8.subarray(off, Math.min(u8.length, off + size));
    if (type === "moov") {
      const info = parseInit(box);
      inits.push({ kind: info.width ? "v" : "a", codec: info.codecString || info.codec,
                   width: info.width | 0, height: info.height | 0, channels: info.channels | 0,
                   rate: info.rate | 0, x: info.extradata ? info.extradata.length : 0,
                   timescale: info.timescale || 1 });
    } else if (type === "moof") moof = box;
    else if (type === "mdat" && moof) {
      const seg = new Uint8Array(moof.length + box.length);   // moof at 0: data_offset is relative to it
      seg.set(moof, 0); seg.set(box, moof.length);
      const r = parseSegment(seg);
      const it = inits[inits.length - 1];
      if (!r.error) {
        const ts = it ? it.timescale : 1;                     // ticks -> seconds (mdhd timescale)
        for (const s of r.samples)
          samples.push({ kind: it ? it.kind : "?", dts: s.dts / ts, dur: s.dur / ts, key: !!s.key, data: s.data });
      }
      moof = null;
    }
    off += size;
  }
  return { inits, samples };
}

/* ---------- pushed demuxers: webm / ts / adts ---------- */
function readPush(u8, chunk) {
  const c = probe(u8);
  const d = createDemux(c);
  let evs = [];
  for (let p = 0; p < u8.length; p += chunk) evs = evs.concat(d.push(u8.subarray(p, p + chunk)));
  evs = evs.concat(d.flush());
  const inits = [], samples = [];
  for (const e of evs) {
    if (e.t === "init")
      inits.push({ kind: e.kind, codec: e.codec, width: e.width | 0, height: e.height | 0,
                   channels: e.channels | 0, rate: e.rate | 0, x: e.extradata ? e.extradata.length : 0,
                   annexb: !!e.annexb });
    else if (e.t === "samples")
      for (const s of e.samples) samples.push({ kind: e.kind, dts: s.dts, dur: s.dur, key: !!s.key, data: s.data });
  }
  return { c, inits, samples };
}

function run(file, chunk) {
  const u8 = new Uint8Array(fs.readFileSync(file));
  const c = probe(u8);
  if (c === "mp4") return Object.assign({ c }, readMp4(u8));
  return readPush(u8, chunk || 1e9);
}

/* Samples signature: what every container must render identically, whatever the chunking. */
function sig(r) {
  return r.samples.map((s) => s.kind + ":" + s.dts.toFixed(3) + ":" + s.dur.toFixed(3) + ":" +
                            (s.key ? 1 : 0) + ":" + s.data.length).join("|");
}
function collect(evs) {
  const o = { a: [], v: [] };
  for (const e of evs) if (e.t === "samples") for (const s of e.samples) o[e.kind].push(s);
  return o;
}

/* ---------- fixture table: container, codec strings, sample counts ---------- */
/* The codec strings are the ones a Tizen 6.5 TV reports for these clips. */
const FIXTURES = {
  "aac.aac":         { c: "adts", codecs: ["a:mp4a.40.2"],                     n: { a: 95 } },
  "ac3.mkv":         { c: "webm", codecs: ["v:avc1.64000c", "a:ac-3"],          n: { v: 50, a: 63 } },
  "av1_10bit.webm":  { c: "webm", codecs: ["v:av01.0.00M.10", "a:opus"],        n: { v: 50, a: 101 } },
  "av1_opus.webm":   { c: "webm", codecs: ["v:av01.0.00M.08", "a:opus"],        n: { v: 50, a: 101 } },
  "eac3.mkv":        { c: "webm", codecs: ["v:avc1.64000c", "a:ec-3"],          n: { v: 50, a: 63 } },
  "h264_aac.mkv":    { c: "webm", codecs: ["v:avc1.64000c", "a:mp4a.40.2"],     n: { v: 50, a: 95 } },
  "h264_aac.mp4":    { c: "mp4",  codecs: ["v:avc1"],                           n: { v: 50 } },
  "h264_aac.ts":     { c: "ts",   codecs: ["v:avc1.64000c", "a:mp4a.40.2"],     n: { v: 50, a: 95 } },
  "h264_ac3.ts":     { c: "ts",   codecs: ["v:avc1.64000c", "a:ac-3"],          n: { v: 50, a: 64 } },
  "h264_eac3.ts":    { c: "ts",   codecs: ["v:avc1.64000c", "a:ec-3"],          n: { v: 50, a: 64 } },
  "hevc_10bit.mkv":  { c: "webm", codecs: ["v:hev1.2.4.L60", "a:mp4a.40.2"],    n: { v: 50, a: 95 } },
  "hevc_aac.mkv":    { c: "webm", codecs: ["v:hev1.1.6.L60", "a:mp4a.40.2"],    n: { v: 50, a: 95 } },
  "hevc_aac.mp4":    { c: "mp4",  codecs: ["v:hev1.1.6.L60"],                   n: { v: 50 } },
  "hevc_aac.ts":     { c: "ts",   codecs: ["v:hev1.1.6.L60", "a:mp4a.40.2"],    n: { v: 50, a: 95 } },
  "hevc_ac0.mp4":    { c: "mp4",  codecs: ["v:hev1.1.6.L60"],                   n: { v: 50 } },
  "vp9_10bit.webm":  { c: "webm", codecs: ["v:vp09.02.20.10", "a:opus"],        n: { v: 50, a: 101 } },
  "vp9_opus.mp4":    { c: "mp4",  codecs: ["v:vp09.00.11.08"],                  n: { v: 50 } },
  "vp9_opus.webm":   { c: "webm", codecs: ["v:vp09.00.20.08", "a:opus"],        n: { v: 50, a: 101 } },
  "vp9_opus_c.webm": { c: "webm", codecs: ["v:vp09.00.20.08", "a:opus"],        n: { v: 50, a: 101 } }
};

const names = Object.keys(FIXTURES);

/* ================= 1. fixtures: container, codecs, samples ================= */
section("1. fixtures: probe, codec strings, sample counts");
for (const name of names) {
  const exp = FIXTURES[name];
  const file = path.join(FIX, name);
  const u8 = new Uint8Array(fs.readFileSync(file));
  const c = probe(u8);
  check(name + " container = " + exp.c, c === exp.c, c);
  const r = run(file, 1e9);
  const got = r.inits.map((i) => i.kind + ":" + i.codec).sort();
  check(name + " codecs " + exp.codecs.join(" + "), JSON.stringify(got) === JSON.stringify(exp.codecs.slice().sort()), got);
  const cnt = {};
  for (const s of r.samples) cnt[s.kind] = (cnt[s.kind] || 0) + 1;
  check(name + " samples " + JSON.stringify(exp.n), sorted(cnt) === sorted(exp.n), cnt);
  const v = r.inits.find((i) => i.kind === "v");
  if (v) check(name + " video 320x180", v.width === 320 && v.height === 180, [v.width, v.height]);
  const byKind = {};
  for (const s of r.samples) (byKind[s.kind] = byKind[s.kind] || []).push(s);
  for (const k of Object.keys(byKind)) {
    const list = byKind[k];
    let mono = true;
    for (let i = 1; i < list.length; i++) if (!(list[i].dts > list[i - 1].dts)) mono = false;
    if (!mono) check(name + " dts strictly increasing (" + k + ")", false, list.slice(0, 3).map((s) => r3(s.dts)));
    const bad = list.filter((s) => !(s.dur > 0 && s.dur <= 1));
    if (bad.length) check(name + " durations 0 < dur <= 1 (" + k + ")", false, bad.slice(0, 3).map((s) => s.dur));
  }
  if (byKind.v) check(name + " first video sample is a key", byKind.v[0].key === true, byKind.v[0].key);
}

/* ================= 2. arbitrary chunking ================= */
section("2. arbitrary chunking: 1 block = 4096 = 777 bytes");
for (const name of names) {
  if (FIXTURES[name].c === "mp4") continue;                // mp4: box reassembly is source-buffer's job
  const file = path.join(FIX, name);
  const a = sig(run(file, 1e9)), b = sig(run(file, 4096)), c = sig(run(file, 777));
  check(name + " chunking identical", a === b && a === c, [a.length, b.length, c.length]);
}

/* ================= 3. reset() ================= */
section("3. reset(): the same bytes again give the same stream");
for (const [name, container] of [["av1_10bit.webm", "webm"], ["vp9_opus.webm", "webm"], ["h264_aac.ts", "ts"], ["aac.aac", "adts"]]) {
  const u8 = new Uint8Array(fs.readFileSync(path.join(FIX, name)));
  const d = createDemux(container);
  const take = () => {
    const out = [];
    const add = (evs) => { for (const e of evs) if (e.t === "samples") for (const s of e.samples)
      out.push({ kind: e.kind, dts: s.dts, dur: s.dur, key: !!s.key, data: s.data }); };
    add(d.push(u8)); add(d.flush());
    return out;
  };
  const s1 = sig({ samples: take() });
  d.reset();
  const s2 = sig({ samples: take() });
  check(name + " reset() -> same stream", s1 === s2 && s1.length > 0, [s1.length, s2.length]);
}

/* ================= 4. WebM backward jump (JUMP_BACK, journal 54) ================= */
section("4. WebM backward jump: a Cluster re-appended without Tracks (JUMP_BACK)");
{
  const u8 = new Uint8Array(fs.readFileSync(path.join(FIX, "vp9_opus_c.webm")));
  const cl = [];
  for (let i = 0; i + 4 < u8.length; i++)
    if (u8[i] === 0x1f && u8[i + 1] === 0x43 && u8[i + 2] === 0xb6 && u8[i + 3] === 0x75) cl.push(i);
  check("several Clusters in the fixture", cl.length >= 3, cl.length);
  const d = createDemux("webm");
  const p1 = collect(d.push(u8));
  const aEnd = p1.a[p1.a.length - 1].dts, vEnd = p1.v[p1.v.length - 1].dts;
  check("pass 1: audio from ~0 to ~2 s", p1.a.length > 50 && Math.abs(p1.a[0].dts) < 0.5 && aEnd > 1.5, [p1.a.length, r3(aEnd)]);
  const p2 = collect(d.push(u8.slice(cl[1])));             // clusters 2..N, no Tracks header
  const jumpA = p2.a.filter((s) => s.dts < aEnd - 0.5);
  check("audio restarts on the new base (not chained at the tail)",
        jumpA.length > 20 && jumpA[0].dts < 1.0, [jumpA.length, jumpA.length ? r3(jumpA[0].dts) : null, r3(aEnd)]);
  check("no audio frame chained past the end",
        Math.max(...p2.a.map((s) => s.dts)) <= aEnd + 0.5, r3(Math.max(...p2.a.map((s) => s.dts))));
  const jumpV = p2.v.filter((s) => s.dts < vEnd - 0.5);
  check("video restarts on the new base too", jumpV.length > 5 && jumpV[0].dts < 1.0,
        [jumpV.length, jumpV.length ? r3(jumpV[0].dts) : null, r3(vEnd)]);
  check("durations stay frame durations (no 1000 s)",
        p2.a.every((s) => s.dur > 0 && s.dur <= 1) && p2.v.every((s) => s.dur > 0 && s.dur <= 1),
        [Math.max(...p2.a.map((s) => s.dur)), Math.max(...p2.v.map((s) => s.dur))]);
}

/* ================= 5. HEVC: hvcC / SPS -> hev1 (never hvc1) ================= */
section("5. HEVC in WebM and TS: the codec string comes from hvcC / the SPS");
for (const [name, want, annexb] of [["hevc_aac.mkv", "hev1.1.6.L60", false], ["hevc_10bit.mkv", "hev1.2.4.L60", false], ["hevc_aac.ts", "hev1.1.6.L60", true]]) {
  const r = run(path.join(FIX, name), 1e9);
  const v = r.inits.find((i) => i.kind === "v");
  check(name + " video " + want, !!v && v.codec === want, v && v.codec);
  check(name + " extradata " + (annexb ? "Annex-B (SPS/PPS), annexb flag" : "hvcC (CodecPrivate)"),
        !!v && v.x > 0 && v.annexb === annexb, v && [v.annexb, v.x]);
}

/* ================= 6. WebM: a chunk that starts mid-stream (TV 26/12) =================
 * After a seek the page appends the WebM audio in chunks that do NOT start on a
 * Cluster (measured: 9841 bytes starting 7e bc 6d 81). The id read there is
 * garbage whose size announced more bytes than the chunk held: the parser waited
 * for them forever — buf grew to 5 MB, the audio track never grew again (its range
 * stopped at 161.92 s) and the player froze on it for 110 s with no error at all.
 * An id that is not a segment-level element means mid-stream: resync on the next
 * Cluster (1F 43 B6 75). */
section("6. WebM: a chunk that starts mid-stream resyncs on the next Cluster");
{
  const u8 = new Uint8Array(fs.readFileSync(path.join(FIX, "vp9_opus_c.webm")));
  const cl = [];
  for (let i = 0; i + 4 < u8.length; i++)
    if (u8[i] === 0x1f && u8[i + 1] === 0x43 && u8[i + 2] === 0xb6 && u8[i + 3] === 0x75) cl.push(i);
  const mid = cl[1] + 137;                                 // inside a cluster: not an element start
  const junk = u8.slice(mid, cl[2] - 5);                   // mid-cluster, NO Cluster signature inside
  const d = createDemux("webm");
  d.push(u8);                                              // first load: EBML header + Tracks
  d.reset();                                               // what a seek does (tracks kept)
  const e1 = d.push(junk);
  const c1 = collect(e1);
  check("junk alone: no samples, the buffer keeps only a 3-byte tail (no runaway)",
        c1.a.length + c1.v.length === 0 && d.stat().buf <= 3, [e1.map((x) => x.t), d.stat().buf]);
  /* the exact TV shape: junk, then a whole Cluster inside the same chunk */
  const mix = new Uint8Array(junk.length + (u8.length - cl[2]));
  mix.set(junk, 0); mix.set(u8.slice(cl[2]), junk.length);
  const e2 = d.push(mix);
  const c2 = collect(e2);
  check("junk + Cluster in one chunk: the Cluster is found (resync traced)",
        e2.some((x) => x.t === "resync") && c2.a.length > 20, [e2.map((x) => x.t), c2.a.length]);
  check("audio restarts on that Cluster (dts of the fixture, not a garbage offset)",
        c2.a.length > 20 && c2.a[0].dts >= 0.3 && c2.a[0].dts < 1.5, c2.a.length && r3(c2.a[0].dts));
  check("resync counter exposed in stat()", d.stat().rs >= 1, d.stat());
  check("the internal buffer is empty again (no runaway)", d.stat().buf === 0, d.stat().buf);
  /* junk that contains no Cluster at all: dropped, the 3-byte tail is kept */
  const d2 = createDemux("webm");
  d2.push(u8);
  d2.reset();
  const e3 = d2.push(new Uint8Array(70000).fill(0x5a));
  check("junk without a Cluster is dropped (buffer bounded)",
        collect(e3).a.length === 0 && d2.stat().buf <= 3, d2.stat().buf);
  /* the second runaway (TV 26/12, 13:53:38): a chunk starting with 0x00 — rdId
   * gave up (its length marker is past the 4-byte limit) and the parser waited
   * for a 4th byte that was already there: buf 3 -> 32771 -> 6.8 MB. */
  const d3 = createDemux("webm");
  d3.push(u8);
  d3.reset();
  const e4 = d3.push(new Uint8Array(32768));                 // all zeros
  check("junk starting with 0x00 (rdId null with bytes in hand): bounded too",
        collect(e4).a.length === 0 && d3.stat().buf <= 3, d3.stat().buf);
  const e5 = d3.push(u8.slice(cl[3]));                       // a real Cluster afterwards
  check("...and the next Cluster is parsed", collect(e5).a.length > 20, collect(e5).a.length);
}

console.log("\n" + (fail ? fail + " FAILURE(S) / " + (pass + fail) : "OK - " + pass + " checks"));
process.exit(fail ? 1 : 0);

