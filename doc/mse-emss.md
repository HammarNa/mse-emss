# mse-emss — API reference

Version 1.0.0 · MIT · © 2026 HammarNa

`mse-emss` implements the **Media Source Extensions** API on top of `tizentvwasm`
(Samsung's **EMSS**, the hardware media player of a Tizen TV). The page keeps its MSE code;
the bytes are decoded by the TV's hardware player instead of the web runtime, which is what
lifts the 1080p ceiling to `3840x2160@60` HDR.

Tested on a Samsung S95B (2022, Tizen 6.5). Requires a TV where `tizentvwasm` is visible in
the page — see `MseEmss.available()`.

---

## 1. Entry points

```html
<script src="https://cdn.jsdelivr.net/gh/HammarNa/mse-emss@v1/dist/mse-emss.js"></script>
```

The bundle exposes the global `MseEmss` (and `module.exports` for bundlers).

### `MseEmss.install(opts?) → class`

Transparent mode, for a page you do not want to touch. Load it **before** the player
scripts. It:

- replaces `window.MediaSource` with an MSE-compatible class bound to EMSS;
- replaces `isTypeSupported` on that class with the library's own check (§5);
- hooks `URL.createObjectURL` / `revokeObjectURL` so the URL a player puts on `<video>` is
  the EMSS platform URL;
- hooks the `src` setter of `HTMLMediaElement.prototype` to bind each source to the element
  that receives its URL.

After that, ordinary MSE code works (`new MediaSource()`, `addSourceBuffer()`,
`appendBuffer()`…). `opts` becomes the global options (§6).

### `MseEmss.attach(video, opts?) → MseEmssSource`

Explicit mode: creates a source, binds it to that `<video>` (sets `video.src` itself) and
returns it. Throws `TypeError` without a `<video>`, `Error` when EMSS is not available.

### `MseEmss.uninstall()`

Restores `MediaSource`, `URL.createObjectURL` and `URL.revokeObjectURL` to what they were
before `install()`. The `src` setter hook stays in place; it is a no-op when no source is
bound.

### `MseEmss.available(opt?) → boolean`

`true` when `tizentvwasm.ElementaryMediaStreamSource` is visible in the page.

### Other members

| Member | What it is |
|---|---|
| `MseEmss.version` | `"1.0.0"` |
| `MseEmss.sources` | the live `MseEmssSource` instances |
| `MseEmss.MseEmssSource`, `MseEmss.MseEmssSourceBuffer` | the classes below |
| `MseEmss.DEFAULTS` | the default options (§6) |
| `MseEmss.isTypeSupported(mime, opt?)` | §5 |

---

## 2. `MseEmssSource` (replaces `MediaSource`)

| Member | Notes |
|---|---|
| `readyState` | `"closed"` → `"open"` (first `sourceopen`) → `"ended"` |
| `url` | the platform URL created for this source |
| `duration` | getter/setter; propagated to the player |
| `sourceBuffers`, `activeSourceBuffers` | the `MseEmssSourceBuffer` list |
| `addSourceBuffer(mime) → MseEmssSourceBuffer` | throws `NotSupportedError` when `isTypeSupported(mime)` is false |
| `removeSourceBuffer(sb)` | drops the buffer from the source |
| `endOfStream()` | ends every track, then fires `sourceended` |
| `destroy()` | timers, URL, buffers, EMSS handle — also called when the page revokes the object URL |
| `stats()` | compact state: `{id, state, opened, dead, duration, ct, readyState, tracks, anomalies}` |
| `diagnostics()` | per-buffer detail: ranges, cursor, fed frames, error counters |

**Events** (`addEventListener` and `on<name>`): `sourceopen`, `sourceended`, `sourceclose`.

---

## 3. `MseEmssSourceBuffer`

| Member | Notes |
|---|---|
| `timestampOffset` | get/set — shifts appended timestamps |
| `mode` | `"segments"` |
| `appendWindowStart`, `appendWindowEnd` | get/set — data outside the window is dropped |
| `updating` | `true` while an append is being processed |
| `buffered` | `TimeRanges` of what the library actually holds |
| `appendBuffer(data)` | `ArrayBuffer` or view |
| `abort()` | cancels the pending append |
| `remove(start, end)` | drops buffered data in `[start, end)` |
| `changeType(mime)` | switches the MIME (same rules as `isTypeSupported`) |

**Events**: `update`, `updateend`.

**What `appendBuffer` throws**

- `TypeError` when the argument is not an `ArrayBuffer`/view — synchronous, nothing started;
- `DOMException("QuotaExceededError")` — **synchronous**, as MSE §5.5.4 requires: the buffer
  evicts what it can, then throws if the append still does not fit (`maxBufBytes`, §6);
- `NotSupportedError` from `changeType` on a MIME it cannot read.

Data outside the append window, or with a codec the demuxer/EMSS cannot read, is dropped or
reported through the `log` sink (`append-window`, `append-type-error`, `append-error`…)
instead of being thrown into the player's state machine.

---

## 4. Containers and codecs

The container is **sniffed from the bytes** pushed into a `SourceBuffer`; the MIME passed to
`addSourceBuffer` still has to be one `isTypeSupported` accepts (`video/mp4`, `audio/mp4`,
`video/webm`, `audio/webm`).

| MIME | Video codecs | Audio codecs |
|---|---|---|
| `video/mp4`, `audio/mp4` | `av01.*`, `vp09.*`, `avc1.*`, `avc3.*`, `hev1.*`, `hvc1.*` | `mp4a.40.2`, `mp4a.40.5`, `mp4a.40.29`, `ac-3`, `ec-3`, `opus` |
| `video/webm`, `audio/webm` | `vp09.*` / `vp9`, `av01.*`, `avc1.*`, `avc3.*` | `opus` |

Containers handled: **fMP4** (init/moof/mdat), **WebM**, **MPEG-TS** (188-byte packets,
H.264/HEVC Annex-B, ADTS → ASC), **ADTS** audio, plus AC-3 and E-AC-3. Detected but not
handled: FLV, Ogg — the sniffing probe recognises them so they are refused rather than
mis-parsed.

One `SourceBuffer` carries one codec: a muxed codec string (`"avc1…,mp4a…"`) is refused, as
the MSE spec expects.

---

## 5. `isTypeSupported(mime, opt?)`

The answer is **ours**, not the web runtime's: `true` only when the built-in demuxers can
read the container *and* the TV player accepts the parameters. A device profile drives the
limits (`opt.device`, default in §6).

Negotiation parameters are honoured the way the TV probes them:

| Parameter | Accepted |
|---|---|
| `width`, `height`, `framerate`, `bitrate` | `<=` device limits |
| `channels` | `<= 6` for `ac-3` / `ec-3`, `<= 2` otherwise |
| `eotf` | `bt709`, `bt2020`, `bt2020-10`, `bt2020-12`, `pq`, `hlg`, `smpte2084` |
| `cryptoblockformat` | **refused** (no CENC in v1) |
| `decode-to-texture` | only `false` |
| `experimental` | only `allowed` |
| `tunnelmode` | only `false` |
| unknown parameter | accepted (do not break another player) |

> Why this matters: the TV player probes `isTypeSupported` with **valid/invalid pairs**
> (width `640|99999`, framerate `30|9999`, …), and Samsung's `ValidateVideoConfig` only
> parses syntax. A check that says yes to everything makes the negative half of every probe
> succeed; the player then refuses every format above 32 fps and caps at 1080p.

Options: `opt.device` (§6) and `opt.denyCodecs` (dev: prefixes to refuse, e.g. `["av01"]`).

---

## 6. Options

Every option is optional — the defaults are the constants measured on the S95B. The options
object is **live**: it is read at call time.

| Option | Default | Meaning |
|---|---|---|
| `log` | `null` | `(ev) => void` — structured trace sink |
| `platform` | `null` | the `tizentvwasm` object (resolved lazily from `globalThis`) |
| `demux` | `null` | custom demuxer `{probe, createDemux, parseInit, parseSegment}` |
| `host` | `null` | `{createObjectURL, revokeObjectURL}` (default `URL.*`) |
| `keepBehind` | `15` | seconds of already-played data kept per buffer |
| `maxBufBytes` | `150 * 1048576` | capacity per `SourceBuffer`; `0` disables the quota |
| `keepAhead` | `0` | dev: trim ahead of `currentTime` (`0` = never) |
| `maxFeedAhead` | `2.5` | EMSS sink: at most ~2.5 s ahead of the clock |
| `drainMaxMs` | `8000` | end of stream: the drain gives up after this long without the clock moving, or with the clock moving and nothing getting in (it is no longer a total duration — see `eos-gap`) |
| `fps` | `30` | frame rate used when a frame carries no duration |
| `tickMs` | `50` | pump period (also driven by `playbackpositionchanged`) |
| `seekWaitMs` | `2000` | coordinator: give up on a **backward** seek after this |
| `seekWaitFwdMs` | `10000` | coordinator: give up on a **forward** seek (page still loading) |
| `seekNudgeMs` | `2000` | coordinator: wait for the page before nudging the target |
| `minRun` | `1.0` | a resume point must be covered by 1 s on every track |
| `alignDownMax` | `10` | a key frame `<=` target is accepted down to 10 s (one GOP) |
| `maxGapSkip` | `30` | beyond this the held data is too far: wait for the page |
| `nudgeUpMax` | `5` | small forward snap accepted without waiting |
| `stallSkipMs` | `2500` | clock stuck -> jump to the next served point after the hole |
| `stallAnchorMs` | `2500` | clock stuck but everything covered -> re-anchor on a key frame |
| `device` | `{width:3840, height:2160, framerate:60, bitrate:100000000, channels:{ac3:6, other:2}}` | profile used by `isTypeSupported` |
| `denyCodecs` | `null` | dev: array of codec prefixes to refuse |

### `log` events

One object per event; `ev` is the name. Main ones:

- lifecycle: `source-new`, `source-open`, `source-ended`, `source-close`, `source-destroy`,
  `url-created`, `sb-add`, `emss-open`;
- pipeline: `container`, `init`, `segment`, `segment-first`, `track-add`, `trackopen`,
  `trackclosed`, `refill`, `append`, `append-window`, `append-type-error`, `append-error`,
  `evict`, `quota`, `mode`, `timestamp-offset`, `remove`, `reset`, `reinit`, `resync`;
- clock: `seek-wait`, `full-stuck`, `resume`, `coord-nudge`, `coord-align`,
  `coord-align-fallback`, `coord-anchor`, `coord-skip`;
- negotiation: `capability-probe`, `validate-video`, `validate-audio`, `validate-video-error`,
  `source-no-emss`;
- anything unexpected: `anomaly` (with a `kind`), `handler-error` (a listener of yours threw).

```js
const media = MseEmss.attach(document.getElementById("player"), {
  log: (e) => console.debug("[mse-emss]", e.ev, e)
});
```

---

## 7. Limits

- **No DRM / CENC**: `cryptoblockformat` is refused, encryption is not implemented in v1.
- **One TV tested**: Samsung S95B (2022, Tizen 6.5). Other models are welcome — an issue with
  the model and a *stats for nerds* screenshot is the most useful report (see
  `.github/ISSUE_TEMPLATE`).
- **Panel ceiling**: 3840x2160 (the `device` default).
- **One codec per `SourceBuffer`**, and one source per page instance (EMSS is mono-instance;
  a newer source replaces the previous one).
