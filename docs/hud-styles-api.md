# HUD-Stile: API-Vertrag

Alle Routen verwenden die Anmeldung und den Viewer der Branding-API. Ein fremder Stil wird als nicht gefunden behandelt. Ohne Benutzerverwaltung gilt der lokale Modus. Gespeicherte Stile und Branding-Entwürfe sind direkte Objekte; Briefing-Ergebnisse verwenden die unten beschriebene `style`-Hülle.

| Methode / Pfad unter `/api/hud-styles` | Eingabe | Antwort |
| --- | --- | --- |
| `GET /` | – | `200 { builtins: [...], styles: [...], briefing: { available, juice, models, defaultModel } }` |
| `GET /:id` | – | `200` gespeicherter Stil mit `editable` |
| `POST /` | JSON-Stil ohne vertrauenswürdige ID/Besitzangabe | `201` gespeicherter Stil |
| `PATCH /:id` | partielle Felder; enthaltene Objekte werden vollständig ersetzt | `200` gespeicherter Stil |
| `DELETE /:id` | – | `200 { ok: true }` |
| `POST /:id/duplicate` | – | `201` neue Kopie; Assets werden unabhängig kopiert |
| `POST /:id/assets` | rohe Dateibytes, Header `X-File-Name`, Query `kind=logo\|font` oder Header `X-Asset-Kind` | `201 { file }` |
| `GET /:id/assets/:file` | reiner Dateiname | `200` Dateibytes mit MIME-Type, `private, no-store` und `nosniff` |
| `DELETE /:id/assets/:file` | reiner Dateiname | `200 { ok: true }`; referenzierte Dateien zuerst aus dem Stil entfernen |
| `POST /from-branding` | `{ branding, base? }`, Basis standardmässig `news` | `200` ungespeicherter Stil plus `warnings: string[]` |
| `POST /briefing/estimate` | `{ useJuice?, model?, textLength?: 0..2000 }` (Standard 2000; alternativ `text`) | `200 { usd, parts: [{ kind: 'juice', usd }, { kind: 'brain', usd }] }` |
| `POST /from-briefing` | `{ text, image?, sessionId?, base?: 'auto' oder Basis, model?, useJuice?, maxUsd }` | `200 { style, warnings, costUsd, juice: { used, generationId? } }`, ungespeichert |
| `POST /preview` | `{ style, time?: 0..8, format?: 'html'\|'png' }`, Standard: 0 und HTML | `200 text/html` oder `200 image/png` |

`builtins[]`: `{ id, label, base, accent, hasFrame, vars: string[], colors: { [name]: defaultValue }, slots, glitches: string[], post }`. `colors` enthält die Vorgaben für erlaubte Variablen, einschliesslich Logo-Grösse und -Abstand. `post` enthält `glitch`, `grain`, `vignette` und `bloom`. Das HTML der Basis wird durch `frameHtml: null` übernommen; es ist kein editierbarer Builtin-Stil.

`styles[]`: `{ id, label, base, accent, owner, editable, updatedAt, source }`, nach Änderungsdatum absteigend. Ein gespeicherter Stil enthält `schema: 1`, `id: 'u-<slug>-<4 hex>'`, `label`, `base`, `accent`, `vars`, `slots`, `fonts`, `logo`, `post`, `extraCss`, `frameHtml`, `owner`, `createdAt`, `updatedAt`, `source`. Metadaten wie ID, Besitzer und Erstelldatum werden beim Speichern serverseitig bestimmt bzw. erhalten. `source` ist `manual`, `briefing` oder `branding:<id>`.

Gespeicherte Fonts: `fonts.display`/`fonts.text` als `{ file }` oder `{ branding, file }`. Logo: `{ file, position: 'tl'|'tr'|'bl'|'br' }` bzw. zusätzlich `branding`. `file` ist der Dateiname ohne `assets/`. Beim Anlegen/Ändern dürfen auch eingebettete Stufe-1-Assets übergeben werden: Fonts `{ family, mime: 'font/ttf'|'font/otf', data: 'data:…;base64,…' }`, Logo `{ data, position }`; der Server importiert sie als Dateien. Eine neue eigene Datei zuerst bei einem gespeicherten Stil hochladen, dann dessen Referenz setzen. Schriftrollen mit allen anderen Namen werden abgelehnt.

Die Branding-Übernahme speichert nichts. Sie liefert bereits eine Entwurfs-ID, Dateiverweise auf das sichtbare Branding und Warnungen für übersprungene SVG- und WOFF/WOFF2-Dateien. Speichern über `POST /` erzeugt eine neue ID. Beim Auflösen werden Branding-Rechte nochmals geprüft. Duplizieren macht die Kopie unabhängig von den ursprünglichen Dateien und Brandings.

HTML-Vorschauen in einem `sandbox="allow-scripts"`-iframe öffnen. Zeitsteuerung: `postMessage({ type: 'hud-preview-seek', time: 4 }, '*')` oder `{ type: 'seek', t: 4 }`; beim Aufruf als Seite auch `?t=4`. Die Zeit wird auf 0–8 Sekunden begrenzt und die Timeline pausiert. Der Hintergrund ist ein eingebetteter neutraler Verlauf, keine Videodatei. Nutzer-JavaScript und externe Ressourcen sind gesperrt; erlaubt ist nur die feste GSAP-CDN-Datei. Eine lokale GSAP-Datei aus `node_modules/gsap/dist/gsap.min.js` oder `render-node/node_modules/gsap/dist/gsap.min.js` wird bevorzugt inline verwendet. Render-Seiten erhalten kein Vorschau-Script.

PNG nutzt lokales Headless-Chromium (Timeout 20 Sekunden, 1920×1080, temporäres Profil). `HUD_PREVIEW_CHROME` überschreibt die Suche; ein leerer oder nicht existierender Pfad deaktiviert sie. Ohne verwendbares Chromium: `501 { code: 'HUD_PREVIEW_UNAVAILABLE', error }`, anschliessend kann der Editor HTML anzeigen. Vorschauen sind kostenlos, auf 20 pro Minute und Person begrenzt; darüber `429 HUD_PREVIEW_RATE_LIMIT`.

Fehler: `{ code, error, errors?: string[] }`. `HUD_STYLE_NOT_FOUND` und `BRANDING_NOT_FOUND`: 404; `HUD_STYLE_FORBIDDEN`: 403; `HUD_STYLE_INVALID` mit `errors`: 400; `HUD_STYLE_LIMIT`: 409. Ein Nicht-Admin darf höchstens zehn eigene Stile halten. Rasterlogo bis 256 KB; TTF/OTF bis 768 KB für beide Schriften zusammen; Seitenbudget 1100 KB für Schriften und Logo (base64) plus CSS und Rahmen; CSS und Rahmen je 64 KB; Schnappschuss 2 MB. Ein Stil hat höchstens 20 separat hochgeladene Asset-Dateien. Assets werden anhand von Endung, Magic Bytes und bei Schriften zusätzlich lesbaren Metriken geprüft.

MCP: `list_hud_styles {}` liefert `{ builtins, styles }` (eigene Summaries zusätzlich mit `slots`); `get_hud_style { style_id }` liefert Builtin-Informationen oder einen sichtbaren gespeicherten Stil mit `editable`. Beide Tools sind nur lesend. Es werden keine Data-URLs ausgegeben, Assets sind Dateinamen. Node-Parameter und Schnappschussverhalten: [HUD-Agentenleitfaden](agent-guide/hud-music-video.md).

## Briefing-Vertrag

`text`: 10–2000 Zeichen, Label daraus bis 48 Zeichen; `source: 'briefing'`. `image`: PNG/JPEG/WebP bis 8 MB als Data-URL, `{ dataUrl }`, `{ data }`, `{ assetId, sessionId }` oder Asset-ID mit `sessionId` im Request. Keine Bild-URLs; Asset-Zugriff wird geprüft. `base` ist standardmässig `auto`; `model` folgt dem HUD-Planer-Standard und den persönlichen Brain-Rechten. Juice-1 (eine Variante) läuft standardmässig nur mit Schlüssel und Node-Zugriff. Ohne Juice bleibt das Sprachmodell; OpenRouter ist erforderlich. Modelle ohne Preis in der HUD-Preistabelle können vorerst nicht geschätzt oder gestartet werden.

`maxUsd` muss eine endliche Zahl mindestens in Höhe der aktuellen Schätzung sein. Andernfalls: `409 { code: 'COST_APPROVAL_REQUIRED', error, estimate: { usd, parts } }`, ohne Generierung. Die Schätzung gilt für bis zu zwei Brain-Aufrufe. Nach `/me` werden erhöhte Juice-Preise erneut geprüft und die Budgetreservierung angepasst. Tatsächliche Anbieterbeträge werden gebucht; fehlende Beträge werden als geschätzt gekennzeichnet. Eine Schätzung ist keine garantierte Preisobergrenze. Fehler nach bezahlter Arbeit enthalten `costUsd`. Budgetfehler: `402` mit bestehendem Budget-Code und Budgetdaten. Nicht verfügbare Schlüssel/Zugänge/Schätzpreise: `503 HUD_STYLE_BRIEFING_UNAVAILABLE`; verbotenes Modell: `403 HUD_STYLE_FORBIDDEN`.

Pro Person höchstens fünf Entwurfsanfragen pro Minute, danach `429 HUD_STYLE_BRIEFING_RATE_LIMIT` mit `Retry-After` (auch fehlgeschlagene Entwurfsanfragen zählen). Abbruch/Verbindungsende signalisiert Juice und OpenRouter den Abbruch; schon angefallene Kosten bleiben gebucht und die Budgetreservierung wird freigegeben. Die Schätzung startet keine bezahlte Generierung.
