import { z } from "zod";

const Vec3 = z.tuple([z.number(), z.number(), z.number()]);

/** One camera frustum. World is Y-up, meters, subject centred at origin, floor at y=0. */
export const Frustum = z.object({
  position: Vec3,
  target: Vec3,
  fov: z.number().min(10).max(110),   // vertical degrees
});

export const Shot = z.object({
  id: z.string(),
  duration: z.number().positive(),
  start: Frustum,
  end: Frustum,
  move: z.enum(["static", "orbit", "dolly", "crane", "bullet_time"]),
  transitionIn: z.enum(["cut", "continuous"]),
  intent: z.string(),                 // one line, also reused in the finish prompt
});

export const ShotList = z.object({
  title: z.string(),
  totalDuration: z.number().max(15),  // finish model limit
  shots: z.array(Shot).min(1).max(32),
});
export type ShotList = z.infer<typeof ShotList>;
