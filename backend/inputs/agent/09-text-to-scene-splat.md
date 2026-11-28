Clarification from the project owner: the END GOAL is "text prompt -> a Gaussian splat of a scene". The
360 panorama was only one suggested way to get there. Please compare the routes and pick the best one; say
plainly where you are guessing.

New constraint that opens options: a LOCAL GPU may be used for the conversion step, because this is only a
demo. Machine: Windows laptop, RTX 3050 6 GB VRAM, 16 GB RAM, 38 GB free disk. fal Serverless is not needed
and not assumed. fal model calls are fine (about $16 left). About 17 hours.

What the splat is for:
- A real product (user's photo -> 3D model) stands on the floor of the generated scene.
- The user orbits live around the product: about +-30 degrees and 1-2 m of camera travel, sometimes closer.
- Shots are then rendered grey-box and finished with minimax/h3-max/3d-to-video per shot. So besides the
  splat we need (a) some geometry for the grey-box render and floor contact, (b) a room reference image that
  no shot looks along, (c) consistent real-world scale.

Routes I can see. For each: quality, what breaks, whether it fits 6 GB, time to first result.

A. Text -> one image (fal) -> Apple SHARP locally (one photo -> metric 3DGS .ply). Nearby views only.
B. Text -> 360 panorama (fal-ai/flux-lora + a 360 LoRA) -> 6 cube views -> SHARP locally on each view,
   rotated by the known cube rotation and merged; or MoGe-3 per view written as Gaussians.
C. Text -> one image -> a camera-controlled orbit VIDEO of the static scene on fal -> fal-ai/vggt-1b for
   poses and depth -> TRAIN a real 3DGS locally (gsplat / nerfstudio splatfacto) from the frames. This is the
   only route that really sees behind things, if the video is 3D-consistent.
D. Text -> several consistent stills from different viewpoints (an image model) -> same reconstruction as C.
E. Something on fal I am missing that goes text -> 3D scene more directly (a world model whose frames we
   record and reconstruct, a text-to-3D model that does rooms, a depth-conditioned generator).

Questions, 2-5 lines each:
1. Which route gives the best-looking splat for our use (orbit +-30 deg, 1-2 m, product near the centre)?
2. Which route is most likely to WORK tonight on a 6 GB laptop, and what is the first thing that will fail?
3. For route C: which fal video model keeps a static interior most 3D-consistent under a slow orbit, and
   does any of them take an explicit camera path? How many frames and what resolution would you feed VGGT?
   Is training a splat from ~60 generated frames on a 3050 realistic (minutes, VRAM)?
4. For routes A/B with SHARP: would you merge six SHARP splats from a panorama, or is a single SHARP splat
   from one wide image of an open room simply good enough for +-30 degrees?
5. How should the scene be prompted so ANY of these routes holds up (open floor, furniture against walls,
   lighting, lens)?
6. Grey-box geometry and scale: from the same data, what do you use for the grey-box render and how do you
   fix real-world scale when the scene is generated?
7. Your pick: one primary route and one fallback, with the steps, endpoints, rough cost and a one-hour
   go/no-go test for the primary.
