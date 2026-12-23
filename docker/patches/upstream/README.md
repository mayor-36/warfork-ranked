# Upstream `warfork-qfusion` port: `snd_openal` demoavi audio via `ALC_SOFT_loopback`

* **Upstream PR:** https://github.com/TeamForbiddenLLC/warfork-qfusion/pull/617 (`mayor-36:feat/snd-openal-demoavi-loopback` → `TeamForbiddenLLC/warfork-qfusion:master`)

`warfork-qfusion-development-snd-openal-loopback.patch` is the PR-ready port of
`../warfork-snd-openal-loopback.patch` (the hub build patch, pinned to
`82128e31f1593d3929efcbb93b7f3f806b1b3f85`) onto `TeamForbiddenLLC/warfork-qfusion`
`master` (`cc1a4129943b2a2ededbbe21f14d43d8b33ba9fc`; also applies cleanly to the
older `development` branch at `8711b746417deb637e0d635d08f0580e2ada6ba3`, which
has identical `source/snd_*` files).

The two patches carry identical loopback logic; they differ only in upstream
context (`TracyC` zones and `cl_flip` / `s_flip` on `development`).
**Keep them in sync: any fix to one must be applied to the other.**

This file is not used by the Docker build. It is kept here so the upstream PR
(Phase 5B Milestone 4) has a durable, versioned source.

## Apply

```sh
git clone --branch master https://github.com/TeamForbiddenLLC/warfork-qfusion.git
cd warfork-qfusion
git checkout -b feat/snd-openal-demoavi-loopback
git apply /path/to/warfork-qfusion-development-snd-openal-loopback.patch
```

## PR summary (draft)

**What & why:** `cl_demo.c` and `SF_Update( ..., avidump )` already wire up
`demoavi` audio, but `S_BeginAviDemo` / `S_StopAviDemo` in
`source/snd_openal/snd_al.c` are empty stubs, so `cl_demoavi_audio 1` does
nothing. With OpenAL Soft bundled, `ALC_SOFT_loopback` lets `snd_openal`
render frame-locked 16-bit stereo PCM to `avi/avi.wav` offline, alongside the
`demoavi` frames.

**Usage:** `s_openAL_loopback 1; s_restart` (or `+set s_openAL_loopback 1`),
then `cl_demoavi_audio 1; demoavi <demo>`. Loopback mode makes no audible
sound, so the cvar is latched but deliberately **not archived**.

**Design:**
- The `ALC_SOFT_loopback` entry points are resolved at runtime via
  `alcGetProcAddress`. `#ifndef ALC_SOFT_loopback` fallback typedefs keep
  older and non-Soft headers compiling. If the extension is missing, the game
  falls back to the normal device with a console message.
- The loopback device is opened at `S_Init` (latched cvar), so the live-device
  path is untouched when the cvar is 0. Buffers and sources are never
  hot-swapped.
- Frame duration is computed **on the main thread** in `SF_Update` and passed
  through the internal `sndCmdSetListener_t` (no `SOUND_API_VERSION` change).
  It uses the same fixed step as `CL_Frame` **without `timescale`**: the WAV
  follows output (video) time, so slow motion stays in sync and sounds keep
  their natural pitch. In audio-only capture (`cl_demoavi_video 0`) it uses
  wall-clock deltas, because `CL_Frame` does too.
- While capturing, the mixer is stepped on the demo-frame cadence instead of
  the 10 ms wall-clock tick. A fractional sample accumulator keeps any
  rate / fps combination drift-free.
- Focus loss does not mute a loopback device: the output is never audible, so
  muting would only leave silent holes in the capture.
- `SF_StopAviDemo` drains the command pipe, so the WAV header is finalized
  before `CL_StopDemoAviDump` returns. `S_Shutdown` also finalizes, so a
  `quit` mid-capture never leaves a headerless WAV. Captures that would pass
  the 4 GiB RIFF limit are finalized cleanly at that point.

**Files:** `snd_openal/{qal.c,qal.h,snd_al.c,snd_local.h,snd_main.c}`,
`snd_common/{snd_cmdque.c,snd_cmdque.h}`.
