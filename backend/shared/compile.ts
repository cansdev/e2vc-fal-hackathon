// shared/compile.ts: shot intents -> exact camera keyframes. Pure and deterministic (ARCHITECTURE 6):
// same intents + same scene -> the same cameras, every time. Used by the web preview, the export and the server.
import { LIMITS, type Anchor, type CameraKey, type Framing, type Move, type SceneManifest, type Shot, type ShotIntent, type ShotList, type Vec3 } from "./scene.js";

export interface CompileContext {
  subjectSize: Vec3; // bbox width, height, depth in metres; footprint centred on the origin, resting on y = 0
  photoCamera: SceneManifest["set"]["photoCamera"];
  safeVolume: SceneManifest["safeVolume"];
}

export const SHOT_FOV_Y = 32;
const MIN_CAMERA_Y = 0.12;
const FILL: Record<Framing, number> = { wide: 0.3, medium: 0.55, close: 0.9, detail: 1.8 }; // subject size / frame height
// Degrees relative to the photo camera's direction. Negative yaw = camera moves to image-left.
const ANCHOR: Record<Anchor, { yaw: number; pitch: number }> = {
  front: { yaw: 0, pitch: 0 },
  front34L: { yaw: -35, pitch: 0 },
  front34R: { yaw: 35, pitch: 0 },
  side: { yaw: 90, pitch: 0 },
  top: { yaw: 0, pitch: 45 },
  hero_low: { yaw: 0, pitch: -90 }, // clamps down to just above the floor
};
const EASING: Record<Move, Shot["easing"]> = {
  static: "linear", orbit: "linear", bullet_time: "linear",
  dolly_in: "ease-out", dolly_out: "ease-out", push_through: "ease-in",
  crane_up: "ease-in-out", crane_down: "ease-in-out", to_next: "ease-in-out",
};

const rad = (d: number) => (d * Math.PI) / 180;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const lerp = (a: number, b: number, s: number) => a + (b - a) * s;
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
const v3 = (v: Vec3): Vec3 => [r4(v[0]), r4(v[1]), r4(v[2])];

interface Pose { yaw: number; el: number; dist: number } // degrees, degrees, metres, about the subject centre

/** Total <= 15 s, <= 32 shots, each >= 1.5 s, every cut on a frame boundary. Returns frames per shot. */
function planFrames(intents: ShotIntent[]): number[] {
  let durs = intents.slice(0, LIMITS.finishMaxShots).map((i) => Math.max(LIMITS.minShotS, i.durationS));
  const sum = () => durs.reduce((a, b) => a + b, 0);
  if (sum() > LIMITS.finishMaxSeconds) {
    const k = LIMITS.finishMaxSeconds / sum();
    durs = durs.map((d) => Math.max(LIMITS.minShotS, d * k));
    while (sum() > LIMITS.finishMaxSeconds + 1e-9 && durs.length > 1) durs.pop();
  }
  const frames = durs.map((d) => Math.round(d * LIMITS.fps));
  const over = frames.reduce((a, b) => a + b, 0) - LIMITS.finishMaxSeconds * LIMITS.fps;
  if (over > 0) frames[frames.length - 1] -= over;
  return frames;
}

export function compileShots(intents: ShotIntent[], ctx: CompileContext, previous?: ShotList): ShotList {
  const [w, h, d] = ctx.subjectSize;
  const centre: Vec3 = [0, h / 2, 0];
  const diag = Math.hypot(w, h, d);
  const sv = ctx.safeVolume;
  const pc = ctx.photoCamera;
  const photoEl = (Math.atan2(pc.position[1] - centre[1], Math.hypot(pc.position[0], pc.position[2])) * 180) / Math.PI;
  const minDist = Math.max(sv.minDistM, 0.6 * diag + 0.2); // never inside the subject
  const maxDist = Math.max(sv.maxDistM, minDist);

  const toKey = (p: Pose, t: number): CameraKey => {
    const el = rad(p.el), yaw = rad(p.yaw);
    return {
      t: r4(t),
      position: v3([centre[0] + p.dist * Math.sin(yaw) * Math.cos(el), centre[1] + p.dist * Math.sin(el), centre[2] + p.dist * Math.cos(yaw) * Math.cos(el)]),
      target: v3(centre),
      fovY: SHOT_FOV_Y,
    };
  };

  const frames = planFrames(intents);
  const shots: Shot[] = [];
  let frame = 0;
  for (let i = 0; i < frames.length; i++) {
    const it = intents[i];
    const dur = frames[i] / LIMITS.fps;
    const startS = frame / LIMITS.fps;
    frame += frames[i];
    const endS = frame / LIMITS.fps;

    const kept = previous?.shots.find((s) => s.id === it.id && s.locked);
    if (kept) { shots.push({ ...kept, startS, endS }); continue; }

    // The set only exists near the photo viewpoint. Only "detail" hides enough of it to leave the safe volume
    // (a 16:9 "close" frame still shows wide strips of set either side of the subject).
    const tight = it.framing === "detail";
    const yawLim = tight ? 180 : sv.maxYawDeg;
    const pitchLim = tight ? 45 : sv.maxPitchDeg;
    const fit = (p: Pose): Pose => {
      const dist = clamp(p.dist, minDist, maxDist);
      let el = clamp(p.el, photoEl - pitchLim, photoEl + pitchLim);
      if (centre[1] + dist * Math.sin(rad(el)) < MIN_CAMERA_Y) el = (Math.asin((MIN_CAMERA_Y - centre[1]) / dist) * 180) / Math.PI;
      return { yaw: tight ? p.yaw : clamp(p.yaw, -yawLim, yawLim), el, dist };
    };
    const a = ANCHOR[it.anchor];
    const base = fit({ yaw: a.yaw, el: photoEl + a.pitch, dist: diag / FILL[it.framing] / (2 * Math.tan(rad(SHOT_FOV_Y) / 2)) });

    let poses: Pose[];
    switch (it.move) {
      case "orbit":
      case "bullet_time": {
        const want = it.orbitDeg ?? (it.move === "orbit" ? 40 : 90);
        const lo = tight ? base.yaw - want / 2 : Math.max(base.yaw - want / 2, -yawLim);
        const hi = tight ? base.yaw + want / 2 : Math.min(base.yaw + want / 2, yawLim);
        const n = Math.max(1, Math.ceil((hi - lo) / 30)); // a key every <= 30 deg keeps interpolation unambiguous
        poses = Array.from({ length: n + 1 }, (_, k) => ({ ...base, yaw: lerp(lo, hi, k / n) }));
        break;
      }
      case "dolly_in": poses = [fit({ ...base, dist: base.dist * 1.3 }), fit({ ...base, dist: base.dist * 0.8 })]; break;
      case "dolly_out": poses = [fit({ ...base, dist: base.dist * 0.8 }), fit({ ...base, dist: base.dist * 1.3 })]; break;
      case "push_through": poses = [fit({ ...base, dist: base.dist * 1.5 }), fit({ ...base, dist: base.dist * 0.6 })]; break;
      case "crane_up": poses = [fit({ ...base, el: base.el - 10 }), fit({ ...base, el: base.el + 10 })]; break;
      case "crane_down": poses = [fit({ ...base, el: base.el + 10 }), fit({ ...base, el: base.el - 10 })]; break;
      default: poses = [base, base];
    }

    let keys = poses.map((p, k) => toKey(p, (dur * k) / (poses.length - 1)));
    const prev = shots[shots.length - 1];
    const transitionIn = i === 0 ? "cut" : it.transitionIn;
    if (transitionIn === "move" && prev) keys = [{ ...prev.keys[prev.keys.length - 1], t: 0 }, ...keys.slice(1)]; // no cut: start where the last shot ended

    shots.push({
      id: it.id, startS, endS, keys,
      path: it.move === "orbit" || it.move === "bullet_time" || it.move === "crane_up" || it.move === "crane_down" ? "orbit" : "linear",
      easing: EASING[it.move], transitionIn, locked: false, source: it,
    });
  }
  return { version: 1, fps: 24, width: 1280, height: 720, totalS: frame / LIMITS.fps, shots };
}

const ease = (kind: Shot["easing"], u: number) =>
  kind === "ease-in" ? u * u : kind === "ease-out" ? 1 - (1 - u) * (1 - u) : kind === "ease-in-out" ? (u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) * (1 - u)) : u;

/** Camera at local time t (seconds from the shot's start). */
export function sampleShot(shot: Shot, t: number): { position: Vec3; target: Vec3; fovY: number } {
  const dur = shot.endS - shot.startS;
  const tau = ease(shot.easing, clamp(t / dur, 0, 1)) * dur;
  const k = shot.keys;
  let i = 0;
  while (i < k.length - 2 && tau > k[i + 1].t) i++;
  const a = k[i], b = k[i + 1];
  const s = b.t > a.t ? clamp((tau - a.t) / (b.t - a.t), 0, 1) : 0;
  const target: Vec3 = [lerp(a.target[0], b.target[0], s), lerp(a.target[1], b.target[1], s), lerp(a.target[2], b.target[2], s)];
  const fovY = lerp(a.fovY, b.fovY, s);
  if (shot.path === "linear") {
    return { position: [lerp(a.position[0], b.position[0], s), lerp(a.position[1], b.position[1], s), lerp(a.position[2], b.position[2], s)], target, fovY };
  }
  const sph = (key: CameraKey) => {
    const x = key.position[0] - key.target[0], y = key.position[1] - key.target[1], z = key.position[2] - key.target[2];
    const dist = Math.hypot(x, y, z);
    return { yaw: Math.atan2(x, z), el: Math.asin(y / dist), dist };
  };
  const pa = sph(a), pb = sph(b);
  let dy = pb.yaw - pa.yaw;
  if (dy > Math.PI) dy -= 2 * Math.PI;
  if (dy < -Math.PI) dy += 2 * Math.PI;
  const yaw = pa.yaw + dy * s, el = lerp(pa.el, pb.el, s), dist = lerp(pa.dist, pb.dist, s);
  return { position: [target[0] + dist * Math.sin(yaw) * Math.cos(el), target[1] + dist * Math.sin(el), target[2] + dist * Math.cos(yaw) * Math.cos(el)], target, fovY };
}

/** Camera for output frame f. Frame f belongs to the shot whose [startS, endS) contains f / fps. */
export function sampleFrame(list: ShotList, f: number) {
  const t = f / list.fps;
  const index = Math.max(0, list.shots.findIndex((s, i) => t < s.endS - 1e-9 || i === list.shots.length - 1));
  const shot = list.shots[index];
  return { index, shot, firstFrameOfShot: Math.round(shot.startS * list.fps) === f, ...sampleShot(shot, t - shot.startS) };
}
