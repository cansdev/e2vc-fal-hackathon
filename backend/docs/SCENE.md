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

Also free from `cache-shared/` (it writes `scenes/pano-living/`, 1,501,446 Gaussians, 102 MB). A new prompt
costs about $0.20 and takes 1 to 2 minutes. The viewer starts at the point the panorama was taken from and
can look in every direction; the same `scene.json`, `set.glb` and world frame as the sweep mode.

| Step | Model | File |
|---|---|---|
| 1. Prompt -> one 2048x1024 equirectangular panorama | `fal-ai/flux-lora` + a public 360 LoRA | `server/scenePano.ts` |
| 2. Close the left/right seam (24-column cross-fade, no model) | local | same |
| 3. Upscale 2x, keeping the wrap-around | `fal-ai/seedvr/upscale/image/seamless` | same |
| 4. Cut six 100-degree views (front, right, back, left, up, down); metric depth of each | `microsoft/moge-3`, six calls, `fov_x: 100` | same |
| 5. One scale per view from the 10-degree bands neighbouring views share | local | same |
| 6. Gaussians from each view's own 90-degree cube face; `set.glb` from the front view | local | same, `buildSet` |

Step 6 details that matter:
- Colour comes from the upscaled panorama at twice the depth resolution (1152 px per face).
- Evenly coloured 4x4 and 2x2 pixel blocks on one surface become one Gaussian, so plain walls stay cheap.
- `fillEdges`: the empty band the depth map leaves around every silhouette is handed back to the surface on
  either side, chosen by colour. Without it every plant and lamp has a halo of background colour.

Limits of this mode:
- Exact only from the centre. Walking shows a gap behind each piece of furniture, as wide as the parallax.
- The six depth maps are fitted with one scale each. In a room with little texture they disagree by more
  than a scale (the gallery test: floors tilted up to 15 degrees between views), which shows as steps at the
  view borders once you walk. `build.report.json` -> `views[].overlapAgreementP90overP10` is the measure.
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

## Not done yet

- The studio (shots, export) does not load `set.splatUrl` yet; a generated scene currently shows its mesh there.
- Product placement into a generated scene uses the same `subject` block as any other scene, untested here.
