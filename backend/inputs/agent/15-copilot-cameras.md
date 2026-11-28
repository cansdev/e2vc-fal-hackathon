One more addition from the owner, same page: the cameras should be CO-PILOTED. The user adds a camera by
double-clicking in the 3D view where the mouse is, can drag a camera, delete it, and the planner (the one chat
call that writes shots in fixed words) keeps working on the same list. Decide briefly (2-4 lines each), and say
where you are guessing.

What I intend to build:
- Double-click on the floor in the 3D view: a new shot whose camera STANDS at that point (default height so it
  looks about 12 degrees down at the product), aimed at the product, static, 3 s, medium framing by lens.
- Every camera has a handle in the room. Drag it: it slides at its height; Shift-drag: up and down. Click
  selects it (its card lights up), Delete removes it.
- A camera the user placed or dragged is "yours": its position is kept exactly. Its framing word still works
  (the lens is solved for it at that distance) and so does its move (orbit, push, crane start from there).
  A "give back" button returns it to the planner's words.
- "Change these shots" sends the whole list to the planner with each of your cameras marked as fixed; the
  reply is merged by shot id so your positions survive.

Questions:
1. A camera the user puts OUTSIDE the region the room can show (beyond the captured arc in a stage scene, or
   farther than the camera range from the centre of a 360 room): keep it exactly where they put it and show a
   warning, or pull it to the nearest allowed point? The preview shows grey holes out there; the finish model
   repaints from the grey-box mesh anyway.
2. What may the planner change on one of the user's cameras when asked ("make shot 2 tighter", "make it
   slower")? Framing, move and duration but never position? Or nothing unless the user names that shot?
3. When the user asks the planner for a whole new plan while some cameras are theirs: keep theirs in place and
   plan around them, or ask first, or replace everything?
4. Double-click semantics: is "the camera stands where I clicked, looking at the product" the right default,
   or should the click be what the camera LOOKS AT? One default, and what modifier (if any) gives the other.
5. Anything else you would call the minimum for this to feel like co-piloting on stage, that costs under an
   hour to build?
