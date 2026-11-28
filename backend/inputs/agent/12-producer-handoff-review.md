Review request: the "Producer agent + camera frustums" handoff (HANDOFF-PRODUCER.md, docs/PRODUCER.md,
docs/CAMERA-UI.md, shared/camera.ts, shared/producer-tools.ts, prompts/producer.system.md, build steps P0-P7).
It was written without sight of the repo. I read it against the repo and ran its code. Below is what I found,
then eight architecture questions. Please DECIDE each one in 2-5 lines, and say plainly where you disagree with
my reading or are guessing. It is Sat 28 Nov 14:30; submission is Sun 29 Nov 09:00, so about 18 hours, one
developer plus coding agents, about $15 left.

State of the repo the handoff did not know about:
- Finish is ONE CALL PER SHOT (minimax/h3-max/3d-to-video), joined locally: cut on frame 72 raw and finished,
  camera followed, look matches across the cut with small drift (sun pattern, background chairs). Each call
  is billed for at least 5 s. 2 s and 3 s clips work; nothing shorter was tested.
- shared/scene.ts + shared/compile.ts already exist: intents (framing wide/medium/close/detail, anchor, move),
  compileShots() -> ShotList {startS, endS, keys, path, easing}, sampleShot/sampleFrame (frame f at t = f/24).
  The studio page, the headless mp4 exporter and finishShots all consume ShotList. Every measurement we have
  (deterministic export, 72/72 cuts) was made with that sampler. The studio already draws start/end frustums
  and path lines as a debug overlay.
- There is no application server. The "API" is three Vite dev-server middlewares; fal stages are CLI commands.
  No WebSocket, no SSE, no command/undo store exists.
- Scenes are now three kinds: a single-photo MoGe mesh (loft), a +-30 degree sweep fused into a splat
  (gen-living), and a 360 degree panorama splat "you stand inside" (pano-living; its scene.json still carries
  safeVolume maxYaw 30, maxPitch 15, maxDist 1.74 m). The real product is a 28 cm cap on the floor at the
  origin, not a 0.8 m armchair at z = -5 as in the handoff fixture.
- World frame (ARCHITECTURE 2): subject at the origin, photo camera on +Z. The handoff fixture uses the raw
  MoGe frame instead (camera at origin, subject at z = -5).

What running the handoff code showed (self-test 11/11 passes; these are outside what it tests):
- Vocabulary vs safe zone: of 210 combinations of framing x lens (14-200 mm) x angle, 88 fail validation on
  the handoff's own fixture and 112 fail on the real cap (every wide-lens close framing is under minDistance,
  "overhead" is over maxHeight at wide framings). The compiler never clamps; the model must find the valid
  region by trial inside 4 rounds.
- orbit_left moves the camera to +X (camera-right); truck_left moves it to -X (camera-left). Opposite senses.
- Orbits compile to 2 keys and the sampler takes the shortest arc: asked 190 -> travels -170, asked 270 ->
  -90, asked 360 -> 0 (static).
- framingMetrics.heightFill is clipped to the frame, so it is 1.00 for MCU, CU and ECU alike, while the
  system prompt tells the model to aim for "over 1.0 in CU/ECU".
- resolveContinuity translates position and target of the later keys by two different deltas. Example: a
  compiled "CU on the top, orbit 20" made continuous ends 2.1 m away aimed at the subject centre instead of
  0.9 m away aimed at the top, with no validation issue. It also rewrites LOCKED shots.
- "low" (-12 deg) and "ground" (-3 deg): ground ends up higher than low; both mostly clamp to minHeight.
- push_in with moveAmount 0 gives non-finite positions; focus {kind:"subject_part"} without "part" passes the
  JSON schema and throws; sampleDoc throws on an empty doc; framingMetrics ignores roll.
- toTake() emits a "cutFrom" key format. Nothing in the repo reads that format; the exporter reads ShotList.
  It also emits cutFrom for a "continuous" join.
- sampleAllFrames samples at (f + 0.5)/24; the existing exporter samples at f/24.
- The live schema of openrouter/router/openai/v1/chat/completions says it is an OpenAI-format passthrough to
  OpenRouter ("any field accepted there is accepted here") and that image parts in messages and the
  top-level image_urls both work. So P1 looks mostly answered by the schema.

Questions:

1. Scope. In ARCHITECTURE 12 you said, with about 20 h left: cut the director LLM first, hand-written shot
   templates, frustum gizmos as a debug overlay only. This handoff is a 16-tool agent loop with vision
   self-review, a server-owned doc with undo, SSE, a WebSocket render bridge, drag gizmos and a timeline
   editor. With 18 h left and scene + product placement still in progress, what is the smallest Producer that
   is worth showing on stage, and which of P2-P7 do you cut? Is your answer different from section 12, and why?

2. Where the doc lives. The handoff puts the CameraDoc, the tool executor and undo on a server, streams
   patches over SSE and renders previews through the browser over WebSocket RPC. The executor is pure
   TypeScript. Alternative: doc + executor + undo + preview all in the browser, and the server is only a thin
   proxy for the chat call (the key stays on the server). That removes the server store, SSE patches and the
   render bridge. Any reason not to do that for a single-user demo?

3. Two camera models. Options: (a) replace compile.ts/ShotList with camera.ts and port the exporter and
   finishShots; (b) keep ShotList as the one render format and write CameraDoc -> ShotList as the only export
   (drop toTake and sampleAllFrames, keep f/24); (c) drop camera.ts, extend the existing intent vocabulary
   (lens, azimuth, focus, more moves) and let the LLM write the existing Brief. Which, given that every
   measured result rests on the existing sampler?

4. Loop shape. Given the failure rate above and a 2 minute stage slot: keep "errors are returned, the model
   re-plans, 4 rounds", or switch to ONE structured call that returns style + all shots, with code clamping
   each shot into the valid region and reporting what it changed, and vision review only as an optional
   second call? Is the vision self-review worth its latency when framingMetrics already exists?

5. Safe zone. The handoff's zone is an azimuth wedge around the subject measured from the photo camera, plus
   distance and height, with no pitch limit (ARCHITECTURE 3 had +-15 deg). What should the zone be for each
   scene kind, especially the 360 panorama splat: a ball around the panorama centre? What radius is honest
   before parallax breaks? Should "overhead" stay in the vocabulary at all?

6. Continuous transitions and the per-shot finish. Two shots joined "continuous" are one unbroken camera
   move, but per-shot finish would send them as two calls and join them with no cut to hide the look drift.
   Should the finish unit be "the run of shots between two hard cuts" instead of the shot? Or should
   "continuous" be removed from the vocabulary for now?

7. Cost and shot length. The prompt offers "fast: 1-2.5 s" shots, the validator allows 0.75 s, the doc allows
   32 shots, and every shot is a finish call billed for at least 5 s. What cap on shot count and what minimum
   shot length should the Producer be given, and should the cost appear in the tool results?

8. Model and replay. Is "anthropic/claude-sonnet-5" a valid model id on that endpoint today, and is it the
   right pick for latency on stage against google/gemini-3.8-flash? For DEMO=1, the handoff caches LLM
   replies by (doc hash + event hash); preview images are not byte-stable between runs. Cache per chat call
   or per whole turn (replay the recorded tool calls)?
