New topic: completing objects that were cut out of a scene splat. Two images attached: (1) a sofa after it was
segmented out of the room splat, moved and viewed from a new angle; (2) the still it came from, with the five
segmented objects tinted.

Where we are. A text prompt makes one still of a room (nano-banana-2.1). MoGe-3 lifts it to metric depth, a
camera-controls video sweeps +-30 degrees around it, VGGT recovers a camera for every 6th frame, and the room
is fused into a Gaussian splat without training (one flat Gaussian per still pixel, plus what the other frames
saw). Locally (RTX 4060, 8 GB) Grounding DINO + SAM 2 give a tracked mask per object in 42 views, each Gaussian
is voted an object id, and the splat is split into background + one splat per object. In the browser (Spark)
each object can be moved and turned. That all works.

Problem, visible in image 1: the object splat is a noisy shell. Only the sides the capture saw exist, surfaces
seen at a grazing angle are stretched streaks, there are holes, and bits of wall were voted into the object.
I want a refinement stage after segmentation that replaces each object's shell with a complete, dense shape
that sits in the same place, at the same size and orientation, and still looks like the object in the still.

My plan: fal-ai/sam-3/3d-objects per scene, one call. image_url = the still, mask_urls = our SAM 2 masks of the
still (one per object), pointmap_url = MoGe's point map of the still so its layout decoder works in our metric
camera frame. Take individual_splats and each object's metadata (rotation, translation, scale), map camera
frame -> world, and swap each noisy chunk for the returned splat. Keep our convex hull / box as the proxy.

Questions, 2-4 lines each:
1. Is that the right model for this job, or is there a better one on fal for "complete this masked object from
   a room photo and tell me where it sits"? Compare with Trellis 2, Hunyuan 3D v3.1 Pro, Rodin, Tripo and
   speridlabs/idol for this exact use: an object that is partly occluded, lit by the room, and must drop back
   into a metric scene.
2. Does any of those return a pose in the input camera's frame like SAM 3D's metadata, or would I have to
   register the result myself (to our noisy shell, by ICP or by matching silhouettes in the still)? If I have
   to register, which is more reliable for furniture: silhouette + depth in the still, or 3D to 3D?
3. pointmap_url: what exactly does it expect (array shape, units, axis convention, per-pixel XYZ or depth)?
   If you do not know from the documentation, say so and I will test it.
4. Partly hidden objects (the sideboard behind a plant, the plant pots behind each other): give the model the
   raw still with the mask, or first inpaint the occluder away, or crop the object onto white?
5. Seams: the completed object will be relit and slightly different from the room's baked light. Would you
   keep the captured Gaussians for the sides the camera saw and use the generated ones only for the unseen
   sides, or replace the whole object? How would you blend the two?
6. Is there a splat-native alternative that densifies the existing shell instead of regenerating the object,
   that I could run on an 8 GB local GPU in under a few minutes per object?
