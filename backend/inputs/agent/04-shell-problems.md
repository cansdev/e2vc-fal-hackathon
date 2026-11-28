Follow-up to the hole question. I built the room shell you recommended. Please LOOK at all six images
before answering; they are, in order:

1. `seam-f71`: live preview, camera ~20 deg right of the photo viewpoint, shell ON.
2. `radiator-f78`: live preview, camera ~30 deg left, closer, shell ON.
3. `radiator-crop`: 2x crop of image 2 around the chair and radiator.
4. `noshell-f78`: same frame as image 2 with the shell OFF (flat grey = holes in the MoGe mesh).
5. `shell-texture`: the texture projected on the shell = the plate with furniture erased
   (fal-ai/bria/eraser, mask_type automatic), then outpainted (fal-ai/flux-2-pro/outpaint, mode high;
   +700 px left, +300 right, +120 top, +300 bottom on a 1200x627 plate).
6. `mask`: the eraser mask. It comes from geometry, not segmentation: a plate pixel is masked when its MoGe
   surface is more than 6 cm above the fitted floor or more than 0.2 m in front of a fitted wall plane,
   then dilated 16 px.

How it is built: floor plane + 2 wall planes fitted from the MoGe mesh. The shell is a grid mesh where each
photo-camera ray leaves that room, pushed 8 cm farther so the MoGe mesh wins where both exist. The shell
texture is projected from the photo camera (with the outpaint's shifted principal point). The MoGe mesh keeps
its original photo texture.

Problems I can see. Tell me if you see others, and rank them by how much they hurt a live demo:

A. Chair-shaped patch on the radiator (image 3). Where the chair hid the radiator, the eraser painted plain
   brick, so the hole shows brick with a few ribs, inside a radiator.
B. Stripes on the floor behind the chair legs (image 3). Through the holes the shell shows erased floor
   (no shadow, lighter), next to mesh floor that still carries the chair's shadow and reflection.
C. Chair legs and other thin parts are dark, jagged and too thick (images 2, 3): the mesh's edge texels.
D. Faint blotchy patches on the open floor (image 1, lower left): the mesh floor and the shell floor
   interleave because the MoGe floor is noisy by a few cm.
E. Erased furniture leaves dark smudges on the rug in the texture (image 5), and the outpaint invents
   content (extra wall, a different view through the windows).
F. Windows are flat on the wall plane, so nothing moves behind the glass.

Questions, 2-4 lines each, concrete (endpoint + parameters, or what to change in the geometry):
1. A and E: is there a better way to get the clean plate so objects BEHIND the removed furniture are
   completed instead of replaced (radiator continues, rug stays clean)? A different eraser, a prompted edit
   on the masked region only, a tighter mask, erasing object by object?
2. B: should the MoGe mesh take its floor and wall texels from the CLEAN plate too (so both layers agree),
   keeping the original photo only on furniture? Or drop the mesh's floor/wall triangles entirely and let the
   shell be the only floor and wall?
3. C: best fix for edge texels on thin geometry: erode the mesh by a pixel or two, alpha-cut using a
   segmentation matte, or replace the furniture with something else altogether?
4. D: z-order between mesh floor and shell floor. Push the shell farther, snap near-floor mesh vertices onto
   the plane, or remove near-plane mesh triangles?
5. F: worth doing anything about the windows tonight, or leave them?
6. Given ~17 hours and one developer, which of A-F would you fix, in what order, and which would you leave?
