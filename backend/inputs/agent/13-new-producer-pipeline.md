Follow-up to your review answer (keep compile.ts/ShotList at f/24, one structured LLM call that writes the
existing Brief, doc in the browser, clamp then solve the lens, no "continuous", 4 shots, 2 s minimum). The
owner now wants the NEW PIPELINE written down so it can be built today. Please write it, do not just confirm
mine. Say where you are guessing. About 18 hours left, about $15.

What exists and works (do not redesign these):
- Scene page: prompt -> splat room, two kinds (360 panorama you stand inside; +-30 degree "stage" sweep).
  Each scene has scene.ply, set.glb (metric mesh for the grey-box render) and scene.json.
- Product: one photo -> fal-ai/birefnet/v2 cut-out -> fal-ai/hunyuan-3d/v3.1/pro/image-to-3d -> normalised
  mesh + grey proxy + six reference renders on white. It is placed and turned inside the scene by dragging;
  the result is the `subject` block of scene.json (position, rotationY, scale).
- Studio page: Brief (json intents) -> compileShots -> ShotList -> preview, frustum/path overlay, headless
  deterministic mp4 export (grey look). It renders set.glb; it does not load the splat yet.
- finishShots: one minimax/h3-max/3d-to-video call per shot, references [product render on white, plate], one
  pinned prompt (names the product, fixes light, materials and a closed furniture list), joined locally,
  frame-exact cuts, then mirelo sfx on the joined clip. The pinned prompt is hand-written today.
- Current intent vocabulary (shared/scene.ts): framing wide|medium|close|detail; anchor front|front34L|
  front34R|side|top|hero_low; move static|orbit|dolly_in|dolly_out|crane_up|crane_down|bullet_time|
  push_through; durationS; transitionIn cut|move; orbitDeg; note. Fixed lens today: fovY 32 degrees.

Please answer these seven, in order:

1. The pipeline, end to end, as numbered stages from "scene built and product placed" to "finished ad with
   sound". For each stage: input -> output, who does it (code, LLM, or which fal endpoint), dollars, seconds,
   and whether it runs live on stage or is pre-baked.

2. The Brief contract. Give the exact fields you would add to or change in ShotIntent (names, types, allowed
   values, defaults), and which of the current anchors and moves you would remove. Keep it small enough that
   one LLM call fills it reliably. Should the LLM pick a lens in mm, or only a framing and let code solve the
   lens?

3. Clamp then solve the lens, as an algorithm: the order of steps, what is clamped against what, the lens
   range you allow, and what the function reports back. Give the zone test for each of the two scene kinds
   in terms of what scene.json holds (photo camera pose; for a panorama, the panorama centre).

4. Your own place in the pipeline. The Producer's planning call could be (a) a plain
   openrouter/router/openai/v1/chat/completions call, or (b) you, through the fal Agent SDK. Where, if
   anywhere, should the fal Agent sit: live shot planner, pre-baked treatment writer, writer of the pinned
   finish prompt (you have the h3-cinematic-prompter skill), reviewer of finished shots (video understanding),
   or nowhere at run time? Give the latency you would expect for each role and say which roles are safe on a
   2 minute stage slot.

5. The pinned finish prompt and the references for a GENERATED scene. Today both are hand-made for the loft.
   For a generated room we hold the scene prompt, the still or the panorama, and set.glb. Who writes the
   prompt, from what, and what is the room reference image for a 360 scene (a shot's own viewpoint used as a
   reference is taken as a start keyframe and breaks the camera)?

6. Build order for the next 18 hours with hours per step, the line below which things get cut, and what must
   be frozen by when so two or three complete ads can be pre-baked before 09:00.

7. The first test to run, with pass/fail, and the 2 minute stage script: what is shown live and what is
   pre-baked.
