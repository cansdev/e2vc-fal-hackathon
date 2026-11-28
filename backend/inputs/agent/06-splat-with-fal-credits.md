Follow-up on the general scene representation. You confirmed fal has no scene-level splat endpoint. I then
searched the web and found models that do what we need, none of them hosted on fal:

- Apple SHARP (github.com/apple/ml-sharp, weights on Hugging Face apple/Sharp): one photo -> METRIC 3D
  Gaussian splat .ply in ~1 s on an A100; `sharp predict` also runs on CPU. Nearby views only, it does not
  invent hidden regions. Apple research licence.
- Tencent HY-World 2.0 (github.com/Tencent-Hunyuan/HY-World-2.0): one image -> navigable 3DGS or mesh,
  completes unseen regions. Open source, heavy.
- NVIDIA Lyra 2.0 (github.com/nv-tlabs/lyra): one image + camera path -> video -> feed-forward 3DGS/mesh.
  Built on a 14B video model.
- World Labs Marble API: one image -> complete splat world (SPZ/PLY). Hosted, but not fal, separate billing.

The project owner's question: HOW CAN THIS BE DONE WITH OUR FAL CREDITS? We have about $19 left of a $20
budget and roughly 16 hours. Developer machine: Windows laptop, RTX 3050 6 GB.

Please answer concretely, 2-5 lines each:

1. fal Serverless. Do ordinary fal credits pay for Serverless GPU time? Deploys need per-account approval:
   can you see whether THIS account is approved, and if not, how long does approval take in practice (is it
   realistic during a hackathon tonight)? Which machine type would you pick for SHARP and what is its
   per-second rate?

2. SHARP as a fal app. Sketch the minimal `fal.App`: machine_type, requirements, where the checkpoint is
   downloaded (setup), one endpoint taking image_url and returning the .ply as a fal File. Expected cold
   start, per-request seconds, and cost per splat including setup and idle (what keep_alive would you set)?
   Any known blocker (CUDA rasteriser build, licence, weights size)?

3. Your own sandbox. The docs say your Python sandbox can install packages, has outbound network, and
   commands run up to 600 s, at no charge. Could YOU run SHARP on CPU in that sandbox for one image
   (pip install from the repo, download the checkpoint, `sharp predict`, upload the .ply to the fal CDN)?
   If yes, what are the limits that could stop it (RAM, disk, checkpoint download size, CPU time)? Do not
   run it yet; just say whether it is feasible and what you would need from me.

4. HY-World 2.0 or Lyra 2.0 on fal Serverless: realistic tonight on an A100/H100 within ~$15, or not?
   Rough GPU-minutes per scene and the main risk.

5. Anything ALREADY on fal that approximates "complete the unseen parts" without Serverless: for example
   generating 2-4 extra views of the same room with an image model that keeps the room consistent
   (fal-ai/qwen-image-edit-2511-multiple-angles, google/nano-banana-2.1/edit with an explicit camera move),
   then fusing them with fal-ai/vggt-1b. Better or worse than the orbit-video route you proposed, and why?

6. Your recommendation for the next 2 hours given the budget: one path, the exact steps, the expected
   spend, and the pass/fail check.
