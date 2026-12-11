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

## As built

`apply_video_review_feedback` (Recht `start`) übernimmt Befunde über `finding_ids` oder `severity` (Standard `error`, `warning` schliesst Fehler ein). `text_override` ersetzt Vorschläge pro ID. Alte Reports erhalten IDs nach Reportposition. Die App nutzt `POST /api/workflows/:id/timeline/:nodeId/video-review/feedback` mit `rev`. Beide Wege speichern ein Feedback pro Clip. Prompt-Umschreibungen laufen im Kontobudget. Der Overlay-Knopf «Alle Fehler als Feedback übernehmen» startet keinen Clip. Der separate Lauf verwendet nach Kostenschätzung einen gemeinsamen `items`-Auftrag mit `item_groups` bei mehreren Erzeugern. `strict_items` verhindert, dass weitere geänderte Items der Ziel-Nodes mitlaufen.

- `lib/openai-video.js` implementiert den Responses-Client, den Decoder und die Kostenberechnung. `lib/ffmpeg.js` erlaubt zusätzlich das Mitlesen der Filtermeldungen vor der Kürzung des Fehlerprotokolls. `lib/nodes/nodes-video-review.js` enthält Node, Vorprüfungen, Schätzung und Zusammenführung. Registrierung, MCP-Parameter, Schlüssel und Journal stehen in `lib/nodes/registry.js`, `lib/nodes/edit-service.js`, `lib/settings.js` und `lib/costs.js`.
- `lib/timeline/service.js` und `lib/mcp/timeline-tools.js` liefern die Befunde. Die manuelle Freigabepflicht bleibt als `reviewRequired` bzw. `review_required` getrennt. Die erste passende Prüfung in Graph-Reihenfolge zählt. Im Clips-Modus müssen die Asset-IDs in derselben Reihenfolge vorliegen. In der Filmprüfung erscheinen Befunde über die gesamte Dauer und solche ohne Überlappung in `review.unassigned`. Clip-Zeiten in der Einzelprüfung sind lokal, Indizes beginnen bei 0.
- Oberfläche und Hilfe liegen in `public/nodes/{node-ui.js,i18n-nodes.js,timeline-ui.js,timeline.css}`, `public/{help.html,i18n.js,app-messages.js}`, `lib/agent-guide.js` und `docs/agent-guide/video-review.md`. Vorlagen bleiben unverändert.
- Es gibt keinen JSON-Port im Typensystem. `report` und `failed_items` sind JSON in Text-Ports. `checks` ist eine Liste mit Checkboxen. `fps=auto` wählt 1 bzw. 4, `language=app` die UI-Sprache. Der Engine-Cache berücksichtigt Asset-IDs, Parameter, Prompt-Version und Sprache. Ein optionaler durchgehender Referenzton ist über eine zweite virtuelle Videoreferenz `voice` erreichbar. Bei Clips wird er entlang der summierten Clipdauer gelesen. Die Tonmessung erfolgt am Original.
- Abgleich mit [Video understanding](https://developers.openai.com/api/docs/guides/tools-video-understanding) und [Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create). POST `/v1/responses` mit `model=gpt-6.3-astra`, `store=true`, `tools=[{type:"video_read",execution:"client"}]`, `reasoning.effort`, `max_output_tokens`, `text.format={type:"json_schema",name,strict:true,schema}`. Erste Nachricht `input[].role=user`, `content[]` mit `input_video_reference {execution:"client",video_id}`, `input_text {text}` und optional `input_image {image_url}`.
- `video_metadata_call_output` enthält `execution`, `call_id` und `output {duration_seconds,width,height,source_fps,has_audio}`. `video_read_call` verwendet `video_id,start_seconds,end_seconds,modalities,frames.fps,frames.size.{width,height},frames.crop.{x,y,width,height}`. `video_read_call_output` enthält `execution:"client",call_id,status:"completed"` und `output.frames[] {timestamp_seconds,image_url}` bzw. `output.audio {start_seconds,audio_url}`. JPEG und Mono-WAV sind Data-URLs. Bei nicht ausführbaren Reads ist `output` ein kurzer Text. Der Metadaten-Output kennt kein Statusfeld. `compression` bleibt unverändert am gespeicherten Aufruf. Das dokumentierte Output-Schema enthält kein solches Feld. Die Fortsetzung sendet nur neue Outputs mit `previous_response_id`.
- Pro Abschnitt höchstens 240 s, 12 Responses und 16 000 generierte Tokens. Die Medienplanung reserviert rund 190 000 Tokens, die Laufzeitprüfung stoppt bei 260 000 geschätzten Input-Tokens einschliesslich Verlauf. Die genaue Tokenisierung ist erst nach der Antwort bekannt. Die Schätzung geht von einmaligem Lesen aus, bei unbekannter Dauer von 240 s. Wiederholte Reads und Kontext können mehr kosten. Jede Antwort wird separat aus `usage.input_tokens`, `usage.input_tokens_details.cached_tokens` und `usage.output_tokens` gebucht.
- Tests in `scripts/test-video-review.js` und `scripts/test-video-review-timeline.js` verwenden simulierte API-Antworten und lokal erzeugte Medien. Offen bleiben Live-Abnahme mit OpenAI, fachliche Trefferqualität und visuelle Browser-Abnahme. Zwischen getrennten Abschnitten oder Einzelclips erkennt das Modell Kontinuitätsfehler nur mit gemeinsamem Kontext wie Skript oder Referenzbildern.
