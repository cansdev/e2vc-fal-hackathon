New work item, separate from the 360 panorama capture (another session is on that). Please suggest the
PIPELINE for: one phone photo of a real product -> a 3D object standing INSIDE our generated Gaussian-splat
room, which the user can move. Say plainly where you are guessing.

What exists today:
- Scene: text prompt -> still -> MoGe-3 metric depth -> orbit video -> fused into scenes/<name>/scene.ply
  (flat oriented Gaussians, no training). World frame: metres, Y-up, floor at y=0, product spot = origin.
  The same still also gives set.glb, a coarse metric mesh of the room (used for the grey-box render).
- Viewer: three.js + Spark (@sparkjsdev/spark 2.4, SparkRenderer + SplatMesh), OrbitControls.
- scene.json already has a `subject` block: assetUrl (GLB), proxyGlbUrl (grey proxy), realSizeM,
  transform { position, rotationY, scale }. Product reference renders on white come from the GLB locally.
- Finish: grey-box render (set.glb + product-shaped grey proxy) -> minimax/h3-max/3d-to-video per shot, with
  references [clean product render on white, room plate]. So the object must exist as a MESH in any case.
- One earlier product was made with Meshy outside fal. meshy/v7.1/image-to-3d on fal is $0.80 per object,
  more than a whole scene costs us; the owner wants something cheaper unless the quality gap is decisive.
- About $15 left, about 14 hours. Laptop: RTX 3050 6 GB. The user uploads the photo and types one number,
  the object's longest side in metres.

Questions, 2-5 lines each:

1. Photo -> textured GLB: your pick and one fallback among fal-ai/hunyuan-3d/v3.1/pro/image-to-3d,
   fal-ai/trellis-2, Tripo, Hunyuan rapid, meshy/v7.1. Dollars per object for each (the price list says
   "$0.015 per unit" for Hunyuan Pro and "$0.05 per unit" for Trellis 2: how many units is one generation?),
   and typical seconds per generation so the page can show an honest wait.

2. Settings for your pick. The object is seen at about 1/4 of frame height in a 1280x720 live preview and
   doubles as the grey proxy: generate_type, enable_pbr, face_count (default 500k is too heavy for a
   browser), or for Trellis 2 resolution, texture_size, decimation_target.

3. Cut-out first? Phone photos have busy backgrounds. Which endpoint keeps the product's shape exact: a plain
   background-removal model (which one) or google/nano-banana-2.1/edit "on white"? Any framing rule
   (object > 50% of frame, padding, square)?

4. Mesh or splat for the live preview? fal-ai/sam-3/3d-objects and speridlabs/idol return an object splat.
   Would an object splat sit better inside a splat room than a textured mesh, or is the mesh the right single
   asset since the finish needs one anyway?

5. Normalising the returned GLB: is it Y-up, is the front along a known axis, is it unit-scaled? Our plan:
   scale so the longest bounding-box side = the typed size, drop it so min-y = 0, let the user turn it.
   Anything better for finding "front" and "down" automatically (e.g. from the input photo's view)?

6. Making it look like it is IN the room, in the live preview only (the finish repaints everything later):
   a. Occlusion: mesh behind generated furniture that exists only as Gaussians. Does Spark depth-sort an
      opaque three.js mesh against splats correctly, or should set.glb be drawn as an invisible depth-only
      occluder?
   b. Contact shadow on a splat floor, which cannot receive a real shadow: blob/AO decal, or a shadow-catcher
      plane at y=0 with ShadowMaterial?
   c. Lighting: how to light the mesh so it matches the generated room cheaply (an environment map made from
      the still or from the panorama the other session is producing, or just a key light guessed from the
      prompt)?

7. Moving it: slide on the floor, turn, resize, each change saved to scene.json. For floor contact and "do
   not push it through the sofa", is raycasting against set.glb enough, or do you suggest something else?

8. Your pipeline, step by step with endpoints and cost per object, and the first test to run (what to look
   at, pass/fail) before building the upload page around it.
