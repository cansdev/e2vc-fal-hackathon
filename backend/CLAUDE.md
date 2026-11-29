# CLAUDE.md: ZeroShot, formerly Coverage (fal x e2vc hackathon, Istanbul, submit Sun 29 Nov 09:00)

One product photo + a written brief -> a multi-shot ad where every shot comes from ONE metric 3D scene
with an exact camera path. Claims we must be able to show on stage: (1) exact camera control,
(2) consistency across shots. Everything below serves those two claims.

Read `docs/ARCHITECTURE.md` before changing structure. The decisions there are settled; do not
re-litigate them in code. If one seems wrong, stop and write the question down for the fal Agent chat.

## fal knowledge: look it up offline first (fast, cheap on tokens)
`docs/fal/README.md` indexes a local mirror of everything fal publishes (captured 28 Nov 2026): the 19
official fal skills fal Agent uses, published model routing, the full catalog (1,415 endpoints with prices),
exact schemas for our endpoints (`docs/fal/project-endpoints.md`), and all 523 pages of fal docs incl. the
Agent SDK. `docs/fal/` is gitignored and shared by hand; if it is missing, ask the user for the zip, or
fall back to the fal MCP. Open the index, then only the file you need. Prices and schemas drift: re-check live with the fal
MCP before spending.

## Asking fal Agent directly (free)
`npm run fal-agent -- ask "question"` (or `--file brief.md`, `--continue <response_id> "follow-up"`) sends
a question to fal Agent through the Agent SDK. Generation is blocked (review required, approvals rejected,
any model run cancelled) and the run prints its generation cost (expect $0). Transcripts are written to
`docs/fal/consults/` (local, gitignored). Use it for "is there a model on fal that..." and design questions;
treat its parameter claims as hints and verify against the schema. Visual judgement of outputs and paid
shootouts still go through the fal Agent chat (docs/HANDOFF.md).

## Hard rules
- FAL_KEY lives only in `server/` (.env, loaded with `import "dotenv/config"`). Never ship it to the browser.
- Before calling or changing any fal endpoint, read its schema via the fal MCP. Never guess field names.
- Endpoint IDs are exact. `microsoft/moge-3` (NOT fal-ai/moge-3). See table below.
- Every fal call goes through `server/fal.ts` -> logs endpoint, input, requestId, seconds to `calls.jsonl`
  and caches the response in `.cache/<sha256(endpoint+canonical input)>.json`. Demo mode replays the cache.
- Budget: $20 total across this repo AND the fal Agent chat. Ask the user before any single call > $3.
  The H3 Max finish at 1080P for 15 s is likely over $3. Dev finish runs use 480P or 768P.
- Finish is one call PER SHOT, joined locally (`finishShots`; ARCHITECTURE 13 reversed section 7 because one
  call per ad lands cuts 8 to 14 frames late). Every call gets identical references and prompt. Each call is
  billed for at least 5 s, so do not re-run shots casually; re-runs of unchanged shots come from the cache.
- Windows + PowerShell dev box: pass JSON to the CLI via files (`npm run stage -- moge "@inputs/x.json"`).

## Endpoints (schemas verified 28 Nov 2026)
| Stage | Endpoint | Key inputs | Pricing (public rules) |
|---|---|---|---|
| Subject | `fal-ai/sam-3/3d-objects` | image_url, prompt (DEFAULT "car", always set it), box_prompts/point_prompts, export_textured_glb, seed | $0.02 per unit |
| Product mesh | `fal-ai/hyper3d/rodin/v2.5` | image_urls (framed cut-out on white), tier Gen-2.5-High, geometry_file_format glb, material PBR, quality_mesh_option 50K Triangle, texture_delight true (since 28 Nov night, not yet run with it) | $0.40 per generation (+$0.80 HighPack) |
| Flat printed product | `google/nano-banana-2.1/edit` | prompt, image_urls (the flattened photo), resolution 4K, aspect_ratio nearest the sheet, thinking_level high, seed | token based |
| Product mesh (old) | `meshy/v7.1/image-to-3d` | image_url (framed cut-out on white), topology triangle, target_polycount 60k, symmetry auto, should_texture, enable_pbr false | $0.80 per generation |
| Subject (old, replaced by Meshy) | `fal-ai/hunyuan-3d/v3.1/pro/image-to-3d` | input_image_url (clean, single object, >50% of frame), optional back/left/right/top/bottom/45 deg views, face_count (default 500k) | $0.015 per unit (units per call not confirmed) |
| Set plate (optional) | `google/nano-banana-2.1/edit` | image_urls, prompt | token based, 1K default |
| Set geometry | `microsoft/moge-3` | image_url | $0.015/MP, rounded up, min 1 MP |
| Director | `openrouter/router` | model, prompt/system prompt (check schema) | per token |
| Finish | `minimax/h3-max/3d-to-video` | video_url (<=15 s, <=32 shots), reference_image_urls (<=8), prompt (<=2000), resolution 480P/768P/1080P (default 768P) | $0.05/$0.08/$0.16 per s at 480/768/1080, min 5 s, + reference tokens |
| Finish plan B | `minimax/h3-max/reference-to-video` | prompt (REQUIRED), duration (DEFAULT 5, set to clip length), reference_video_urls (raw render), reference_image_urls, prompt_expansion_mode | $0.05 per s (unit price) |
| Sound | `mirelo-ai/sfx2.0/video-to-video` | video_url, num_samples (DEFAULT 2, billed each, set 1), duration (default 10, set to clip length), preserve_speech=false, text_prompt, negative_prompt, seed | $0.010/s per sample until 13 Dec 2026 |

## Measured so far
- MoGe-3 on the loft test photo (1200x627): GLB 41 MB, 722k verts, 1.42M tris, glTF Y-up, camera at
  origin looking -Z, metres. Floor plane n=(-0.0167,0.9942,0.1063), d=1.438 -> camera 1.44 m high, 6.2 deg down.
  Mask was all white. PLY is a coloured point cloud, NOT gaussian splats. Logged wall clock 112 s (includes queue).
  Response (cached in .cache): fov_x 55.06, fov_y 30.47, intrinsics fx 0.959 fy 1.836 cx cy 0.5 (normalised).
- Set pipeline on that mesh (`npm run stage -- set "@inputs/set-loft.json"`, no fal spend): floor fit
  n=(-0.0165,0.9936,0.1115) d=1.460, photo roll 0.95 deg; cull removed 1,958 edge-on tris (MoGe had already
  cut long edges); simplified 1.42M -> 150k tris, 4.7 MB. Vertices reproject to their plate pixel within
  0.6 px; texture drift inside triangles <= 0.6 px, so the stored UVs are fine. Outputs in scenes/loft/.
  Visual check: `npm run web` -> http://localhost:5173/?scene=loft (overlay slider, difference blend).
- Shots + export (no fal spend): `shared/compile.ts` turns intents into keyframes; studio.html previews and
  exports. test-orbit = 120 frames, 5.000 s, H.264 High 1280x720 24 fps, keyframe on the cut, ~45 s to export
  headless. Two exports give the identical shot list; decoded frames match to ~47 dB PSNR (encoder noise), so
  the camera path is deterministic but the mp4 bytes are not bit-identical.
- Finish test 1, minimax/h3-max/3d-to-video, 480P, 5 s, textured render + [plate]: 60 s wall clock, output
  832x480 24 fps with an AAC audio track. Camera NOT followed (see ARCHITECTURE 13). Use `look=grey`.
- Finish tests 2 and 3, grey-box render, 480P: with no references (122 s) and with [plate] (69 s) the camera
  IS followed. Grey-box + plate is the working recipe. Cuts land 8 and 14 frames late, so frame-exact cuts
  need one finish call per shot joined locally (ARCHITECTURE 13).
- Per-shot finish (`npm run stage -- finishShots "@inputs/finish-shots-test.json"`, server/postprocess/finishShots.ts), same
  grey test, 480P, [plate] only: 2 s and 3 s clips are ACCEPTED unpadded and return exactly the frames sent
  (48 and 72, 24 fps, 832x480), ~68 s each. Joined locally the cut is on frame 72 in raw and finished: offset
  0. Camera followed in both shots. BUT the shots do not match each other: the armchair (smooth leather vs
  tufted, different legs), the light (hard sun patches vs soft) and the background chairs all change at the
  cut. Exact cuts are solved; consistency now needs a product reference in every call, then (fal Agent, not
  tested) one approved hero frame as a second reference and a word-for-word identical prompt that fixes light,
  materials and a closed furniture list. The Agent's "same seed" advice does not apply: the schema has no seed.
  Sound: mirelo on the joined clip, 5 s, 7 s wall clock, mono AAC; only its audio is muxed onto our frames.
- Hero-frame chaining (`chain` in the finishShots input; inputs/finish-shots-chain.json and -chain-crop.json):
  shot 2 was re-run with a frame of finished shot 1 as an extra reference, [hero frame, plate]. Look: FIXED,
  same armchair, same sun patches, same room. Camera: BROKEN at the start of the shot. Shot 2 opens on the
  hero frame's viewpoint instead of raw frame 72 and only then pushes in; the cut is still on frame 72 but
  barely changes the view. A crop of the hero frame (chair + floor + window slice) behaves the same. So a
  reference that shows the room from a shot's viewpoint is used as a start keyframe, the same failure as the
  lone plate on the textured render. Do not chain room-context frames. Compare
  renders/loft/finish/test-orbit-grey_480P_shots{,-chain,-chain-crop}_proof.mp4.
- WORKING RECIPE, real product (GPU Poor cap, Meshy GLB in products/gpu-poor-cap/, 28 cm assumed): raw grey
  render with a product-SHAPED grey proxy (scenes/loft-cap/, new scene that reuses loft's set), one finish
  call per shot, NO chaining, identical references [clean product render on white, plate] and one prompt that
  names the product and pins light, materials and a closed furniture list (inputs/finish-shots-cap.json).
  Result at 480P: cut on frame 72 in raw and finished, camera followed in both shots, the cap (black, white
  "gpu poor." lettering) and the warm sun on the oak floor match across the cut. Remaining drift is small:
  the sun-patch pattern and the background chairs differ a little between shots. Proof:
  renders/loft-cap/finish/test-orbit-grey_480P_shots_proof.mp4. Not yet checked at 768P.
- Product references are rendered locally from the GLB, free: `npm run stage -- productRefs
  "@inputs/product-refs-cap.json"` (server/postprocess/productRefs.ts, headless Chrome + three.js) writes six
  views on white plus the grey proxy GLB and its scene.json transform. A reference with no room in it cannot
  be used as a start keyframe, which is why this works where the hero frame did not.
- Holes in the set show a ROOM SHELL behind the mesh: fitted floor + wall planes textured with a clean,
  outpainted plate (ARCHITECTURE 14). Enabled by `"shell"` in inputs/set-*.json; costs one
  `fal-ai/bria/eraser` call (13 s) and one `fal-ai/flux-2-pro/outpaint` call (20-34 s) per distinct mask, then cached.
  The live orbit is a preview with gaps: no inpainting fill (tried and removed for cost, ARCHITECTURE 15).
- The live submit/poll path in server/fal.ts and the upload cache have now run for real and work.

- Product in the scene page (web/product.ts, web/productApi.ts; works in 360 and stage scenes): the product is an
  opaque mesh; Spark depth-tests the splats against it, so splat furniture in front hides it correctly (checked
  with the cap half inside the sofa of pano-living). 360 scenes light it with pano/pano.png as the environment
  map (quarter turn about Y; checked against the splat). Drag = the product lands on what is under the pointer
  (floor, desk: raycast against set.glb, looking just behind a front face for the top), Shift+drag lifts it,
  Height field / "On the floor"; ring = turn, size typed;
  every change is written to `subject` in scene.json, and a scene rebuild keeps that block (set.ts).
- Photo -> product (`npm run stage -- product "@products/<id>/input.json"`, server/product.ts): cut-out
  `fal-ai/birefnet/v2` (1.2 s) -> square on white -> `fal-ai/hyper3d/rodin/v2.5` (Hyper3D Rodin V2.5 Image to 3D,
  $0.40, returns `.glb` in `model_mesh.url`, saved as `source.glb`) -> simplify, normalise (bottom centre at origin,
  longest side 1, front +Z), grey proxy, reference renders.
  A GLB made elsewhere replaces a product's model for free: `npm run stage -- productGlb '{"id":...,"glb":...}'`
  (old files kept in products/<id>/previous-<time>/). The stickers product now uses Meshy_AI_AI_Sticker_Sheet.
  `"cutoutOnly": true` stops before the paid mesh call.

- Flat printed products (29 Nov, `npm run stage -- flatProduct "@products/<id>/input.json"`, server/flatProduct.ts): a sticker
  sheet through image-to-3D (Hunyuan, then a Meshy GLB) came back with garbled text. Now: the sheet's corners are found
  in the photo (Otsu + one fitted line per side; within 1 px of a hand fit on the e2vc sheet), the photo is warped
  flat, its true height / width comes from the perspective (1.351), ONE `google/nano-banana-2.1/edit` call at 4K
  makes a clean scan (46 s; every text on the sheet checked by eye, all exact), and the print goes on a thin upright
  card (12 triangles, 2048 px texture). `notes` in the input lists what is printed; the quoted texts also go into the
  finish prompt. The finish's product picture is the print itself, face on (`refs/print.png`, product.json
  `reference`). Compared on the same flattened photo: nano-banana-pro and gpt-image-2.6 were also exact (gpt more
  saturated), Topaz Text Refine kept the photo's grey paper and glare. products/e2vc-sticker-sheet/.
- Finish with the flat sticker sheet (office room, grey box, 768P, one take of 11 s, request 01a225de, 111 s, sound 01a225e0):
  camera followed, and the sheet's texts are legible in the close-up ("probably AI-generated.", "GPU RICH, SLEEP POOR.",
  "https://", "e2VC", "HALLUCINATING RESPONSIBLY", "Not Filmed", "Generated"); with the image-to-3D model they were garbled.
  renders/open-office-space-area-f78ced/finish/plan-c5d5326f44-grey_768P_shots{,_proof}.mp4; it is the film in the README.
- A preview is found again when its cameras match to within 2 mm and 0.01 degrees (29 Nov, web/shotsApi.ts): the same plan
  solved in another browser came out with fovY 12.2598 instead of 12.2597, got a new name, and its preview and final were
  hidden (a second paid final was made, plan-cc4bed4f2c). Each render's input.json now carries a hash of the rest of the state.
- Placing by words is repeatable (29 Nov, web/productApi.ts, web/product.ts): every placement that worked is written to
  `scenes/<name>/placements.json`. The same words then land on exactly the recorded pose when the live answer is on
  the same object (within 1.5 m, same facing; the "deepest point" of a 2 m board moved 67 cm between two window
  sizes). If the live search fails, takes over 25 s or finds nothing in the view, the recorded pose is used and the
  page says so. `"locked": true` on a record pins it. A sheet or card asked "on" a wall or board goes flat against
  it. Checked in the office room at three window sizes and looking away from the board: same pose every time.
- Scene page = the whole product now (docs/SCENE.md, "The scene page: room, product, shots, video"): planner +
  user cameras, cut or move joins, free preview render in the browser, paid final video from the page
  (`finishShots` makes one call per TAKE: cuts split, camera moves do not). The page shows a cost estimate
  before the user presses the button; the $0.56-per-call reference cost is the fal Agent's figure, unverified.
- Shot planner on the scene page: `openrouter/router/openai/v1/chat/completions`
  goes through `server/fal.ts` (queue) and accepts `response_format` json_schema. `anthropic/claude-sonnet-5`:
  8.3 s, 15.0 s and 5.1 s per plan, $0.0085 for 1,741 in + 502 out tokens. `google/gemini-3.8-flash`: 24.5 s on
  one try, so it is only the fallback. The plan is words only; `shared/plan.ts` makes the cameras.

- Movable lights on the scene page (docs/LIGHTING.md; web/lighting.ts, lightRig.ts, roomProxy.ts, lightsApi.ts,
  shared/lights.ts): lamps, spots and a sun the user drags, colours and dims, plus a dimmer for the room's own
  light; saved to `scenes/<name>/lights.json`. Live view: a white mesh of the room (stage: set.glb; 360: built in
  the browser from scene.ply) is lit with shadow maps and the splat view is multiplied by it, 79 fps with two
  lights. Grey preview: the same rig in white, real cast shadows (360 scenes then render the whole-room mesh
  instead of set.glb). Finish: the lighting in words in the prompt plus a relit room picture as the second
  reference (fal Agent advice, inputs/agent/16-movable-lights.md). No fal spend so far: whether the finish
  model FOLLOWS the lighting is NOT measured yet.
- Merged (lighting + room-objects branches, 28 Nov): the in-page previews (Room in grey, Room in colour,
  web/colourRender.ts) draw every frame through `lighting.render(cam, true)`, so the user's lights and shadows are
  in them too (checked: lamp shadow of the cap in a pano-living grey render); their colour stills for the object
  pictures are drawn WITHOUT the lights. Finish prompt, all three looks: the lights in words; the grey box also
  gets the relit room picture; Room in grey/colour get no room picture (it would become a start frame). A scene
  with `objects.json` adds its checked furniture list to the prompt and gives the object finder its labels
  (instead of Sonnet guessing from the room's description). The scene page's "move furniture" link opens
  objects.html; the split splats (`objects/*.ply`) are made by local-gpu/ and are NOT in git, so on another
  machine the link says the files are missing.

- Moved furniture reaches the scene page (28 Nov night; web/roomObjects.ts, `POST /api/objects/save`): the objects
  page saves every move into `objects.json` (transforms only; "Save room" saves at once). Once something is moved
  the scene page loads the room in pieces at their saved places instead of `scene.ply`, so the live view, product
  placement, lights and the "Room in grey" / "Room in colour" previews show the moves; the arrangement is part of
  those previews' names. Checked on screenshots of pano-living. NOT run: a preview render or a finish with moved
  furniture. The "Grey box" preview (room mesh) does not show the moves.

## Schema notes (fal MCP, 28 Nov, not yet measured)
- SAM-3 output has BOTH `gaussian_splat` (.ply, always) and `model_glb`: splat for looks, GLB as the proxy.
- `openrouter/router` has no JSON-mode / response_format input. Enforce JSON by prompt + validation + retry.
- Sound `preserve_speech` defaults to TRUE; the pipeline sets false.

## Who to ask
Claude Code (you): all code, repo changes, debugging, typecheck, single fal calls/schemas via MCP.
fal Agent chat (the user pastes URLs/logs there): visual judgement of outputs, model shootouts,
architecture or model-choice changes, hero generation with cost approval, final endpoint/cost table,
pitch visuals. See docs/HANDOFF.md.
Claude Code can also ask the fal Agent directly: `npm run ask -- "@inputs/agent/<file>.md" [--image=URL]`
(server/ask.ts, alpha SDK, one running conversation, log in agent.jsonl). It prepends "advice only, do not
spend" and never approves a pending request; anything the Agent wants to run goes to the user.
