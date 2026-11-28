# Post-process: per-shot finish (branch `finish-shots`, 28 Nov)

The finish now gives frame-exact cuts and shots that match each other, tested at 480P on the two-shot grey
test with the GPU Poor cap as the product. Code is in `server/postprocess/`; it only adds files, plus two
lines in `server/cli.ts`.

Watch first: `renders/loft-cap/finish/test-orbit-grey_480P_shots_proof.mp4` (raw left, finished right,
frame numbers burned in, with sound).

## The recipe that works
1. Raw render: grey-box, with a grey proxy SHAPED like the product (not a box).
2. One finish call per shot (`minimax/h3-max/3d-to-video`), run in parallel, joined locally.
3. Identical references for every shot: a clean product image on white first, then the plate.
4. One identical prompt for every shot. It names the product and fixes the light, the materials and a closed
   furniture list. No camera words.
5. Sound once, on the joined clip. Only its audio is muxed onto our frames, so sound cannot move a cut.

## What we measured
| Test | Cut (raw / finished) | Camera | Shots match? |
|---|---|---|---|
| One call for the whole clip (earlier) | 72 / 80 and 86 | followed | yes |
| Per shot, [plate] only, armchair box | 72 / 72 | followed | NO: product and light change at the cut |
| Per shot + a frame of shot 1 as extra reference | 72 / 72 | BROKEN: shot 2 opens on that frame's viewpoint | yes |
| Same, with the frame cropped to the chair | 72 / 72 | broken the same way | yes |
| Per shot, [product render, plate], pinned prompt, cap | 72 / 72 | followed | yes, small drift in sun pattern and background chairs |

Why the last one works: a reference that shows the room from some viewpoint gets used as a start keyframe
(the same failure as the lone plate on the textured render). A product image on white has no room in it.

Other facts:
- 2 s and 3 s clips are accepted unpadded and come back with exactly the frames sent (24 fps, 832x480 at 480P).
- Each finish call takes about 60 to 70 s and is billed for at least 5 s ($0.25 at 480P by the price table).
- The fal Agent advised keeping the same seed; the endpoint has no seed input.
- Not yet checked at 768P.

## How to run
    npm install                                                    # adds ffmpeg-static (ffmpeg was not installed here)
    npm run stage -- productRefs "@inputs/product-refs-cap.json"   # free: 6 product views on white + grey proxy GLB
    npm run web                                                    # then, in another terminal:
    npm run export -- loft-cap test-orbit grey                     # free: raw grey render with the cap
    npm run stage -- finishShots "@inputs/finish-shots-cap.json"   # PAID on a machine without the cache

`.cache/` is gitignored, so the fal responses are cached only on the machine that ran them. Running
`finishShots` anywhere else pays again (about $0.55 for the two-shot test). The outputs are committed, so
there is no need to re-run just to look.

`finishShots` input: `render` (the exporter's json), `reference_image_urls` (URLs or local files),
`prompt`, `resolution` (default 480P), optional `sound`, `tag`, `padToS`, `chain` (kept for reference; do
not use it with room-context frames). It writes, next to the render in `finish/`: the finished mp4, a
`_proof.mp4`, a `_cuts.png` still sheet and a `.json` report with the measured cut frames and request ids.

## Where things are
- `server/postprocess/finishShots.ts`: split, finish per shot, trim, join, sound, proof, cut report.
- `server/postprocess/productRefs.ts`: product GLB -> reference images + grey proxy + scene.json transform.
- `server/postprocess/ffmpeg.ts`: ffmpeg wrapper, exact frame counts, cut detection.
- `products/gpu-poor-cap/`: the cap model (Meshy GLB) and `refs/*.png`.
- `scenes/loft-cap/`: NEW scene folder. `scene.json` reuses loft's `set.glb` and `shell.glb` and adds the cap
  as `subject` (grey proxy, scale 0.29332, so the cap is 28 cm long; that size is an assumption). No existing
  scene file was changed.
- `.gitattributes`: `*.jsonl merge=union`, so `calls.jsonl` and `agent.jsonl` merge without conflicts.
- `backend/CLAUDE.md`, "Measured so far": the same findings in short form. Its hard rule now says one finish
  call per shot.

## Open points for combining
- The scene side only has to provide a product-shaped grey proxy as `subject` in `scene.json`; the finish
  side only needs the product reference images and the plate.
- The cap lies on the floor at the origin, so the camera is low and the background is mostly chair legs.
  A table or plinth would look more like an ad.
- The studio keeps a GLB subject's own material in `look=grey`, so the grey proxy file is what makes the
  product grey. If the studio greys the subject itself, the proxy file is not needed.
- Longer ads: 5 shots take about the same wall clock as 2 (calls run in parallel) and cost at least $0.25 per
  shot at 480P, $0.40 at 768P.
