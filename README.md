# Bug Reporter Assistant — v3.1 (on-device only)
![Chrome Extension](https://img.shields.io/badge/Chrome-Extension-4285F4?logo=googlechrome&logoColor=white)
![Manifest V3](https://img.shields.io/badge/Manifest-V3-2563EB)
![Version](https://img.shields.io/badge/version-3.1.0-2563EB)
![On-device AI](https://img.shields.io/badge/AI-on--device%20%28Gemini%20Nano%29-15803D)
![No API Key](https://img.shields.io/badge/API%20key-not%20required-15803D)
![Tests](https://img.shields.io/badge/tests-32%20passing-15803D)
![Status](https://img.shields.io/badge/status-active-2563EB)
Record a screen bug, narrate what's wrong, and get back a clean,
grammatically correct bug report ready to paste into Slack — plus the
screen recording as a downloadable `.webm` file. Report polishing runs
**entirely on-device** in Chrome (Gemini Nano) — no cloud API, no API key,
no account, no quota, no rate limit, no "quota exceeded" banner.

## Why v3.0 dropped the cloud API entirely

The cloud Gemini integration worked, but it came with a real cost: every
time its free-tier quota was hit, the panel showed a red warning banner —
even in the cases where the fallback worked fine, that red banner still
reads as "something's wrong" at a glance, which is exactly the "bad
attention" you flagged. Since the on-device model was already producing
good, polished output on its own, keeping the cloud tier around was pure
downside: it added a failure mode (rate limits), a red banner that fires on
a schedule outside your control, and a whole settings field (the API key)
for no real benefit.

**v3.0 removes the cloud call completely.** Report generation now has
exactly two tiers:

1. **On-device AI (Chrome's built-in Gemini Nano)** — the only real tier.
   Runs locally, no network call, no limit. This is what actually produces
   the polished Title + Description text.
2. **Raw local draft** — only used if the on-device model genuinely isn't
   downloaded/enabled on this machine. In that case the panel shows a
   plain-language explanation (not a scary error) pointing at the one-time
   Chrome setup needed — see Settings.

A successful generation now shows **no banner at all**, matching what a
normal successful action should look like. The banner only ever appears if
generation genuinely fell back to the raw draft.

## Setup

1. Load the folder as an unpacked extension: `chrome://extensions` → enable
   **Developer mode** → **Load unpacked** → select this folder (the one
   that has `manifest.json` directly inside it).
2. Enable Chrome's on-device model (one-time, per machine):
   - Go to `chrome://flags/#optimization-guide-on-device-model` → set to
     **Enabled** → relaunch Chrome.
   - Go to `chrome://components` → find **"Optimization Guide On Device
     Model"** → click **Check for update** and let it download (a few
     hundred MB, one-time). This can take a few minutes.
   - Needs a reasonably recent Chrome desktop build with enough free disk
     space; availability isn't guaranteed on every machine (see
     Limitations below). The extension's Settings page has this same
     checklist for reference.
3. Click the extension icon → **Settings** → set your default Environment
   and Module name (optional, used as context for the AI) → **Save
   Settings**.
4. On any normal webpage, click the extension icon → **Open Bug Reporter**.
5. **Start Recording** → pick a screen/tab, allow the microphone → narrate
   the bug → **Stop Recording**.
6. **Generate Bug Report** → polished Title + Description appears in the
   second box (edit freely) → **Copy to Slack**, or **Download Video** for
   the `.webm` clip.

## What's still fixed from earlier rounds

- **Final cleanup pass (v3.1):** removed the "Slack report format" setting —
  it drove a template variant (compact/detailed) that no longer exists
  since the report format was simplified to Title/Description/Attachments;
  leaving a dropdown that silently did nothing wasn't acceptable for a
  final ship. `manifest.json` version bumped to match the actual codebase.
- **Transcript no longer loses text on pauses.** Chrome's SpeechRecognition
  frequently ends a session before an utterance is marked "final" (even for
  single words), silently dropping that text on restart. Fixed in
  `TranscriptionService` — pending text is committed the moment a session
  ends, before restarting. Covered by a dedicated regression test.
- **Report format simplified** to Title + Description + Attachments only —
  no Environment/Steps/Severity/Priority sections. Your Settings'
  Environment/Module fields are still used as context to help the AI write
  an accurate description, just not printed as their own sections.
- **Recorded video has audio** — the mic track is mixed into the screen
  recording, not just sent to transcription.
- **Minimal icon** — a white bug silhouette with the "recording" red dot
  doubling as an antenna tip, on the same brand blue used in the panel.

## Testing performed

I can't launch an actual Chrome browser in this environment, so testing
here covers everything that can be verified without one:

- `node --check` syntax validation on every JS file, `manifest.json`
  validated as well-formed JSON.
- **`test_background.js`** — 8 unit tests against the real `background.js`
  code (Node `vm` module): confirms `GENERATE_BUG_REPORT` is no longer a
  recognized message (proving the cloud-call removal was clean), plus
  PING, OPEN_SETTINGS, DOWNLOAD_VIDEO (success and missing-args cases), and
  unknown/malformed message handling.
- **`test_content.js`** — 24 integration tests against the real
  `content.js` code (jsdom, with `MediaRecorder`/`getDisplayMedia`/
  `getUserMedia`/`SpeechRecognition`/`LanguageModel`/`indexedDB` mocked):
  the full record → transcribe → generate → copy → download flow, the
  transcript-loss regression test, on-device-unavailable → raw draft with
  explanation, on-device-available → polished report **with no banner**,
  and an explicit check that `GENERATE_BUG_REPORT` (or any cloud call) is
  never sent to the background script at all — proving generation is fully
  local.

All 32 automated checks pass. What I could **not** test here: real
screen-share permission prompts, actual Web Speech API accuracy, and real
on-device model behavior — all need an actual Chrome browser with the model
downloaded, which isn't available in this sandbox. Worth a manual pass on
those after loading the extension.

## Known limitations to know about

- **On-device AI availability genuinely varies by machine** — Chrome
  version, OS, available disk space, and whether the model has finished
  downloading all matter. If a teammate's Chrome doesn't have it enabled,
  they'll see the raw-draft fallback with the setup instructions, not a
  broken extension — but they won't get polished text until they do that
  one-time setup. There is no cloud fallback anymore by design, per this
  round's request.
- The on-device model download is a few hundred MB and one-time per
  machine, not per extension install — if Chrome is reset/reinstalled it
  needs to happen again.
- Very long recordings produce large video files; the download path
  converts the blob to a data URL, which has practical size limits in the
  tens-of-MB range.
- Speech recognition (Web Speech API) is Chrome-desktop only.
- Downloaded video is `.webm`, not `.mp4` — Chrome's `MediaRecorder` can't
  natively encode MP4 without a WASM transcoder or backend step (not
  implemented — say the word if you want this added).
