A finish failed on a 360 room and the owner wants to change the recipe. Decide briefly (2-4 lines each), and
say where you are guessing; this goes against two of our earlier measured findings, so be explicit.

What happened (renders/calm-modern-gallery-space-360-72dc1c, 480P, one 15 s take of 4 shots joined by moves):
- The grey-box preview was almost empty: in a 360 room set.glb covers only the panorama's FRONT view, and these
  cameras looked elsewhere, so the video is the grey product on flat grey, no room at all.
- References were [product render on white, one panorama side view (the oak-panelled wall)]. The finished video
  shows the oak wall behind the product in EVERY shot; the two large paintings the room has are gone; in the
  first 2.5 s the camera was not followed (the product is shown far closer than in the preview).

The owner asks for:
1. A colour preview: render every frame from the Gaussian splat (what the scene page shows: real walls,
   paintings, floor) plus the product's textured mesh, instead of the grey box. Same cameras, 1280x720, 24 fps.
2. Instead of one room picture, give the finish model a few frames of that preview as references.

Our earlier findings (loft, single-photo set):
- A photo-textured preview + the plate as the only reference: the camera was NOT followed (the plate was used as
  a keyframe). Grey-box + plate: followed. Grey-box + [product on white, plate], one call per shot: followed, and
  that is our working recipe.
- A finished frame of shot 1 as an extra reference for shot 2: shot 2 opened on that frame's viewpoint (used as
  a start keyframe), even when cropped.

Questions:
1. Colour (splat) preview vs grey-box for minimax/h3-max/3d-to-video: will it follow the camera from a full-colour
   video as well as from grey? Is "3d-to-video" the right endpoint for a video that already looks like the room,
   or is there a better video-to-video endpoint on fal for "keep layout, camera and content; make it photoreal and
   put the real product in" (fal-ai/ltx-2.3-quality/render-to-real, kling o3 video-to-video edit, something else)?
2. Frames of the preview as references: how many, chosen how, so that none becomes a start keyframe? (e.g. never
   the first frame of a take, a middle frame of each shot, crops?) Or drop room references entirely when the
   video itself carries the room's look?
3. The product in the preview: its textured mesh, or still the grey proxy with the product reference first?
4. Cost: each reference image adds tokens. With 1 product + 3 frames, what is a fair estimate per 15 s take at
   480P and 768P?
5. The prompt for a colour preview: what replaces "the video is a grey-box layout ..."?
6. A cheap first test (one take, 480P) to decide, with pass/fail.
