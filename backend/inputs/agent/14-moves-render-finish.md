Follow-up. The shot planner you specified is built and on the scene page: one chat call writes the plan in
fixed words, shared/plan.ts solves the cameras (direction, distance, lens, move) inside what the room can
show, in both 360 and stage scenes, and it outputs the same ShotList the exporter and finishShots read.
Verified on 3,888 word combinations per case; every frame inside the allowed region. Planner latency measured:
anthropic/claude-sonnet-5 5 to 15 s, google/gemini-3.8-flash 24.5 s on one try.

The owner now asks for three additions in the page, today. Please decide the architecture for each, briefly
(2-5 lines per question), and say where you are guessing.

A. Between two shots the user picks "cut" or "move from camera 1 to camera 2".
B. Render the grey-box video and play it in the page; download it.
C. Finish that render into the final video (minimax/h3-max/3d-to-video), play it in the page; download it.

My plan, correct it:
- A move join inserts a travel segment (default 1.5 s) from the end pose of shot 1 to the start pose of shot
  2, lens interpolated. A run of shots joined by moves is ONE TAKE. Cuts separate takes. One finish call per
  take, same references and same prompt for every take, joined locally (frame-exact cuts as measured).
- Grey-box: the existing studio renderer (set.glb in flat grey + the product's grey proxy mesh + contact
  shadow), 1280x720, 24 fps, H.264, one mp4 for the whole cut plus the ShotList json.
- Finish: the existing finishShots stage, changed to split at cuts instead of at every shot. Sound once on
  the joined clip (mirelo-ai/sfx2.0/video-to-video), only its audio muxed.

Questions:

1. Move joins. Is "one take = one finish call" right when a take holds two or three camera moves with a
   travel between them? Does 3d-to-video follow a long compound path (say 10 to 15 s: push-in, travel,
   orbit) as well as a single 3 s move, or does adherence fall off with length or with changes of direction?
   Would you cap a take's length or the number of moves in it?

2. The travel itself. Straight line between the two camera positions, or an arc around the product at
   changing distance? Constant speed through the join, or ease out of shot 1 and into shot 2 (a stop in
   between)? Which reads better and which does the model follow better? Sensible default and range for the
   travel time.

3. References for a GENERATED room. Order and count. Product reference: a clean render on white from the
   product mesh (we have front, front34L/R, side, back34, top). Room reference:
   a. stage scene: the generated still. Its viewpoint is the room photo's camera, and shots may start near
      it (a lone plate at a shot's viewpoint was used as a start keyframe in our first test; with the product
      reference first, the loft test followed the camera). Use the still, or something else?
   b. 360 scene: a 90 degree perspective crop of the panorama facing away from every shot, pitched 10
      degrees down. Or the whole equirectangular panorama? Or two crops?

4. The pinned prompt for a generated room, with no extra LLM call. Template I would send, identical for every
   take: "Grey-box previs of the room shown in the room reference image. <the prompt the room was generated
   from>. The light grey object on the floor is a stand-in for the product in the product reference image:
   <product name>, about <N> cm long, with exactly the same shape, proportions and label, standing on the
   floor with a soft contact shadow. Nothing else is in the room; add no objects." Fix the wording. The user
   can edit it in the page before paying.

5. Resolution and cost shown before the user pays. Default 480P or 768P for the page? Give the formula for
   one take with two reference images: seconds billed (minimum 5), rate, and the reference part. Earlier you
   said about $0.96 for a 5 s 768P take; our price table says $0.08/s = $0.40 plus reference tokens. Which
   number should the button show for 480P and for 768P?

6. Sound: default on or off in the page, and what text prompt when the plan only has a one-line mood?

7. Anything you would do to either file before the user downloads it (the raw grey render, and the finished
   clip): container, audio, frame rate, an upscale step? Or hand both over as they are?
