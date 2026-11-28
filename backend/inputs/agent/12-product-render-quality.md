Side question from the project owner, on top of the object-in-scene pipeline you just suggested (which is now
built: the product mesh stands inside the 360 splat room, lit by the panorama as an environment map, with a
soft blob shadow, and Spark hides it correctly behind splat furniture).

The owner's words: "The product is the part that needs to look the best in the scene, so I want its rendering
to be special. The shadow, etc. should look ray-tracing quality on it."

Facts:
- Live view: three.js r187 + Spark 2.4 in the browser, laptop RTX 3050 6 GB. The room is a Gaussian splat
  (cannot receive shadows, has no normals). We also have set.glb, a coarse metric mesh of the room, floor at
  y = 0, and the room's 2048x1024 equirectangular panorama (8-bit sRGB, not HDR).
- Product: textured GLB from fal-ai/hunyuan-3d/v3.1/pro/image-to-3d with enable_pbr false (baked colour only),
  simplified to about 40k triangles, 1024 px texture.
- Final picture: each shot is a grey-box render repainted by minimax/h3-max/3d-to-video with references
  [clean product render on white, room plate]. So there are two places where "looks ray traced" could
  matter: the live preview, and the finished shots.
- About $14 and 13 hours left. Advice only, as before.

Questions, 2-5 lines each. Say plainly where you are guessing.

1. Where does the quality have to come from for the stage demo: the live preview, the finish, or both? If
   the finish repaints the product anyway, how much does preview lighting matter for the final shots?

2. Live preview, best achievable look for ONE hero object over a splat background. Rank these and pick:
   a. path-trace only the product (three-gpu-pathtracer) with the panorama as light and a shadow-catcher
      floor, composited over the splat view when the camera stops moving;
   b. real-time: a key light estimated from the panorama's brightest region, PCSS/VSM soft shadow on a
      shadow-catcher plane, plus baked or screen-space ambient occlusion;
   c. something else (baked contact-shadow texture from a top-down depth render, reflection of the room on
      the product from the panorama, a faint reflection of the product on a glossy floor).
   What breaks with a transparent shadow catcher drawn over splats, and how do you avoid it?

3. Light from an 8-bit panorama: is there a model on fal that turns an LDR panorama (or a single image)
   into an HDR environment map, or estimates the main light direction and colour? If not, what cheap
   inverse tone-mapping do you recommend so windows actually act as light sources?

4. Materials: is enable_pbr on Hunyuan (the extra $0.15) worth it so the product responds to light
   (roughness, metal, normal), or do baked-colour textures look better under an environment map? Would
   another model (Rodin 2.5, Trellis 2, Tripo) give visibly better materials for a hero product?

5. Image-space polish on fal: is there a relight / harmonise / "composite this object into this background
   with correct shadows" model that would take a rendered still (product over the room) and return a
   physically plausible version, usable as the hero frame or as an extra finish reference? Name endpoints
   and prices. Remember our finding: a reference that shows the room from a shot's viewpoint gets used as a
   start keyframe, so say how you would use such a frame without breaking the camera.

6. Finish: what in the prompt and references makes h3-max render the product with crisp contact shadows,
   correct reflections and no change of shape or label? Would a higher-quality product reference (path
   traced, with a ground shadow, on white) help or hurt?

7. Your pick for the next 3 hours: the smallest set of changes that makes the product visibly "special" on
   stage, in order, with cost.
