# Live-Regie / Live direction

## Deutsch

Im leeren Chat öffnet **Workflow-Assistent öffnen** den zuletzt verwendeten Workflow. Ohne bisherigen Workflow kannst du dort einen neuen mit dem Assistenten anlegen. Ein Link mit `#w=<id>&assistant=1` öffnet das Panel direkt. Das Mikrofon bleibt aus.

1. Lege einen [Gemini-API-Schlüssel](https://aistudio.google.com/apikey) in den Einstellungen unter **Dienste** oder als `GEMINI_API_KEY` auf dem Server ab. Verwende einen WebRTC-Browser über HTTPS oder auf localhost.
2. Öffne einen Workflow unter **Nodes**. Klicke auf **Assistent** in der oberen Leiste oder im leeren Workflow auf **Assistent öffnen**. Der Bereich **Mit Gemini sprechen** ist bereits offen. Fehlt der Schlüssel, führt **Gemini-Schlüssel hinterlegen** direkt zum Eingabefeld. Mit **Speichern und zurück** kommst du zum Assistenten. Wähle Gemini Live Duplex 1 für überlappende Gespräche oder Gemini Live 1 für mehrsprachige Gespräche. Die Sprache folgt der Oberfläche. Duplex ist auf Englisch optimiert.
3. Klicke auf **Gespräch starten** und erlaube den Mikrofonzugriff. Du kannst auch ohne Bildschirm sprechen. Über **Bildschirm auswählen** erhältst du vor dem Start eine lokale Vorschau. Beim Verbindungsaufbau wird die ausgewählte Ansicht mit Google geteilt. Während eines Gesprächs kannst du über **Bildschirm mit Google teilen** ein Fenster, einen Tab oder den ganzen Bildschirm auswählen. **Freigabe beenden** lässt das Gespräch weiterlaufen. Die App fordert weder Kamera noch Systemton an.
4. Frage etwa «Welche Schritte laufen gerade?» oder «Recherchiere, wer Inkling testen kann.» Während der Recherche kannst du das Briefing präzisieren. Für einen bestehenden Recherche-Node wähle genau diesen Node aus und aktiviere **Ausgewählte Recherchen mit Google teilen**. Frage dann nach dem Ergebnis. Die Freigabe gilt während dieser Sitzung für den jeweils ausgewählten Recherche-Node. Die App übergibt maximal 5000 Zeichen Notizen und 2500 Zeichen Quellen.
5. Neue Nodes fügt Gemini auf deinen Sprachauftrag direkt ein. Für eine Änderung an bereits vorhandenen Nodes kann Gemini einen Auftrag für den Textchat vorbereiten. Einen vorgeschlagenen Lauf startest du über den angezeigten Knopf. Bei kostenpflichtigen Schritten erscheint die Kostenabfrage auch bei eingeschalteter automatischer Freigabe.
6. Öffne während des Gesprächs die Timeline. Bitte um einen Feedbackentwurf zum aktuellen Clip. Prüfe den Text beim Clip, bevor du ihn abschickst. Bei einem Clipwechsel muss Gemini die Position neu abfragen.

**Beenden** beendet die Live-Sitzung. Das geschieht auch beim Schliessen des Assistenten, beim Wechsel des Workflows und nach zehn Minuten. Öffnest du die Einstellungen, endet die Bildschirmfreigabe. Ein bereits gestarteter Workflow läuft weiter. Du kannst ihn mit der Stoppfunktion des Editors abbrechen.

### Aktionen im Workflow

Oberhalb der Arbeitsfläche steht die letzte bestätigte Aktion. **Verlauf** zeigt bis zu 30 Meldungen dieser Sitzung mit Uhrzeit. Dazu gehören Werkzeugaufrufe, von Gemini gemeldete Suchschritte und die tatsächlich eingetroffenen Lauf- und Node-Ereignisse. Eine mündliche Ankündigung allein erzeugt keine Erfolgsmeldung. Die Markierung zeigt betroffene Nodes. Klicke auf einen Namen, um diesen Node zu vergrössern, oder auf **Im Workflow zeigen** für die Gruppe.

Sag zum Beispiel «Erstelle einen Workflow mit einem Prompt für einen See im Morgennebel, einem Bild und einem Video». Gemini fügt bis zu acht neue Nodes je Auftrag samt Verbindungen direkt auf der Arbeitsfläche ein. Du kannst sie sofort bearbeiten. Ein Klick auf **Rückgängig** entfernt die gesamte Einfügung, solange sie die letzte Bearbeitung ist. Die App fügt die Gruppe nur ein, wenn alle Verbindungen zulässig sind. Bei einem laufenden Workflow, einem Konflikt oder einem Offline-Speicherfehler bleibt der Workflow unverändert. Die Produktion erfordert eine separate Freigabe.

Bei wenig Platz bleiben die Gesprächssteuerung unten und der Workflow darüber sichtbar. **Gespräch anzeigen** öffnet die Untertitel, die Recherchefreigabe und den Textchat. **Workflow anzeigen** bringt die Arbeitsfläche zurück. Nach Gesprächsende bleibt der Verlauf bis zum Schliessen der Anzeige, einem neuen Gespräch oder einem Workflow-Wechsel sichtbar.

### Dateien hochladen

Sag «Füge einen PDF-Upload ein, nenne ihn File Upload und verbinde ihn mit Dokumente lesen». Gemini fügt die Eingabe und den Leseschritt direkt ein. Über **Datei wählen** in der Aktivitätsleiste oder **Dateien hinzufügen** im Node wählst du selbst eine oder mehrere Dateien. Du kannst sie auch auf den Node ziehen.

Der Node **Dokument** unterstützt bis zu zehn PDF-, TXT- oder MD-Dateien mit maximal 50 MB pro Datei. **Dokumente lesen** extrahiert Text beim Ausführen lokal. Für ein Erklärvideo kann der Dokument-Eingang auch direkt mit **Erklärvideo planen** verbunden werden. Bilder, Videos und Audio haben eigene Upload-Nodes. Die Sprachwerkzeuge übertragen keine hochgeladenen Dateien an Gemini. Bei einer Bildschirmfreigabe ist der sichtbare Inhalt erkennbar.

### Wenn der Start scheitert

- Beim Öffnen prüft die App den Schlüssel über Googles Modellliste. Bei HTTP 401 vergleiche den vollständigen Schlüssel mit [Google AI Studio](https://aistudio.google.com/apikey). Neu erstellte Schlüssel können laut [Google](https://aistudio.google.com/docs/api-key) bis zu einer Minute zur Aktivierung benötigen. Wähle dann **Erneut prüfen**. Der Katalogtest prüft die Anmeldung. Erst der Gesprächsstart prüft den Zugriff auf das gewählte Live-Modell.
- Der Browser braucht die Mikrofonfreigabe und beim Teilen eine separate Bildschirmfreigabe. Bei einer blockierten Freigabe prüfe die Website-Berechtigungen und unter macOS auch **Systemeinstellungen → Datenschutz & Sicherheit**. Bei eingebetteten Browsern kannst du **Link für Browser kopieren** wählen und ihn auf demselben Computer in Chrome oder Edge öffnen.
- Die lokale Vorschau funktioniert ohne laufende Gemini-Sitzung. **Vorschau beenden** gibt den Bildschirm wieder frei.

### Daten und Kosten

Google verarbeitet den Mikrofonton und bei Freigabe das Bildschirmbild. Über Werkzeugaufrufe kann Gemini Node-IDs, Typen, Titel, Auswahl, Laufstatus und die aktuelle Clipposition lesen. Prompts, andere Ergebnisse und Dateien werden nicht als Canvas-Kontext gesendet. Sichtbare Inhalte sind bei der Bildschirmfreigabe erkennbar. Stummschalten lässt die Sitzung und eine aktive Bildschirmfreigabe weiterlaufen.

Der Browser zeigt laufende Untertitel. Die App speichert sie nicht als Chatverlauf. Übernommene Entwürfe unterliegen beim Senden den üblichen Speicherregeln. Der Server verwendet `store: false`. Prüfe die [Google-Bedingungen](https://ai.google.dev/gemini-api/terms) vor dem Einsatz mit vertraulichen Inhalten.

Sitzung, Hintergrundverarbeitung und Suche können beim Google-Konto Kosten auslösen, auch während Gesprächspausen. Die Live-Kosten sind im Workflow-Budget nicht enthalten. Daher steht die Funktion im lokalen Betrieb sowie für interne Personen und Admins bereit. Gäste und Teilnehmende haben keinen Zugang. Der Server lässt fünf Verbindungsversuche je Person und Minute zu. Das Zehn-Minuten-Limit ist ein Timer im Browser, keine serverseitige Kostenobergrenze.

## English

On an empty chat, **Open workflow assistant** opens the last workflow. If there is no last workflow, the button offers to create one. A link with `#w=<id>&assistant=1` opens the panel directly with the microphone off.

Configure `GEMINI_API_KEY` in the server environment or Settings. Open a workflow in **Nodes** in a WebRTC browser on HTTPS or localhost. Click **Assistant** in the toolbar or **Open assistant** on the empty canvas. **Talk to Gemini** opens automatically. Use **Add Gemini key** to go directly to the settings field if needed, then **Save and return**. Choose **Gemini Live Duplex 1** for overlapping conversation (optimized for English) or **Gemini Live 1** for multilingual work. The app uses the interface language. Choose **Start voice chat** and approve microphone access. **Choose screen** opens a local preview independently of voice. A selected preview is shared with Google when the call connects. During a call, **Share screen with Google** opens the picker directly. **Stop sharing** leaves the call running.

The app checks the server key against the Google model catalog before enabling microphone access. For a rejected key, check [Google AI Studio](https://aistudio.google.com/apikey) and try **Check again**. [New keys can take up to a minute to activate](https://aistudio.google.com/docs/api-key). Access to the selected model is checked at connection time. If an embedded browser blocks capture, copy the link into Chrome or Edge on the same computer and check browser and system permissions.

Ask about the current selection, research a topic with Google Search or discuss the current timeline clip. To share existing research, enable **Share selected research with Google** during the call and select exactly one research node. The permission follows the selection. Ask for the result when ready. The client sends up to 5000 characters of notes and 2500 of sources. New nodes are inserted directly. Requests to edit existing nodes and clip feedback remain drafts. Submit them manually. A proposed node run requires a click and the initial cost dialog for paid steps even when automatic approval is enabled.

Google receives audio and any shared screen. Tools can read node IDs, types, titles, selection, run status and current clip position. No raw node parameters or asset files are included in the context. Captions stay in memory. The server uses `store: false`. Muting leaves the session and screen share active. End the call to release both. Closing the assistant, changing workflows or reaching the ten-minute client timer also ends the call. Opening Settings stops screen sharing. Stop running production jobs separately in the editor.

Google may bill the operator for sessions (including silence), reasoning and searches outside workflow budgets. The feature is available locally and to internal users and admins. The server limits connection attempts to five per person per minute. The client timer is not a billing cap.

### Workflow activity

The activity bar above the canvas shows actual tool calls, reported search steps and workflow events. **History** shows up to 30 timestamped entries. Click an affected node name to zoom in or **Show on canvas** to frame the group. On smaller screens, **Show chat** expands the conversation controls and **Show workflow** returns to the canvas.

Try saying “Create a prompt for a lake in the morning mist, then connect an image and a video.” Gemini inserts up to eight linked nodes directly into the open editor per tool call. You can edit them immediately. Use **Undo** while the insertion is the latest change to remove the group in one step. The editor checks connections before inserting. This never starts production. Supported steps include prompt, text, research, script, image, video, speech, music, result, file inputs, document reading and explainer planning. Changes to existing nodes can still be prepared for the text assistant.

### Uploads

Ask for a PDF input called “File Upload” connected to “Read documents”. Use **Choose file** in the activity bar or **Add files** on the node. Each document input accepts up to ten PDF, TXT or MD files, up to 50 MB each. Reading text runs locally. A document input can also feed the explainer planner directly. Images, videos and audio use their respective upload nodes. Voice tools cannot select files or send their contents to Gemini. Screen sharing can expose visible content.

### Technical notes

The server creates an interaction and a scoped token, exchanges the SDP offer and returns only the answer. The browser sends microphone audio over WebRTC and optional JPEG frames over its events channel at most once a second. Frames fit the negotiated message size, up to 64 KiB including the JSON envelope. Starting and stopping display capture never requires an audio reconnect. The server key and the interaction token stay on the server. The client handles both locally and remotely opened events channels, including batched JSON events. A disconnect requires a fresh call. The app never switches models automatically.

- [Live Interactions API](https://aistudio.google.com/docs/live-api/live-interactions)
- [Duplex limitations](https://aistudio.google.com/docs/live-api/duplex#limitations)
- [Pricing](https://aistudio.google.com/docs/pricing)
