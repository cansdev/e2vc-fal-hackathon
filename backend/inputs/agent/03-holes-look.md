Please LOOK at the attached image before answering. It is one frame of our raw three.js render (photo look),
camera rotated about 20 degrees off the plate photo's viewpoint. The owner of the project does not like how
it looks and I agree.

What you are seeing:
- The set is ONE MoGe-3 mesh lifted from one room photo, photo-textured. Wherever an object hid the
  background in the photo (behind the chairs, the plant, under the coffee table) the mesh has a hole. Beyond
  the photo's left and bottom edge there is no geometry at all.
- I filled those holes in screen space: a depth-weighted pull-push pyramid takes colour from the far
  surfaces around each hole, then a soft darkening fades across the hole edge. Result: blurry smudges behind
  every object and a muddy band along the left and bottom where the set ends. The grey box is a placeholder
  for the product.

Context: on stage this textured view is the LIVE preview the audience sees while the camera moves. The
finish model (minimax/h3-max/3d-to-video) gets a separate grey-box version of the same frames, which now
follows the camera correctly, so this question is about the look of the live preview, not the finish input.
About 18 hours left, one developer.

Options I can see (from the fal catalog):
A. Layered set: make a clean plate with the furniture removed (google/nano-banana-2.1/edit, or an eraser
   such as fal-ai/object-removal or fal-ai/finegrain-eraser), run MoGe-3 on it with the same fov_x, and put
   that mesh BEHIND the first one so holes show real floor and wall.
B. Outpaint the plate before MoGe (fal-ai/flux-2-pro/outpaint or bria/fibo-edit-1.5/expand) so the set
   extends past the original photo and the void at the edges goes away.
C. Keep the depth-edge "curtain" triangles MoGe deletes (edge_threshold near 1) instead of having holes.
D. More views: fal-ai/qwen-image-edit-2511-multiple-angles to synthesise side views, then fal-ai/vggt-1b.
E. Give up on filling: keep the holes a flat neutral colour, or limit the live camera to a few degrees.

Questions, 2-4 lines each:
1. Looking at the image: what specifically makes it read as broken, in order of how much it hurts?
2. Which option (or combination, or something I have not listed) gives the best-looking live preview for
   the least risk tonight? Name the exact endpoint and the key parameters.
3. For option A: will two MoGe runs (original plate and clean plate) line up in depth and scale if I pass the
   same fov_x, or do I have to align them (floor plane, scale factor)? Which model keeps walls, floor and
   windows pixel-stable while removing furniture, so the two textures match at the hole edges?
4. Is there a fal model that does this directly: one photo in, a navigable 3D scene with the occluded parts
   already filled (layered or inpainted mesh / splat) out?
5. Until that is in: is a flat neutral hole better or worse than my blurred fill for an audience?
