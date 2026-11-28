First finish test is back and the camera was NOT followed. Two videos attached: first the raw render I sent
as video_url, second the model's output.

Call: minimax/h3-max/3d-to-video, request 01a2211f-b696-77c3-ab55-2129ae977bcd, resolution 480P,
reference_image_urls = [the loft plate only], prompt = "The plain grey box standing on the floor is a stand-in
for the product: a modern armchair upholstered in tan leather, about 0.9 m tall. The room is the loft interior
shown in the reference image. Flat grey areas are missing parts of the set, not objects: continue the same
room there (wooden floor, white brick walls, large windows)."

Raw render (verified with ffprobe: H.264 High, 1280x720, 24 fps, 120 frames, 5.000 s, no B-frames, keyframe
on the cut): shot 1 = frames 0-71, a 40 degree orbit at medium framing; hard cut; shot 2 = frames 72-119, a
push-in at close framing from the left.

Output (832x480, 120 frames, 5 s): no orbit and no cut. Its first frame has the composition of raw frame 72
(even the same grey hole shapes), then it is one slow push-in for the whole 5 s, roughly raw shot 2 stretched
from 2 s to 5 s. The grey holes stay grey for about the first 2 s and are then painted in. The box did become
a tan armchair and the room matches the plate.

Questions, 2-4 lines each:
1. Why would it drop shot 1 and stretch shot 2? Is there a minimum shot length, a rule about how different
   shots must be, or something in how I pass references or prompt that switches it from "follow the video"
   to "reference to video"? What should I change first?
2. Is a photo-textured raw render the problem, i.e. does it expect untextured grey previs to treat the video
   as a camera/layout guide? Would you send grey-box set + grey product instead?
3. Holes that stay grey at the start: fill them myself before the finish (how?), or is that a symptom of the
   same problem?
4. Should I switch to the plan B now (minimax/h3-max/reference-to-video with the raw render in
   reference_video_urls), or is there a better model on fal for "restyle this video, keep camera and cuts
   exactly"? I must be able to show exact camera control on stage.
