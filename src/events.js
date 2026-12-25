// mse-emss/src/events.js — minimal EventTarget (addEventListener/removeEventListener
// + on* handlers), the shape MSE consumers expect.

export class Ev {
  constructor() { this._h = {}; }
  addEventListener(t, fn) { (this._h[t] = this._h[t] || []).push(fn); }
  removeEventListener(t, fn) {
    const a = this._h[t];
    if (!a) return;
    const i = a.indexOf(fn);
    if (i >= 0) a.splice(i, 1);
  }
  _fire(t, e) {
    const a = this._h[t];
    if (a) for (let i = 0; i < a.length; i++) {
      try { a[i].call(this, e || {}); } catch (err) { this._onHandlerError(t, err, false); }
    }
    const on = this["on" + t];
    if (typeof on === "function") {
      try { on.call(this, e || {}); } catch (err2) { this._onHandlerError(t, err2, true); }
    }
  }
  /* A handler of the application that throws breaks ITS state machine (it will not
   * call appendBuffer again): we make it visible instead of swallowing it. */
  _onHandlerError(t, err, isOn) {
    if (typeof this._emit === "function") {
      const m = String((err && err.message) || err).slice(0, 160);
      this._emit({ ev: "handler-error", t: t, m: m, on: isOn ? 1 : undefined });
    }
  }
}
