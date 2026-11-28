New plan for filling the hidden areas so a user can orbit the set live, for ANY room, using only fal models.
Please check it for flaws before I build it. The attached image is what a novel view looks like today: the
MoGe-3 mesh rendered ~30 degrees off the photo viewpoint, flat grey where there is no geometry.

Goal: complete the scene ONCE at prep time, in 3D, so the live orbit only renders. No per-scene rules about
what is furniture.

The loop ("render, inpaint, lift back"):
1. Render the current scene from a new camera we choose (e.g. 25 degrees left of the photo camera), plus its
   depth and a mask of pixels with no geometry.
2. Inpaint only the masked pixels with an image model.
3. Run microsoft/moge-3 on the inpainted image, passing our known fov_x, to get depth for the whole view.
4. Align: fit scale and shift between MoGe's depth and our rendered depth on the pixels that already had
   geometry, then unproject ONLY the previously empty pixels through our known camera and add them to the scene.
5. Repeat from 4-6 cameras inside the allowed range (left, right, higher, closer). Later views already see
   the earlier fills, so they stay consistent.

Questions, 2-5 lines each, concrete:

1. Is the plan sound? What is the most likely way it fails, and how would I see that early?

2. Step 2, which model. Compare for this job: fal-ai/flux-pro/v1/fill (image + mask), google/nano-banana-2.1/edit
   (no mask field, whole image regenerated), fal-ai/bria/eraser, fal-ai/object-removal/mask, any other fill /
   inpaint endpoint you would pick. I need the unmasked pixels left untouched and the fill to CONTINUE what is
   around the hole (a radiator continues, floor boards continue). Give the exact endpoint, the field names and
   the prompt you would use. Please fetch the schema rather than guess.

3. Step 2, mask shape. The holes are thin and ragged (see image). Dilate first? By how much? Fill the grey
   with something before sending (blurred neighbours, the mask colour)? Does the model need a minimum hole
   size or a particular resolution?

4. Steps 3-4, alignment. Is a single global scale + shift on depth enough between a MoGe run on a partly
   generated image and our existing geometry, or do I need per-region fits (e.g. one fit per connected hole,
   using the ring of valid pixels around it)? Should I fit in depth, inverse depth or log depth?

5. Which cameras, and how many? Is it better to take small steps (10 degrees at a time, many views) or to go
   straight to the limits of the allowed range (about +-30 degrees yaw, +-15 pitch)?

6. Output form. Add the new geometry as extra mesh patches, or as points/Gaussians? Which survives
   alignment error better visually?

7. A one-view go/no-go test: what exactly should I look at to decide in under an hour whether to continue,
   and what would it cost?

8. Is there a better fal-only way to reach the same goal that I am missing?
