// mse-emss/src/demux/mediademux.js — container routing (probe / createDemux).
//
// probe(u8) -> 'mp4' | 'webm' | 'ts' | 'adts' | 'flv' | 'ogg' | null
// createDemux(c) -> { push(u8) -> events, flush() -> events } | null  (mp4 : chemin historique)
//
// ES modules: the imports below are stripped by the bundler (build/build_mse_emss.mjs)
// and by the Node benches that flatten these files.

import { webmDemux } from "./demux-webm.js";
import { tsDemux, adtsDemux } from "./demux-ts.js";

export function probe(u8) {
  if (!u8 || u8.length < 4) return null;
  if (u8[0] === 0x1a && u8[1] === 0x45 && u8[2] === 0xdf && u8[3] === 0xa3) return "webm";
  if (u8[0] === 0x47 && (u8.length < 189 || u8[188] === 0x47)) return "ts";
  if (u8.length >= 8) {
    var t = String.fromCharCode(u8[4], u8[5], u8[6], u8[7]);
    if (t === "ftyp" || t === "styp" || t === "moov" || t === "moof" ||
        t === "sidx" || t === "free" || t === "skip" || t === "emsg" || t === "prft") return "mp4";
  }
  if (u8[0] === 0xff && (u8[1] & 0xf6) === 0xf0) return "adts";
  if (u8[0] === 0x46 && u8[1] === 0x4c && u8[2] === 0x56) return "flv";
  if (u8[0] === 0x4f && u8[1] === 0x67 && u8[2] === 0x67 && u8[3] === 0x53) return "ogg";
  return null;
}

export function createDemux(container) {
  if (container === "webm") return webmDemux();
  if (container === "ts") return tsDemux();
  if (container === "adts") return adtsDemux();
  return null;                     // mp4: handled by parseInit/parseSegment (historical path)
}
