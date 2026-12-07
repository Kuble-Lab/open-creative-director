# Timeline review
Check, approve and correct the clips of a cut before the film is rendered, with the same rules as the timeline view of the app.

Cutting nodes (music video edit, explainer edit, concat) have a timeline: which clip sits where in the film, for how long, with which sung or spoken line. `get_timeline` without node_id lists these nodes; with node_id it lists the clips. Each clip has a key (for example story:3), a status (open, approved, missing), its producer node and list item, the still it is animated from (when there is one), what feedback it takes and whether earlier feedback went stale.

## Approve
`review_timeline_clips` approves clips (status approved) or takes the approval back (status open), by clip_keys or by kind. An approval belongs to the current file of the clip: a clip made again is open again. When the cutting node has its review switch on, the film is cut only when all clips are approved. Ask the person before approving for them.

## Feedback on one clip
`timeline_clip_feedback` takes feedback in words. The language model rewrites only the prompt of that clip. Many clips are animated from a generated still (image to video, lip sync): who and what is visible, faces, age, clothing and the place come from that still. For these clips the model also rewrites the prompt of the still when the feedback asks for it, for example "remove the person from this clip" or "make the face match the reference photo". A motion prompt alone cannot remove a person who is on the still.

The rewrite is a small paid language model call and saves the workflow, but no clip is made. The answer has run_request (mode items on the producer node). Pass it to `estimate_run`, ask the person, then pass it to `run_workflow` with max_usd: only the changed still and that clip are made again, everything else comes from the cache. Empty text returns only the run request to make the clip again unchanged.

## Stale feedback
Feedback is stored as an edit of one list item and only applies while the text before it is unchanged. When the plan is made again (for example the planner ran again after an input changed), the earlier feedback stops applying and get_timeline marks the clip with feedback_stale. `reapply_timeline_feedback` rewrites the new prompts of these clips with their last feedback (one model call per clip) and returns one run_request (mode selection on the producing nodes) for `estimate_run` and `run_workflow`.

## Good practice
- Read the clip first (get_timeline with clip_key shows its prompts) and write concrete feedback.
- Collect feedback for several clips, then run once: each feedback only saves; one run of the producing nodes makes all changed items.
- Do not run the whole workflow again after feedback when the plan would change: the feedback would go stale. Use the run_request.
- Refused while a run of the workflow is active: wait with `get_run`.
