# Handoff: Producer agent + camera frustums

Paste this into Claude Code: "Read HANDOFF-PRODUCER.md, docs/PRODUCER.md and docs/CAMERA-UI.md, then do build step P0."

## Scope (this phase only)
IN: the Producer agent, the camera document, camera frustums in the 3D view, the shot timeline, preview rendering of cameras, export of the camera take to the existing Spark renderer.
OUT (do not touch): scene/set generation, subject generation, object placement or moving objects, finish, sound, QC of finished video. The Producer never moves objects in this phase.
The scene is read-only. Until the set/subject pipeline produces real numbers, read `fixtures/scene-facts.loft.json`.

## Files in this handoff
- `shared/camera.ts` - camera doc types, intent compiler, the ONE camera sampler, validator, framing metrics, take export. Typechecks; self-test passes.
- `shared/producer-tools.ts` - the Producer's tool definitions (OpenAI function format), arg types, Director event types.
- `prompts/producer.system.md` - Producer system prompt.
- `fixtures/scene-facts.loft.json` - scene facts for the loft (subject is a placeholder 0.8 m box).
- `scripts/camera-selftest.ts` - `npx tsx scripts/camera-selftest.ts`, 11 checks, all pass on Linux/Node 20.
- `docs/PRODUCER.md`, `docs/CAMERA-UI.md` - the decisions.

## Fixed architecture decisions (from the fal Agent; do not change without asking it)
1. The LLM never writes coordinates. It picks intents (framing, angle, azimuth, lens, move, focus) or relative nudges; `shared/camera.ts` computes exact keys. Only exception: a point the Director clicked, referenced by `pointId`.
2. One camera sampler (`sampleDoc`) drives frustum playback, previews and export. Never write a second one in three.js.
3. The server owns the CameraDoc. The browser renders and sends Director events. Every change is a command with undo; one Producer turn = one undo step.
4. Director beats Producer: a dragged frustum or hand-edited timeline locks that shot. The Producer can read it, not change it (retiming only if asked).
5. Every tool result is facts (ok, error, issues, metrics, images). Validation runs after every mutating call and its issues go back to the model.
6. The Producer sees its own work via `render_preview` / `render_contact_sheet` before it ends a turn.
7. Model: `openrouter/router/openai/v1/chat/completions` with `model: "anthropic/claude-sonnet-5"`, `temperature: 0`. Fallback model on the same endpoint: `google/gemini-3.8-flash`. Pricing is per input/output token (no per-call number yet; log usage from responses).
8. Max 4 tool rounds per Director message (live demo), then force `finish_turn`.

## Build steps (stop and show results after each)
- P0. Copy `shared/`, `prompts/`, `fixtures/`, `scripts/` into the repo. Run typecheck and the self-test on Windows. Stop.
- P1. Endpoint probe (about 3 tiny calls): does the endpoint pass through `tools` + `tool_choice` and return `tool_calls`? Does it accept image parts inside `messages` or only via top-level `image_urls`? Log request/response to calls.jsonl. If tools do not pass through, use the JSON envelope fallback in docs/PRODUCER.md §4. Stop and bring the raw responses to the fal Agent.
- P2. Server: CameraDoc store + command/undo stack + tool executor for all non-render tools + validation. Unit-test each tool with no LLM. Stop.
- P3. Browser: frustums, camera path lines, selection, drag gizmos, look-through, timeline strip (docs/CAMERA-UI.md). Director edits go through the same commands. Stop with a screen recording.
- P4. Preview bridge: `render_preview` and `render_contact_sheet` render in Spark through the browser over WebSocket RPC and return images + `framingMetrics`. Stop with 3 sample previews.
- P5. Producer loop with streaming (SSE) of thoughts, tool calls and doc patches. Test briefs: "moody car commercial that ends on the front", "playful 3-shot reveal, fast", "slow luxury orbit, 10 s". Stop and bring transcripts + contact sheets to the fal Agent.
- P6. Clicks: raycast -> ClickPoint -> click event with marked screenshot. Test "end on this point" and "start close on this". Stop.
- P7. Demo hardening: DEMO=1 replays cached LLM turns by (doc hash + event hash); default 3-shot template if the model fails twice; 2-minute script rehearsal.

## When to use Claude Code vs the fal Agent
Claude Code: all code, tests, single probe calls, UI.
Come back to the fal Agent for: P1 probe results (tool calling decision), P5 transcripts and contact sheets (shot quality, framing, style), changing the Producer model or prompt strategy, any change to decisions 1-8, any fal call over $3, and the final endpoint table. Bring raw responses, calls.jsonl rows and image URLs; the fal Agent cannot see the repo.
