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
1. Read the node with get_workflow include_graph; change "layers" with edit_workflow set_params (the whole value, bottom layer first). A video layer with "input" 0 shows the first connected video; its sound is mixed in unless "muted".
2. Draw it with `run_workflow` mode node (free, on the render nodes; a film of 3 minutes takes several minutes) and read get_workflow_results.
Limits: 60 layers, 16 videos, 16 images, 8 sounds; at most 10 videos and images may be on the stage at the same moment.
