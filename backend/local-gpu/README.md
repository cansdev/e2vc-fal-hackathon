# Movable objects in a scene splat (local GPU)

Cut `scenes/<name>/scene.ply` into a background plus one splat per object, replace each object's noisy shell
with a complete object, fill the holes the objects leave, and move the objects in the browser.
Works for both kinds of generated scene: sweep (`sceneBuild`) and 360 degree panorama (`scenePano`).
Segmentation runs on this machine's GPU. Two steps use fal and are cheap: completion and the erase.

## Run it (from `backend/`)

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
    %PY% local-gpu/fill_background.py prepare gen-living                 # mask of everything to erase
    npm run stage -- objectsErase "@inputs/objects-erase-gen-living.json"         # PAID: fal-ai/bria/eraser, $0.04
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

An object is placed with `p' = pivot + position + rotY(rotationY) * scale * (p - pivot)`. The page edits a copy
("Download objects.json"); it does not write it back to disk.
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

## Known limits

- The fill is a single surface behind each object, painted by an eraser model that does not know the room in
  3D: a faint outline or brightness step can remain, and in a panorama a filled skirting line can bend.
- Completed objects are regenerated, so they differ a little from the capture (the sweep sofa is 2.2 m long,
  its shell 2.9 m).
- Small things standing on a moved object (vases on the sideboard, the table lamp) do not move with it.
- Names: the detector's labels are guesses. The `objectsLabel` stage (`openrouter/router/vision`,
  google/gemini-3.8-flash, needs `reasoning: true`) corrected every wrong one on both test scenes: "table" ->
  "sideboard", "lamp" -> "floor lamp" / "table lamp", and the radiator the detector took for a sideboard is
  marked `fixed` (shown in place, not movable, not listed as furniture). Run it BEFORE completion: its result
  is not re-applied if `split_splat.py` is run again.
- `finishShots` takes `"objects": "scenes/<name>/objects.json"` and adds the checked names and sizes to the
  finish prompt as a closed list. Not yet tested against the finish model.
- Moving objects changes this page only. The grey-box render and the finished video do not read
  `objects.json` yet.
