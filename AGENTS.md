# AGENTS.md

Web app (Chrome desktop, served by `yarn start` at http://localhost:5173) that live-translates meeting audio with Gemini 4 Live Translate (`gemini-4-live-translate`, Gemini Live API). Two channels, each its own Live session: `others` ("Meeting": shared tab/window/screen audio or an input device such as BlackHole) and `me` ("You": microphone), each with its own target language. First-run target defaults come from the browser language: the Meeting target is the browser language; the You channel targets English and is off by default when the browser is English. Shows translation with original below, optional translated-audio playback, Document PiP captions, Markdown export, transcript in localStorage, cost estimate.

## Architecture

| File | Responsibility |
|---|---|
| `server.js` | Static server for `public/`, `/api/config`, `/api/token` (POST, same-origin, 30/min) that mints single-use ephemeral tokens from `GEMINI_API_KEY`. Host check, optional Basic Auth (`APP_PASSWORD`), optional edge-proxy secret (`EDGE_SECRET`), CSP and security headers. `MOCK_GEMINI=1` returns a mock WebSocket URL and attaches the mock. |
| `mock/gemini-mock.js` | Fake Gemini Live endpoint (`/mock-live`, uses `ws`, a devDependency). Validates setup and audio like the real service, answers with scripted transcripts. `MOCK_GOAWAY_MS` sends `goAway`. |
| `public/app.js` | UI controller: settings, channels, `buildSetup`, token fetch, DOM rendering, PiP, export, cost. |
| `public/audio.js` | `AudioSource` (getDisplayMedia / getUserMedia, AudioContext at 16 kHz, worklet), `PcmPlayer` (24 kHz playback), `listInputDevices`. |
| `public/pcm-worklet.js` | AudioWorklet: mono downmix, resample, 100 ms chunks of 16-bit LE PCM plus RMS. |
| `public/live-session.js` | `LiveSession`: one logical stream over raw WebSocket; setup, audio send, rotation, reconnect with backoff, fatal close codes. |
| `public/transcript.js` | `Transcript`: turns transcription chunks into segments. No DOM. |
| `public/languages.js` | Target language codes and English names. |
| `public/index.html`, `style.css` | Markup and styles. |
| `public/manifest.webmanifest`, `icon-*.png` | PWA manifest (installable in Chrome; no service worker needed) and icons. |
| `docs/gemini-live-protocol.md` | Verified protocol facts. |
| `Dockerfile`, `.dockerignore` | Container image: `package.json`, `server.js`, `public/` only, no install step. |

Data flow: capture (`AudioSource`) -> `pcm-worklet` chunks -> `LiveSession.pushAudio` -> WebSocket -> Gemini -> `LiveSession` events (`transcript`, `audio`, `turn`, `closed`) -> `Transcript.add/end` -> `onChange` -> DOM (`renderSegment`, `renderPip`) and localStorage. `audio` events go to `PcmPlayer` if "listen" is on; while it plays, inputs that would translate that speech again get silence (`replaysPlayback`), or it would loop through the speakers or the system mix.

## Invariants and decisions

- No runtime dependencies, no build step, no framework. `ws` is a devDependency used by the mock and tests only. Do not add a bundler or runtime package.
- The API key never reaches the browser. The server mints tokens with `uses: 1` and deliberately sends no constraints: with constraints and no `lock_additional_fields` the whole setup is locked and the client's `translationConfig`/`systemInstruction` would be ignored.
- Rotation instead of session resumption: connections last ~10 min and audio sessions ~15 min. Resumption and context compression are not verified for the translate model, and translation needs no long context. `LiveSession` opens a new connection before expiry (every 9 min, or on `goAway`/setup change), switches audio at the next pause, and drains the old one so its last sentence still arrives. Unexpected closes reconnect with backoff and buffer up to ~15 s of audio.
- Two sessions, not one: each channel has its own target language and its own audio source, and the model translates one stream into one language.
- Transcript logic stays DOM-free and tested (`test/`). Rendering lives in `app.js`.
- In `app.js`, `live` is derived from channel state in `syncLive()`; never set it directly. A start in progress is cancelled by bumping the channel `epoch` (`stopChannel`), checked after every await in `startChannel`.
- The transcript is saved to localStorage throttled (not debounced, it changes continuously) and on `pagehide`.
- All copy is English: UI, code, comments, docs.
- Binding beyond loopback needs `APP_PASSWORD` or `EDGE_SECRET`; the server refuses to start otherwise. With `EDGE_SECRET` every request must carry `x-edge-secret` (timing-safe compare), and only then is `x-original-host` trusted as the public host for the same-origin check. Both headers are stripped before handling.
- This is a public repo: deployment stays generic. No personal domains, project IDs, service URLs or secret names in code, docs or commits.
- CSP in `server.js` (`default-src 'self'`, `connect-src 'self' wss://generativelanguage.googleapis.com`, `img-src 'self' data:`) must allow anything new the page loads or connects to. Update it together with the feature.
- The mock must mirror the real protocol (same message shapes, binary JSON frames, rejecting invalid setup/audio with 1007). Never loosen it to make a change pass.
- Fatal close codes: 1007 (invalid setup), 1008 (auth/quota); fatal after 3 failures, or immediately for token errors flagged `fatal` by the server.

## Commands

- `yarn start`: real Gemini, needs `GEMINI_API_KEY` in `.env`
- `yarn dev`: same with `node --watch`
- `yarn mock`: demo mode with fake Gemini (needs `yarn install` for `ws`); `MOCK_GOAWAY_MS=5000 yarn mock` triggers rotation
- `yarn test`: `node --test test/*.test.js` (transcript, live-session over WebSocket against the mock, server; ~4 s)
- `yarn test:e2e`: `playwright-core` against mock mode (`test/e2e.mjs`). Uses `CHROME_PATH` if set, else installed Google Chrome, else Playwright's bundled Chromium. `SCREENSHOT=out.png` saves a frame of the running app: look at it after UI changes. Browser helpers shared with the screenshot script live in `test/browser.mjs`.
- `yarn icons`: regenerates the PNG icons in `public/` from `favicon.svg` (`scripts/icons.mjs`).
- `yarn screenshot`: regenerates `docs/screenshot.png` for the README (`scripts/screenshot.mjs`, staged: real source labels, no demo banner). Rerun it when the UI changes visibly.

## Verifying a change

Use the `verify-app` skill. In short: `yarn test`, `yarn test:e2e`, then a manual pass in Chrome with `yarn mock`. Anything touching real-API behavior needs a run with a real `GEMINI_API_KEY` too; the mock cannot prove it.

## API facts

`docs/gemini-live-protocol.md` is the source of truth for endpoints, message shapes, limits and close codes. Changing any of it means updating docs, `mock/gemini-mock.js`, the client (`live-session.js`, `buildSetup` in `app.js`), `server.js` and tests together. Use the `gemini-protocol-update` skill.

## Pitfalls

- `getDisplayMedia` audio and Document Picture-in-Picture are Chrome-only; feature-detect and degrade with a message.
- `getUserMedia`/`getDisplayMedia` need a secure context: `http://localhost`, not a LAN IP.
- Background tabs throttle timers and `requestAnimationFrame`. Do not rely on short timers or rAF for anything stream-critical; audio is driven by the AudioWorklet message flow, and rotation uses generous timeouts.
- Late text from a rotated or stopped connection must still reach the transcript (events carry `connId`).
- `getDisplayMedia` must be called from a user gesture; `startAll` starts the tab picker first.
