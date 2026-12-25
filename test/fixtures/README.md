# Demuxer fixtures

Short ffmpeg clips (320x180, ~2 s) used by `test/demux_test.mjs`: one file per
container/codec pair the demuxers support.

| file | container | video | audio |
|---|---|---|---|
| `aac.aac` | ADTS | — | mp4a.40.2 |
| `ac3.mkv` | WebM/MKV | avc1.64000c | ac-3 |
| `eac3.mkv` | WebM/MKV | avc1.64000c | ec-3 |
| `h264_aac.mkv` | WebM/MKV | avc1.64000c | mp4a.40.2 |
| `hevc_aac.mkv` | WebM/MKV | hev1.1.6.L60 | mp4a.40.2 |
| `hevc_10bit.mkv` | WebM/MKV | hev1.2.4.L60 | mp4a.40.2 |
| `vp9_opus.webm` | WebM | vp09.00.20.08 | opus |
| `vp9_10bit.webm` | WebM | vp09.02.20.10 | opus |
| `av1_opus.webm` | WebM | av01.0.00M.08 | opus |
| `av1_10bit.webm` | WebM | av01.0.00M.10 | opus |
| `h264_aac.ts` | MPEG-TS | avc1.64000c | mp4a.40.2 |
| `hevc_aac.ts` | MPEG-TS | hev1.1.6.L60 | mp4a.40.2 |
| `h264_ac3.ts` | MPEG-TS | avc1.64000c | ac-3 |
| `h264_eac3.ts` | MPEG-TS | avc1.64000c | ec-3 |
| `h264_aac.mp4` | fMP4 | avc1 | — |
| `hevc_aac.mp4` | fMP4 | hev1.1.6.L60 (`hvc1`, `array_completeness` = 1) | — |
| `hevc_ac0.mp4` | fMP4 | hev1.1.6.L60 (`array_completeness` = 0) | — |
| `vp9_opus.mp4` | fMP4 | vp09.00.11.08 | — |
| `vp9_opus_c.webm` | WebM | vp09.00.20.08 | opus — 400 ms clusters (backward-jump bench) |

Generated with ffmpeg (libx264, libx265, libvpx-vp9, libsvtav1, aac, ac3/eac3,
libopus); `vp9_opus_c.webm` is the same clip re-muxed with `-cluster_time_limit 400`.
