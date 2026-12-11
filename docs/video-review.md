# Spec: Node `video.review` («Video prüfen») mit GPT-6.3 Astra

Stand 2026-12-11. Auftrag Gustavo: Punkt 1 (Lipsync-Prüfung pro Clip) + Punkt 2 (automatische Film-Abnahme mit Zeitstempeln, sichtbar in der Timeline-Abnahme).
Anlass: Breaking Slop wf-mxjfw6xt-e90174: 4 Gu-Fragen ohne Lipsync, ein leerer Stuhl, Claudia in 4 Outfits, Klangteppich zu leise.

## API-Fakten (geprüft 2026-12-11)
- Modell `gpt-6.3-astra`, nur dieses kann Video. Preis 8 USD / 1M Input, 0.40 cached, 40 USD / 1M Output. Ab 272k Input-Tokens gilt Long-Context-Preis für die ganze Anfrage -> vermeiden.
- Video über das Tool `video_read` in der Responses API (`POST /v1/responses`). Doku: https://developers.openai.com/api/docs/guides/tools-video-understanding
- Wir nutzen **client-seitige Ausführung** (kein Upload des Originals, kein Files API):
  - `tools: [{ type: 'video_read', execution: 'client' }]`
  - Input: User-Message mit `{ type: 'input_video_reference', execution: 'client', video_id: '<unsere id>' }` + `{ type: 'input_text', text }`.
  - Modell antwortet mit `video_metadata_call` -> wir antworten `video_metadata_call_output` (gleiche `call_id`) mit `duration_seconds, width, height, source_fps, has_audio`.
  - `video_read_call` mit `video_id, start_seconds, end_seconds (exklusiv), modalities ['frames','audio'], frames.fps, frames.size, frames.crop?, compression` -> wir antworten `video_read_call_output`: JPEG-Frames inline (data URL) mit `timestamp_seconds` streng steigend und < end; Audio als ein WAV/M4A-Clip ab start_seconds (>= 12.5 ms; bei stummer Quelle weglassen); `compression` unverändert zurückgeben.
  - Nicht erfüllbar -> kurzer Text-`output` mit gleicher call_id, `status: 'completed'`, keine lokalen Pfade.
  - Weiter mit `previous_response_id` (store true) und nur den neuen Outputs. Schleife bis eine finale Textantwort kommt; harte Obergrenze an Runden und Tokens.
  - Limits: Bild je 50 MiB, alle Data-URLs < 512 MiB pro Anfrage, Audio dekodiert 64 MiB je Anfrage (`audio_too_large`).
  - Exakte Feldnamen der Output-Items mit der Doku abgleichen; wenn unklar, in Tests über einen Fake-Client absichern und im Code kommentieren.
- Kosten: ca. 404 Tokens pro 768x432-Frame, ca. 20 Tokens pro Sekunde Audio. Abrechnung aus `usage` der Antworten (input_tokens, cached, output_tokens) -> USD, ins Kostenjournal (`lib/costs.js` recordCost, Anbieter `openai`).

## Zugang
- Neuer Dienst-Schlüssel «OpenAI API» unter Einstellungen -> Dienste (wie Juice/Vivix: maskiert, Admin, kein Neustart; zusätzlich Env `OPENAI_API_KEY`). Neues Modul `lib/openai-video.js` (Client mit injizierbarem fetch für Tests).
- Kein Schlüssel -> verständliche Fehlermeldung am Node (de/en/es wie die anderen Node-Meldungen). Kein Ausweichen auf andere Modelle.

## Node `video.review` (Gruppe Video/Analyse), Datei `lib/nodes/nodes-video-review.js`
Eingänge:
- `video` (video oder video[]): Film oder Liste von Clips.
- `audio` (audio, optional): Referenzton, falls der Film-Ton gemischt ist (für Lipsync die reine Stimme).
- `script` (text, optional): Sprechtext/Textblatt, wer was sagt (Zeilen «Name: Text» oder Klammer-Konvention).
- `characters` (image[], optional): Referenzbilder der Figuren (Outfit-Abgleich), werden als input_image mitgeschickt.
Params:
- `mode`: `film` (eine Datei, Abnahme mit Zeitstempeln) | `clips` (jedes Item einzeln, v.a. Lipsync).
- `checks` (Mehrfachauswahl, Standard alle): `lipsync` (Mund passt nicht zum Ton, Standbild statt Sprechclip, sprechende Figur ohne Mundbewegung), `continuity` (wechselnde Outfits/Frisur einer Figur, leere Stühle/fehlende Figur, Figur doppelt), `artifacts` (Bildfehler, Morphing, kaputte Hände/Gesichter, Wasserzeichen), `text` (Tippfehler/Unsinn in eingeblendetem Text/HUD), `audio` (Stille, zu leise/zu laut, Musik verdeckt Sprache).
- `fps` 1|2|4 (Standard: film 1, clips 4), `frame_size` (Standard 768x432 bzw. hochkant passend), `language` (Ausgabe-Sprache der Befunde, Standard Sprache der App).
- `instructions` (Text, optional): zusätzliche Prüfpunkte.
Lokale Gratis-Vorprüfungen mit ffmpeg (immer, vor dem Modell): `silencedetect` (Stille > 1.5 s), `ebur128`/loudnorm-Messung (integriert LUFS, Warnung unter -23 / über -9), bei `clips`: Standbild-Erkennung über `freezedetect` / Bilddifferenz. Diese Befunde gehen ins Ergebnis und dem Modell als Kontext mit.
Ausgänge:
- `report` (json): `{ model, mode, duration, usd, tokens, findings: [{ id, start, end, clip?: index, severity: 'error'|'warning'|'info', category: 'lipsync'|'continuity'|'artifact'|'text'|'audio', who?, message, suggested_feedback }], summary, passed }`.
- `summary` (text): kurze Zusammenfassung für Menschen.
- `failed_items` (json/list): Indizes der Clips mit Befund `error` (Modus clips) -> damit ein Folgelauf nur diese Items neu dreht (Laufmodus `items`).
Modell-Ausgabe: strukturiert über `text.format` JSON-Schema (strict) für die Findings, damit sicher parsebar. reasoning effort `low` als Standard (Param `effort` low|medium|high).
Schätzung (`estimate`): aus Dauer (ffprobe, wenn Asset bekannt, sonst konservativ) x fps x Tokens pro Frame + Audio + 3k Output-Puffer; in USD. Clips-Modus: Summe. Obergrenze: einzelne Anfrage unter 272k Input-Tokens halten; längere Filme in Abschnitte von max. 4 Min. teilen (je eigene Anfrage, Befunde zusammenführen, Zeitstempel versetzt).
Cache-Key: Asset-IDs + Params + Prompt-Version (gleicher Film = kein neuer bezahlter Lauf).

## Timeline-Integration (siehe docs/timeline-review.md)
- `lib/timeline/service.js`: Findet zu einer Schnitt-Node einen verbundenen oder im Workflow vorhandenen `video.review`-Node, dessen `video`-Eingang den Film dieser Schnitt-Node bekommt (Ausgang der Schnitt-Node) -> Befunde nach Zeit auf Clips abbilden (Überlappung start/end mit Clip-Slot; Modus clips: über Item-Index = Clip-Reihenfolge, wenn eindeutig). Jeder Clip bekommt `findings: [...]`; Modell bekommt `review: { nodeId, usd, passed, unassigned: [...] }`.
- Overlay (public/...): Markierung pro Clip (rot error, gelb warning) + Befundtext; Knopf «Als Feedback übernehmen» füllt das Feedbackfeld mit `suggested_feedback` (Senden bleibt Klick der Person, normaler Kostenweg). Film-weite Befunde (z.B. Ton zu leise) als Zeile über der Timeline.
- MCP: `get_timeline` liefert die Befunde mit; neues Guide-Kapitel/Abschnitt «video-review». Node über list_node_types/edit_workflow nutzbar wie andere.
- Vorlagen: news-show-spoken und HUD-Musikvideo bekommen den Node NICHT automatisch (nur Doku + Hilfe-Abschnitt), damit nichts ungefragt Geld kostet.

## Tests
- Fake-Client für die Responses-Schleife (metadata_call -> read_call -> finale Antwort), Prüfung der Output-Items (Frames streng steigend, compression unverändert, Audio weggelassen bei stumm).
- Schätzung, Kostenjournal-Eintrag aus usage, Abschnitts-Teilung > 4 Min., Mapping Befund -> Clip in der Timeline, Fehlermeldung ohne Schlüssel.
- Kein echter API-Aufruf in Tests.

## Ablauf
OSS `Kuble-Lab/open-creative-director` zuerst (Branch `feat/video-review-astra`), PR mit deutscher Beschreibung, gezielte Tests + betroffene Suite, Self-Merge nach grün. Dann Port ins interne `video-creative-director` (git apply --reject wie bei Timeline), interne Tests, PR, Self-Merge. Deploy nur über Deployer-Thread.
