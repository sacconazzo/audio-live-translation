---
name: gemini-protocol-update
description: Use when Gemini Live API errors appear (setup rejected, 1007/1008, token failures, changed message shapes), when the model name or version changes, when new Live Translate features ship, or when the API deprecates something this app uses. Re-verifies docs/gemini-live-protocol.md against the official pages and updates docs, mock, client, server and tests together.
---

# Update the Gemini protocol knowledge

1. Fetch each source listed in `docs/gemini-live-protocol.md`:
   - https://aistudio.google.com/docs/live-api/live-translate
   - https://aistudio.google.com/docs/live-api/ephemeral-tokens
   - https://aistudio.google.com/docs/models/gemini-4-live-translate
   - https://aistudio.google.com/docs/live-api/session-management
   - https://aistudio.google.com/api-reference/live
2. Diff what they say against the doc: endpoints and API version, token request body and defaults, setup fields, audio format, server message shapes, limits, close codes, rate limits, pricing, target languages, deprecations. Note every difference; if the pages disagree with each other, say so and do not guess.
3. Update in this order, in one change:
   1. `docs/gemini-live-protocol.md`
   2. `mock/gemini-mock.js`: `validateSetup` / `validateAudio` and message shapes must match the new protocol and keep rejecting what the real service rejects
   3. Client: `public/live-session.js` (wire handling, close codes, timings), `buildSetup` in `public/app.js`, `public/languages.js` if the language list changed, cost constants in `app.js` if pricing changed
   4. `server.js`: `API_VERSION`, `TOKEN_ENDPOINT`, `LIVE_ENDPOINT`, token body, CSP if hosts changed
   5. Tests in `test/`, and `README.md` costs/limits if they changed
4. Run `npm test` and `npm run test:e2e`. Both must pass.
5. If a real `GEMINI_API_KEY` is available, run `npm start` and check one live session in Chrome; the mock cannot prove real behavior.
6. Set "Last verified" in `docs/gemini-live-protocol.md` to today's date. Only bump it if all sources were actually re-read.

Do not mark something as verified that was only inferred. If session resumption or compression gets documented for the translate model, reassess the rotation design in `AGENTS.md` before changing it.
