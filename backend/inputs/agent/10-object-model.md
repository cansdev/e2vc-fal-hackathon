Decision from the project owner: use the models you recommend, and do NOT use Meshy (it is $0.80 per
generation on fal). I am about to build: a photo of a real object -> textured mesh -> placed and movable inside
our generated Gaussian-splat room.

1. Confirm the pick for "one photo of a real product -> textured GLB": fal-ai/hunyuan-3d/v3.1/pro/image-to-3d
   as default and fal-ai/trellis-2 as fallback? If you would now choose differently (Tripo H3.1, Hunyuan
   rapid, anything cheaper that is good enough for a live preview plus grey proxy), say so.

2. Real cost per call. The price list says $0.015 "per unit" for Hunyuan Pro and $0.05 "per unit" for
   Trellis 2. How many units is ONE generation with the settings you recommend? Give dollars per object for
   each, from past runs if that is all you have, and say which it is.

3. Exact settings for a product that will be seen at about 1/4 of the frame height in a 1280x720 preview and
   used as a grey proxy for the finish: generate_type, enable_pbr, face_count (the default 500k is far more
   than a browser preview needs). For Trellis 2: resolution, texture_size, decimation_target.

4. The photo will be a phone picture, often with a busy background. Is a cut-out step needed first for
   Hunyuan? Which endpoint (you suggested google/nano-banana-2.1/edit "on white" before; is a plain
   background-removal model cheaper and safer for keeping the product's shape exact)?

5. Orientation and scale of the returned GLB: is the front of the object reliably along a known axis, is it
   Y-up, and is its size normalised (unit cube?) so I can scale it to the user's real size?

6. Typical time per generation, so the page can show an honest wait.
