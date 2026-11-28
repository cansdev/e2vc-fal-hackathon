New request from the owner, on the scene page: place the product by words, e.g. "hang this piece on the
billboard" (the cork board on the left wall of a generated office room), and allow full 3D rotation (tilt), not
only a turn about the vertical. Decide briefly (2-4 lines each), say where you are guessing.

What exists: each room has one generated still (the photo camera's view; for a 360 room the front view), a
metric mesh set.glb lifted from that still with MoGe (one vertex per pixel, so a pixel of the still maps
exactly to a mesh point by a ray from the photo camera), and the product as a normalised GLB (bottom centre at
the origin, front +Z, longest side 1). The planner is anthropic/claude-sonnet-5 via
openrouter/router/openai/v1/chat/completions.

My plan:
1. Sonnet (text only, cheap) reads the sentence plus the room's prompt and returns JSON:
   { target: "cork board" (a short noun phrase to find in the picture), mount: "hang" | "stand", note }.
2. A grounding model finds the target in the still and returns a point (or a mask whose centroid I use).
   Candidates: fal-ai/moondream3-preview/point (pointing), fal-ai/sam-3-1/image (text-prompted mask),
   fal-ai/florence-2-large/referring-expression-segmentation, fal-ai/evf-sam.
3. The page casts a ray from the photo camera through that pixel into set.glb: hit point + surface normal.
4. mount "hang": the product's thinnest axis is turned to the surface normal (its face outward, its far edge
   up), centred on the point, its back 2 mm off the surface. mount "stand": base on the point, upright.
5. Tilt: subject.transform gets tiltX / tiltZ (Euler YXZ with the existing rotationY), sliders in the page,
   applied the same way in the grey-box render.

Questions:
1. Which endpoint for step 2: most reliable for "find the cork board / the white sofa / the left desk" in a
   generated interior, cheapest, fastest? Point vs mask: is a mask centroid safer than a single point for a big
   flat object like a board?
2. Would you skip step 1 and send the user's sentence straight to the grounding model, or keep Sonnet to turn
   "hang this piece on the billboard" into "cork board" + "hang"?
3. A product hung on a wall in the grey-box render: anything the finish model needs (prompt words such as
   "pinned to the cork board"), or does the geometry carry it?
4. What else would break: a target not visible in the still (360 rooms: other directions), several matches.
