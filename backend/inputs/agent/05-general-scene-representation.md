Change of direction from the project owner: stop patching this one loft scene. We need a scene representation
that GENERALISES to any room photo, "something like a 4D Gaussian Splat". Please check the catalog properly
before answering and say plainly if something does not exist.

What the representation must do:
- Input: one photo of a room (a few photos or a short video would also be acceptable if that is what it takes).
- Output: a complete scene we can render ourselves, in three.js / Spark, from an EXACT camera pose we choose,
  with no holes when the camera moves 20-40 degrees and 1-2 m off the original viewpoint.
- Metric or at least consistently scaled, so a product model can stand on the floor at real size.
- Exportable (splat .ply / .spz / .splat, or a mesh). A realtime video stream we cannot export does not work,
  because every shot must come from one scene with an exact camera path.
- A static scene is enough. "4D" (time-varying) is a bonus, not a requirement, unless the 4D models are the
  ones that give the best static completion.

What I already found, so you do not need to repeat it:
- Splat output today: only speridlabs/idol and fal-ai/sam-3/3d-objects, both single OBJECTS, not scenes.
- fal-ai/vggt-1b: images or video -> depth, camera poses, coloured point cloud (not a splat, no hole filling).
- microsoft/moge-3: one image -> single-view mesh with holes (what we use now).
- The "worlds" category (alibaba/abot-world-0, robbyant/lingbot-world-2, minimax/h3-max/reference-director):
  realtime video, no export.
- A catalog search for "4D gaussian splatting" returns nothing.

Questions, 2-5 lines each:
1. Is there ANY endpoint on fal that outputs a scene-level 3D or 4D Gaussian splat (or another hole-free
   scene) from one image, a few images, or a video? Name it exactly, with its output format.
2. If not directly: what is the best chain on fal that generalises? For example a camera-controlled video
   model that orbits the room from the one photo, then fal-ai/vggt-1b on those frames for poses + points.
   Which video model on fal keeps a static scene most 3D-consistent under camera motion, and can VGGT's
   output be turned into a splat or mesh without training a splat ourselves?
3. Are any feed-forward scene-splat models (the kind that take 1-N images and return Gaussians in seconds)
   deployable on fal Serverless tonight, and is that realistic for one developer in ~16 hours?
4. Does any of these give metric scale and a known camera for the input photo, or would we still align it
   to MoGe-3?
5. Your recommendation: go for a general representation now, or keep the current MoGe mesh + room shell and
   say openly on stage that the set is single-view? What is the cheapest experiment (endpoint, inputs,
   rough cost) that would tell us in under an hour whether the general route works?
