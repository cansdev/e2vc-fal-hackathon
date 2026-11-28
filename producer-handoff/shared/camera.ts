// Camera document: the single source of truth for every shot.
// Pure TypeScript, no three.js, no DOM. Used by the server (Producer tools,
// validation, export) and by the browser (frustums, playback, Spark render).
// Coordinates: Y up, metres, after the set has been levelled (floor at y = 0).
// Subject front faces +Z unless SceneFacts says otherwise.

export type Vec3 = [number, number, number];
export const FPS = 24;

export type Easing = "linear" | "ease-in" | "ease-out" | "ease-in-out";
export type Path = "linear" | "orbit";

/** One camera pose at a time local to its shot (seconds from shot start). */
export interface CameraKey {
  t: number;
  position: Vec3;
  target: Vec3;
  fovY: number;          // vertical degrees, 10..110
  roll?: number;         // degrees
  easing?: Easing;       // easing of the move ARRIVING at this key
  path?: Path;           // orbit = rotate around target about world Y
}

export type Framing = "EWS" | "WS" | "MS" | "MCU" | "CU" | "ECU";
export type Angle = "eye" | "low" | "high" | "overhead" | "ground";
export type Move =
  | "static" | "push_in" | "pull_out" | "orbit_left" | "orbit_right"
  | "crane_up" | "crane_down" | "truck_left" | "truck_right"
  | "pedestal_up" | "pedestal_down" | "dolly_zoom";

/** Focus: what the shot is about. Never raw coordinates from the LLM except
 *  a point the Director clicked (point ids come from ClickEvents). */
export type Focus =
  | { kind: "subject" }
  | { kind: "subject_part"; part: "top" | "bottom" | "left" | "right" | "front" | "back" }
  | { kind: "point"; pointId: string };

/** What the LLM chooses. Code compiles it to keys. */
export interface ShotIntent {
  framing: Framing;
  angle: Angle;
  azimuthDeg: number;     // 0 = subject front; + = camera swings to subject's left (CCW from above)
  lensMm: number;         // full-frame equivalent, 14..200
  move: Move;
  moveAmount?: number;    // orbit degrees, crane metres, push factor; sensible default if omitted
  focus: Focus;
  dutchDeg?: number;      // roll
  easing?: Easing;
}

export type Transition = "cut" | "continuous";

export interface Shot {
  id: string;
  name: string;
  duration: number;       // seconds, frame aligned (multiple of 1/24)
  transitionIn: Transition; // first shot is always "cut"; continuous = starts at previous shot's end pose
  intent: ShotIntent | null; // null once the Director hand-edits keys
  keys: CameraKey[];      // compiled or hand-edited; keys[0].t = 0, last key t = duration
  locked: boolean;        // true after a Director drag; the Producer may not change it
  notes?: string;         // Producer's reason for the shot (shown in UI)
  createdBy: "producer" | "director";
}

export interface StyleGuide {
  logline: string;
  mood: string[];
  pacing: "slow" | "medium" | "fast";
  avgShotSeconds: number;
  lensRangeMm: [number, number];
  movePalette: Move[];
  palette: string[];          // hex colours, used later for the finish prompt
  references: string[];       // image URLs or film/ad references in words
  endOn: string;              // e.g. "front of product, centred, static"
  finishPromptHints: string;  // passed to the finish stage later; unused now
}

export interface ClickPoint {
  id: string;
  position: Vec3;
  normal: Vec3;
  surface: "subject" | "floor" | "wall" | "set" | "sky";
  label?: string;            // optional Director label, e.g. "logo"
}

export interface CameraDoc {
  version: number;           // increments on every committed change
  aspect: number;            // width / height of the output, e.g. 16/9
  maxDuration: number;       // 15 for the hero
  shots: Shot[];
  style: StyleGuide | null;
  points: ClickPoint[];
}

/** Read-only facts about the scene. Produced by the set/subject pipeline
 *  (out of scope here). Use fixtures/scene-facts.loft.json until it exists. */
export interface SceneFacts {
  subject: { name: string; center: Vec3; size: Vec3; frontDir: Vec3; yawDeg: number };
  floorY: number;
  photoCamera: { position: Vec3; target: Vec3; fovY: number };
  safeZone: {
    maxAzimuthFromPhotoDeg: number; // set mesh only exists from the photo side
    minDistance: number;            // from subject centre
    maxDistance: number;
    minHeight: number;              // above floor
    maxHeight: number;
  };
  lightDir?: Vec3;
}

// ---------- vector helpers ----------
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
const lerp = (a: number, b: number, u: number) => a + (b - a) * u;
const lerp3 = (a: Vec3, b: Vec3, u: number): Vec3 => [lerp(a[0], b[0], u), lerp(a[1], b[1], u), lerp(a[2], b[2], u)];
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;
export const v3 = { add, sub, mul, len, lerp3 };

export const frameAlign = (s: number) => Math.max(1, Math.round(s * FPS)) / FPS;
export const lensToFovY = (mm: number) => deg(2 * Math.atan(24 / (2 * mm))); // 36x24 sensor
export const fovYToLens = (fov: number) => 24 / (2 * Math.tan(rad(fov) / 2));

function ease(u: number, e: Easing = "ease-in-out") {
  switch (e) {
    case "linear": return u;
    case "ease-in": return u * u;
    case "ease-out": return 1 - (1 - u) * (1 - u);
    default: return u * u * (3 - 2 * u);
  }
}

// ---------- intent compiler ----------
const FILL: Record<Framing, number> = { EWS: 0.15, WS: 0.4, MS: 0.65, MCU: 0.85, CU: 1.3, ECU: 2.6 };
const ELEV: Record<Angle, number> = { eye: 5, low: -12, high: 25, overhead: 70, ground: -3 };

function focusPoint(f: Focus, facts: SceneFacts, doc: CameraDoc): { p: Vec3; size: number } {
  const s = facts.subject, half = mul(s.size, 0.5);
  const subjSize = Math.max(s.size[1], s.size[0] / doc.aspect);
  if (f.kind === "subject") return { p: s.center, size: subjSize };
  if (f.kind === "point") {
    const cp = doc.points.find(q => q.id === f.pointId);
    if (!cp) throw new Error(`unknown pointId ${f.pointId}`);
    return { p: cp.position, size: 0.3 * subjSize };
  }
  const off: Record<string, Vec3> = {
    top: [0, half[1] * 0.8, 0], bottom: [0, -half[1] * 0.8, 0],
    left: [-half[0] * 0.7, 0, 0], right: [half[0] * 0.7, 0, 0],
    front: [0, 0, half[2] * 0.7], back: [0, 0, -half[2] * 0.7],
  };
  return { p: add(s.center, off[f.part]), size: 0.45 * subjSize };
}

/** Pose on a sphere around `target`. Azimuth is measured from the subject's front. */
function poseAt(target: Vec3, dist: number, azDeg: number, elDeg: number, facts: SceneFacts): Vec3 {
  const a = rad(azDeg + facts.subject.yawDeg), e = rad(elDeg);
  const p: Vec3 = [target[0] + dist * Math.cos(e) * Math.sin(a), target[1] + dist * Math.sin(e), target[2] + dist * Math.cos(e) * Math.cos(a)];
  p[1] = Math.max(p[1], facts.floorY + facts.safeZone.minHeight);
  return p;
}

const DEFAULT_AMOUNT: Record<Move, number> = {
  static: 0, push_in: 1.35, pull_out: 1.35, orbit_left: 25, orbit_right: 25,
  crane_up: 0.6, crane_down: 0.6, truck_left: 0.3, truck_right: 0.3,
  pedestal_up: 0.3, pedestal_down: 0.3, dolly_zoom: 1.6,
};

export function compileIntent(intent: ShotIntent, duration: number, facts: SceneFacts, doc: CameraDoc): CameraKey[] {
  const fov = lensToFovY(intent.lensMm);
  const { p: target, size } = focusPoint(intent.focus, facts, doc);
  const dist = size / (FILL[intent.framing] * 2 * Math.tan(rad(fov) / 2));
  const el = ELEV[intent.angle];
  const amt = intent.moveAmount ?? DEFAULT_AMOUNT[intent.move];
  const roll = intent.dutchDeg ?? 0;
  const e = intent.easing ?? "ease-in-out";
  const start: CameraKey = { t: 0, position: poseAt(target, dist, intent.azimuthDeg, el, facts), target, fovY: fov, roll };
  let end: CameraKey = { ...start, t: duration, easing: e };
  const fwd = sub(target, start.position), fl = len(fwd);
  const right: Vec3 = [-fwd[2] / fl, 0, fwd[0] / fl];
  switch (intent.move) {
    case "static": break;
    case "push_in": end.position = poseAt(target, dist / amt, intent.azimuthDeg, el, facts); break;
    case "pull_out": end.position = poseAt(target, dist * amt, intent.azimuthDeg, el, facts); break;
    case "orbit_left": end.position = poseAt(target, dist, intent.azimuthDeg + amt, el, facts); end.path = "orbit"; break;
    case "orbit_right": end.position = poseAt(target, dist, intent.azimuthDeg - amt, el, facts); end.path = "orbit"; break;
    case "crane_up": end.position = add(start.position, [0, amt, 0]); break;
    case "crane_down": end.position = add(start.position, [0, -amt, 0]); break;
    case "pedestal_up": end.position = add(start.position, [0, amt, 0]); end.target = add(target, [0, amt, 0]); break;
    case "pedestal_down": end.position = add(start.position, [0, -amt, 0]); end.target = add(target, [0, -amt, 0]); break;
    case "truck_left": end.position = add(start.position, mul(right, -amt * dist)); end.target = add(target, mul(right, -amt * dist)); break;
    case "truck_right": end.position = add(start.position, mul(right, amt * dist)); end.target = add(target, mul(right, amt * dist)); break;
    case "dolly_zoom": {
      // keep subject size constant: dist * tan(fov/2) = const
      const d2 = dist * amt;
      const f2 = deg(2 * Math.atan((dist * Math.tan(rad(fov) / 2)) / d2));
      end.position = poseAt(target, d2, intent.azimuthDeg, el, facts); end.fovY = f2; break;
    }
  }
  end.position[1] = Math.max(end.position[1], facts.floorY + facts.safeZone.minHeight);
  return [start, end];
}

// ---------- sampling (used by playback, preview and export: ONE implementation) ----------
export interface Pose { position: Vec3; target: Vec3; fovY: number; roll: number }

export function shotStartTimes(doc: CameraDoc): number[] {
  const out: number[] = []; let t = 0;
  for (const s of doc.shots) { out.push(t); t += s.duration; }
  return out;
}
export const totalDuration = (doc: CameraDoc) => doc.shots.reduce((a, s) => a + s.duration, 0);

export function sampleShot(shot: Shot, tLocal: number): Pose {
  const k = shot.keys;
  if (tLocal <= k[0].t) return toPose(k[0]);
  for (let i = 1; i < k.length; i++) {
    if (tLocal <= k[i].t) {
      const a = k[i - 1], b = k[i];
      const u = ease((tLocal - a.t) / Math.max(1e-6, b.t - a.t), b.easing ?? "linear");
      const target = lerp3(a.target, b.target, u);
      let position: Vec3;
      if (b.path === "orbit") {
        const oa = sub(a.position, a.target), ob = sub(b.position, b.target);
        const ra = Math.hypot(oa[0], oa[2]), rb = Math.hypot(ob[0], ob[2]);
        let aa = Math.atan2(oa[0], oa[2]), ab = Math.atan2(ob[0], ob[2]);
        if (ab - aa > Math.PI) ab -= 2 * Math.PI; if (aa - ab > Math.PI) ab += 2 * Math.PI;
        const ang = lerp(aa, ab, u), r = lerp(ra, rb, u);
        position = add(target, [r * Math.sin(ang), lerp(oa[1], ob[1], u), r * Math.cos(ang)]);
      } else position = lerp3(a.position, b.position, u);
      return { position, target, fovY: lerp(a.fovY, b.fovY, u), roll: lerp(a.roll ?? 0, b.roll ?? 0, u) };
    }
  }
  return toPose(k[k.length - 1]);
}
const toPose = (k: CameraKey): Pose => ({ position: k.position, target: k.target, fovY: k.fovY, roll: k.roll ?? 0 });

/** Global time -> pose. Hard cut at each shot start. */
export function sampleDoc(doc: CameraDoc, t: number): { shotIndex: number; pose: Pose } {
  const starts = shotStartTimes(doc);
  let i = starts.length - 1;
  while (i > 0 && t < starts[i]) i--;
  return { shotIndex: i, pose: sampleShot(doc.shots[i], t - starts[i]) };
}

/** Every frame of the cut, for the Spark exporter. */
export function sampleAllFrames(doc: CameraDoc): { frame: number; shotIndex: number; pose: Pose }[] {
  const n = Math.round(totalDuration(doc) * FPS), out = [];
  for (let f = 0; f < n; f++) out.push({ frame: f, ...sampleDoc(doc, (f + 0.5) / FPS) });
  return out;
}

/** Re-anchor continuous shots so they start exactly where the previous shot ends. */
export function resolveContinuity(doc: CameraDoc): void {
  for (let i = 1; i < doc.shots.length; i++) {
    const s = doc.shots[i];
    if (s.transitionIn !== "continuous") continue;
    const prev = doc.shots[i - 1], end = sampleShot(prev, prev.duration);
    const k0 = s.keys[0], delta = sub(end.position, k0.position), dt = sub(end.target, k0.target);
    s.keys = s.keys.map((k, j) => j === 0
      ? { ...k, position: end.position, target: end.target, fovY: end.fovY, roll: end.roll }
      : { ...k, position: add(k.position, delta), target: add(k.target, dt) });
  }
  if (doc.shots[0]) doc.shots[0].transitionIn = "cut";
}

// ---------- validation (returned to the Producer as plain facts) ----------
export interface Issue { shotId: string; severity: "error" | "warn"; code: string; message: string }

export function validateDoc(doc: CameraDoc, facts: SceneFacts): Issue[] {
  const issues: Issue[] = [];
  const total = totalDuration(doc);
  if (total > doc.maxDuration + 1e-6) issues.push({ shotId: "*", severity: "error", code: "too_long", message: `cut is ${total.toFixed(2)} s, max ${doc.maxDuration} s` });
  if (doc.shots.length > 32) issues.push({ shotId: "*", severity: "error", code: "too_many_shots", message: "max 32 shots" });
  const pc = facts.photoCamera.position, c = facts.subject.center;
  const photoAz = Math.atan2(pc[0] - c[0], pc[2] - c[2]);
  for (const s of doc.shots) {
    if (s.duration < 0.75) issues.push({ shotId: s.id, severity: "warn", code: "short", message: "shot under 0.75 s" });
    if (Math.abs(s.duration * FPS - Math.round(s.duration * FPS)) > 1e-6) issues.push({ shotId: s.id, severity: "error", code: "not_frame_aligned", message: "duration must be a multiple of 1/24 s" });
    for (let f = 0; f <= 8; f++) {
      const p = sampleShot(s, (s.duration * f) / 8).position;
      const d = sub(p, c), dist = len(d), h = p[1] - facts.floorY;
      let az = Math.atan2(d[0], d[2]) - photoAz; az = Math.atan2(Math.sin(az), Math.cos(az));
      const z = facts.safeZone, at = `at ${(s.duration * f / 8).toFixed(2)} s`;
      if (Math.abs(deg(az)) > z.maxAzimuthFromPhotoDeg) { issues.push({ shotId: s.id, severity: "error", code: "outside_safe_azimuth", message: `camera ${deg(az).toFixed(0)}° from photo view ${at}; limit ±${z.maxAzimuthFromPhotoDeg}°` }); break; }
      if (dist < z.minDistance || dist > z.maxDistance) { issues.push({ shotId: s.id, severity: "error", code: "outside_safe_distance", message: `camera ${dist.toFixed(2)} m from subject ${at}` }); break; }
      if (h < z.minHeight || h > z.maxHeight) { issues.push({ shotId: s.id, severity: "error", code: "outside_safe_height", message: `camera ${h.toFixed(2)} m above floor ${at}` }); break; }
      const hs = mul(facts.subject.size, 0.5), q = sub(p, c);
      if (Math.abs(q[0]) < hs[0] && Math.abs(q[1]) < hs[1] && Math.abs(q[2]) < hs[2]) { issues.push({ shotId: s.id, severity: "error", code: "inside_subject", message: `camera inside subject ${at}` }); break; }
    }
  }
  return issues;
}

/** Fraction of frame height covered by the subject box and whether it is cut off. */
export function framingMetrics(pose: Pose, facts: SceneFacts, aspect: number) {
  const f = sub(pose.target, pose.position), fl = len(f), fw = mul(f, 1 / fl);
  let r: Vec3 = [fw[2] * -1, 0, fw[0]]; const rl = len(r) || 1; r = mul(r, 1 / rl);
  const u: Vec3 = [r[1] * fw[2] - r[2] * fw[1], r[2] * fw[0] - r[0] * fw[2], r[0] * fw[1] - r[1] * fw[0]];
  const ty = Math.tan(rad(pose.fovY) / 2), tx = ty * aspect;
  const c = facts.subject.center, h = mul(facts.subject.size, 0.5);
  let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9, behind = false;
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
    const p = sub(add(c, [sx * h[0], sy * h[1], sz * h[2]]), pose.position);
    const z = p[0] * fw[0] + p[1] * fw[1] + p[2] * fw[2];
    if (z <= 0.01) { behind = true; continue; }
    const x = (p[0] * r[0] + p[1] * r[1] + p[2] * r[2]) / (z * tx);
    const y = (p[0] * u[0] + p[1] * u[1] + p[2] * u[2]) / (z * ty);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  const clip = (a: number) => Math.max(-1, Math.min(1, a));
  return {
    heightFill: (clip(maxY) - clip(minY)) / 2,
    widthFill: (clip(maxX) - clip(minX)) / 2,
    cutOff: { left: minX < -1, right: maxX > 1, top: maxY > 1, bottom: minY < -1 },
    centreOffset: [(minX + maxX) / 2, (minY + maxY) / 2] as [number, number],
    behindCamera: behind,
  };
}

/** Export to the director/scene take format used by the renderer (absolute times, cutFrom at cuts). */
export function toTake(doc: CameraDoc) {
  const starts = shotStartTimes(doc), take: any[] = [];
  doc.shots.forEach((s, i) => {
    s.keys.forEach((k, j) => {
      const key: any = { time: +(starts[i] + k.t).toFixed(6), position: k.position, target: k.target, fov: k.fovY, roll: k.roll ?? 0 };
      if (j > 0) { if (k.easing) key.easing = k.easing; if (k.path) key.path = k.path; }
      if (j === 0 && i > 0) {
        const prevEnd = take.pop();           // last key of previous shot becomes the outgoing pose
        key.cutFrom = { position: prevEnd.position, target: prevEnd.target, fov: prevEnd.fov, roll: prevEnd.roll, easing: prevEnd.easing, path: prevEnd.path };
      }
      take.push(key);
    });
  });
  return take;
}
