# Spoken news shows
Build a serious anchor-and-correspondent news episode with dialogue, lip sync and a quiet music bed.

Use `news-show-spoken` for a spoken evening news programme of about three minutes. Use the music-video templates for singing. This template uses two character sheets, individual H3 lip-sync shots, calm documentary B-roll, still-image parallax and the News frame. No duet/reference clip node is used.

## Script and identities

Write one turn per line as `Name: Text`. The first speaker name becomes A (anchor), the second B (correspondent). A blank line selects the longer paragraph pause; a line without a recognised prefix continues the previous speaker as a separate recording. There may be at most two speakers, and at most 2500 characters per line. Automatic names start with a capital letter, have at most three words and 32 characters, and contain none of . , ! ? ;. Set both Name A and Name B to recognise only those names, ignoring case; with one name set, the other speaker is still detected automatically. A colon inside a sentence stays spoken text.

The dialogue node emits a pure 48 kHz stereo WAV, duration, measured start/end times per line, and a text sheet: A lines unchanged, B lines in round brackets, blank paragraphs preserved. Parentheses inside B lines are removed to keep the guest marks unambiguous. Connect that sheet to lyric timing; whole bracketed lines become guest lines. The dialogue timing output is a line-level audit, not a replacement for word alignment.

The anchor defaults to a fictional adult, not a real person. The correspondent influencer defaults to Claudia. Connected influencer voice IDs replace the voice choices in the dialogue node; an empty connection uses the node choice (B defaults to Alice). Restricted accounts retain the usual library-voice checks. Choose both identities and inspect their sheets and speaking pictures. Set the anchor/correspondent lower-third labels to match the script; the defaults are Anchor and Claudia.

## Sound and rendering

The pure dialogue feeds beats, lyric timing, the HUD planner and the base edit. Its duration feeds the instrumental music node (rounded up, clamped to 3–600 seconds). The local music-bed mixer loops or trims that music to the exact dialogue length, fades only the bed and optionally ducks it under speech. The voice is never delayed or retimed. Only this mix goes to HUD rendering and the Soundtrack output; Dialogue track remains available separately.

The renderer uses speech mode with the News theme: no lyric devices or face brackets, drops, camera kicks, title pulses or flashy cut transitions. It forces effects off, glitch zero and chorus words off, even if those parameters are changed. News keeps logo, LIVE, lower third and ticker; karaoke remains optional. Music mode is unchanged. The planner still needs the fixed spoken-news brief: nobody sings, no jokes, calm documentary imagery, no recognisable real people or real broadcaster logos.

## New episode through MCP

1. Use `list_templates` and `create_from_template` with template `news-show-spoken`, choosing the episode language.
2. Set the dialogue text on n41, episode topic on n40, ticker headlines on n17 (one per line), identity/voice choices and lower-third labels. Set both HUD language and brief language to the same en/de/es value when changing language after creation.
3. Use `estimate_run` before `run_workflow`. A connected text or music length is unknown before execution; the typical three-minute episode is roughly USD 12–15 including planning, H3 lip sync, images, clips, voice and music. This is an estimate, not a cap.
4. Review and approve the brief, board, both character sheets, speaking images, story images and still images before paying for clips. Continue with `resume_run` after approvals. Review the finished film and contact sheet.

Each speech line is cached in the session asset directory by voice ID, speech model and text. Changing one line pays only for that recording; changing pauses or order reuses the recordings. A missing asset is regenerated. Estimates sum all script lines; actual dialogue costs count only newly spoken lines. No provider run is needed to inspect the graph or estimate it.
