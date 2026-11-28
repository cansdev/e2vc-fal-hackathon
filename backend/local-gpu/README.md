# Movable objects in a scene splat (local GPU)

Cut `scenes/<name>/scene.ply` into a background plus one splat per object, replace each object's noisy shell
with a complete object, fill the holes the objects leave, and move the objects in the browser.
Works for both kinds of generated scene: sweep (`sceneBuild`) and 360 degree panorama (`scenePano`).
Segmentation runs on this machine's GPU. Two steps use fal and are cheap: completion and the erase.

## From the scene page (any scene, one button)

The scene page's top bar has a furniture control for every room (server/objectsBuild.ts, web/objectsApi.ts):
**Split into furniture** for a room never split (paid, about $0.30 to $0.70, two clicks), **Rebuild furniture**
for a room whose `objects.json` is in git but whose `.ply` pieces are not on this machine, and **move furniture**
once the pieces are there. It runs every step below in order, shows the running step, and skips what is done.
The paid stages reuse their stored answers when their input has not changed (`labels/result.json`,
`sam3d/<variant>/<call>/response.json` whose files are fetched again from fal, `fill/clean*.png` with the mask
they were made from noted beside them), so a rebuild of a committed scene makes no paid call.
The same from the command line: `npm run stage -- objectsBuild '{"scene":"pano-living"}'` (`"fresh": true` redoes
everything). It needs the Python environment below; set `PYTHON_GPU` in `.env` if it is not at the default path.

## Run it step by step (from `backend/`)

    # once: a Python environment with CUDA PyTorch (about 5 GB; keep it outside OneDrive)
    uv venv %USERPROFILE%\.venvs\coverage-gpu --python 3.12
    uv pip install --python %USERPROFILE%\.venvs\coverage-gpu\Scripts\python.exe torch torchvision --index-url https://download.pytorch.org/whl/cu124
    set SAM2_BUILD_CUDA=0
    uv pip install --python %USERPROFILE%\.venvs\coverage-gpu\Scripts\python.exe -r local-gpu/requirements.txt
    set PY=%USERPROFILE%\.venvs\coverage-gpu\Scripts\python.exe

    # the scene must be built first (free for the committed test scenes; see docs/SCENE.md)
    npm run stage -- sceneBuild "@inputs/scene-capture-test.json"        # gen-living (sweep)
    npm run stage -- scenePano "@inputs/scene-pano-test.json"            # pano-living (360)

    %PY% local-gpu/segment_objects.py gen-living                         # GPU, ~40-60 s: find and mask the objects
    %PY% local-gpu/split_splat.py gen-living                             # ~10 s: background + one splat per object
    %PY% local-gpu/label_sheet.py gen-living                             # numbered contact sheet of the objects
    npm run stage -- objectsLabel "@inputs/objects-label-gen-living.json"         # PAID (per token): a vision model
                                                                         # checks each name and marks fixtures
    %PY% local-gpu/prepare_sam3d.py gen-living                           # masks + point maps for completion
    npm run stage -- objectsComplete "@inputs/objects-complete-gen-living.json"   # PAID: fal-ai/sam-3/3d-objects
    %PY% local-gpu/place_sam3d.py gen-living                             # completed objects back into the scene
    %PY% local-gpu/prepare_sam3d.py gen-living --retry                   # zoomed single-object calls for what failed
    npm run stage -- objectsComplete "@inputs/objects-complete-gen-living.json"   # PAID only for the new retry calls
    %PY% local-gpu/place_sam3d.py gen-living                             # again: fit, shadows, locks, parents
    %PY% local-gpu/fill_background.py prepare gen-living                 # mask of everything to erase
    npm run stage -- objectsErase "@inputs/objects-erase-gen-living.json"         # PAID: fal-ai/bria/eraser, $0.04 per image
    %PY% local-gpu/fill_background.py apply gen-living                   # filled background
    npm run web      # http://localhost:5173/objects.html?scene=gen-living

The first run downloads Grounding DINO base and SAM 2.1 hiera base+ from Hugging Face (about 1.2 GB).
The "Skipping the post-processing step" warning from SAM 2 is harmless.

## What each step does

| Step | File | What |
|---|---|---|
| Find objects | `segment_objects.py` | Grounding DINO, ONE text prompt per label. Sweep: on the still. Panorama: on 8 flat views cut from the panorama, masks projected back onto it and merged. Fixed things (`--fixed "radiator"`) are looked for too and never become objects |
| Mask them | `segment_objects.py` | SAM 2. Sweep: boxes on the still, propagated through every 6th frame of the capture video. Panorama: per view |
| Label Gaussians | `split_splat.py` | Sweep: project every Gaussian into every view, vote where visible, the still outweighs the video. Panorama: the id under the Gaussian's direction from the centre |
| Split | `split_splat.py` | `objects/background.ply` + `objects/<id>.ply` + the scene document `objects.json` |
| Complete | `prepare_sam3d.py`, `objectsComplete` stage, `place_sam3d.py` | `fal-ai/sam-3/3d-objects`, one call per image that shows objects (the still, or each panorama view): image + one mask per object + metric point map. Each result is posed, mapped to the world, rested at its shell's height, colour-matched, thinned to 200k Gaussians -> `objects/<id>.completed.ply` |
| Fill holes | `fill_background.py`, `objectsErase` stage | erase the objects from the scene's image (one call), continue the depth of the surfaces around each hole row by row and down to the floor, one Gaussian per erased pixel -> `objects/background.filled.ply` |
| Move | `web/objects.ts` | Spark: one `SplatMesh` per chunk in a group at the object's pivot; slide on the floor, turn about the vertical axis; box proxies for picking and an overlap warning. 360 scenes open standing inside the room |

## The scene document: `scenes/<name>/objects.json`

    { "background": { "splatUrl", "gaussians", "filled": { "splatUrl", ... } },
      "objects": [ { "id", "label", "splatUrl", "gaussians", "bbox", "pivot", "footprint": [[x,z]...],
                     "completed": { "splatUrl", "gaussians", "bbox", "silhouetteIoU", ... },
                     "transform": { "position": [x,y,z], "rotationY": radians, "scale": 1 } } ] }

An object is placed with `p' = pivot + position + rotY(rotationY) * scale * (p - pivot)`. "Save room" on the page
writes the places into `objects.json` (`POST /api/objects/save`, transforms only). Once something is moved, the
scene page loads the room in pieces at their saved places instead of `scene.ply` (`web/roomObjects.ts`): its live
view, its lights and the "Room in grey" / "Room in colour" previews then show the moves, and the arrangement is
part of those previews' names. The "Grey box" preview is drawn from the room mesh and does NOT show them.
A rebuild of the split starts from zero.
Page options: `&move=<id>:<dx>,<dz>,<rotDeg>;...`, `&select=<id>`, `&completed=0` (captured shells),
`&fill=0` (background with holes), `&yaw=<deg>` (360 scenes: turn the start view).

## Measured (RTX 4060 Laptop, 8 GB)

- gen-living (sweep): 5 objects (sofa, sideboard named `table-1`, two plants, floor lamp). Completion fit
  (silhouette overlap with our mask): sofa 0.78, sideboard 0.80, plants 0.63, lamp 0.50.
- pano-living (360): 13 objects found across the full circle; 9 completed in 6 calls, one lamp rejected by the
  fit check (0.20), three tiny pots too small to complete. Two of three radiators are recognised as fixed.
- `fal-ai/sam-3/3d-objects`:
  - `pointmap_url` wants float32 H x W x 3 in PyTorch3D camera axes (x LEFT, y UP, z forward), metres. With
    OpenCV axes the objects come back at the right place and size but upside down.
  - Pose: `X = (local * scale) @ R(quaternion as w,x,y,z) + translation`, row vectors. Reproduces the
    endpoint's own combined splat to under 1 mm.
  - A small pot can come back with 900k Gaussians: thin it.
- Asked for all labels in one prompt, the detector found only the sofa and the sideboard; one prompt per label
  finds everything.
- The splat rendered from the still's camera differs from `still.png` by 0.8/255: the camera maths matches
  `server/sceneBuild.ts`.

## Refinements (28 Nov, second pass) and what each one fixed

- Thin objects: masks were shrunk by 2 px before completion, which ate a lamp pole. A mask is now shrunk only if
  that keeps 70% of it. With the zoomed retry (image, mask and point map cropped together, up to 6x) the floor
  lamp of pano-living went from rejected (fit 0.20) to usable (0.40); every object of both scenes now completes
  (6 of 6 and 13 of 13).
- Size: completed objects are fitted to their silhouette (one scale + a shift in the image, kept only if the
  overlap improves, skipped for partly hidden objects). The sweep sofa: 2.19 m -> 2.43 m, fit 0.77 -> 0.87.
- Floor contact: rest an object on the floor height measured in the splat around it, not on y = 0 and not on
  its shell's lowest point (both pushed the sideboard into the floor and cost up to 0.15 of its overlap).
- Parts and passengers: "vase" also finds plant pots and split the plants. A detection inside a much larger one
  that reaches its bottom edge is a part of it and is dropped; one that touches its top stays (books on the
  sideboard). An object standing on another gets `parent`, is seated on its top, and moves with it.
- Locked: an object with no usable completed version would be `locked` (shown in place, not pickable). None
  is left in the two test scenes.
- Contact shadow: a soft dark patch of flat Gaussians under each completed object, part of its splat.
- Fill: round brush, erased colours blended into the original across the grown band; panoramas are erased in
  flat views (6 calls for pano-living instead of 1), which made the filled skirting line straight.
- Budget: a completed object keeps 200k Gaussians per metre of its largest dimension, at least 20k.

## Known limits

- The fill is a single surface behind each object, painted by an eraser model that does not know the room in
  3D: a faint outline remains where the smooth fill meets the textured wall.
- Completed objects are regenerated, so they differ a little from the capture.
- Things on a window sill or another fixture have no parent (the sill is background); a child moved on its own
  snaps back to its place on the parent the next time the parent moves.
- Names: the detector's labels are guesses. The `objectsLabel` stage (`openrouter/router/vision`,
  google/gemini-3.8-flash, needs `reasoning: true`) corrected every wrong one on both test scenes: "table" ->
  "sideboard", "lamp" -> "floor lamp" / "table lamp", and the radiator the detector took for a sideboard is
  marked `fixed` (shown in place, not movable, not listed as furniture). Run it BEFORE completion: its result
  is not re-applied if `split_splat.py` is run again.
- `finishShots` takes `"objects": "scenes/<name>/objects.json"` and adds the checked names and sizes to the
  finish prompt as a closed list. Not yet tested against the finish model.
- Moving objects changes this page only. The grey-box render and the finished video do not read
  `objects.json` yet.
- Lights (the "Light" button, docs/LIGHTING.md) work on this page too: moved objects are lit and cast shadows
  where they stand.
