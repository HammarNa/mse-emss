// mse-emss/src/demux/mp4demux.js — minimal fMP4 (DASH) demuxer for EMSS.
//
// What it reads: a single-track DASH file (YouTube itag 401 av01 / 140 mp4a):
//   ftyp · moov (mdhd.timescale, stsd -> av1C | esds->ASC) · sidx (segment index:
//   size + duration in ticks) · then moof(mfhd/traf(tfhd,tfdt,trun)) + mdat.
//
// No dependency. It only reads what EMSS needs: samples
// {dts, dur, key, data}. data = a sub-view of the received buffer (no copy).

/* ---------- binary helpers ---------- */
export function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
export function u16(b, o) { return (b[o] << 8) | b[o + 1]; }
function fourcc(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }

/* Boxes of a range [start, end): {type, off, size, hdr}. */
export function boxes(b, start, end) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    let size = u32(b, off), hdr = 8;
    const type = fourcc(b, off + 4);
    if (size === 1) { size = u32(b, off + 12) * 4294967296 + u32(b, off + 8); hdr = 16; }
    else if (size === 0) size = end - off;
    if (size < 8) break;
    out.push({ type, off, size, hdr });
    off += size;
  }
  return out;
}
function child(b, box) { return boxes(b, box.off + box.hdr, box.off + box.size); }
function find(b, list, type) { for (const x of list) if (x.type === type) return x; return null; }
function path(b, list, types) {
  let cur = list;
  for (let i = 0; i < types.length; i++) {
    const x = find(b, cur, types[i]);
    if (!x) return null;
    if (i === types.length - 1) return x;
    cur = child(b, x);
  }
  return null;
}
function payload(b, box) { return b.subarray(box.off + box.hdr, box.off + box.size); }

/* ---------- HEVC: the codec string (hev1.P.C.L60) ---------- */
export function hevcCodecString(space, tier, idc, compat, level) {
  var rev = 0, v = compat >>> 0;
  for (var i = 0; i < 32; i++) { rev = rev * 2 + (v & 1); v = Math.floor(v / 2); }
  var sp = ["", "A", "B", "C"][space & 3] || "";
  return "hev1." + sp + (idc & 0x1f) + "." + rev.toString(16).toUpperCase() +
         "." + (tier ? "H" : "L") + level;
}
/* hvcC (config record) -> codec string. hvcC[1] = space(2)|tier(1)|profile_idc(5),
 * compat = hvcC[2..5], level_idc = hvcC[12]. */
export function hevcCodecFromHvcC(h, prefix) {
  if (!h || h.length < 13) return prefix || "hev1";
  var b1 = h[1];
  var s = hevcCodecString((b1 >> 6) & 3, (b1 >> 5) & 1, b1 & 0x1f,
                          ((h[2] << 24) | (h[3] << 16) | (h[4] << 8) | h[5]) >>> 0, h[12]);
  return prefix && prefix !== "hev1" ? prefix + s.slice(4) : s;
}

/* ---------- esds -> AudioSpecificConfig ---------- */
function ascFromEsds(b, box) {
  const p = payload(b, box);
  let i = 4;                                   // version/flags
  const readLen = () => {                       // "expandable" length (7 bits/byte)
    let len = 0;
    for (let k = 0; k < 4; k++) { const x = p[i++]; len = (len << 7) | (x & 0x7f); if (!(x & 0x80)) break; }
    return len;
  };
  while (i + 2 <= p.length) {
    const tag = p[i++], len = readLen();
    if (tag === 0x03) {                          // ES_Descriptor
      i += 2;
      const flags = p[i++];
      if (flags & 0x80) i += 2;
      if (flags & 0x40) { const n = p[i++]; i += n; }
      if (flags & 0x20) i += 2;
      continue;
    }
    if (tag === 0x04) { i += 13; continue; }     // DecoderConfigDescriptor
    if (tag === 0x05) return p.slice(i, i + len); // DecoderSpecificInfo = ASC
    i += len;
  }
  return new Uint8Array(0);
}

/* ---------- moov -> track info (codec, extradata, size, rate, duration) ---------- */
function moovInfo(b, moov) {
  /* --- moov --- */
  const trak = path(b, child(b, moov), ['trak']);
  const mdia = trak ? find(b, child(b, trak), 'mdia') : null;
  if (!mdia) return { error: 'moov without mdia' };
  let trackId = 0;
  if (trak) {
    const tkhd = find(b, child(b, trak), 'tkhd');
    if (tkhd) { const p = tkhd.off + tkhd.hdr; trackId = b[p] === 1 ? u32(b, p + 20) : u32(b, p + 12); }
  }
  const mdiaKids = child(b, mdia);
  const mdhd = find(b, mdiaKids, 'mdhd');
  let timescale = 0, mdhdDur = 0;
  if (mdhd) {
    const p = mdhd.off + mdhd.hdr, v = b[p];
    if (v === 1) { timescale = u32(b, p + 20); mdhdDur = u32(b, p + 24) * 4294967296 + u32(b, p + 28); }
    else { timescale = u32(b, p + 12); mdhdDur = u32(b, p + 16); }
  }
  const stbl = path(b, mdiaKids, ['minf', 'stbl']);
  const stsd = stbl ? find(b, child(b, stbl), 'stsd') : null;
  if (!stsd) return { error: 'stsd missing' };
  const seOff = stsd.off + stsd.hdr + 8;                 // fullbox(4) + entry_count(4)
  const seSize = u32(b, seOff), seType = fourcc(b, seOff + 4);
  const seEnd = seOff + seSize;
  const info = { codec: seType, timescale, duration: mdhdDur / (timescale || 1), trackId,
                 extradata: new Uint8Array(0), width: 0, height: 0, channels: 0, rate: 0 };

  if (seType === 'av01' || seType === 'avc1' || seType === 'avc3' ||
      seType === 'hev1' || seType === 'hvc1' || seType === 'vp09') {
    info.width = u16(b, seOff + 8 + 24);
    info.height = u16(b, seOff + 8 + 26);
    for (const c of boxes(b, seOff + 8 + 78, seEnd)) {
      if (c.type === 'av1C' || c.type === 'avcC' || c.type === 'hvcC' ||
          c.type === 'hevC' || c.type === 'vpcC')
        info.extradata = payload(b, c).slice();   // copy: the caller may drop the bytes
    }
    if (seType === 'hev1' || seType === 'hvc1')
      info.codecString = hevcCodecFromHvcC(info.extradata, 'hev1');   // hvc1 -> hev1 (EMSS)
    if (seType === 'vp09' && info.extradata.length >= 7) {
      const x = info.extradata, bd = x[6] >> 4;
      info.codecString = 'vp09.' + ('0' + x[4]).slice(-2) + '.' +
        (x[5] < 10 ? '0' : '') + x[5] + '.' + (bd < 10 ? '0' : '') + bd;
    }
  } else if (seType === 'mp4a' || seType === 'ac-3' || seType === 'ec-3' ||
             seType === 'Opus' || seType === 'fLaC' || seType === 'alac') {
    info.channels = u16(b, seOff + 8 + 16);
    info.rate = u32(b, seOff + 8 + 24) >>> 16;
    for (const c of boxes(b, seOff + 8 + 28, seEnd)) {
      if (c.type === 'esds') info.extradata = ascFromEsds(b, c);
      else if (c.type === 'dac3' || c.type === 'dec3' || c.type === 'dOps' ||
               c.type === 'dfLa' || c.type === 'alac') info.extradata = payload(b, c);
    }
  }
  return info;
}

/* ---------- an MSE init: ftyp + moov, NO sidx (sites' MSE streams) ----------
 * `b`: bytes from 0. Returns { more } while the moov is not complete yet,
 * otherwise the track info (same shape as parseHead, without `sidx`/`headSize`).
 * An MSE stream has no index: the player pushes the segments itself.
 */
export function parseInit(b) {
  const top = boxes(b, 0, b.length);
  const moov = find(b, top, 'moov');
  if (!moov) return { more: Math.min(b.length * 2 + 4096, 1 << 21) };
  if (moov.off + moov.size > b.length) return { more: moov.off + moov.size };
  return moovInfo(b, moov);
}

/* ---------- header of a DASH file (moov + sidx) ----------
 * `b`: bytes from 0. Returns { more } while the header is incomplete
 * (more = total bytes to load), otherwise:
 *   { codec, extradata, timescale, duration, width, height, channels, rate,
 *     sidx:{ timescale, ept, firstOffset, end, refs:[{size,dur,sap,sapType}] },
 *     headSize }
 */
export function parseHead(b) {
  const top = boxes(b, 0, b.length);
  const moov = find(b, top, 'moov');
  if (!moov) return { more: Math.min(b.length * 2 + 4096, 1 << 21) };
  if (moov.off + moov.size > b.length) return { more: moov.off + moov.size + 65536 };

  const info = moovInfo(b, moov);
  if (info.error) return info;

  let sidx = find(b, top, 'sidx');
  if (!sidx) {
    const at = moov.off + moov.size;
    if (b.length < at + 16) return { more: at + 65536 };
    const s = boxes(b, at, Math.min(b.length, at + 16))[0];
    if (!s) return { more: at + 65536 };
    if (s.off + s.size > b.length) return { more: s.off + s.size };
    sidx = s;
  }
  if (sidx.off + sidx.size > b.length) return { more: sidx.off + sidx.size };

  /* --- sidx --- */
  let p = sidx.off + sidx.hdr;
  const ver = b[p]; p += 4;
  p += 4;                                                 // reference_ID
  const sTimescale = u32(b, p); p += 4;
  let ept, firstOffset;
  if (ver === 0) { ept = u32(b, p); firstOffset = u32(b, p + 4); p += 8; }
  else {
    ept = u32(b, p) * 4294967296 + u32(b, p + 4);
    firstOffset = u32(b, p + 8) * 4294967296 + u32(b, p + 12);
    p += 16;
  }
  p += 2;                                                 // reserved
  const n = u16(b, p); p += 2;
  const refs = [];
  for (let i = 0; i < n && p + 12 <= sidx.off + sidx.size; i++) {
    const a = u32(b, p), dur = u32(b, p + 4), c = u32(b, p + 8); p += 12;
    refs.push({ size: a & 0x7fffffff, dur, sap: (c >>> 31) === 1, sapType: (c >>> 28) & 7 });
  }

  info.sidx = { timescale: sTimescale, ept, firstOffset, end: sidx.off + sidx.size, refs };
  info.headSize = sidx.off + sidx.size;
  return info;
}

/* Absolute position of segment n in the file, size, start time (s). */
export function segmentPos(head, n) {
  const s = head.sidx;
  let off = s.end + s.firstOffset, ticks = 0;
  for (let i = 0; i < n; i++) { off += s.refs[i].size; ticks += s.refs[i].dur; }
  return { offset: off, size: s.refs[n].size, t: (s.ept + ticks) / s.timescale };
}
/* Index of the segment containing instant t (s). */
export function segmentForTime(head, t) {
  const s = head.sidx, want = t * s.timescale - s.ept;
  let ticks = 0;
  for (let i = 0; i < s.refs.length; i++) {
    if (ticks + s.refs[i].dur > want) return i;
    ticks += s.refs[i].dur;
  }
  return s.refs.length ? s.refs.length - 1 : -1;
}

/* Start time (s) of segment i = its keyframe (<= t when i = segmentForTime(head, t)). */
export function segmentStartTime(head, i) {
  const s = head.sidx;
  let ticks = 0;
  for (let k = 0; k < i && k < s.refs.length; k++) ticks += s.refs[k].dur;
  return (s.ept + ticks) / s.timescale;
}


/* ---------- a segment (moof + mdat) -> samples ----------
 * Two steps: `parseMoofSamples` reads the moof ONLY (sizes, times, keys and the
 * offset of every sample from the start of the moof = the start of the segment);
 * `parseSegment` adds the data views. The SourceBuffer uses the table for an
 * mdat that is still arriving: one parse per moof, samples cut where they lie
 * (TV 27/12: 2160p60 HDR, a 17 MB mdat appended in ~20 pieces — rebuilding and
 * re-parsing the whole segment on every piece cost 2.6 cores of WebView).
 *
 * `b` starts at the segment start (byte 0 = moof). Returns
 *   { baseTicks, samples:[{dts, dur, key, off, size}] }  (ticks in the timescale).
 * key: video = sample_flags without sample_is_non_sync (bit 16); audio = no
 * per-sample flags -> all key frames (EMSS doc: "usually all audio packets
 * are keyframes").
 */
export function parseMoofSamples(b) {
  const top = boxes(b, 0, b.length);
  const moof = find(b, top, 'moof');
  if (!moof) return { error: 'moof missing' };
  const traf = path(b, child(b, moof), ['traf']);
  if (!traf) return { error: 'traf missing' };
  const kids = child(b, traf);
  const tfhd = find(b, kids, 'tfhd'), tfdt = find(b, kids, 'tfdt'), trun = find(b, kids, 'trun');
  if (!tfhd || !trun) return { error: 'tfhd/trun missing' };

  const th = tfhd.off + tfhd.hdr;
  const tfFlags = (b[th + 1] << 16) | (b[th + 2] << 8) | b[th + 3];
  let p = th + 4 + 4;                                     // version/flags + track_ID
  let baseOffset = 0, defDur = 0, defSize = 0, defFlags = 0;
  if (tfFlags & 0x01) { baseOffset = u32(b, p) * 4294967296 + u32(b, p + 4); p += 8; }
  if (tfFlags & 0x02) p += 4;                             // sample_description_index
  if (tfFlags & 0x08) { defDur = u32(b, p); p += 4; }
  if (tfFlags & 0x10) { defSize = u32(b, p); p += 4; }
  if (tfFlags & 0x20) { defFlags = u32(b, p); p += 4; }

  let baseTicks = 0;
  if (tfdt) {
    const q = tfdt.off + tfdt.hdr;
    if (b[q] === 1) baseTicks = u32(b, q + 4) * 4294967296 + u32(b, q + 8);
    else baseTicks = u32(b, q + 4);
  }

  const r = trun.off + trun.hdr;
  const rFlags = (b[r + 1] << 16) | (b[r + 2] << 8) | b[r + 3];
  let q = r + 4;
  const count = u32(b, q); q += 4;
  let dataOffset = 0;
  if (rFlags & 0x01) { dataOffset = u32(b, q); q += 4; }
  let firstFlags = 0;
  if (rFlags & 0x04) { firstFlags = u32(b, q); q += 4; }

  // default-base-is-moof (0x020000): data_offset relative to the moof; else absolute
  const dataBase = (tfFlags & 0x020000) || !baseOffset ? moof.off + dataOffset : baseOffset + dataOffset;
  const hasFlags = (rFlags & 0x400) !== 0;

  const samples = [];
  let pos = dataBase, ticks = baseTicks;
  for (let i = 0; i < count; i++) {
    let dur = defDur, size = defSize;
    let flags = (i === 0 && (rFlags & 0x04)) ? firstFlags : defFlags;
    if (rFlags & 0x100) { dur = u32(b, q); q += 4; }
    if (rFlags & 0x200) { size = u32(b, q); q += 4; }
    if (rFlags & 0x400) { flags = u32(b, q); q += 4; }
    if (rFlags & 0x800) { q += 4; }                       // composition offset (ignored)
    const key = hasFlags ? (flags & 0x00010000) === 0 : true;
    samples.push({ dts: ticks, dur, key, off: pos, size });
    pos += size; ticks += dur;
  }
  return { baseTicks, samples };
}

/* The data views of a table (`parseMoofSamples`) on the bytes `b`. `trunc`: the
 * sample runs past the bytes given (mdat still arriving: the SourceBuffer feeds
 * the complete prefix on every append, see _partialMdat). */
export function parseSegment(b) {
  const t = parseMoofSamples(b);
  if (t.error) return { error: t.error };
  const sm = t.samples, n = sm.length, samples = new Array(n);
  for (let i = 0; i < n; i++) {
    const s = sm[i], end = s.off + s.size;
    samples[i] = { dts: s.dts, dur: s.dur, key: s.key,
                   data: b.subarray(s.off, end), trunc: end > b.length };
  }
  return { baseTicks: t.baseTicks, samples };
}

/* ---------- H.264: avcC + AVCC samples -> Annex-B ----------
 * EMSS wants H.264 in Annex-B (Kodi MediaBackendEmss.cpp: SetupBitstreamConverter
 * converts extradata and packets; the 4K spike displayed with SPS/PPS + Annex-B AU).
 * avcC = AVCDecoderConfigurationRecord (ISO/IEC 14496-15). */
export function avcCToAnnexB(avcC) {
  const b = avcC;
  if (!b || b.length < 8) return { extra: new Uint8Array(0), nalLen: 4 };
  const nalLen = (b[4] & 3) + 1;
  let p = 5;
  const nSps = b[p++] & 0x1f;
  const parts = [];
  const readNal = () => { const len = u16(b, p); p += 2; const nal = b.subarray(p, p + len); p += len; parts.push(nal); };
  for (let i = 0; i < nSps; i++) readNal();
  const nPps = b[p++];
  for (let i = 0; i < nPps; i++) readNal();
  let total = 0;
  for (const x of parts) total += 4 + x.length;
  const extra = new Uint8Array(total);
  let o = 0;
  for (const x of parts) {
    extra[o] = 0; extra[o + 1] = 0; extra[o + 2] = 0; extra[o + 3] = 1; o += 4;
    extra.set(x, o); o += x.length;
  }
  return { extra, nalLen };
}

/* One AVCC sample (NALs preceded by their length on nalLen bytes) -> Annex-B.
 * `prepend` (Annex-B SPS/PPS extradata) is put in front when the sample carries
 * none: FFmpeg BSF rule "h264_mp4toannexb" that Kodi uses
 * (SetBitstreamConverter) — "prepend SPS/PPS to the keyframe, if not present". */
export function avccToAnnexB(data, nalLen, prepend) {
  const n = nalLen || 4;
  const parts = [];
  let p = 0, total = 0, hasPs = false;
  while (p + n <= data.length) {
    let len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + data[p + i];
    p += n;
    if (len <= 0 || p + len > data.length) break;
    const nal = data.subarray(p, p + len);
    const ty = nal[0] & 0x1f;
    if (ty === 7 || ty === 8) hasPs = true;
    parts.push(nal);
    p += len;
    total += 4 + len;
  }
  if (!parts.length) return data;
  const pre = (prepend && prepend.length && !hasPs) ? prepend : null;
  const out = new Uint8Array((pre ? pre.length : 0) + total);
  let o = 0;
  if (pre) { out.set(pre, 0); o = pre.length; }
  for (const x of parts) {
    out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 1; o += 4;
    out.set(x, o); o += x.length;
  }
  return out;
}

