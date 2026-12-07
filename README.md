# Live Translate

Live translation of meeting audio in the browser, for people who sit in meetings in a language they do not fully follow.

Built for Google's new [`gemini-4-live-translate`](https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-4-live-gemini-4-live-translate/) model on the Gemini Live API.

![Live Translate](docs/screenshot.png)

## What it does

Two channels, each with its own Gemini Live session and its own target language (the source language is detected automatically):

- **Meeting**: the other participants. Audio of a shared tab, window or screen, or an audio input such as BlackHole.
- **You**: your microphone.

Features:

- Live translation with the original text below it.
- Optional playback of the translated audio.
- Floating captions (Document Picture-in-Picture) that stay on top of other apps.
- Glossary and context for names and terms.
- Markdown export (`transcript-<date>.md`) and copy to clipboard.
- A live cost estimate.
- The transcript is kept in the browser between sessions.
- Long meetings: Gemini connections last about 10 minutes, so the app opens a new one before that and switches at the next pause in speech.

## Requirements

- Desktop Chrome
- Node.js >= 20.12
- Yarn, via Corepack
- A Gemini API key (https://aistudio.google.com/apikey). A paid tier is recommended for meetings: on the free tier Google may use the content to improve its products.

## Quick start

```sh
corepack enable
yarn install
cp .env.example .env   # set GEMINI_API_KEY
yarn start             # open http://localhost:5173 in Chrome
```

Open it on `http://localhost` (or over HTTPS). Chrome only allows audio capture in a secure context, so a LAN IP address will not work.

To run it in its own window, use Chrome's menu > Cast, save, and share > Install page as app.

## Capturing meeting audio

| Meeting | What to do |
|---|---|
| Browser meetings (Meet, Teams web, Zoom web) | Share that tab and enable "Share tab audio". |
| Desktop apps (Zoom, Teams) | Share the entire screen with system audio (Chrome on macOS 14.2+), or route the app's audio through a virtual device such as BlackHole and pick it under "Audio input (e.g. BlackHole)". |

Use headphones, otherwise the You channel also picks up the meeting audio.

With "Play the translation" on, the translated speech must not be translated again, or it loops. While it plays, inputs that can hear it get silence: the microphone and input devices such as BlackHole, plus a shared screen unless Chrome keeps the page's own audio out of it (it does on Windows and macOS). A shared tab is never affected. Anything said over the translation in the meantime is not translated.

## Demo mode

```sh
yarn mock
```

Runs a simulated Gemini with scripted sentences. No key is needed and nothing is sent to Google.

## Cost

Google's paid-tier prices at the time of writing: $0.00525 per minute of audio sent and $0.0315 per minute of translated audio received. Check the current pricing before relying on these numbers.

- Input is billed for the whole time a channel is on.
- Output is billed only when someone speaks a language other than the target.

A one-hour meeting with both channels costs about $2-2.5 (Meeting only: about $1.5-2), and at most about $4.4 with non-stop speech. The app shows a running estimate.

## Privacy and security

- The API key stays on the local server. The browser only receives single-use ephemeral tokens.
- Audio streams directly from the browser to Google. Nothing is recorded; only the transcript text is kept, in the browser's localStorage.
- By default the server listens on 127.0.0.1. Binding to a non-loopback `HOST` requires `APP_PASSWORD` (Basic Auth) or `EDGE_SECRET` (see [Deploying](#deploying)), or the server refuses to start (demo mode excepted: it uses no key).

## Configuration

Set in `.env` (see `.env.example`).

| Variable | Default | Meaning |
|---|---|---|
| `GEMINI_API_KEY` | none | Gemini API key. Required except in demo mode. |
| `PORT` | `5173` | Port to listen on. |
| `HOST` | `127.0.0.1` | Address to bind. Anything other than loopback requires `APP_PASSWORD`. |
| `GEMINI_MODEL` | `gemini-4-live-translate` | Model name. |
| `APP_PASSWORD` | none | If set, the page asks for Basic Auth (any username). |
| `EDGE_SECRET` | none | Shared secret an edge proxy sends in `x-edge-secret`. If set, requests without it get 403. See [Deploying](#deploying). |
| `TOKEN_TTL_MIN` | `30` | Lifetime of each ephemeral token, in minutes. |
| `ENV_FILE` | `.env` | Env file to load instead of `.env`, such as a secret mounted as a file. Must exist when set. |

## Deploying

The `Dockerfile` builds a small image with no dependencies, for Cloud Run or any container host. Serve it over HTTPS: Chrome only captures audio in a secure context.

Anyone who can open the page can spend your API key, so protect it in one of two ways:

- `APP_PASSWORD`: Basic Auth in the app itself.
- `EDGE_SECRET`: for an edge that already enforces access, such as a Cloudflare Worker behind Cloudflare Access. The edge forwards every request with `x-edge-secret: <EDGE_SECRET>` and `x-original-host: <public host>`. Requests without the secret get 403, so the platform URL (such as `*.run.app`) cannot be used to bypass the edge.

On Cloud Run, with both values in Secret Manager (or both in one secret in `.env` format, mounted as a file and named by `ENV_FILE`):

```sh
gcloud run deploy live-translate --source . --region <region> --allow-unauthenticated \
  --set-secrets GEMINI_API_KEY=<key-secret>:latest,EDGE_SECRET=<edge-secret>:latest
```

`--allow-unauthenticated` lets the edge reach the service; access is enforced by the edge and by `EDGE_SECRET`.

## How it works

Capture (`getDisplayMedia` or `getUserMedia`) -> AudioWorklet producing 16 kHz PCM chunks -> `LiveSession` over a WebSocket to Gemini -> transcript -> DOM and localStorage. There are no runtime dependencies and no build step.

| File | Responsibility |
|---|---|
| `server.js` | Static server, `/api/config`, `/api/token` (mints ephemeral tokens), security headers, optional Basic Auth. |
| `mock/gemini-mock.js` | Fake Gemini Live endpoint for demo mode and tests. |
| `public/app.js` | UI controller: settings, channels, DOM rendering, captions, export, cost. |
| `public/audio.js`, `public/pcm-worklet.js` | Audio capture, resampling to 16 kHz PCM, translated audio playback. |
| `public/live-session.js` | One logical stream over WebSocket: setup, rotation, reconnect with backoff. |
| `public/transcript.js` | Turns transcription chunks into segments. No DOM. |
| `docs/gemini-live-protocol.md` | Protocol facts the code relies on. |
| `Dockerfile` | Container image for deployment. |

## Development

```sh
yarn test                      # unit and integration tests against the mock
yarn test:e2e                  # Chrome via playwright-core, demo mode; CHROME_PATH is optional
MOCK_GOAWAY_MS=5000 yarn mock  # the mock sends goAway, which exercises connection rotation
yarn screenshot                # regenerates docs/screenshot.png
```

`AGENTS.md` and `.claude/skills` describe the architecture and the maintenance workflow for coding agents.

## Limitations

- Desktop Chrome only: audio capture from a tab and Document Picture-in-Picture are Chrome features.
- The automated tests run against a mock of the Live API whose message shapes follow Google's documentation.
- Translation runs in the app's tab: closing or reloading it stops the session (the transcript is kept).
- Not affiliated with Google.

## License

MIT, see [LICENSE](LICENSE).
