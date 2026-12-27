// mse-emss/src/index.js — public API of the mse-emss library.
//
//   import { attach, install, isTypeSupported, available } from "./mse-emss.js";
//
// What it is (doc/mse-emss.md): a generic MSE → EMSS port. The application keeps
// its MSE code (MediaSource / SourceBuffer / isTypeSupported / events); the
// library demuxes, buffers, creates the EMSS tracks, coordinates seeks, bounds
// memory. No option is required.
//
// Events (log option): neutral names — `source-new`, `source-open`, `sb-add`,
// `container`, `init`, `segment`, `origin`, `track-add`, `trackopen`, `seek`,
// `refill`, `append-full|stale|needs_key_frame|failed`, `coord-nudge`,
// `coord-align`, `coord-skip`, `coord-anchor`, `quota`, `push-error`, `anomaly`…

import { attach, install, uninstall, available, globalOptions } from "./binding.js";
import { MseEmssSource, sources } from "./source.js";
import { MseEmssSourceBuffer } from "./source-buffer.js";
import { isTypeSupported as typeSupported } from "./capabilities.js";
import { DEFAULTS } from "./options.js";

export const version = "1.0.1";

export function isTypeSupported(mime, opt) {
  return typeSupported(mime, opt || globalOptions() || {});
}

export { attach, install, uninstall, available, sources, MseEmssSource, MseEmssSourceBuffer, DEFAULTS };
