# Live Translate

Traduce in tempo reale l'audio delle riunioni con Gemini 4 Live Translate (`gemini-4-live-translate`, Gemini Live API). Due canali, ognuno con la propria sessione Live e la propria lingua di arrivo (la lingua di partenza è rilevata automaticamente):

- **Riunione**: le voci degli altri partecipanti (audio di una scheda, finestra o schermo condiviso, oppure un ingresso audio come BlackHole).
- **Tu**: il microfono.

Mostra il testo tradotto con l'originale sotto, riproduce opzionalmente l'audio tradotto, può mostrare sottotitoli flottanti (Document Picture-in-Picture), esporta o copia la trascrizione in Markdown e stima il costo. Nessuna dipendenza a runtime, nessuna build.

## Requisiti

- Node.js >= 20.12
- Chrome desktop (testato su macOS)
- Chiave Gemini API: https://aistudio.google.com/apikey

## Avvio

```sh
cp .env.example .env     # inserisci GEMINI_API_KEY
npm start
```

Apri http://localhost:5173. `npm install` serve solo per i test e per la modalità demo (installa `ws`).

Variabili opzionali in `.env`: `PORT`, `HOST` (con `0.0.0.0` imposta anche `APP_PASSWORD`, che attiva Basic Auth), `GEMINI_MODEL`, `TOKEN_TTL_MIN`. Vedi `.env.example`.

## Uso

1. Scegli la lingua di arrivo di ciascuna card (Riunione, Tu); l'interruttore in alto a destra della card esclude il canale.
2. Scegli la sorgente: per Riunione "Scheda o schermo condiviso" oppure un ingresso audio; per Tu il microfono.
3. Premi **Avvia**. Per Riunione compare il selettore di Chrome: vedi sotto.
4. "Ascolta la traduzione" riproduce l'audio tradotto del canale.
5. **Sottotitoli** apre una finestra flottante con le ultime tre frasi, sopra le altre app.
6. Copia, scarica `.md` o svuota la trascrizione dalla barra in alto a destra del pannello. La trascrizione resta nel browser (localStorage) fra una sessione e l'altra.
7. In Impostazioni: contesto e glossario (nomi, termini da non tradurre), voce dell'audio tradotto (o replica della voce di chi parla), ripetizione di chi parla già nella lingua di arrivo, testo originale, dimensione del testo. Le modifiche riavviano le connessioni senza interrompere l'audio.

## Catturare la riunione

| App | Cosa fare |
|---|---|
| Google Meet, Teams web, Zoom web (in Chrome) | Scegli la scheda della riunione e attiva "Condividi anche l'audio della scheda". |
| App desktop (Zoom, Teams, Slack) | Condividi "Intero schermo" e attiva l'audio di sistema (offerto dalle versioni recenti di Chrome su macOS 14.2+). |
| Audio di sistema non offerto | Installa BlackHole 2ch, crea un dispositivo a uscite multiple in Configurazione Audio MIDI, e seleziona BlackHole come sorgente di "Riunione". |

- Usa le cuffie: altrimenti il canale "Tu" capta anche l'audio della riunione.
- Condividendo l'intero schermo si cattura tutto l'audio di sistema, compreso l'audio tradotto riprodotto dall'app se "Ascolta la traduzione" è attivo.
- Microfono e condivisione richiedono un contesto sicuro: usa `http://localhost`, non un IP di rete (a meno di HTTPS).

## Costi

Tariffa paid tier, audio a 25 token/s: input $3,50 / 1M token (circa $0,0053/min), output $21 / 1M token (circa $0,0315/min, solo se viene generato audio tradotto). Due canali attivi raddoppiano il costo dell'input. Il tier gratuito esiste, con limiti di frequenza. La cifra in alto è una stima calcolata dal browser sull'audio inviato e ricevuto.

## Privacy

- L'audio dei canali attivi viene inviato a Google (Gemini Live API).
- `GEMINI_API_KEY` resta sul server; il browser riceve solo token effimeri monouso.
- La trascrizione è salvata solo in localStorage del browser.
- Il server ascolta su 127.0.0.1 per default e rifiuta host diversi da loopback in quel caso.

## Modalità demo

```sh
npm install
npm run mock
```

Usa un finto Gemini (`mock/gemini-mock.js`) con frasi scriptate: nessuna chiave, nessuna chiamata a Google. `MOCK_GOAWAY_MS=5000 npm run mock` simula il preavviso di chiusura della connessione per provare la rotazione.

## Test

```sh
npm test            # node:test: trascrizione, sessione Live via WebSocket contro il mock, server
npm run test:e2e    # Chrome headless in modalità demo (test/e2e.mjs); CHROME_PATH per un browser specifico
```

## Problemi comuni

| Sintomo | Causa e rimedio |
|---|---|
| "Nessun audio condiviso" | Nel selettore di Chrome manca l'opzione audio. Riprova e attiva l'audio della scheda (o di sistema). Altrimenti usa BlackHole. |
| "Permesso negato o condivisione annullata" | Hai annullato il selettore o negato il microfono. Consenti il microfono per localhost nelle impostazioni del sito. |
| Banner "Apri l'app da http://localhost" | Contesto non sicuro (IP di rete o HTTP remoto). Usa `http://localhost:5173`. |
| "Manca GEMINI_API_KEY" | Chiave assente in `.env`; riavvia `npm start`. |
| "configurazione rifiutata (1007)" | Gemini ha rifiutato la configurazione (modello o parametri). Controlla `GEMINI_MODEL` e le Impostazioni. |
| "accesso negato o quota esaurita (1008)" | Chiave non valida o quota esaurita. Dopo 3 tentativi il canale si ferma con errore. |
| "Riconnessione" ripetuta | Rete instabile o limite di frequenza: l'app riprova con attesa crescente e conserva fino a circa 15 s di audio. |
| Sottotitoli non disponibili | Richiedono Chrome desktop (Document Picture-in-Picture). |

## Limiti

- Solo Chrome desktop: servono `getDisplayMedia` con audio e Document Picture-in-Picture.
- Una connessione Live dura circa 10 minuti: l'app ne apre una nuova prima della scadenza e passa a quella nuova alla prima pausa del parlato.
- Limiti di token al minuto per tier: gratuito 20k, tier 1 100k, tier 2 1M, tier 3 5M.
- Tieni aperta la scheda dell'app durante la riunione: in background il browser rallenta i timer.
- Dettagli del protocollo: `docs/gemini-live-protocol.md`.
