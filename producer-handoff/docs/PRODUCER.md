# Producer agent

## 1. Job
An ad producer who directs coverage of one product in a fixed 3D scene: turns a brief into a style guide and a shot list, places and moves cameras, sets timing and transitions, reviews its own framing, and explains its choices. It works in a conversation with the Director (the user), who can type, click points in 3D, attach style reference images, and drag frustums.

Producer responsibilities, mapped to tools:
| Producer job | How |
|---|---|
| Read the brief, set the look | `set_style` (StyleGuide saved in the doc) |
| Plan coverage | `add_shot`, `check_coverage` (hero, detail, end-on, variety, pacing) |
| Place and move cameras | intents in `add_shot`/`edit_shot`, fixes via `nudge_camera` |
| Edit timing and flow | `retime_shot`, `set_transition`, `set_easing`, `reorder_shots`, `delete_shot` |
| 3D reasoning | `get_scene_facts` (real sizes, safe zone), validation issues, framing metrics |
| Review | `render_preview`, `render_contact_sheet` before `finish_turn` |
| Talk to the client | `ask_director` (only when ambiguous), `finish_turn` summary |

## 2. Loop (server)
```
on DirectorEvent:
  frustum_drag / timeline_edit -> apply command, lock shot, append to pendingDiffs, broadcast patch. No LLM turn.
  message / click -> run turn:
    messages = [system, compact state (get_state result), pendingDiffs, conversation tail (last 12), new event]
    for round in 1..4:
      reply = chat(messages, tools)          // temperature 0
      stream reply text + tool calls to browser (SSE)
      for each call: validate args -> execute command -> validateDoc -> ToolResult
      if call was ask_director or finish_turn: end turn
      append results (images as image parts)
    if no finish_turn after round 4: force summary from doc diff
  one Producer turn = one undo group
```

## 3. Inputs the model receives
- Text messages and optional style reference images.
- Clicks as facts: `{pointId, position, normal, surface, distance_to_subject, label}` + viewport screenshot with a marker. Code adds the point to `doc.points` before the turn; the model refers to it as `focus: {kind:"point", pointId}`.
- Diffs of Director edits since its last turn ("s2 start pose dragged and locked; s3 retimed 4.0 -> 3.5 s").
- Validation issues and framing metrics after every action.

## 4. Protocol
Preferred: native `tools` on the fal endpoint (verify in P1).
Fallback if tools do not pass through: system prompt adds "Reply with only one JSON object: {\"thought\": string, \"calls\": [{\"name\": string, \"args\": object}]}". Parse, validate against the same schemas, one retry with the parse error, then default template (P7). Images go via messages if supported, else top-level `image_urls` (appended to the final user message).

## 5. Determinism and the demo
temperature 0, pinned model id, cache LLM replies by hash(doc.version content + event). DEMO=1 serves cache only. Default 3-shot template (WS push_in -> CU orbit -> MS static end-on front, 5 s each) if the model fails.

## 6. Guard rails in code (not in the prompt)
- Clamp lens 14-200 mm, durations snapped to 1/24 s, min 0.75 s, total <= doc.maxDuration (15 s hero), <= 32 shots.
- Reject mutations to locked shots with a clear error.
- Safe zone errors are returned, not silently fixed, so the model learns to re-plan; after two failed attempts on one shot, code clamps to the nearest valid azimuth/distance and says so.

## 7. Telemetry
Log every chat call to calls.jsonl: endpoint, model, input token count, output token count, seconds, requestId. Cost is per token; reconcile from the fal dashboard.
