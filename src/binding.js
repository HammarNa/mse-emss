// mse-emss/src/binding.js — the two entry points of the library.
//
//   attach(video, opts?)   explicit: create the source, attach it to THIS element
//                          (video.src = URL.createObjectURL(emss)) and return an
//                          MSE MediaSource-compatible object.
//   install(opts?)         transparent: for a page that is NOT modified. Replaces
//                          window.MediaSource (and isTypeSupported), hooks
//                          URL.createObjectURL / revokeObjectURL and the src setter
//                          of HTMLMediaElement.prototype so that each source is
//                          bound to the element that receives its URL.
//   uninstall()            restore what was there before install().
//   available()            true when tizentvwasm (EMSS) is visible in the page.

import { MseEmssSource, SOURCES } from "./source.js";
import { isTypeSupported } from "./capabilities.js";
import { platformOf } from "./options.js";

let GLOBAL_OPT = null;
const STATE = {
  installed: false, hookedSrc: false,
  origMS: undefined, origCOU: null, origROU: null
};

export function globalOptions() { return GLOBAL_OPT; }

export function available(opt) {
  const T = platformOf(opt || GLOBAL_OPT || {});
  return !!(T && T.ElementaryMediaStreamSource);
}

function createObjectURLOf(opt) {
  const h = opt && opt.host;
  if (h && typeof h.createObjectURL === "function") return h.createObjectURL;
  return function (o) { return URL.createObjectURL(o); };
}

/* Resolves the `video` option or the element that receives this URL (install() mode). */
function bindByUrl(el, url) {
  for (let i = 0; i < SOURCES.length; i++) {
    const s = SOURCES[i];
    if (!s._destroyed && s._url && s._url === url) { s._video = el; break; }
  }
}

export function attach(video, opts) {
  if (!video || typeof video !== "object") throw new TypeError("mse-emss.attach: <video> required");
  const o = opts || {};
  if (!available(o)) throw new Error("mse-emss: tizentvwasm (EMSS) is not available in this page");
  const src = new MseEmssSource(video, o);
  if (src._emss) {
    src._url = createObjectURLOf(o)(src._emss);
    src._emit({ ev: "url-created", url: String(src._url).slice(0, 60) });
    try { video.src = src._url; } catch (e) {}
  }
  return src;
}

export function install(opts) {
  const o = opts || {};
  GLOBAL_OPT = o;
  const g = globalThis;
  const U = g.URL;
  const win = g.window || g;
  if (!STATE.installed) {
    STATE.origMS = win.MediaSource;
    STATE.origCOU = U.createObjectURL;
    STATE.origROU = U.revokeObjectURL;
  }
  class InstalledSource extends MseEmssSource {
    constructor() { super(null, o); }
  }
  InstalledSource.isTypeSupported = function (mime) {
    return isTypeSupported(mime, GLOBAL_OPT || {});
  };
  try { win.MediaSource = InstalledSource; } catch (e) {}
  try { g.MediaSource = InstalledSource; } catch (e) {}
  /* URL.createObjectURL(ms) -> the platform URL of the EMSS (the blob: the
   * application puts on its <video>). */
  U.createObjectURL = function (obj) {
    if (obj && obj.__mseEmss && obj._emss) {
      obj._url = STATE.origCOU.call(U, obj._emss);
      obj._emit({ ev: "url-created", url: String(obj._url).slice(0, 60) });
      return obj._url;
    }
    return STATE.origCOU.apply(U, arguments);
  };
  U.revokeObjectURL = function (u) {
    try {
      for (let i = 0; i < SOURCES.length; i++) {
        const s = SOURCES[i];
        if (!s._destroyed && s._url === u) s._destroy();
      }
    } catch (e) {}
    return STATE.origROU ? STATE.origROU.apply(U, arguments) : undefined;
  };
  /* The element that receives our URL is the one this source drives: hook the
   * src setter of HTMLMediaElement.prototype (repli: document.querySelector). */
  const P = win.HTMLMediaElement && win.HTMLMediaElement.prototype;
  if (P && !STATE.hookedSrc) {
    const d = Object.getOwnPropertyDescriptor(P, "src");
    if (d && typeof d.set === "function") {
      Object.defineProperty(P, "src", {
        configurable: true, enumerable: !!d.enumerable,
        get: d.get,
        set: function (v) {
          try { bindByUrl(this, v); } catch (e) {}
          return d.set.call(this, v);
        }
      });
      STATE.hookedSrc = true;
    }
  }
  STATE.installed = true;
  return InstalledSource;
}

export function uninstall() {
  if (!STATE.installed) return;
  const g = globalThis;
  const U = g.URL;
  const win = g.window || g;
  try { win.MediaSource = STATE.origMS; } catch (e) {}
  try { g.MediaSource = STATE.origMS; } catch (e) {}
  try { U.createObjectURL = STATE.origCOU; } catch (e) {}
  try { U.revokeObjectURL = STATE.origROU; } catch (e) {}
  STATE.installed = false;
}
