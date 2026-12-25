// mse-emss/src/demux/demux-ts.js — MPEG-TS (+ ADTS) demuxer, PUSHED model.
//
// Receives bytes by chunks (188-byte packets, not necessarily aligned) and yields:
//   { t:'init',    kind, codec, width, height, channels, rate, extradata, annexb }
//   { t:'samples', kind, ts:1, samples:[{ dts, dur, key, data }] }
//
// PAT/PMT -> elementary PIDs; PES reassembled (bounded length or up to the next
// PUSI); H.264/HEVC = Annex-B natively (SPS/PPS extracted for the extradata);
// AAC = stripped ADTS + ASC built from the ADTS header (Kodi lesson: the ASC
// comes from the core, not from the output rate).

import { hevcCodecString } from "./mp4demux.js";

/* HEVC SPS (NAL without start code) -> { space, tier, profile, compat, level, w, h }
 * (ITU-T H.265 §7.3.2.2.1: profile_tier_level then dimensions). */
function hevcSpsInfo(nal) {
  var r = [], z = 0, i;
  for (i = 2; i < nal.length; i++) {                 // 2 NAL header bytes
    if (z >= 2 && nal[i] === 3) { z = 0; continue; }
    r.push(nal[i]);
    z = nal[i] === 0 ? z + 1 : 0;
  }
  var pos = 0;
  function bit() { var v = (r[pos >> 3] >> (7 - (pos & 7))) & 1; pos++; return v; }
  function bits(n) { var v = 0; for (var k = 0; k < n; k++) v = v * 2 + bit(); return v; }
  function ue() { var q = 0; while (!bit() && q < 32) q++; return Math.pow(2, q) - 1 + bits(q); }
  var out = { space: 0, tier: 0, profile: 0, compat: 0, level: 0, w: 0, h: 0 };
  try {
    bits(4);                                  // sps_video_parameter_set_id
    var maxSub = bits(3);                     // sps_max_sub_layers_minus1
    bit();                                    // sps_temporal_id_nesting_flag
    out.space = bits(2);
    out.tier = bit();
    out.profile = bits(5);
    out.compat = bits(32);
    bits(48);                                 // general_constraint_indicator_flags
    out.level = bits(8);
    var pf = [], lf = [], k;
    for (k = 0; k < maxSub; k++) { pf.push(bit()); lf.push(bit()); }
    if (maxSub > 0) for (k = maxSub; k < 8; k++) bits(2);   // reserved_zero_2bits
    for (k = 0; k < maxSub; k++) {
      if (pf[k]) bits(88);                    // sub_layer_profile (same shape as general)
      if (lf[k]) bits(8);                     // sub_layer_level
    }
    ue();                                     // sps_seq_parameter_set_id
    var chroma = ue();
    if (chroma === 3) bit();                  // separate_colour_plane_flag
    out.w = ue(); out.h = ue();               // pic_width/height_in_luma_samples
    if (bit()) {                              // conformance_window_flag
      var cl = ue(), cr = ue(), ct = ue(), cb = ue();
      var sw = chroma === 3 || chroma === 0 ? 1 : 2;
      var sh = chroma === 1 ? 2 : 1;
      out.w -= (cl + cr) * sw;
      out.h -= (ct + cb) * sh;
    }
  } catch (e) {}
  return out;
}

/* No audio/video frame lasts more than one second: beyond that, the gap to the
 * next frame is a POSITION JUMP (seek), not a duration. */
var MAX_FRAME_DUR = 1.0;

export function tsDemux() {
  var buf = new Uint8Array(0);
  var pmtPid = -1;
  var streams = {};            // pid -> track state
  var pes = {};                // pid -> { chunks, len, want, pts, dts }
  var ev = [];

  function cat(a, b) {
    if (!a.length) return b;
    if (!b.length) return a;
    var out = new Uint8Array(a.length + b.length);
    out.set(a, 0); out.set(b, a.length);
    return out;
  }
  function readTs(b, o) {
    return (((b[o] >> 1) & 0x07) * 1073741824) + (b[o + 1] << 22) +
           (((b[o + 2] >> 1) & 0x7f) << 15) + (b[o + 3] << 7) + ((b[o + 4] >> 1) & 0x7f);
  }
  var ADTS_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350, 0, 0, 0];

  /* H.264 SPS -> { profile, level, constraints, w, h } (RBSP without emulation prevention) */
  function spsInfo(nal) {
    var r = [], z = 0, i;
    for (i = 1; i < nal.length; i++) {
      if (z >= 2 && nal[i] === 3) { z = 0; continue; }
      r.push(nal[i]);
      z = nal[i] === 0 ? z + 1 : 0;
    }
    var pos = 0;
    function bit() { var v = (r[pos >> 3] >> (7 - (pos & 7))) & 1; pos++; return v; }
    function bits(n) { var v = 0; for (var k = 0; k < n; k++) v = (v << 1) | bit(); return v; }
    function ue() { var q = 0; while (!bit() && q < 32) q++; return Math.pow(2, q) - 1 + bits(q); }
    function se() { var v = ue(); return (v & 1) ? (v + 1) >> 1 : -(v >> 1); }
    var out = { profile: r[0], constraints: r[1], level: r[2], w: 0, h: 0 };
    try {
      pos = 24;
      ue();                                        // seq_parameter_set_id
      var chroma = 1;
      var high = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];
      if (high.indexOf(out.profile) >= 0) {
        chroma = ue();
        if (chroma === 3) bit();
        ue(); ue(); bit();
        if (bit()) {                               // scaling matrix
          var n = chroma !== 3 ? 8 : 12;
          for (var a = 0; a < n; a++) {
            if (bit()) {
              var sz = a < 6 ? 16 : 64, last = 8, next = 8;
              for (var c = 0; c < sz; c++) {
                if (next !== 0) next = (last + se() + 256) % 256;
                last = next === 0 ? last : next;
              }
            }
          }
        }
      }
      ue();                                        // log2_max_frame_num_minus4
      var pocType = ue();
      if (pocType === 0) ue();
      else if (pocType === 1) {
        bit(); se(); se();
        var cyc = ue();
        for (var d = 0; d < cyc; d++) se();
      }
      ue();                                        // max_num_ref_frames
      bit();                                       // gaps_in_frame_num_value_allowed_flag
      var wMbs = ue() + 1, hMap = ue() + 1;
      var fmo = bit();                             // frame_mbs_only_flag
      if (!fmo) bit();                             // mb_adaptive_frame_field_flag
      bit();                                       // direct_8x8_inference_flag
      var crop = bit();
      var cw = 0, chh = 0;
      if (crop) { var cl = ue(), cr = ue(), ct = ue(), cb = ue(); cw = cl + cr; chh = ct + cb; }
      var cwU = chroma === 3 ? 1 : 2, chU = chroma === 3 ? 1 : (fmo ? 2 : 4);
      out.w = wMbs * 16 - cw * cwU;
      out.h = hMap * 16 * (fmo ? 1 : 2) - chh * chU;
    } catch (e) {}
    return out;
  }
  function hex2(n) { return ("0" + (n & 0xff).toString(16)).slice(-2); }
  /* Splits an Annex-B stream into NALs (offsets s..e, without the start code). */
  function nals(b) {
    var out = [], i = 0, start = -1, sc = -1, n = b.length;
    while (i + 3 <= n) {
      var one = b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1;
      var four = !one && i + 4 <= n && b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 0 && b[i + 3] === 1;
      if (one || four) {
        if (start >= 0) out.push({ sc: sc, s: start, e: i });
        sc = i;
        i += one ? 3 : 4;
        start = i;
      } else i++;
    }
    if (start >= 0 && start < n) out.push({ sc: sc, s: start, e: n });
    return out;
  }
  function annexbOf(list) {
    var tot = 0, i;
    for (i = 0; i < list.length; i++) tot += 4 + list[i].length;
    var out = new Uint8Array(tot), o = 0;
    for (i = 0; i < list.length; i++) {
      out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 1; o += 4;
      out.set(list[i], o); o += list[i].length;
    }
    return out;
  }
  /* The PTS of a TS stream start anywhere (1.4 s here): the timeline is brought
   * back to 0 (like hls.js with timestampOffset), a base common to both tracks. */
  var T0 = -1;
  function pushSample(st, dts, key, data) {
    if (T0 < 0) T0 = dts;
    dts = Math.max(0, dts - T0);
    if (st.pending) {
      var p = st.pending, dur = dts - p.dts;
      /* a position jump (new position appended without reset) is not a frame
       * duration: beyond MAX_FRAME_DUR we take the last nominal duration again */
      if (!(dur > 0) || dur > MAX_FRAME_DUR) dur = st.lastDur || 0.04;
      st.lastDur = dur;
      ev.push({ t: "samples", kind: st.kind, ts: 1,
                samples: [{ dts: p.dts, dur: dur, key: !!p.key, data: p.data }] });
    }
    st.pending = { dts: dts, key: key, data: data };
  }
  function emitH264(st, dts, data) {
    var ns = nals(data), sps = null, pps = null, hasIdr = false, hasAud = false, i;
    for (i = 0; i < ns.length; i++) {
      var ty = data[ns[i].s] & 0x1f;
      if (ty === 7 && !sps) sps = data.subarray(ns[i].s, ns[i].e);
      else if (ty === 8 && !pps) pps = data.subarray(ns[i].s, ns[i].e);
      else if (ty === 5) hasIdr = true;
      else if (ty === 9) hasAud = true;
    }
    if (sps && pps && !st.inited) {
      var k = spsInfo(sps);
      st.codec = "avc1." + hex2(k.profile) + hex2(k.constraints) + hex2(k.level);
      st.width = k.w || 1920; st.height = k.h || 1080;
      st.extra = annexbOf([sps, pps]);
      st.inited = true;
      ev.push({ t: "init", kind: "v", codec: st.codec, width: st.width, height: st.height,
                extradata: st.extra, annexb: true });
    }
    if (!st.inited) return;
    if (!hasAud) { pushSample(st, dts, hasIdr, data); return; }
    var starts = [], j, q;
    for (i = 0; i < ns.length; i++) if ((data[ns[i].s] & 0x1f) === 9) starts.push(ns[i].sc);
    if (!starts.length) { pushSample(st, dts, hasIdr, data); return; }
    if (starts[0] > 0) starts.unshift(0);
    for (j = 0; j < starts.length; j++) {
      var au = data.subarray(starts[j], j + 1 < starts.length ? starts[j + 1] : data.length);
      var dn = nals(au), key = false;
      for (q = 0; q < dn.length; q++) if ((au[dn[q].s] & 0x1f) === 5) { key = true; break; }
      pushSample(st, dts + j * 0.033, key, au);
    }
  }
  function emitAac(st, dts, data) {
    var p = 0, n = data.length, k = 0;
    var frameDur = 1024 / (st.rate || 44100);              // 1 ADTS frame = 1024 samples
    while (p + 7 <= n) {
      if (!(data[p] === 0xff && (data[p + 1] & 0xf0) === 0xf0)) { p++; continue; }
      var srIdx = (data[p + 2] >> 2) & 0x0f;
      var chCfg = ((data[p + 2] & 1) << 2) | ((data[p + 3] >> 6) & 3);
      var flen = ((data[p + 3] & 3) << 11) | (data[p + 4] << 3) | ((data[p + 5] >> 5) & 7);
      var hdr = (data[p + 1] & 1) ? 7 : 9;
      if (flen < hdr || p + flen > n) break;
      if (!st.inited) {
        var obj = ((data[p + 2] >> 6) & 3) + 1;
        st.codec = "mp4a.40." + obj;
        st.rate = ADTS_RATES[srIdx] || 44100;
        frameDur = 1024 / st.rate;
        st.ch = chCfg || 2;
        st.extra = new Uint8Array([(obj << 3) | (srIdx >> 1), ((srIdx & 1) << 7) | (chCfg << 3)]);
        st.inited = true;
        ev.push({ t: "init", kind: "a", codec: st.codec, channels: st.ch, rate: st.rate, extradata: st.extra });
      }
      /* one ADTS frame per 1024 samples: the k-th of the PES is at dts + k*frame
       * (they all had dts + 0.023 -> same timestamp, frames dropped as overlap) */
      pushSample(st, dts + k * frameDur, true, data.subarray(p + hdr, p + flen));
      k++;
      p += flen;
    }
  }
  /* AC-3 (stream_type 0x81, ATSC) and E-AC-3 (0x87): one PES may hold several
   * 0x0B77 frames; we split by scanning for the sync (the header would also give
   * the size, but scanning holds even if a PES starts in the middle of a frame).
   * Each frame leaves with its own dts (like the ADTS frames above). */
  var AC3_SR = [48000, 44100, 32000];
  var EAC3_SR = [24000, 22050, 16000];
  var AC3_CH = [2, 1, 2, 3, 3, 4, 4, 5];        // acmod -> channel count
  function emitAc3(st, dts, data) {
    var p = 0, n = data.length, k = 0, eac3 = (st.type === 0x87);
    while (p + 8 <= n) {
      if (!(data[p] === 0x0b && data[p + 1] === 0x77)) { p++; continue; }
      var sr, blocks, acmod;
      if (eac3) {
        var fscod = (data[p + 4] >> 6) & 3;
        blocks = (fscod === 3) ? 6 : [1, 2, 3, 6][(data[p + 4] >> 4) & 3];
        if (fscod === 3) { var f2 = (data[p + 4] >> 4) & 3; if (f2 > 2) { p += 2; continue; } sr = EAC3_SR[f2]; }
        else sr = AC3_SR[fscod];
        acmod = (data[p + 4] >> 1) & 7;
        var flenE = (((data[p + 2] & 0x07) << 8) | data[p + 3]) + 1;
        flenE *= 2;
        if (flenE < 8 || p + flenE > n) { p += 2; continue; }
      } else {
        var fs = (data[p + 4] >> 6) & 3;
        if (fs > 2) { p += 2; continue; }
        sr = AC3_SR[fs]; blocks = 6; acmod = (data[p + 6] >> 5) & 7;
      }
      var dur = blocks * 256 / sr;
      if (!st.inited) {
        st.codec = eac3 ? "ec-3" : "ac-3";
        st.rate = sr; st.ch = AC3_CH[acmod] || 2;
        st.inited = true;
        ev.push({ t: "init", kind: "a", codec: st.codec, channels: st.ch, rate: st.rate,
                  extradata: new Uint8Array(0) });
      }
      if (eac3) { pushSample(st, dts + k * dur, true, data.subarray(p, p + flenE)); p += flenE; }
      else {
        /* AC-3: the frame size follows frmsizecod; read from the table
         * (16-bit words) — see ATSC A/52. */
        var sz = ac3FrameSize(fs, data[p + 4] & 0x3f);
        if (sz < 8 || p + sz > n) { p += 2; continue; }
        pushSample(st, dts + k * dur, true, data.subarray(p, p + sz)); p += sz;
      }
      k++;
    }
  }
  /* AC-3 frame size in bytes: A/52 table (frmsizecod -> bitrate), in 16-bit words
   * depending on fscod (48k: 2*words; 44.1k and 32k: 3*... see tables). */
  var AC3_FR = {
    0:  [64, 64, 80, 80, 96, 96, 112, 112, 128, 128, 160, 160, 192, 192, 224, 224, 256, 256, 320, 320, 384, 384, 448, 448, 512, 512, 640, 640, 768, 768, 896, 896, 1024, 1024, 1280, 1280, 1536, 1536, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    1:  [69, 70, 87, 88, 104, 105, 121, 122, 139, 140, 174, 175, 208, 209, 243, 244, 278, 279, 348, 349, 417, 418, 487, 488, 557, 558, 696, 697, 835, 836, 975, 976, 1114, 1115, 1393, 1394, 1672, 1673, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    2:  [96, 96, 120, 120, 144, 144, 168, 168, 192, 192, 240, 240, 288, 288, 336, 336, 384, 384, 480, 480, 576, 576, 672, 672, 768, 768, 960, 960, 1152, 1152, 1344, 1344, 1536, 1536, 1920, 1920, 2304, 2304, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
  };
  function ac3FrameSize(fscod, frmsizecod) {           // A/52 table in 16-bit words -> bytes
    return ((AC3_FR[fscod] && AC3_FR[fscod][frmsizecod]) || 0) * 2;
  }
  function parsePat(b, off, end) {
    var s = off + 1 + b[off];
    if (s + 8 > end || b[s] !== 0x00) return;
    var secLen = ((b[s + 1] & 0x0f) << 8) | b[s + 2];
    var e = Math.min(end, s + 3 + secLen - 4), p = s + 8;
    while (p + 4 <= e) {
      var prog = (b[p] << 8) | b[p + 1];
      var pid = ((b[p + 2] & 0x1f) << 8) | b[p + 3];
      if (prog !== 0) { pmtPid = pid; break; }
      p += 4;
    }
  }
  function register(pid, type) {
    var st = { pid: pid, type: type, kind: "", inited: false, pending: null, lastDur: 0, lastDts: -1 };
    if (type === 0x1b) st.kind = "v";
    else if (type === 0x24) { st.kind = "v"; st.hevc = true; }
    else if (type === 0x0f) st.kind = "a";
    else if (type === 0x81 || type === 0x87) st.kind = "a";      // AC-3 (ATSC) / E-AC-3
    else return;
    streams[pid] = st;
  }
  function parsePmt(b, off, end) {
    var s = off + 1 + b[off];
    if (s + 12 > end || b[s] !== 0x02) return;
    var secLen = ((b[s + 1] & 0x0f) << 8) | b[s + 2];
    var e = Math.min(end, s + 3 + secLen - 4);
    var p = s + 12 + (((b[s + 10] & 0x0f) << 8) | b[s + 11]);
    while (p + 5 <= e) {
      var type = b[p];
      var pid = ((b[p + 1] & 0x1f) << 8) | b[p + 2];
      var esLen = ((b[p + 3] & 0x0f) << 8) | b[p + 4];
      if (!streams[pid]) register(pid, type);
      p += 5 + esLen;
    }
  }
  function catAll(list) {
    var tot = 0, i;
    for (i = 0; i < list.length; i++) tot += list[i].length;
    var out = new Uint8Array(tot), o = 0;
    for (i = 0; i < list.length; i++) { out.set(list[i], o); o += list[i].length; }
    return out;
  }
  function emitHevc(st, dts, data) {
    var ns = nals(data), vps = null, sps = null, pps = null, key = false, i;
    for (i = 0; i < ns.length; i++) {
      var ty = (data[ns[i].s] >> 1) & 0x3f;
      if (ty === 32 && !vps) vps = data.subarray(ns[i].s, ns[i].e);
      else if (ty === 33 && !sps) sps = data.subarray(ns[i].s, ns[i].e);
      else if (ty === 34 && !pps) pps = data.subarray(ns[i].s, ns[i].e);
      else if (ty >= 16 && ty <= 21) key = true;
    }
    if (vps && sps && pps && !st.inited) {
      var k = hevcSpsInfo(sps);
      st.codec = hevcCodecString(k.space, k.tier, k.profile, k.compat, k.level);
      st.width = k.w || 1920; st.height = k.h || 1080;
      st.extra = annexbOf([vps, sps, pps]);
      st.inited = true;
      ev.push({ t: "init", kind: "v", codec: st.codec, width: st.width, height: st.height,
                extradata: st.extra, annexb: true });
    }
    if (!st.inited) return;
    pushSample(st, dts, key, data);
  }
  function flushPes(pid, st, cur) {
    var d = cur.dts >= 0 ? cur.dts / 90000 : (st.lastDts >= 0 ? st.lastDts + 0.04 : 0);
    st.lastDts = d;
    var data = cur.chunks.length === 1 ? cur.chunks[0] : catAll(cur.chunks);
    if (!data.length) return;
    if (st.type === 0x1b) emitH264(st, d, data);
    else if (st.type === 0x0f) emitAac(st, d, data);
    else if (st.type === 0x81 || st.type === 0x87) emitAc3(st, d, data);
    else if (st.hevc) emitHevc(st, d, data);
  }
  function handlePes(pid, st, data, pusi) {
    var cur = pes[pid];
    if (pusi) {
      if (cur && cur.len > 0) flushPes(pid, st, cur);
      cur = pes[pid] = { chunks: [], len: 0, want: -1, dts: -1, pts: -1 };
      if (data.length < 9 || data[0] !== 0 || data[1] !== 0 || data[2] !== 1) { pes[pid] = null; return; }
      var peLen = (data[4] << 8) | data[5];
      var flags = data[7], hdrLen = data[8];
      if (flags & 0x80) cur.pts = readTs(data, 9);
      if ((flags & 0xc0) === 0xc0) cur.dts = readTs(data, 14);
      else cur.dts = cur.pts;
      if (peLen > 0) cur.want = peLen - 3 - hdrLen;
      data = data.subarray(9 + hdrLen);
    }
    if (!cur) return;
    if (cur.want >= 0) {
      var room = cur.want - cur.len;
      if (room <= 0) return;
      if (data.length > room) data = data.subarray(0, room);
    }
    if (!data.length) return;
    cur.chunks.push(data);
    cur.len += data.length;
    if (cur.want >= 0 && cur.len >= cur.want) { flushPes(pid, st, cur); pes[pid] = null; }
  }
  function drain() {
    var p = 0, b = buf, n = b.length;
    while (n - p >= 188) {
      if (b[p] !== 0x47) {                        // misaligned: resynchronise
        var adv = 1;
        while (p + adv + 188 <= n && b[p + adv] !== 0x47) adv++;
        p += adv;
        continue;
      }
      var pid = ((b[p + 1] & 0x1f) << 8) | b[p + 2];
      var afc = (b[p + 3] >> 4) & 3;
      var off = p + 4;
      if (afc & 2) off += 1 + b[off];              // adaptation field
      var has = (afc & 1) && off < p + 188;
      if (has) {
        if (pid === 0) parsePat(b, off, p + 188);
        else if (pid === pmtPid) parsePmt(b, off, p + 188);
        else {
          var st = streams[pid];
          if (st) handlePes(pid, st, b.subarray(off, p + 188), !!(b[p + 1] & 0x40));
        }
      }
      p += 188;
    }
    if (p > 0) buf = b.slice(p);
  }
  function flushPending() {
    for (var k in pes) {
      var cur = pes[k], st = streams[k];
      if (cur && st && cur.len > 0) flushPes(k, st, cur);
      pes[k] = null;
    }
    for (var q in streams) {
      var s2 = streams[q];
      if (!s2.pending) continue;
      var p2 = s2.pending;
      var d = s2.lastDur || 0.04;
      ev.push({ t: "samples", kind: s2.kind, ts: 1,
                samples: [{ dts: p2.dts, dur: d, key: !!p2.key, data: p2.data }] });
      s2.pending = null;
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
    /* Seek: pending bytes and PES are dropped (tracks stay: the new TS stream
     * sends PAT/PMT again, we will read them again). */
    reset: function () {
      buf = new Uint8Array(0);
      ev = [];
      for (var k in streams) {
        streams[k].pending = null;
        streams[k].lastDts = -1;
      }
      for (var q in pes) pes[q] = null;
    }
  };
}

/* ---------- ADTS alone (raw AAC stream, no TS) ---------- */
export function adtsDemux() {
  var buf = new Uint8Array(0), ev = [], st = null, n = 0;
  var RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350, 0, 0, 0];
  function drain() {
    var p = 0;
    while (p + 7 <= buf.length) {
      var b = buf;
      if (!(b[p] === 0xff && (b[p + 1] & 0xf0) === 0xf0)) { p++; continue; }
      var hdr = (b[p + 1] & 1) ? 7 : 9;
      var flen = ((b[p + 3] & 3) << 11) | (b[p + 4] << 3) | ((b[p + 5] >> 5) & 7);
      if (flen < hdr) { p++; continue; }
      if (p + flen > b.length) break;
      var srIdx = (b[p + 2] >> 2) & 0x0f;
      var chCfg = ((b[p + 2] & 1) << 2) | ((b[p + 3] >> 6) & 3);
      var obj = ((b[p + 2] >> 6) & 3) + 1;
      if (!st) {
        st = { codec: "mp4a.40." + obj, rate: RATES[srIdx] || 44100, ch: chCfg || 2 };
        ev.push({ t: "init", kind: "a", codec: st.codec, channels: st.ch, rate: st.rate,
                  extradata: new Uint8Array([(obj << 3) | (srIdx >> 1), ((srIdx & 1) << 7) | (chCfg << 3)]) });
      }
      ev.push({ t: "samples", kind: "a", ts: 1,
                samples: [{ dts: n * 1024 / (st.rate || 44100), dur: 1024 / (st.rate || 44100),
                            key: true, data: b.subarray(p + hdr, p + flen) }] });
      n++;
      p += flen;
    }
    if (p > 0) buf = buf.slice(p);
  }
  return {
    push: function (u8) {
      var out = new Uint8Array(buf.length + u8.length);
      out.set(buf, 0); out.set(u8, buf.length);
      buf = out;
      ev = [];
      drain();
      return ev;
    },
    flush: function () { return []; },
    reset: function () { buf = new Uint8Array(0); ev = []; n = 0; }
  };
}
