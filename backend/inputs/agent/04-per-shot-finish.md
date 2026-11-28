Per-shot finish is built and the first run is back. Attached: one video (raw grey render on the left, finished
on the right, frame numbers burned in, with the generated sound) and one image (frames 71 and 72 of each).

What ran: the same 5 s grey-box test as before (shot 1 = frames 0-71, a 40 degree orbit; hard cut; shot 2 =
frames 72-119, a push-in). The raw mp4 was split into two clips, frame-accurately. Each clip went to
minimax/h3-max/3d-to-video on its own, 480P, with IDENTICAL inputs: reference_image_urls = [the loft plate
only], prompt = "Grey-box previs of the loft living room shown in the reference image. The lighter box standing
on the floor is a stand-in for the product: a modern armchair upholstered in tan leather, about 0.9 m tall."
Requests 01a22141 (orbit, 3 s) and 01a22140 (push, 2 s). There is still no product photo, so no product reference.

Measured:
- Both short clips were accepted unpadded and came back with exactly the frames sent (72 and 48, 24 fps, 832x480).
- Joined locally, the cut is on frame 72 in both raw and finished: offset 0 frames (one call for the whole clip
  gave 8 and 14 frames late).
- The camera is followed in both shots (orbit and push-in both visible).

Problem, visible in the attachments: the two shots do not match each other.
- The armchair changes at the cut: smooth tan leather with lighter legs in shot 1, a tufted, suede-looking shell
  on black legs in shot 2.
- The room changes too: shot 1 has hard warm sun patches on the floor, shot 2 has soft even light; the chairs
  behind the product differ in number and style.
So per-shot calls gave exact cuts and lost consistency across shots, which is our second stage claim.

Questions, 2-4 lines each:
1. With a real product cut-out as the first reference in every call (plus the plate), how much of this drift
   would you expect to remain, in the product and in the room and lighting? Is that enough on its own?
2. Would you chain: finish the hero shot first, then pass one or two of its frames as extra references to
   every other shot? Which frames, in what order among the references, and does that risk the model treating
   the frame as a keyframe again and ignoring the camera, as the lone plate did?
3. What should the shared prompt pin down so separate calls agree (time of day, light direction, materials,
   the furniture that is in the set)? It must stay free of camera words.
4. The alternative is one call for the whole clip (consistent by construction) and fixing the late cuts
   afterwards. Is there a reliable way to make the single call cut on time, for example a few black or
   duplicate frames at each cut, or longer shots? Or is per-shot plus strong references the better bet?
5. Anything wrong with a 2 s or 3 s clip as a single call (quality, motion), beyond the 5 s minimum billing?
