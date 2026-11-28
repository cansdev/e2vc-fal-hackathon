Two finishes of the same 15 s ad (one take, 4 shots joined by camera moves) in a generated 360 gallery room, both
with minimax/h3-max/3d-to-video at 480P. Image 1 and image 2 are contact sheets: raw preview on the left of each
pair, finished on the right, one frame per second (image 1: every half second).

Image 1, GREY-BOX preview + [product on white, one room picture (the oak-panelled wall)]: the preview is the
product on flat grey (in a 360 room our grey mesh only covers the panorama's front view). The finish invented an
oak-panelled room in every shot; the two large paintings and the bench the room has are gone; shot 1 is far
closer than the preview.

Image 2, COLOUR preview rendered from the Gaussian splat (walls, bench, paintings visible, but noisy: smeared
edges, blotches) + [product on white, 3 frames of that preview]: shot 1 did not follow the camera (it opens on a
wider view with a painting, like one of the reference frames: a reference used as a start keyframe again). From
about 4 s on the finish reproduces the noisy preview almost unchanged: the smears and blotches stay; it did not
turn the room photoreal.

The owner's idea for a common ground: use the colour render only to SEGMENT the room (paintings, bench, plant,
floor, walls, the product), and give the finish model a clean grey video where those segments are drawn as flat,
distinct regions: no splat noise, but the paintings and the bench are there, at the right place, every frame.

Please decide, 2-5 lines each, saying where you guess:
1. Is that the right common ground for 3d-to-video, or would you condition differently (depth or normal video
   from the splat, edges/line art, a desaturated and denoised splat render, render-to-real endpoints)?
2. Segmentation over a 15 s camera move: which fal endpoint(s), with text prompts per class and temporal
   consistency (fal-ai/sam-3/video? sam-3-1 video? per-frame sam-3/image?). Price for 360 frames at 1280x720.
3. How to draw the segmented frames for the finish model: flat grey levels per class? Keep the splat's
   luminance inside paintings (so the picture content survives) but flatten walls and floor? Outlines? What does
   3d-to-video read best, and how should the prompt name each region ("the darker grey rectangles are paintings")?
4. References: only the product on white? Is any room picture safe (not a frame of the video)?
5. Anything to fix in the camera itself: these shots use about 200 mm lenses from 2-3 m away (a 360 room keeps
   the camera near its capture point); is that hurting the finish?
6. The cheapest test that decides it, with pass/fail.
