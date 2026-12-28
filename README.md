# mse-emss

**4K HDR video in a Tizen WebView.** Media Source Extensions on top of the TV's
hardware decoder — your player code does not change.

🎄 **Christmas 2026 release — a gift to the community.** 🎁

[![CI](https://github.com/HammarNa/mse-emss/actions/workflows/ci.yml/badge.svg)](https://github.com/HammarNa/mse-emss/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/HammarNa/mse-emss)](https://github.com/HammarNa/mse-emss/releases)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![christmas release](https://img.shields.io/badge/%F0%9F%8E%84%20christmas%20release-2026-0a7d34)

---

A Samsung Tizen WebView plays video at **1080p**. Not by setting: `<video>` fed
through Media Source Extensions is decoded by the web runtime, and the web
runtime stops there. The TV's 4K HDR decoder exists, but the web cannot reach
it — it is only exposed through `tizentvwasm` (Samsung's **EMSS**, Elementary
Media Stream Source).

`mse-emss` bridges the two. It implements the **Media Source Extensions** API on
top of EMSS: the page keeps its own MSE code (`new MediaSource()`,
`addSourceBuffer()`, `appendBuffer()`…), and the library demuxes the bytes,
buffers the coded frames and feeds the TV's hardware player.

## Use it in two ways

**Transparent** — the page is not touched:

```html
<script src="https://cdn.jsdelivr.net/gh/HammarNa/mse-emss@v1/dist/mse-emss.js"></script>
<script>MseEmss.install();</script>
```

**Explicit** — your own player drives the MSE API:

```js
const media = MseEmss.attach(document.getElementById("player"));
```

Nothing else. No dependency, no configuration, no option required. Full API — options,
events, `isTypeSupported`: [doc/mse-emss.md](doc/mse-emss.md).

## What you get

- **4K HDR 60** — AV1 10-bit and VP9.2, decoded by the TV's hardware player.
- **Any MSE player** — dash.js, hls.js, shaka-player, the YouTube TV player… they already speak MSE.
- **fMP4, WebM, MPEG-TS**, ADTS audio, AC-3, E-AC-3.
- **Real seek** — a buffered target is served from the buffer; `remove()`,
  `buffered`, `timestampOffset`, `appendWindow` behave like the browser's.
- **Bounded memory** — capacity per `SourceBuffer` with a synchronous
  `QuotaExceededError` (MSE §5.5.4).

## Measured on a TV

The TV's own stats for nerds — a Samsung S95B (2022, Tizen 6.5), playhead on 2160p60 HDR,
recorded in [OTube](https://github.com/HammarNa/otube), the reference app below — same author:

![YouTube stats for nerds on a Samsung S95B: viewport 3840x2160, current/optimal 3840x2160@60, codecs av01.0.13M.10.0.110.09.16.09.0 (AV1 10-bit) + opus, colour smpte2084 (PQ) / bt2020](docs/media/stats-4k-hdr-zoom.jpg)

| Field | Value |
|---|---|
| Viewport / Frames | `3840x2160` |
| Current / Optimal Res | `3840x2160@60 / 3840x2160@60` |
| Codecs | `av01.0.13M.10.0.110.09.16.09.0 (701) / opus (251)` |
| Color | `smpte2084 (PQ) / bt2020` |
| Connection Speed | `47257 Kbps` |

## Proven in production: OTube

[**OTube**](https://github.com/HammarNa/otube) is **YouTube without ads — in 4K
HDR, on Samsung Tizen. One app, nothing else.** The YouTube app you already
know, same account, same history, free of ads, 4K HDR, with nothing to
configure.

| | |
|---|---|
| **1 app to install** | one `.wgt` — no TizenBrew, no Homebrew, no root, no extra module |
| **Nothing else to run** | no PC, no Raspberry Pi, no server, no cloud: the local proxy ships **inside** the app |
| **Nothing to configure** | 4K, HDR, quality, ads — automatic from the first launch |
| **Exactly YouTube** | the official YouTube TV interface, your account, your history, your subscriptions |
| **Real 4K HDR 60** | 2160p60 HDR — AV1 10-bit and VP9.2, decoded by the TV's own hardware player |
| **Ad-free** | ad blocks and ad networks stripped from the page before it draws |

Measured on a Samsung S95B (2022, Tizen 6.5): **3840×2160**, `2160p60 HDR`.

> OTube is the concrete example of what `mse-emss` makes possible: YouTube in
> 4K HDR without ads, one widget, nothing else to install.

## Release notes

Each version has its notes in **`docs/release-notes/vX.Y.Z.md`**: a short summary
of what changed, what was fixed and what was removed — not the commit bodies.
The GitHub release of the tag is published from that file.

So the commit messages are the material the notes are written from: they stay
detailed and in English — subject `type(scope): what changes`, body with the
context, the measurement (TV numbers, local dates as `TV 27/12`) and what was
verified. Nothing sensitive in a commit (token, key, path, device serial).

## Requirements

- A Samsung Tizen TV with `tizentvwasm` (EMSS).
- Tested on **Samsung S95B (2022, Tizen 6.5)**.

## License

MIT — see [LICENSE](LICENSE).
