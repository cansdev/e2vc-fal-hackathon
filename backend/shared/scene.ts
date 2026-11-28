// shared/scene.ts: types shared by server and web. Pure TS, no runtime deps.
// World: metres, right-handed, Y up, floor y = 0, subject at origin facing +Z.

export type Vec3 = [number, number, number];

export interface SceneManifest {
  version: 1;
  subject: {
    assetUrl: string;          // splat or GLB from fal-ai/sam-3/3d-objects
    proxyGlbUrl?: string;      // mesh used for shadows/picking
    realSizeM: number;         // longest bbox axis after scaling
    sourcePhotoUrl: string;
    // Applied to the raw model: scale, then rotation (Euler YXZ: rotationY, then tiltX, then tiltZ), then position.
    transform: { position: Vec3; rotationY: number; scale: number; tiltX?: number; tiltZ?: number };
  };
  set: {
    plateUrl: string;          // perspective image fed to MoGe-3
    glbUrl: string;            // simplified, floor-levelled mesh
    splatUrl?: string;         // Gaussian splat of a scene generated from a text prompt (server/sceneBuild.ts); the live photo-look view
    shellGlbUrl?: string;     // floor + wall planes with the clean plate projected on; sits behind glbUrl and shows through its holes
    // rollDeg: the photo's roll once the floor is level (position + target cannot express it).
    // Positive = camera up leans toward camera right. three.js: camera.lookAt(target); camera.rotateZ(-roll).
    photoCamera: { position: Vec3; target: Vec3; fovY: number; aspect: number; rollDeg?: number };
  };
  safeVolume: { maxYawDeg: number; maxPitchDeg: number; minDistM: number; maxDistM: number };
  referenceImageUrls: string[]; // passed unchanged to every finish call (<= 8)
}

// ---- Director output (LLM). Closed vocabulary, no coordinates. ----
export type Framing = "wide" | "medium" | "close" | "detail";
export type Anchor = "front" | "front34L" | "front34R" | "side" | "top" | "hero_low";
export type Move =
  | "static" | "orbit" | "dolly_in" | "dolly_out"
  | "crane_up" | "crane_down" | "bullet_time" | "push_through" | "to_next";

export interface ShotIntent {
  id: string;
  framing: Framing;
  anchor: Anchor;
  move: Move;
  durationS: number;           // compiler clamps: >= 1.5, total <= 15
  transitionIn: "cut" | "move";
  orbitDeg?: number;           // for orbit/bullet_time, clamped by safeVolume
  note?: string;               // mood line, used for finish/sound prompts
}

export interface Brief { text: string; mood: string; shots: ShotIntent[] }

// ---- Compiled shot list (deterministic). This is what renders. ----
export interface CameraKey { t: number; position: Vec3; target: Vec3; fovY: number }

export interface Shot {
  id: string;
  startS: number;              // absolute, frame aligned (k / fps)
  endS: number;
  keys: CameraKey[];           // t is relative to startS
  path: "linear" | "orbit";
  easing: "linear" | "ease-in" | "ease-out" | "ease-in-out";
  transitionIn: "cut" | "move";
  locked: boolean;             // true after user drags the frustum; compiler won't touch it
  source: ShotIntent;
}

export interface ShotList {
  version: 1;
  fps: 24;
  width: 1280;
  height: 720;
  totalS: number;              // <= 15 per finish call
  shots: Shot[];               // <= 32 per finish call
}

export const LIMITS = {
  finishMaxSeconds: 15,
  finishMaxShots: 32,
  finishMaxRefs: 8,
  minShotS: 1.5,
  fps: 24,
} as const;
