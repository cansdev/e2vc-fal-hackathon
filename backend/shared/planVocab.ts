// shared/planVocab.ts: the words a shot plan is written in. No imports, so the server, the browser and the
// planner prompt all read the same lists. The planner (an LLM) only ever picks from these; code turns the
// words into cameras (shared/plan.ts).

export const FRAMINGS = ["wide", "medium", "close", "detail"] as const;
export const ANGLES = ["front", "front34L", "front34R", "sideL", "sideR", "back"] as const;
export const HEIGHTS = ["low", "eye", "high"] as const;
export const FOCUSES = ["center", "top", "base"] as const;
export const LENSES = ["wide", "normal", "tele"] as const;
// to_next: the camera glides from this shot's position to where the next shot starts; no cut, one take.
export const MOVES = ["static", "orbit", "dolly_in", "dolly_out", "crane_up", "crane_down", "to_next"] as const;
export const JOINS = ["cut", "move"] as const;

export type PFraming = (typeof FRAMINGS)[number];
export type PAngle = (typeof ANGLES)[number];
export type PHeight = (typeof HEIGHTS)[number];
export type PFocus = (typeof FOCUSES)[number];
export type PLens = (typeof LENSES)[number];
export type PMove = (typeof MOVES)[number];
export type PJoin = (typeof JOINS)[number];

export interface PlanShot {
  id: string;
  framing: PFraming;      // how much of the frame the product fills
  angle: PAngle;          // where the camera stands, relative to the product's front. L / R = the camera's own left / right
  height: PHeight;        // low = near the floor, eye = a little above the product, high = looking down on it
  focus: PFocus;          // which part of the product the camera aims at
  lens: PLens;            // the feel only; code solves the millimetres
  move: PMove;
  orbitDeg?: number | null;       // orbit only. Positive = the camera travels to its own right
  endFraming?: PFraming | null;   // dolly only: the framing the move ends on
  durationS: number;
  note?: string;          // one line for people; never used for geometry
  // How this shot is reached from the one before it. cut = hard cut. move = no cut: the camera travels from
  // where the previous shot ended to where this one starts, and the two shots become one take.
  transitionIn?: PJoin | null;
  travelS?: number | null;        // move only: seconds the travel takes (1 to 3; longer when the arc is long)
  // A camera the user placed by hand (double-click or drag in the 3D view). Its position is kept exactly;
  // `angle` and `height` are then ignored and the lens is solved for the framing at that distance.
  place?: { position: [number, number, number] } | null;
}

// placement: when the brief says where the product should be ("hang it on the bulletin board"), that instruction
// in a short sentence; the page places the product by it (web/product.ts placeByWords) before solving the shots.
export interface PlanBrief { title: string; mood: string; shots: PlanShot[]; placement?: string | null }

export const PLAN_LIMITS = { maxShots: 6, minShotS: 2, maxShotS: 6, maxTotalS: 15, fps: 24, travelS: [1, 3] as [number, number], travelDefaultS: 1.5 } as const;

/** What the planner is told about the scene, so it plans inside what the room can show. */
export interface SceneSummary {
  scene: string;
  kind: "stage" | "panorama";
  product: { name: string; sizeM: [number, number, number] };
  reachableAngles: PAngle[];
  reachableHeights: PHeight[];
  maxOrbitDeg: number;
  note: string;
}

/** Used when the planner cannot be reached, and as the "no brief yet" starting point. */
export const DEFAULT_BRIEF: PlanBrief = {
  title: "Three-shot reveal",
  mood: "calm, clean, product first",
  shots: [
    { id: "s1", framing: "wide", angle: "front", height: "eye", focus: "center", lens: "wide", move: "dolly_in", endFraming: "medium", durationS: 4, note: "Open on the room, move toward the product." },
    { id: "s2", framing: "close", angle: "front34L", height: "low", focus: "center", lens: "tele", move: "orbit", orbitDeg: 30, durationS: 3, note: "Travel across the product, close." },
    { id: "s3", framing: "medium", angle: "front", height: "eye", focus: "center", lens: "normal", move: "static", durationS: 3, note: "End on the front." },
  ],
};
