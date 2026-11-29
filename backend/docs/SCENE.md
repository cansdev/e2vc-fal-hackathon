# Scene from a text prompt (28 Nov)

Text prompt in, `scenes/<name>/scene.ply` out: a Gaussian splat of a generated room, built once and then
treated as a fixed asset. The product (a real object, scanned to a mesh) is placed into it later; nothing the
user edits afterwards regenerates the scene.

## Run it

    cd backend && npm install
    npm run stage -- sceneBuild "@inputs/scene-capture-test.json"

That command is FREE and needs no fal key: the four fal responses for this test scene are committed in
`cache-shared/`, so only the assets are downloaded from the fal CDN (about 90 MB, about a minute). It writes
`scenes/gen-living/scene.ply` (1,244,371 Gaussians, 81 MB, gitignored) plus `set.glb` and `scene.json`.

A new prompt or seed is PAID, about $0.60: one image, one depth call, one 10 s video, one reconstruction.
Add your own `.env` with `FAL_KEY` for that.

## What it does

| Step | Model | File |
|---|---|---|
| 1. Prompt -> one wide 16:9 still of the room | `google/nano-banana-2.1` | `server/sceneCapture.ts` |
| 2. Metric depth of the still: floor, scale, product spot | `microsoft/moge-3` | same |
| 3. A 10 s video of that still along OUR camera path, one pose per frame, scene frozen | `minimax/h3-max/camera-controls` | same |
| 4. Cameras + depth for every 6th frame; compared with the path we asked for | `fal-ai/vggt-1b` | same |
| 5. Fuse into Gaussians and write the .ply | local, no GPU | `server/sceneBuild.ts` |
| 6. Grey-box mesh + scene file from the same still | local | `server/set.ts` (`buildSet`) |

Step 3's path is a coverage sweep, not a shot: the still's camera turned rigidly about the product spot,
0 -> -30 -> 0 -> +30 -> 0 degrees, lifted 8 degrees in the middle. Pose 0 is the still's own camera.
`camera_poses_scale` is 1 / (depth of the nearest content in metres).

Step 5 has two layers, both written as flat oriented Gaussians (surfels) sized to their neighbours:
- BASE: every pixel of the still lifted with MoGe's metric depth. Sharp and exact from the start view.
- FILL: what the other frames saw that the still could not (outside its frame, or behind what it saw),
  kept only if no other view can see through it, one point per 1.2 cm voxel.

There is no training step. A trained splat would be more complete; this takes under a minute and installs nothing.

## 360 mode: a room you stand inside

    npm run stage -- scenePano "@inputs/scene-pano-test.json"

Also free from `cache-shared/` (it writes `scenes/pano-living/`, 1,592,181 Gaussians, 108 MB). A new prompt
costs about $0.20 and takes 1 to 2 minutes. The viewer starts at the point the panorama was taken from and
can look in every direction; the same `scene.json`, `set.glb` and world frame as the sweep mode.

| Step | Model | File |
|---|---|---|
| 1. Prompt -> one 2048x1024 equirectangular panorama | `fal-ai/flux-lora` + a public 360 LoRA | `server/scenePano.ts` |
| 2. Close the left/right seam (24-column cross-fade, no model) | local | same |
| 3. Upscale 2x, keeping the wrap-around | `fal-ai/seedvr/upscale/image/seamless` | same |
| 4. Cut six 100-degree views (front, right, back, left, up, down); metric depth of each | `microsoft/moge-3`, six calls, `fov_x: 100` | same |
| 5. Fit the six depth maps together over the 10-degree bands neighbouring views share | local | same |
| 6. Gaussians from each view's own 90-degree cube face; `set.glb` from the front view | local | same, `buildSet` |

Step 5 is a joint fit, not one scale per view. The six depth maps disagree in shape as well as scale (in a
plain room one view's floor can sit 15 degrees off another's), so each view except the front gets a smooth
correction to its distances (log scale on a 5x5 grid of nodes) and all views are solved together until every
shared direction has one distance. The front view is not touched: the world frame and `set.glb` come from it.

| p90 / p10 of the distance ratio in the shared bands | one scale per view | joint fit |
|---|---|---|
| `pano-living` (textured room) | 1.10 to 1.57 | 1.02 to 1.04 |
| `calm-modern-gallery-space-360-72dc1c` (plain room) | 1.42 to 2.17 | 1.03 to 1.05 |

Step 6 details that matter:
- Colour comes from the upscaled panorama at twice the depth resolution (1152 px per face).
- Evenly coloured 4x4 and 2x2 pixel blocks on one surface become one Gaussian, so plain walls stay cheap.
- `fillEdges`: the empty band the depth map leaves around every silhouette is handed back to the surface on
  either side, chosen by colour. Without it every plant and lamp has a halo of background colour.
- `backing`: at every silhouette the farther surface is continued as a plane behind the nearer object (up
  to 80 px, about 7 degrees), in the average colour beside the edge, slightly darkened. From the centre it is
  never seen. Walking sideways uncovers it instead of a grey gap. It is a guess, not a picture, costs no
  model call, and adds about 6% Gaussians.

Limits of this mode:
- Exact only from the centre. About a metre of walking holds up; farther, the plain continuation behind
  objects runs out and thin things (lamp poles, chair legs) look rough from the side.
- After the fit the other views' floors still sit 1 to 9 degrees off the front view's and 1 to 7% off its
  height (`build.report.json` -> `views[].floorTiltDeg`, `floorHeightVsFront`). The product stands on the
  front view's floor, which is exact; far from the product spot the floor is not exactly y = 0.
- Softer than the sweep mode: 2048 px of panorama cover the whole sphere.

## World frame

Same as the rest of the project: metres, Y up, floor at y = 0, the product spot at the origin, the still's
camera on +Z. `worldFromCamera()` in `server/set.ts` is the single place that defines it, shared by the splat
and the mesh, so `scene.ply` and `set.glb` line up.

## Outputs, per scene

    scenes/<name>/scene.ply            the splat (standard 3DGS .ply, SH degree 0; loads in Spark and other viewers)
    scenes/<name>/set.glb              mesh of the still, for the grey-box render and floor contact
    scenes/<name>/scene.json           manifest; `set.splatUrl` points at the splat, `generated` holds the prompt
    scenes/<name>/build.report.json    counts, scale, what the fusion kept and rejected
    scenes/<name>/capture/             still.png, capture.mp4, frames.png, poses.json (the 240 poses sent), report.json
    scenes/<name>/status.json          progress, for a UI to poll

## Measured on the test scene

- Camera adherence: asked for +-30 degrees and 1.69 m of travel; recovered -25.5..+28.4 degrees; median
  error 10 cm and 2.4 degrees, worst 17 cm and 5.1 degrees. The video took 16 s to generate.
- The video model moved about 75% as far as asked (camera-path scale 3.76 m per VGGT unit against 5.01 from
  depth), so its idea of "nearest content" is farther than our 2nd-percentile depth.
- VGGT and MoGe disagree on the lens of the same still (about 78 against 84 degrees horizontal). The fusion
  maps "same pixel, scaled depth" between them, a per-axis scale, so planes stay planes. Depth agreement
  after that: p90/p10 = 1.04.
- 1,048,016 Gaussians come from the still, 196,355 from the other 42 frames.

## Known limits

- Coverage is close to what the still saw. The capture path keeps one pitch, so floor nearer than the still's
  bottom edge is never seen; behind furniture is only partly filled. A second clip that pulls back and tilts
  down would widen it (about $0.40 more per scene).
- The fill layer is soft: VGGT works at 518 px.
- 81 MB per scene. Nothing is compressed or thinned yet (near pixels are far denser than needed).
- The scene cannot be relit: lighting is baked into the splat.
- `prompt` gets a fixed suffix (`STYLE` in sceneCapture.ts): open floor, furniture against the walls, even
  light, nothing reflective, wide lens. Without it the capture and fusion degrade.
- The fal CDN keeps generated files for a limited time (at least 7 days); after that the committed cache
  cannot rebuild the scene.

## The scene page

    npm run web        # then open http://localhost:5173/scene.html

Type a description, choose "Room you stand in" (360, the default) or "Stage view" (the sweep), press Generate,
watch the build steps, then look around. Built scenes are listed and load for free; a prompt that was already
built is recognised and not paid for again.
- `web/scene.html`, `web/scene.ts`: the page. Splat rendering is Spark (`@sparkjsdev/spark`) inside three.js.
- `web/vite.config.ts`: `GET /api/scenes` lists scene folders; `POST /api/scene {prompt, mode}` starts
  `scenePano` (`mode: "room360"`, default) or `sceneBuild` (`mode: "stage"`) as a child process, one at a
  time, and the page polls `/<name>/status.json`. The fal key stays on the server.
- A 360 scene opens at the panorama's own viewpoint: drag to look, W A S D or scroll to walk, Q / E down / up.
  `?scene=<name>&yaw=<deg>&pitch=<deg>&step=<forward m>,<right m>` sets the view from the URL.
- The start view is the generated image's own camera and lens. With "stay inside the captured range" on, the
  orbit is limited to +-30 degrees, up to 10 degrees higher, and no farther back than the start; panning is
  off. Areas nothing captured show as neutral grey.
- `?scene=<name>&az=<deg>&el=<deg>&dist=<m>&free=1` set the scene and view from the URL.

## The scene page: room, product, shots, video (28 Nov)

    npm run web        # then open http://localhost:5173/scene.html

Four steps in the sidebar, one shown at a time: **Room** (pick or generate), **Product** (stand it in the
room), **Shots** (the cameras), **Video** (preview and final). A timeline of the shots sits under the 3D view.

Moving around: stage rooms orbit (drag); with "stay inside the captured range" off they also slide (right-drag)
and fly (W A S D, Q / E). 360 rooms look (drag), slide (right-drag) and walk (W A S D, Q / E, wheel).

### Product: your own 3D model
"Use your own 3D model" in the Product step takes a model made anywhere else: .glb, .gltf, .obj, .fbx, .stl,
.ply, .dae, .3mf, .usdz, .3ds, picked together with its .mtl, .bin and texture files. The page converts it to
one GLB with three.js's loaders and GLTFExporter (`web/modelImport.ts`: Draco and meshopt GLBs load too, the
Draco decoder is served from node_modules at `/vendor/draco/`; old materials become standard ones; lights and
cameras are dropped; "Z is up" stands CAD and 3D-print models upright, default for .stl and .3mf). The server
then prepares it like every product (`productModel` stage: normalise, simplify, grey proxy, reference renders).
Free, no model call. Tested: a GLB (the cap), a textured OBJ+MTL, a Z-up STL.

### Product: placing and turning
- Drag: resting on something, the product lands on whatever is under the pointer (the floor, a desk: raycast
  against set.glb, looking just behind a front face for the object's top). Lifted, it moves through the air at
  its height. Hung, it slides along its wall. Shift+drag lifts it. Turn, Tilt, Roll sliders (Euler YXZ, stored
  as rotationY / tiltX / tiltZ, the same in the grey render), Height field, "On the floor", "Upright".
- **Say where it goes** ("put it on the desk", "next to the bean bag", "hang it on the bulletin board"):
  `server/place.ts`. Sonnet turns the sentence into a findable noun (+ synonyms, which one, a relation: on,
  against, beside, in_front, under, above, and a phrase for the finish prompt); `fal-ai/sam-3/image` ($0.005)
  finds it in the room picture set.glb was lifted from (`set.plateUrl`); the page casts rays through the mask's
  deepest point and 80 inner points into set.glb, fits a plane, and places the product by the relation. About
  a cent and 5 to 8 s. Tested in the office room: desk (0.63 m), beside the bean bag, against the board.
  The shot planner can do the same: a brief that says where the product goes returns `placement`, and the page
  places it before solving the cameras. The phrase replaces "standing on the floor" in the finish prompt.
- One box, one button ("Say or click where it goes" / **Place it**): words -> found in the user's CURRENT VIEW
  (a screenshot sent with the request; works in every direction of a 360 room). No words -> the button asks for
  a click, and the product goes to the clicked spot: on it if it is flat, against it if upright. Free, no model
  call. Alt+click marks an object at any time; with words, SAM-3 gets that point as a prompt and the match under
  it wins. Clicks and found points are raycast against the splat (what the user sees) and set.glb.
- Limit: only what is in view; furniture tops seen exactly edge-on may be missing.
- Repeatable: a placement that worked is recorded in `scenes/<name>/placements.json` (words, object, pose). The same
  words land on exactly that pose again when the live answer is on the same object, and the record is the fallback
  when the live search fails, is slow (25 s) or finds nothing in the view. `"locked": true` pins a record.

### Product: a flat printed sheet
`npm run stage -- flatProduct "@products/<id>/input.json"` (server/flatProduct.ts) makes a product from a photo of
a sticker sheet, poster or card: corners found and photo flattened locally, one `google/nano-banana-2.1/edit` call
for a clean 4K scan of the print, then a thin upright card with the print on its front. No image-to-3D model, so
small text stays exact. `"print"` instead of `"photo"` takes a front-on picture and makes no model call.

### Shots: the user and the planner share one list
- Moves also include **Move to next camera** (`to_next`): the camera glides from its position to where the next
  shot starts, no cut, one take. On the last shot it falls back to static. Every camera has a **height slider**
  in its card (PageUp / PageDown too); on a planner's camera it makes the camera yours at that height.
- **Planner**: type what the ad should be. ONE chat call (`server/plan.ts`, `openrouter/router/openai/v1/chat/completions`,
  `anthropic/claude-sonnet-5`, strict JSON schema) answers in fixed words: framing, where the camera stands,
  height, lens feel, move, seconds, and cut or move into each shot. Never coordinates. Measured 5 to 15 s and
  about $0.009 a plan; the same request again is replayed from the cache. A second request changes the plan.
- **User**: double-click the floor to stand a camera there; C adds one where the view is; drag a camera's dot
  to move it (Shift: up / down); Del removes; Ctrl+Z undoes; Space plays; Esc leaves the shot camera. A camera
  the user placed keeps its position exactly (its words still apply: the lens is solved for the framing).
  The planner is told about it in words, keeps its id and may change its words but never moves it; the page
  puts the position back after every reply. One placed outside what the room can show turns red, with a
  warning and "Move it inside". Rules from the fal Agent: inputs/agent/15-copilot-cameras.md.
- **Cut or move** between shots (pill on the timeline, or in the shot's card). A move adds a travel: the camera
  arcs around the product from where one shot ends to where the next starts (1 to 3 s, at most about 30
  degrees a second, easing only next to a static shot). Shots joined by moves are one TAKE.
- `shared/plan.ts` turns words into cameras instantly: aim, pull the direction into what the room can show,
  pick the distance, solve the lens, shrink moves until every frame is inside; every change is listed with its
  reason. Checked: 3,888 word combinations in six cases, every frame inside; 432 timing cases, never over 15 s
  (shots shrink, then travels, then the latest moves become cuts).
- What the room can show: a stage room keeps the planner's cameras within `safeVolume` of the room photo's
  view; a 360 room within "Camera range" of the panorama's centre (default 0.8 m, a slider, not tuned by eye).
- Saved to `scenes/<name>/shots.json` (`{ text, brief, shotList, report, takes }`). `?nosave=1` keeps the page
  from writing it.

### Video
- **Colour preview (default, 28 Nov evening)**: rendered on the scene page itself from the Gaussian splat plus the
  product's textured model, through the exact shot cameras (`web/colourRender.ts`; the live view pauses, the
  splat sort is allowed to settle on every frame, longer after a cut). 360 frames took 26 s. Saved as
  `renders/<scene>/plan-<hash>-splat.{mp4,json}`. Why: the grey box only has set.glb, which in a 360 room covers
  the panorama's front view alone; the gallery's grey preview was the product on flat grey, and the finish then
  invented an oak-panelled room with no paintings. With a colour preview the finish gets [product on white, three
  frames of the preview at 20/50/80% of the ad, never within 18 frames of a take's start] and a prompt that says
  to keep everything the video shows. UNTESTED with the finish model: our earlier loft test had a textured
  preview break camera following (ARCHITECTURE 13). The fal Agent was out of daily quota, so not consulted.
- RESULT of the colour preview (gallery, 480P, request 01a222b1): shot 1 did not follow the camera (opened on a
  view like one of the reference frames), and from ~4 s the finish kept the splat's noise (smears, blotches). So:
- **Room in grey (default now)**: the same splat render, made greyscale and softened per frame (2D canvas filter),
  the product drawn plain mid grey. No room frames as references (they get copied as start views); instead
  pictures of the room's OBJECTS on white (server/objectRefs.ts): the grey render also keeps true-colour stills
  (`plan-<hash>-clay-c<frame>.jpg`, middle of each shot, max 4); when the user presses the paid button, Sonnet
  lists the room's objects from its prompt, `fal-ai/sam-3/image` ($0.005) finds them in the stills, up to 3
  instances per object from one frame, each cut out onto a 512x512 white square (`.obj-<name>.jpg`; the finish
  refuses pictures under 256x256, measured). Gallery: 3 paintings found, ~$0.09, 37 s. The prompt says every grey
  shape is part of the room, to be kept in place and given its real colours (from the object pictures), and that
  blur, smears, holes and broken edges are capture faults to clean up, not copy. First finish attempt failed on
  the size limit (fixed); a full finish with object pictures is UNTESTED. `renders/<scene>/plan-<hash>-clay.*`.
- Segmenting the room per object (the owner's idea) with `fal-ai/sam-3/video-rle` was tried once on the colour
  preview ("painting, bench, plant", $0.11, 60 s): it returns one merged mask per frame (row-major start/length
  runs, no class), and found something in only 112 of 360 frames (the last shot); it missed the bench in every
  close-up. Not used yet. The question for the fal Agent is in inputs/agent/18-segmented-grey.md (it was at its
  daily limit).
- **Grey-box preview (choice)**: the studio page renders the plan in a hidden frame of the scene page (grey look, set.glb +
  the product's grey proxy, 1280x720, 24 fps, WebCodecs), about 15 s for a 15 s ad on this laptop. Saved as
  `renders/<scene>/plan-<hash>-grey.{mp4,json}`; the hash covers the shots and the product placement, so an
  unchanged plan is not rendered twice. Play and download in the page.
- **Final (paid)**: `finishShots` now makes ONE CALL PER TAKE (cuts split the video, moves do not), joined
  locally, then sound. References: the product's white render least like any shot's view, and a room picture
  no shot looks along (360: one of the panorama's four side views; stage: the generated still). The prompt is
  the fal Agent's template filled from the room prompt (camera words removed) and the product; editable in the
  page. The page shows an estimate first: per take max(5 s, length) x rate + about $0.56 for the two pictures
  (fal Agent figure, not yet checked against a real charge), plus $0.01/s sound. Result, side-by-side proof and
  downloads in the page; files in `renders/<scene>/finish/`. `?replay=1` runs the finish in DEMO mode (cache only).
- Files: `shared/planVocab.ts`, `shared/plan.ts`, `server/plan.ts`, `web/shots.ts`, `web/video.ts`, `web/shotsApi.ts`
  (`/api/plan`, `/api/shots`, `/api/plan-render`, `/api/finish/prepare`, `/api/finish`, `/api/finish/status`, `/renders/*`),
  `web/studio.ts` (`?plan=` mode), `server/postprocess/finishShots.ts` (takes).

### Light
"Light" in the bar above the view: lamps, spots and a sun the user places, plus a dimmer for the room's own light.
They change the live view, the grey preview (real shadows) and the finish prompt and room picture. See docs/LIGHTING.md.

## Not done yet

- The studio (shots, export) does not load `set.splatUrl` yet; a generated scene currently shows its mesh there.
- Product placement into a generated scene uses the same `subject` block as any other scene, untested here.
