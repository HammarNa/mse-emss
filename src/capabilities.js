// mse-emss/src/capabilities.js — MediaSource.isTypeSupported, driven by what
// EMSS + our demuxers can actually read, and by the device limits.
//
// Measured on the TV (22/12): ValidateVideoConfig/ValidateAudioConfig only check
// the SYNTAX ("ConfigSupported" for av01, vp09, avc1, hev1, vp8, video/webm…
// everything). So the list is OURS = what the pipeline can demux (fmp4/webm/ts/
// adts) and what EMSS can decode. The TV player probes EVERY capability with a
// valid/invalid pair: an isTypeSupported that says yes to everything makes the
// negative probe fail -> capHfr (every format > 32 fps refused) and a 1080 cap.

import { deviceOf, denyOf } from "./options.js";

const V_CODECS = /^(av01\.|vp09\.|avc1\.|avc3\.|hev1\.|hvc1\.)/i;
const A_CODECS = /^(mp4a\.40\.(2|5|29)|ac-3|ec-3|opus)$/i;

export function parseMime(mime) {
  const parts = String(mime || "").trim().split(";");
  const out = { type: (parts[0] || "").trim().toLowerCase(), codecs: "", params: {} };
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf("=");
    if (eq < 0) continue;
    const k = parts[i].slice(0, eq).trim().toLowerCase();
    const v = parts[i].slice(eq + 1).trim().replace(/^"|"$/g, "");
    if (k === "codecs") out.codecs = v; else out.params[k] = v;
  }
  return out;
}

/* Canonical form of a codec: drop the optional trailing fields some players add
 * (av01.0.12M.08.0.110.09.16.09.0, vp09.00.51.08.01.01.01.01.00…) and fill the
 * short YouTube forms (vp9, vp9.2). */
export function normCodec(c) {
  c = String(c || "").trim().replace(/^"|"$/g, "");
  let m;
  if ((m = /^av01\.(\d+)\.(\d+)([MH])\.(\d+)/i.exec(c)))
    return "av01." + m[1] + "." + ("0" + (+m[2])).slice(-2) + m[3].toUpperCase() + "." + m[4];
  if ((m = /^vp0?9\.(\d+)\.(\d+)\.(\d+)/i.exec(c)))
    return "vp09." + ("0" + (+m[1])).slice(-2) + "." + ("0" + (+m[2])).slice(-2) + "." + ("0" + (+m[3])).slice(-2);
  if (/^vp9$/i.test(c)) return "vp09.00.00.08";
  if (/^vp9\.2$/i.test(c)) return "vp09.02.00.10";
  if ((m = /^(avc1|avc3)\.([0-9a-f]{6})/i.exec(c)))
    return m[1].toLowerCase() + "." + m[2].toLowerCase();
  if (/^(hev1|hvc1)\./i.test(c)) return c;
  return c.toLowerCase();
}

/* Parameters of a probe. The TV player probes EACH capability with a pair
 * "valid value accepted / invalid value refused" (calibrated 22/12, journal 38):
 *   width 640|99999 · height 360|99999 · framerate 30|9999 · bitrate 300000|2000000000
 *   eotf bt709|catavision · channels 2|99 · cryptoblockformat subsample|invalidformat
 *   decode-to-texture false|nope · experimental allowed|invalid · tunnelmode true|false */
export function paramsOk(P, codec, dev) {
  if (!P) return true;
  for (const k in P) {
    if (!Object.prototype.hasOwnProperty.call(P, k)) continue;
    const v = P[k], n = parseFloat(v);
    if (k === "width") { if (!(n <= dev.width)) return false; }
    else if (k === "height") { if (!(n <= dev.height)) return false; }
    else if (k === "framerate") { if (!(n <= dev.framerate)) return false; }
    else if (k === "bitrate") { if (!(n <= dev.bitrate)) return false; }
    else if (k === "channels") { if (!(n <= (/^(ac-3|ec-3)$/i.test(codec) ? dev.channels.ac3 : dev.channels.other))) return false; }
    else if (k === "eotf") { if (!/^(bt709|bt2020|bt2020-10|bt2020-12|pq|hlg|smpte2084)$/i.test(String(v))) return false; }
    else if (k === "cryptoblockformat") return false;                              // no CENC
    else if (k === "decode-to-texture") { if (String(v).toLowerCase() !== "false") return false; }
    else if (k === "experimental") { if (String(v).toLowerCase() !== "allowed") return false; }
    else if (k === "tunnelmode") { if (String(v).toLowerCase() === "true") return false; }
    /* unknown parameter: accepted (do not break another player) */
  }
  return true;
}

/* `emit` is an optional (ev) => void sink (capability probe trace). */
export function isTypeSupported(mime, opt, emit) {
  const p = parseMime(mime);
  let r = false;
  if (!p.codecs) return false;
  if (p.codecs.indexOf(",") >= 0) return false;         // muxed: one SourceBuffer = one codec
  const c = normCodec(p.codecs);
  if (p.type === "video/mp4") r = V_CODECS.test(c);
  else if (p.type === "audio/mp4") r = A_CODECS.test(c);
  else if (p.type === "video/webm") r = /^(vp09\.|vp9$|av01\.|avc1\.|avc3\.)/i.test(c);
  else if (p.type === "audio/webm") r = /^opus$/i.test(c);
  const deny = denyOf(opt);
  if (r && deny) {
    for (let i = 0; i < deny.length; i++) {
      const d = String(deny[i] || "").toLowerCase();
      if (d && c.toLowerCase().indexOf(d) === 0) { r = false; break; }
    }
  }
  if (r && !paramsOk(p.params, c, deviceOf(opt))) r = false;
  if (typeof emit === "function") {
    try {
      if (/\.10|vp0?9\.2|hev1|hvc1/i.test(String(mime)))
        emit({ ev: "capability-probe", m: String(mime).slice(0, 96), r: r });
    } catch (e) {}
  }
  return r;
}
