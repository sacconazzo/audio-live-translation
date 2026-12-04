# Gemini Live translate protocol

Last verified: 2026-12-04.

Sources:
- https://aistudio.google.com/docs/live-api/live-translate
- https://aistudio.google.com/docs/live-api/ephemeral-tokens
- https://aistudio.google.com/docs/models/gemini-4-live-translate
- https://aistudio.google.com/docs/live-api/session-management
- https://aistudio.google.com/api-reference/live

Code that depends on this file: `server.js` (token, endpoint), `public/app.js` (`buildSetup`), `public/live-session.js` (wire handling), `mock/gemini-mock.js` (validators, shapes), `public/languages.js` (target languages).

## Endpoints

- API key: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=...`
- Ephemeral token: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained?access_token=<token.name>`
- Ephemeral tokens for translation exist only in `v1beta`. The app uses only the token endpoint.

## Ephemeral token

`POST https://generativelanguage.googleapis.com/v1beta/auth_tokens`, header `x-goog-api-key`.

Body:
- `uses`
- `expireTime` (default now + 30 min)
- `newSessionExpireTime` (default now + 1 min)
- `bidiGenerateContentSetup` (optional)
- `fieldMask` / `lock_additional_fields` (optional)

The token is in the response field `name`.

With constraints and no `lock_additional_fields`, the whole setup is locked and the client's `translationConfig` and `systemInstruction` are ignored. The app deliberately sends no constraints (`uses: 1`, the two expiry times only).

## Setup (first client message)

```json
{
  "setup": {
    "model": "models/gemini-4-live-translate",
    "systemInstruction": { "parts": [{ "text": "..." }] },
    "inputAudioTranscription": {},
    "outputAudioTranscription": {},
    "generationConfig": {
      "responseModalities": ["AUDIO"],
      "speechConfig": { "voiceConfig": { "prebuiltVoiceConfig": { "voiceName": "Kore" } } },
      "translationConfig": { "targetLanguageCode": "it", "echoTargetLanguage": false }
    }
  }
}
```

- `systemInstruction` is optional and only honored at setup.
- `speechConfig` is optional; without `voiceName` the model replicates the speaker's voice (instant voice replication).
- `targetLanguageCode`: BCP-47, default `en`. `echoTargetLanguage`: default `false`.
- No source-language field: the source is auto-detected.
- No tools, no text input.

Wait for `{"setupComplete":{}}` before sending audio.

## Client audio

```json
{ "realtimeInput": { "audio": { "data": "<base64>", "mimeType": "audio/pcm;rate=16000" } } }
```

- 16-bit little-endian mono PCM at 16 kHz, about 100 ms per chunk.
- When input stops: `{ "realtimeInput": { "audioStreamEnd": true } }`.
- `mediaChunks` is deprecated.

## Server messages

In browsers they arrive as binary frames containing JSON.

- `setupComplete`
- `serverContent`:
  - `inputTranscription`, `interimInputTranscription`, `outputTranscription`: `{ text, languageCode, startOffset?, endOffset? }`
  - `modelTurn.parts[].inlineData`: `{ data (base64 PCM 24 kHz), mimeType }`
  - `generationComplete`, `turnComplete`, `interrupted`, `waitingForInput`
- `goAway`: `{ timeLeft }`
- `sessionResumptionUpdate`: `{ newHandle, resumable }`
- `usageMetadata`
- `voiceActivity`

The app consumes the transcriptions, `modelTurn` audio, `interrupted`, `turnComplete` and `goAway`; the rest is ignored.

## Limits

- Connection: about 10 min. Audio session: 15 min without compression. Resumption handles are valid 2 h.
- Session resumption and context compression are documented for `gemini-4-live` but not verified for the translate model. The app avoids them: it rotates to a fresh session (`public/live-session.js`).
- Close codes treated as fatal: 1007 (invalid setup), 1008 (auth/quota).
- Rate limits (tokens per minute): free 20k, tier 1 100k, tier 2 1M, tier 3 5M.
- Token limits: input 16,384, output 32,768.
- Audio is billed at 25 tokens/s. Paid tier: input $3.50 / 1M tokens, output $21 / 1M tokens (output only when translated audio is generated).

## Target languages

The list is in `public/languages.js`, taken from the live-translate page.
