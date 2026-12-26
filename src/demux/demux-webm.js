// mse-emss/src/demux/demux-webm.js — WebM / Matroska (EBML) demuxer, PUSHED model.
//
// Receives bytes by chunks (the site's player appendBuffer) and yields:
//   { t:'init',    kind:'v'|'a', codec, width, height, channels, rate, extradata, duration, annexb }
//   { t:'samples', kind, ts:1, samples:[{ dts, dur, key, data }] }   (dts/dur in seconds)
//
// Useful subset of the format: EBML header, Segment, Info (TimestampScale,
// Duration), Tracks (TrackEntry), Cluster (Timestamp, SimpleBlock, BlockGroup),
// Xiph / fixed / EBML lacing. Unknown elements are skipped.
// H.264 (V_MPEG4/ISO/AVC): CodecPrivate = avcC -> Annex-B extradata, AVCC samples
// -> Annex-B (EMSS wants Annex-B, journal 17/34).

import { hevcCodecFromHvcC } from "./mp4demux.js";

/* No audio/video frame lasts more than one second: beyond that, the gap to the
 * next frame is a POSITION JUMP (seek), not a duration (see pushSample). */
var MAX_FRAME_DUR = 1.0;

export function webmDemux() {
  var buf = new Uint8Array(0);
  var state = "top";            // top | segment | cluster
  var clusterTs = 0;
  var clusterEnd = Infinity;
  var tsScale = 1000000;        // default TimestampScale: 1 ms (in ns)
  var duration = 0;
  var tracks = {};              // track number -> { kind, codec, w, h, ch, rate, extra, avc, pending }
  var ev = [];

  /* ---------- EBML helpers ---------- */
  function rdId(b, o) {
    if (o >= b.length) return null;
    var f = b[o], len = 1, m = 0x80;
    while (len <= 4 && !(f & m)) { m >>= 1; len++; }
    if (len > 4 || !m || o + len > b.length) return null;
    var v = 0;
    for (var i = 0; i < len; i++) v = v * 256 + b[o + i];
    return { id: v, len: len };
  }
  function rdSize(b, o) {
    if (o >= b.length) return null;
    var f = b[o], len = 1, m = 0x80;
    while (len <= 8 && !(f & m)) { m >>= 1; len++; }
    if (len > 8 || !m || o + len > b.length) return null;
    var v = f & (m - 1), all = (v === m - 1);
    for (var i = 1; i < len; i++) { v = v * 256 + b[o + i]; if (b[o + i] !== 0xff) all = false; }
    return { size: v, len: len, unknown: all };
  }
  function uintOf(b, s, e) {
    var v = 0;
    for (var i = s; i < e && i < s + 8; i++) v = v * 256 + b[i];
    return v;
  }
  function floatOf(b, s, e) {
    try {
      var dv = new DataView(b.buffer, b.byteOffset + s, e - s);
      if (e - s === 4) return dv.getFloat32(0);
      if (e - s === 8) return dv.getFloat64(0);
    } catch (x) {}
    return 0;
  }
  function strOf(b, s, e) {
    var t = "";
    for (var i = s; i < e && i < s + 64; i++) t += String.fromCharCode(b[i]);
    return t;
  }
  /* Walks the children of an already complete master [s, e). */
  function walk(b, s, e, cb) {
    var o = s;
    while (o < e) {
      var idr = rdId(b, o); if (!idr) break;
      var sz = rdSize(b, o + idr.len); if (!sz) break;
      var vs = o + idr.len + sz.len;
      var ve = sz.unknown ? e : Math.min(e, vs + sz.size);
      if (ve > e) break;
      cb(idr.id, vs, ve);
      if (sz.unknown) break;
      o = ve;
    }
  }
  /* ---------- VP9 header (uncompressed) -> profile + bit depth ----------
   * WebM carries no private codec data for VP9: profile and bit depth are in
   * the header of the 1st key frame (VP9 spec §6.2). */
  function vp9Header(d) {
    var p = 0;
    function bit() { if ((p >> 3) >= d.length) throw 0; var v = (d[p >> 3] >> (7 - (p & 7))) & 1; p++; return v; }
    function bits(n) { var v = 0; for (var i = 0; i < n; i++) v = (v << 1) | bit(); return v; }
    try {
      if (bits(2) !== 2) return null;
      var low = bit(), high = bit(), profile = (high << 1) | low;
      if (profile === 3) bit();                      // reserved_zero
      if (bit()) return { profile: profile, bitdepth: 8 };      // show_existing_frame
      var frameType = bit(), showFrame = bit();
      if (!showFrame) bit();                         // showable_frame
      bit();                                         // error_resilient_mode
      if (frameType !== 0) return { profile: profile, bitdepth: 8 };
      if (bits(24) !== 0x498342) return { profile: profile, bitdepth: 8 };
      var bd = 8;
      if (profile >= 2) bd = bit() ? 12 : 10;        // ten_or_twelve_bit
      return { profile: profile, bitdepth: bd };
    } catch (e) { return null; }
  }

  /* ---------- codecs ---------- */
  function vp9Level(w, h) {
    var px = (w || 0) * (h || 0);
    if (px <= 36864) return "10";
    if (px <= 73728) return "20";
    if (px <= 122880) return "21";
    if (px <= 245760) return "30";
    if (px <= 552960) return "31";
    if (px <= 983040) return "40";
    if (px <= 2228224) return "50";
    if (px <= 8912896) return "51";
    return "61";
  }
  function hex2(n) { return ("0" + (n & 0xff).toString(16)).slice(-2); }
  function avc1FromAvcC(x) {
    if (!x || x.length < 4) return "avc1";
    return "avc1." + hex2(x[1]) + hex2(x[2]) + hex2(x[3]);
  }
  function av1FromAv1C(x) {
    if (!x || x.length < 3) return "av01.0.08M.08";
    var tier = (x[2] & 0x80) ? "H" : "M";
    var bd = (x[2] & 0x40) ? ((x[2] & 0x20) ? 12 : 10) : 8;
    return "av01." + ((x[1] >> 5) & 7) + "." + ("0" + (x[1] & 0x1f)).slice(-2) + tier + "." + ("0" + bd).slice(-2);
  }
  /* avcC -> { extra (Annex-B SPS/PPS), nalLen } */
  function avcCAnnexB(x) {
    if (!x || x.length < 8) return { extra: new Uint8Array(0), nalLen: 4 };
    var nalLen = (x[4] & 3) + 1, p = 5;
    var nSps = x[p++] & 0x1f, parts = [];
    function rd() { var l = (x[p] << 8) | x[p + 1]; p += 2; parts.push(x.subarray(p, p + l)); p += l; }
    for (var i = 0; i < nSps; i++) rd();
    var nPps = x[p++];
    for (var j = 0; j < nPps; j++) rd();
    var tot = 0;
    for (var k = 0; k < parts.length; k++) tot += 4 + parts[k].length;
    var out = new Uint8Array(tot), o = 0;
    for (var q = 0; q < parts.length; q++) {
      out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 1; o += 4;
      out.set(parts[q], o); o += parts[q].length;
    }
    return { extra: out, nalLen: nalLen };
  }
  /* One AVCC sample (NALs prefixed by their length) -> Annex-B. */
  function avccAnnexB(data, nalLen, prepend) {
    var n = nalLen || 4, p = 0, parts = [], tot = 0, hasPs = false;
    while (p + n <= data.length) {
      var len = 0;
      for (var i = 0; i < n; i++) len = len * 256 + data[p + i];
      p += n;
      if (len <= 0 || p + len > data.length) break;
      var nal = data.subarray(p, p + len);
      var ty = nal[0] & 0x1f;
      if (ty === 7 || ty === 8) hasPs = true;
      parts.push(nal); p += len; tot += 4 + len;
    }
    if (!parts.length) return data;
    var pre = (prepend && prepend.length && !hasPs) ? prepend : null;
    var out = new Uint8Array((pre ? pre.length : 0) + tot), o = 0;
    if (pre) { out.set(pre, 0); o = pre.length; }
    for (var j = 0; j < parts.length; j++) {
      out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 1; o += 4;
      out.set(parts[j], o); o += parts[j].length;
    }
    return out;
  }
  /* ---------- tracks ---------- */
  function mapCodec(t) {
    var id = t.codecId;
    if (id === "V_VP9") { t.kind = "v"; t.vp9 = true; }
    else if (id === "V_VP8") { t.kind = "v"; t.codec = "vp08.00.41.08"; }
    else if (id === "V_AV1") { t.kind = "v"; t.codec = av1FromAv1C(t.extra); }
    else if (id === "V_MPEG4/ISO/AVC") { t.kind = "v"; t.codec = avc1FromAvcC(t.extra); t.avc = true; }
    else if (id === "V_MPEGH/ISO/HEVC") { t.kind = "v"; t.codec = hevcCodecFromHvcC(t.extra); }
    else if (id === "A_OPUS") { t.kind = "a"; t.codec = "opus"; if (!t.rate) t.rate = 48000; if (!t.ch) t.ch = 2; }
    else if (id === "A_AAC") { t.kind = "a"; t.codec = "mp4a.40.2"; }
    else if (id === "A_AC3") { t.kind = "a"; t.codec = "ac-3"; }
    else if (id === "A_EAC3") { t.kind = "a"; t.codec = "ec-3"; }
    else t.kind = "";
  }
  function emitInit(t) {
    mapCodec(t);
    if (!t.kind) return;
    if (t.vp9 && !t.vp9info) return;      // init deferred to the 1st key frame (profile + bit depth from the stream)
    var extra = t.extra || new Uint8Array(0), annexb = false;
    if (t.avc) {
      var a = avcCAnnexB(extra);
      t.nalLen = a.nalLen; t.avcExtra = a.extra; extra = a.extra; annexb = true;
    }
    ev.push({ t: "init", kind: t.kind, codec: t.codec, width: t.w || 0, height: t.h || 0,
              channels: t.ch || 0, rate: t.rate || 0, extradata: extra,
              duration: duration, annexb: annexb });
  }
  function parseTrackEntry(b, s, e) {
    var t = { kind: "", codecId: "", w: 0, h: 0, ch: 0, rate: 0, extra: new Uint8Array(0), num: 0 };
    walk(b, s, e, function (id, vs, ve) {
      if (id === 0xD7) t.num = uintOf(b, vs, ve);
      else if (id === 0x83) t.type = uintOf(b, vs, ve);
      else if (id === 0x86) t.codecId = strOf(b, vs, ve);
      else if (id === 0x63A2) t.extra = b.slice(vs, ve);
      else if (id === 0x23E383) t.defaultDur = uintOf(b, vs, ve);
      else if (id === 0xE0) walk(b, vs, ve, function (i2, s2, e2) {
        if (i2 === 0xB0) t.w = uintOf(b, s2, e2);
        else if (i2 === 0xBA) t.h = uintOf(b, s2, e2);
      });
      else if (id === 0xE1) walk(b, vs, ve, function (i2, s2, e2) {
        if (i2 === 0xB5) t.rate = Math.round(floatOf(b, s2, e2));
        else if (i2 === 0x9F) t.ch = uintOf(b, s2, e2);
      });
    });
    if (!t.num) return;
    tracks[t.num] = t;
    emitInit(t);
  }

  /* ---------- samples ---------- */
  function calcDts(t, p) {
    /* B-frames: dts = dts0 + idx x DefaultDuration (CFR). dts0 = pts of the first
     * sample of the current run: a seek restarts on another base. */
    var d = (t.reorder && t.defaultDur) ? (t.dts0 || 0) + p.idx * t.defaultDur / 1e9 : p.pts;
    if (t.lastOut !== undefined && !(d > t.lastOut))
      d = t.lastOut + (t.nom || (t.defaultDur ? t.defaultDur / 1e9 : 0.04));
    return d;
  }
  /* A BACKWARD POSITION JUMP (the page re-appends on another time base WITHOUT
   * resetting the demuxer: it calls abort() for video, never for audio — measured
   * TV 24/12, abN 0). Before this guard, the rewound frames were re-stamped one by
   * one at the tail of the queue (lastOut + 0.02): audio for a target at 295 s
   * arrived at 2869 s, the track stayed pending FOREVER, and the audio range
   * stretched to 3429 s for a 745 s movie. Here we emit the pending frame and
   * restart from the new base. */
  var JUMP_BACK = 1.0;
  /* WebM: blocks arrive in decode order but carry PTS; with B-frames (non monotonic
   * PTS) dts falls back on DefaultDuration (CFR). */
  function pushSample(t, pts, key, data) {
    if (t.lastPts !== undefined && pts < t.lastPts - JUMP_BACK) {
      if (t.pending) {
        var pj = t.pending, dj = calcDts(t, pj);
        t.lastOut = dj;
        var durJ = t.lastDur || t.nom || (t.defaultDur ? t.defaultDur / 1e9 : 0.04);
        t.lastDur = durJ;
        var datJ = pj.data;
        if (t.avc) datJ = avccAnnexB(datJ, t.nalLen, pj.key ? t.avcExtra : null);
        ev.push({ t: "samples", kind: t.kind, ts: 1,
                  samples: [{ dts: dj, dur: durJ, key: !!pj.key, data: datJ }] });
        t.pending = null;
      }
      t.lastPts = undefined; t.lastOut = undefined; t.idx = 0; t.dts0 = undefined;
      t.reorder = false;
    }
    if (t.lastPts !== undefined && !(pts > t.lastPts)) t.reorder = true;
    if (t.lastPts === undefined || pts > t.lastPts) t.lastPts = pts;
    t.idx = (t.idx || 0) + 1;
    if (t.idx === 1) t.dts0 = pts;
    var cur = { pts: pts, idx: t.idx - 1, key: key, data: data };
    if (t.pending) {
      var prev = t.pending;
      var dtsP = calcDts(t, prev);
      t.lastOut = dtsP;
      var dtsN = calcDts(t, cur);
      var dur = dtsN - dtsP;
      /* A position jump (the page appends the new position without resetting the
       * demuxer, see abort()) is not a frame duration: the last frame before the
       * hole inherited the whole gap (measured TV 23/12: 751 s -> the buffer thought
       * the hole was buffered, covers() true, refill 735 s behind the clock).
       * Beyond MAX_FRAME_DUR we take the last nominal duration again. */
      if (dur > 0 && dur <= MAX_FRAME_DUR && (!t.nom || dur < t.nom)) t.nom = dur;
      if (!(dur > 0) || dur > MAX_FRAME_DUR) dur = t.lastDur || (t.defaultDur ? t.defaultDur / 1e9 : 0.04);
      t.lastDur = dur;
      var d = prev.data;
      if (t.avc) d = avccAnnexB(d, t.nalLen, prev.key ? t.avcExtra : null);
      ev.push({ t: "samples", kind: t.kind, ts: 1,
                samples: [{ dts: dtsP, dur: dur, key: !!prev.key, data: d }] });
    }
    t.pending = cur;
  }
  /* Returns the track the block was pushed to (or null).
   * `blockKey` is the key-frame status of a Block (inside a BlockGroup): a Block
   * with no ReferenceBlock is a key frame, one with a ReferenceBlock is not
   * (Matroska spec); SimpleBlock carries the flag in its own byte. */
  function parseBlock(b, s, e, isSimple, blockKey) {
    var tn = rdSize(b, s);
    if (!tn) return null;
    var t = tracks[tn.size];
    if (!t || !t.kind) return null;
    var p = s + tn.len;
    if (p + 3 > e) return null;
    var rel = (b[p] << 8) | b[p + 1];
    if (rel & 0x8000) rel -= 0x10000;
    var flags = b[p + 2];
    p += 3;
    var key = isSimple ? !!(flags & 0x80) : (blockKey !== false);
    var lacing = (flags >> 1) & 3;
    var t0 = (clusterTs + rel) * tsScale / 1e9;
    var frames = [];
    if (lacing === 0) {
      frames.push(b.subarray(p, e));
    } else {
      var n = b[p++] + 1, sizes = [], i;
      if (lacing === 1) {                                  // Xiph: sizes as 0xff bytes
        for (i = 0; i < n - 1 && p < e; i++) {
          var sz = 0, x;
          do { x = b[p++]; sz += x; } while (x === 255 && p < e);
          sizes.push(sz);
        }
      } else if (lacing === 2) {                           // fixed
        var each = Math.floor((e - p) / n);
        for (i = 0; i < n - 1; i++) sizes.push(each);
      } else {                                             // EBML: first size, then signed deltas
        var f = rdSize(b, p); if (!f) return null;
        p += f.len; sizes.push(f.size);
        for (i = 1; i < n - 1; i++) {
          var d = rdSize(b, p); if (!d) return null;
          p += d.len;
          var bias = Math.pow(2, 7 * d.len - 1) - 1;
          sizes.push(sizes[sizes.length - 1] + (d.size - bias));
        }
      }
      var q = p;
      for (i = 0; i < sizes.length && q <= e; i++) {
        frames.push(b.subarray(q, Math.min(e, q + sizes[i])));
        q += sizes[i];
      }
      if (q < e) frames.push(b.subarray(q, e));
    }
    if (t.vp9 && !t.vp9info && key) {
      var hi = vp9Header(frames[0]);
      if (hi) {
        t.vp9info = hi;
        t.codec = "vp09." + hex2(hi.profile) + "." + vp9Level(t.w, t.h) + "." +
                  (hi.bitdepth < 10 ? "0" : "") + hi.bitdepth;
        emitInit(t);
      }
    }
    var step = 0;
    for (var k = 0; k < frames.length; k++) {
      if (k > 0) step += (t.defaultDur ? t.defaultDur / 1e9 : 0.02);
      pushSample(t, t0 + step, key, frames[k]);
    }
    return t;
  }
  function parseBlockGroup(b, s, e) {
    var dur = 0, block = null, hasRef = false;
    walk(b, s, e, function (id, vs, ve) {
      if (id === 0xA1) block = { s: vs, e: ve };
      else if (id === 0x9B) dur = uintOf(b, vs, ve);
      else if (id === 0xFB) hasRef = true;              // ReferenceBlock: Block is not a key frame
    });
    var t = block ? parseBlock(b, block.s, block.e, false, !hasRef) : null;
    /* Duration belongs to the block's track only (a muxed file has another track
     * pending, whose duration this is not). */
    if (dur > 0 && t && t.pending) t.lastDur = dur * tsScale / 1e9;
  }
  function parseInfo(b, s, e) {
    walk(b, s, e, function (id, vs, ve) {
      if (id === 0x2AD7B1) tsScale = uintOf(b, vs, ve) || 1000000;
      else if (id === 0x4489) duration = floatOf(b, vs, ve) * tsScale / 1e9;
    });
  }
  /* ---------- resync ---------- */
  /* The page appends WebM in ARBITRARY byte chunks and after a seek the first
   * chunk does not start on a Cluster (measured TV 26/12: 9841 bytes starting
   * 7e bc 6d 81). An id read there is garbage: its size field then announced
   * more bytes than the chunk held, the parser waited for them FOREVER — the
   * internal buffer grew to 5 MB, the audio track never grew again (its range
   * stopped at 161.92 s) and the player froze on it for 110 s with no error at
   * all. An id that is not a segment-level element means we are mid-stream:
   * drop the bytes up to the next Cluster signature (1F 43 B6 75). */
  var TOP_IDS = { id: { 0x1A45DFA3: 1, 0x18538067: 1, 0x114D9B74: 1, 0x1549A966: 1, 0x1654AE6B: 1,
                        0x1C53BB6B: 1, 0x1254C367: 1, 0x1043A770: 1, 0x1941A469: 1, 0x1F43B675: 1,
                        0xEC: 1, 0xBF: 1 } };
  var nResync = 0;
  function findCluster(b, o) {
    for (var i = Math.max(0, o); i + 4 <= b.length; i++) {
      if (b[i] === 0x1F && b[i + 1] === 0x43 && b[i + 2] === 0xB6 && b[i + 3] === 0x75) return i;
    }
    return -1;
  }
  /* returns the offset of the next Cluster (0-based) or -1; pushes a trace */
  function resyncAt(o) {
    var p = findCluster(buf, o);
    if (p < 0) return -1;
    nResync++;
    ev.push({ t: "resync", dropped: p - o, skip: p });
    return p;
  }

  /* ---------- loop ---------- */
  function drain() {
    var o = 0;
    while (true) {
      var n = buf.length;
      if (o >= n) break;
      if (state === "top") {
        var id = rdId(buf, o); if (!id) break;
        var sz = rdSize(buf, o + id.len); if (!sz) break;
        var end = o + id.len + sz.len + sz.size;
        if (id.id === 0x1A45DFA3) {                                  // EBML header: skip it all
          if (sz.unknown || end > n) break;
          o = end;
          state = "segment";
          continue;
        }
        if (id.id === 0x18538067) {                                  // Segment
          o += id.len + sz.len;
          state = "segment";
          continue;
        }
        state = "segment";                                           // no header: straight in
        continue;
      } else if (state === "segment") {
        var id2 = rdId(buf, o);
        /* rdId: null means "no id here". With 4+ bytes in hand it is garbage
         * (a leading 0x00 byte has its length marker past the 4-byte limit) and
         * NOT a short read: waiting for more bytes there is the runaway — buf
         * grew to 6.8 MB on the TV with the state frozen on "segment". */
        if (!id2 && n - o < 4) break;
        if (!id2 || !TOP_IDS.id[id2.id]) {                            // not an element: mid-stream
          var p2 = resyncAt(o);
          if (p2 < 0) {                                               // keep a 3-byte tail (signature)
            if (n - o > 3) o = n - 3;
            break;
          }
          o = p2;
          continue;
        }
        var sz2 = rdSize(buf, o + id2.len); if (!sz2) break;
        var vs2 = o + id2.len + sz2.len;
        if (id2.id === 0x18538067) { o = vs2; continue; }             // Segment: descend into it
        if (id2.id === 0x1F43B675) {                                 // Cluster
          clusterTs = 0;
          clusterEnd = sz2.unknown ? Infinity : vs2 + sz2.size;
          state = "cluster";
          o = vs2;
          continue;
        }
        if (id2.id === 0x1549A966 || id2.id === 0x1654AE6B) {         // Info | Tracks
          if (sz2.unknown || vs2 + sz2.size > n) break;
          if (id2.id === 0x1549A966) parseInfo(buf, vs2, vs2 + sz2.size);
          else walk(buf, vs2, vs2 + sz2.size, function (i3, s3, e3) {
            if (i3 === 0xAE) parseTrackEntry(buf, s3, e3);
          });
          o = vs2 + sz2.size;
          continue;
        }
        if (sz2.unknown || vs2 + sz2.size > n) break;
        o = vs2 + sz2.size;
      } else {                                                       // cluster
        if (o >= clusterEnd) { state = "segment"; clusterEnd = Infinity; continue; }
        var id3 = rdId(buf, o);
        if (!id3 && n - o < 4) break;
        if (!id3) {                                                   // same runaway inside a cluster
          var p3b = resyncAt(o);
          if (p3b < 0) { if (n - o > 3) o = n - 3; break; }
          o = p3b;
          continue;
        }
        var sz3 = rdSize(buf, o + id3.len); if (!sz3) break;
        var vs3 = o + id3.len + sz3.len;
        if (id3.id === 0x1F43B675) {                                 // next cluster
          clusterTs = 0;
          clusterEnd = sz3.unknown ? Infinity : vs3 + sz3.size;
          o = vs3;
          continue;
        }
        if (sz3.unknown) {                                            // not a cluster child: garbage
          var p3 = resyncAt(o);
          if (p3 < 0) { if (n - o > 3) o = n - 3; break; }
          o = p3;
          continue;
        }
        var ve3 = vs3 + sz3.size;
        if (ve3 > n) break;
        if (id3.id === 0xE7) clusterTs = uintOf(buf, vs3, ve3);
        else if (id3.id === 0xA3) parseBlock(buf, vs3, ve3, true);
        else if (id3.id === 0xA0) parseBlockGroup(buf, vs3, ve3);
        o = ve3;
      }
    }
    if (o > 0) buf = buf.slice(o);
  }
  function cat(a, b) {
    if (!a.length) return b;
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0); out.set(b, a.length);
    return out;
  }
  function flushPending() {
    for (var k in tracks) {
      var t = tracks[k];
      if (!t.pending) continue;
      var p = t.pending;
      var d = t.lastDur || (t.defaultDur ? t.defaultDur / 1e9 : 0.04);
      var data = p.data;
      if (t.avc) data = avccAnnexB(data, t.nalLen, p.key ? t.avcExtra : null);
      ev.push({ t: "samples", kind: t.kind, ts: 1,
                samples: [{ dts: calcDts(t, p), dur: d, key: !!p.key, data: data }] });
      t.pending = null;
    }
  }
  return {
    push: function (u8) {
      buf = cat(buf, u8);
      ev = [];
      drain();
      return ev;
    },
    flush: function () { ev = []; flushPending(); return ev; },
    /* Seek: the player re-appends at another position. Pending bytes and sampling
     * state are dropped (otherwise blocks of the new position stick to the remains
     * of the old one -> timestamps of the old position), but the tracks
     * (codec/extradata) are KEPT: a DASH WebM segment has no Tracks. */
    reset: function () {
      buf = new Uint8Array(0);
      ev = [];
      state = "segment";                 // Clusters come first (EBML header skipped otherwise)
      clusterTs = 0;
      clusterEnd = Infinity;
      for (var k in tracks) {
        var t = tracks[k];
        t.lastPts = undefined; t.reorder = false; t.idx = 0; t.dts0 = undefined;
        t.lastOut = undefined; t.nom = undefined; t.pending = null;
      }
    },
    stat: function () {
      return { st: state, buf: buf.length, tr: Object.keys(tracks).length,
               cl: clusterEnd === Infinity ? -1 : clusterEnd, rs: nResync };
    }
  };

}
