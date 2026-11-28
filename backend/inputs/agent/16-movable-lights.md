# Movable lights: how do we get a chosen lighting into the finished video?

Context (unchanged): raw grey-box render (1280x720, 24 fps, matte grey room mesh + light grey product proxy)
-> `minimax/h3-max/3d-to-video`, one call per take, identical references [product on white, room picture no
shot looks along] and one identical prompt. Camera and cuts are followed. So far the prompt said "Match the
room's light and materials from the reference".

New: the user places lights in the 3D room (lamp = point light, spot, sun; colour, brightness, position,
on/off, plus a dimmer for the room's own light). We can now do three things with them, all free and local:

A. Render the grey-box video WITH those lights: real cast shadows of the furniture and the product, light
   falloff on the walls and floor, and the light's colour tinting the grey (for example a warm pool on the
   floor next to the product, the rest of the room dark grey).
B. Describe the lights in the prompt in plain words (colour, how bright, how high, how far from the product,
   that the room's own light is dimmed to N percent, where shadows fall).
C. Relight the ROOM reference picture with the same lights (the picture multiplied by the light and shadow
   rendered on the room's geometry from that picture's own camera), so the reference shows the room under
   the new lighting.

Questions (advice only, do not run anything):
1. Does `minimax/h3-max/3d-to-video` read shading in the input video as lighting (shadow direction, dark vs
   bright regions, coloured tint), or does it treat the video as geometry only and take all light from the
   prompt and references? Which of A, B, C actually steers the light, in your experience?
2. Is a coloured or very dark grey-box render a risk for camera following or for the product's colours
   (for example a blue-tinted grey product proxy turning the product blue)? Would you keep the grey video
   neutral (white lights only, shadows kept) and carry colour only in B and C?
3. For B, what wording works best for this model? Give a template for one to three lights.
4. For C, is a relit room picture safe as the second reference, or does a dark reference make the model
   output dark, noisy video? Any floor for how dark it may go?
5. Anything else that makes a user-chosen lighting hold across separate calls (one per take)?
