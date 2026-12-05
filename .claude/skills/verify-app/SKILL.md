---
name: verify-app
description: Use after any code change and before committing, to verify the live-translation app with automated tests, the Playwright e2e run and a manual pass in Chrome against the mock.
---

# Verify the app

1. `yarn install` if `node_modules/ws` is missing (needed by mock and tests).
2. `yarn test`. All suites must pass (transcript, live-session over WebSocket against the mock, server). Do not edit or loosen tests or the mock to get green unless the protocol itself changed (see `gemini-protocol-update`).
3. `yarn test:e2e` (Playwright, mock mode, `test/e2e.mjs`). Must pass.
4. Manual pass in Chrome desktop (Playwright does not cover real capture UI):
   - Run `MOCK_GOAWAY_MS=5000 yarn mock`, open http://localhost:5173. The demo banner is shown, the model name appears in the header.
   - Press Start and pick any tab with audio sharing (or an input device). Both cards ("Meeting", "You") reach the listening state.
   - Segments render in both channels: translation on top, original below, language pair in the header; live segments settle when final. Level meters move.
   - After about 5 s the mock sends `goAway`: the session rotates, status does not stay on error, no text is lost or duplicated across the switch, and the elapsed timer and cost keep running.
   - Change a target language while live: the channel restarts without an error and new segments use the new language.
   - The captions button opens the floating window with the last lines and updates live; closing it resets the button.
   - Copy and the `.md` download produce the transcript; Clear clears it; reloading the page restores it from localStorage.
   - Stop stops both channels and the status returns to ready.
   - Browser console shows no CSP violations or uncaught errors.
5. Changes to real-API behavior (setup, tokens, endpoints, close codes): also run `yarn start` with a real `GEMINI_API_KEY` and confirm one session end to end. State clearly in the report if this was not done.
6. Report what was run and what was not.
