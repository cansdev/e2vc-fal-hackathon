New direction from the project owner. Please check the catalog and answer concretely; say plainly when
something does not exist.

The idea:
- The PRODUCT is real: the user gives a photo (or 3D model) of it.
- The SCENE is fully AI-generated: the user types a prompt for the scene, fal generates a 360 degree
  panorama of it, and that panorama is converted into a Gaussian splat the user can orbit in.
- The conversion step may use an external open-source model, run through ComfyUI on fal ("a ComfyUI fal
  extension").
- The final video still comes from minimax/h3-max/3d-to-video (grey-box render per shot + product-on-white
  reference + a room reference), which already works for us.

What I found before asking:
- No fal model has "panorama" or "equirectangular" in its name, and nothing outputs a scene-level splat.
- ComfyUI side (community, not fal's own): ComfyUI-fal-API (fal models as nodes inside ComfyUI),
  ComfyUI-fal-Connector (run a ComfyUI workflow on fal), and fal's own docs for deploying a ComfyUI
  workflow as a fal Serverless app (needs Serverless access on the account).
- Panorama-to-splat ComfyUI nodes: ComfyUI-DreamScene360 (one equirectangular panorama -> trained 3DGS .ply,
  multi-crop depth + global alignment + 3DGS optimisation), ComfyUI-SplatKit (panorama -> MoGe depth + a
  video model to fill disocclusions + SphereSfM -> a COLMAP dataset to train a splat), camera-comfyUI
  (SphereSplatSeed: panorama -> Gaussian sphere; also SHARP single image -> splat).
- Our account's Serverless access is unknown. Budget left about $16. About 18 hours. One laptop with an
  RTX 3050 6 GB.

Questions, 2-5 lines each:

1. Panorama generation on fal. Which model gives the best seamless 2:1 equirectangular 360 panorama from a
   text prompt today? A panorama LoRA on a FLUX endpoint, a general model prompted for "equirectangular
   360 panorama", something else? Exact endpoint, key parameters, the resolution you would ask for, and how
   to make the left and right edges meet.

2. ComfyUI on fal. Is there a hosted way to run an arbitrary ComfyUI workflow with custom nodes on fal
   WITHOUT Serverless access (an endpoint that takes a workflow JSON)? If Serverless is required, say so.
   Is ComfyUI-fal-Connector still a supported path?

3. Panorama to splat without ComfyUI or Serverless. Could this be done with model calls we already have:
   cut the panorama into 6-8 perspective views with known rotations, run microsoft/moge-3 on each, align
   their depth where they overlap, and write the points as small Gaussians? What would break (seams between
   views, scale, ceiling and floor)? Is fal-ai/vggt-1b useful when all views share one camera centre?

4. If the splat is built from ONE panorama, the scene is only correct from the panorama's centre. How far
   can the camera move (metres, degrees) before it falls apart, in your judgement, and does generating the
   scene ourselves let us reduce that (e.g. prompting for an open, sparsely furnished room)?

5. The finish needs a grey-box render and a room reference image. With a generated panorama scene: what
   should the room reference be (a perspective crop of the panorama looking the same way as the shot? the
   whole panorama?), given that a reference showing the room from a shot's viewpoint gets used as a start
   keyframe? And the grey-box has to come from geometry: is the per-view MoGe mesh enough?

6. Placing a real product into a generated scene: any fal model that helps match its scale and floor
   contact, or is that purely our own geometry (floor plane from the depth, product size from the user)?

7. Your recommended plan for tonight, as steps with endpoints and rough cost, and the one test that tells us
   in an hour whether the panorama route is worth it.
