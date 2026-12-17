# Images, layers and the Composers
Nano Banana 3 controls, splitting an image into layers, building a picture from layers in the Composer, and a film from layers over time in the Video Composer, as in the app.

## Nano Banana 3 in Generate image and Edit image
Set `model` to `google/gemini-nano-banana-3` (edit_workflow set_params). Then these params apply (read list_node_types for the exact lists):
- `resolution`: 1K, 2K, 4K or 8K. Price per output image: 1K 0.0336, 2K 0.0504, 4K 0.113, 8K 0.3402 USD; each reference image adds about 0.00084 USD.
- `thinking`: minimal, medium (default) or high.
- "aspect_ratio_nb3": one of 14 ratios (1:1, 4:5, 9:16, 16:9, 21:9, 1:8, 8:1 and more); empty keeps the saved "aspect_ratio"; Edit image also takes auto.
- `background`: normal or transparent (a PNG with alpha).
Non-default values run directly at Google (GEMINI_API_KEY), never through OpenRouter. 4K/8K may take up to 600 seconds.

## Split an image into layers (node image.layers)
The node takes one `image` (and an optional `prompt`, e.g. "text as its own layer") and returns `layers` (image list): first the opaque background, then transparent foregrounds, 3 to 6 (`layers`: auto, 3..6; `resolution` 1K..8K). Each layer has a name in the language of the interface and is cut to what it shows (with a small margin); it remembers its place in the whole image. Google also returns one opaque composite that is billed but not listed; auto estimates 6 layers plus the composite. Connect `layers` to `images` of a Composer. In get_workflow_results (and get_run) every layer file carries its "label" (the name) and "box" (x, y, w, h in percent of the whole image): an image layer of the Composer with the same x, y, w, h in percent of a stage with the aspect ratio of the source image sits exactly where the part was.

## The Composer (node image.composer)
A free node that draws a PNG from layers on a stage. Inputs: `images` (any number, in order), `texts`, `brand` (brand profile: its fonts and colours). Params: `layers` ({"layers":[...]}, format in list_node_types), `format` (1:1, 4:5, 9:16, 16:9, custom ...), "short_edge", `width`/`height` (custom), `transparent`, `background`. The node also keeps its own files in `assets` (filled by split_composer_layer); an image layer with `asset` shows one of them instead of an input.

Work with it as a person does in the editor:
1. `get_composer` shows the stage, the layers (bottom first, with ids), which input images are ready and how many files the node keeps.
2. `edit_composer` changes it in one revision: "add_layer", "update_layer" (set x, y, w, h in percent, rotation, opacity, hidden, locked, name, text, font, size, color, fill, gradient ...), "remove_layer", "move_layer" (top, bottom, up, down or an index; this is the stacking order) and "set_canvas". Free.
3. `split_composer_layer` is the "Split into layers" button: one image layer becomes named layers at the same place, the old layer is hidden (not deleted). Paid at Google: call it first without "max_usd" for the estimate, ask the person, then again with "max_usd". The account budget applies; the cost shows in get_workflow_costs. The paid call can take minutes: if your client times out, the split may still have finished and been charged, so read get_composer before calling again. get_composer lists the stored files with download links (24 hours) under "stored".
4. Draw the result with `run_workflow` mode node on the Composer (free) and read get_workflow_results.
5. `composer_natural_finish` is the "Blend naturally" button: it adds (or reuses) an Edit image node with Nano Banana 3 and a prompt for a seamless, natural look after the Composer. It answers with a run_request: estimate_run, ask, run_workflow with max_usd. The app compares before and after with a slider; get_workflow_results has both images (the Composer and the edit).

6. `composer_text_to_layers` turns image lettering into editable text layers above a cleaned image, keeping the original hidden and using connected brand fonts where possible. Call without "max_usd" for the estimate, ask the person, then call with "max_usd". Detection is charged even when no readable text is found; no image edit runs in that case.

All Composer tools are refused while a run of the workflow is active; pass `rev` from get_composer to make sure nobody changed it meanwhile.

## The Video Composer (node video.composer)
The Composer over time: a node that draws an MP4 film from layers on a stage and a time line. Inputs: "videos", "images", "audios" (each any number, in order), "texts", "brand". Params: "layers" ({"layers":[...]}, format in list_node_types: every layer has "start" and "duration" in seconds, visual layers "enter"/"exit" animations, videos and sounds "trim_in", "volume", "muted", "loop", sounds "fade_in"/"fade_out"), "format" (16:9, 9:16 or 1:1), "duration" ("auto" = the end of the last layer, or seconds up to 180), "background", "quality" (draft, standard, high). Fixed 30 fps. The node keeps its own files (pictures, films and sounds) in "assets"; a layer with "asset" uses one of them instead of an input.
Work with the dedicated tools as in the editor:
1. `get_video_composer` with "workflow_id" and "node_id" shows the stage, effective film length, layers bottom first, connected inputs per port (indices, labels and known media lengths), limits, "rev" and workflow URL. A video layer with "input" 0 uses the first video; "asset" selects a stored file instead. Its sound is mixed in unless "muted".
2. `edit_video_composer` with "workflow_id", "node_id", "rev" and "operations" edits all layers and the stage in one revision. Use "add_layer", "update_layer" ("layer_id", "set"; identity and type stay fixed), "remove_layer", "move_layer" (stacking order, bottom = index 0), "set_stage" or "retime_layer" ("start", "duration", "trim_in"). Editing is free and does not render. Example "operations":

```json
[
  {"op":"set_stage","format":"9:16","duration":"auto","quality":"standard"},
  {"op":"add_layer","layer":{"type":"video","input":0,"start":0,"duration":4,"volume":0.3},"position":"bottom"},
  {"op":"add_layer","layer":{"type":"text","text":"A new story","start":0,"duration":3,"enter":{"type":"slide-up","duration":0.5}},"position":"top"}
]
```

Use returned layer ids in later operations, for example {"op":"retime_layer","layer_id":"l1","start":3.5,"duration":4,"trim_in":1}. Times round to frames. Read again after a revision conflict. Active runs, writable workflow access, module locks and layer locks follow the same rules as the editor; ask the owner to unlock a protected node or layer.
3. Render with `run_workflow`, "workflow_id", "mode": "node", "node_ids": [the Composer node], "max_usd": 0, then read `get_workflow_results`. Local processing has no provider costs; a configured render node is required (a film of 3 minutes takes several minutes).

Limits: 60 layers, 180 seconds, 16 videos, 16 images, 8 sounds, 8 text layers and fixed 30 fps; at most 10 videos and images may be on the stage at the same moment. The template Social video with Composer supplies three overlapping clips, a title, a lower third, music and a localized closing card.

Visual layers accept "keys": at most 32 sparse entries {"at":seconds,"x":percent,"y":percent,"w":percent,"h":percent,"rotation":degrees,"opacity":0..1,"scale":0.05..10,"ease":"ease-in-out"}. All value fields are optional; "at" is relative to the layer start, rounded to 30 fps, unique and sorted within 0.."duration". Each property interpolates independently with the left key's "ease": linear, ease-in, ease-out, ease-in-out (default), or hold (jump at the next key). Before/after its track, a property keeps the first/last value; a property without keys keeps its base value. Enter/exit apply on top. The editor's Keyframes section sets a key at the playhead; after the first key, stage gestures and geometry fields automatically edit/create a key there. Timeline diamonds seek, drag frame-exactly, and Delete removes the selected key; each gesture is one undo step. Locks apply.

"enter" and "exit" also support wipe-left, wipe-right, wipe-up, wipe-down (inset mask), iris (circle mask), and blur (24 stage pixels plus opacity). Only fade affects video audio. Crossfade with previous finds the nearest preceding visible video/image end and overlaps by 0.5 seconds or half the shorter layer. The helper preserves the selected layer's end and changes it in one undo step.

A "subtitles" layer has the text box/style fields plus "box_color" (#rrggbb or null) and "box_opacity" (0..1). Set "cues" to up to 2000 {"start":seconds,"end":seconds,"text":"plain text"} entries relative to the layer start, frame-rounded and sorted, each at most 300 characters with start before end. Alternatively set "text_input" to the index of an SRT/WebVTT input at "texts". The shared model parses BOM, CRLF, optional hours/numbers, removes tags and skips VTT NOTE/STYLE blocks. Only active cues are visible. The editor imports local SRT/VTT with FileReader (no upload), edits start/end/text and inserts a cue at the playhead; timeline segments show cue windows. Subtitles use no media-file slot.

The editor's Blocks menu inserts ordinary editable layers: lower-third (bar/name/role, slide-left/fade), title-card (background/title/subtitle, fade), end-card (background/call to action/button/text, pop), logo-bug (image input 0 at top right), progress-bar (bottom shape, width keys). "blockLayers" takes a block name and {"start","duration","canvas","brand","labels","layers"}; the optional existing "layers" reserve IDs and enforce the 60-layer limit atomically (VIDEO_COMPOSER_LIMIT). Branding supplies colours/fonts and the caller supplies localized "labels" (name, role, title, subtitle, cta, button). Portrait layouts use wider text and adjusted positions. In the editor blocks start at the playhead for 4 seconds, end cards for 3; progress bars span the whole movie. The top new layer is selected, and insertion is one undo step. Width respects the shared 0.1 percent geometry minimum at the progress bar's first key.

## Runway 3D Studio

Use `list_templates` and `create_from_template` with template ID runway-3d-studio for one uploaded photo or sketch. Read its localized input labels first. Check `estimate_run` before `run_workflow`. The single paid step is runway.mesh. Reuse its model output when changing the camera. A forced new model is billable. A job already submitted can finish and be billed after a local stop.

In the editor and with `list_node_types`, look for image.camera_3d (a PNG, plus a views list for catalog or turntable), video.orbit_3d (a local MP4), image.runway (Gen-4 Image Turbo) and video.runway (Gen-4.5). The cameras accept a model3d output from runway.mesh or fal.image_to_3d. Use the single image output for one paid downstream shot. The full list can trigger multiple generations. For exact geometry use the local camera. Generative shots can change lettering or details.
