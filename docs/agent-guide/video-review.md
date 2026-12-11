# Video review with Astra
Check a finished film or individual clips for lip sync, continuity, visual defects, text and sound.

Use `list_node_types` and `edit_workflow` to add the paid `video.review` node. An admin sets the OpenAI API key under Settings → Services. Selected frames, sound, reference images and text go to OpenAI. Responses are stored. Run `estimate_run` first.

Connect the cut video to video in film mode. For clips mode connect the ordered list of clips, optionally with an aligned continuous voice track on audio, a script and character images. Choose checks as an array. Automatic sampling requests 1 fps for film and 4 fps for clips.

Read the JSON report and failed_items array from the text outputs with `get_workflow_results`. Indices start at zero. Use `get_timeline` with the cutting node ID for findings on clips and unassigned findings. Let the reviewer decide which suggestions to submit. A passing report never approves a clip. Before rerunning a producer in items mode, verify the item mapping and estimate its cost.
