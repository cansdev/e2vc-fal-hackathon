// shared/plan.ts: a shot plan in words (planVocab.ts) -> exact cameras the room can actually show.
// Pure and deterministic: same plan + same scene -> the same ShotList, every time. The output is the SAME
// ShotList that shared/compile.ts produces, so the preview, the exporter and finishShots read it unchanged.
//
// For every shot: 1. aim at the product  2. turn the wanted direction into one the scene allows
//                 3. choose the distance inside what the scene allows  4. solve the lens for the framing
//                 5. shrink the move until every frame stays inside  6. say what was changed and why.
// A camera the user placed by hand skips 2 and 3: it stays exactly where it was put.
// Between two shots: a cut, or a move. A move adds a TRAVEL segment (the camera arcs around the product from
// where one shot ended to where the next starts). Shots joined by moves form one TAKE; cuts separate takes.
// In the ShotList a travel is its own entry with transitionIn "move"; a take is finished in one model call.
import { sampleShot } from "./compile";
import type { CameraKey, Shot, ShotIntent, ShotList, Vec3 } from "./scene";
import { ANGLES, HEIGHTS, PLAN_LIMITS, type PAngle, type PFraming, type PHeight, type PLens, type PlanBrief, type PlanShot, type SceneSummary } from "./planVocab";

export interface PlanContext {
  scene: string;
  kind: "stage" | "panorama";
  product: { name: string; base: Vec3; size: Vec3; rotationY: number }; // base = bottom centre on the floor; size = w, h, d in metres
  photoCamera: { position: Vec3; target: Vec3 };                         // panorama: `position` is the panorama's centre
  safeVolume: { maxYawDeg: number; maxPitchDeg: number; minDistM: number; maxDistM: number };
  panoRadiusM: number;                                                   // panorama: how far from its centre the room still holds up
}

export interface Change { field: "angle" | "height" | "lens" | "framing" | "move" | "duration" | "join"; from: string; to: string; why: string }
export interface ShotReport {
  id: string;
  changes: Change[];                 // what the solver had to change, and why
  warnings: string[];                // things kept as asked that the user should know about
  lensMm: [number, number]; distanceM: [number, number]; fill: [number, number];
  frames: [number, number];          // first frame, one past the last, of the shot itself
  travel: { frames: [number, number]; seconds: number } | null; // the move that leads into this shot, if any
  placed: boolean;                   // the camera stands where the user put it
  outside: boolean;                  // a placed camera that is outside what the room can show
  start: Vec3;                       // where the camera is on the shot's first frame
  inZone: boolean;
}
/** A run of shots joined by moves. Finished in one model call. */
export interface Take { shotIds: string[]; frames: [number, number]; seconds: number }
export interface PlanResult { shotList: ShotList; report: ShotReport[]; takes: Take[]; zone: ZoneShape }
/** For drawing the allowed region from above. */
export type ZoneShape =
  | { kind: "panorama"; centre: Vec3; radiusM: number }
  | { kind: "stage"; apex: Vec3; refYaw: number; halfYaw: number; minD: number; maxD: number };

export const FILL: Record<PFraming, number> = { wide: 0.3, medium: 0.55, close: 0.9, detail: 1.5 }; // product size / frame height
export const ANGLE_DEG: Record<PAngle, number> = { front: 0, front34L: -35, front34R: 35, sideL: -90, sideR: 90, back: 180 };
export const HEIGHT_DEG: Record<PHeight, number> = { low: 4, eye: 12, high: 28 };
export const LENS_MM: Record<PLens, number> = { wide: 24, normal: 40, tele: 85 };
export const LENS_RANGE_MM: [number, number] = [18, 200];
export const MIN_CAMERA_Y = 0.12; // the camera never goes lower than this above the floor
const MIN_Y = MIN_CAMERA_Y;
const EPS = 1e-3;

const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
export const mmToFov = (mm: number) => deg(2 * Math.atan(12 / mm)); // vertical, 24 mm tall sensor
export const fovToMm = (fov: number) => 12 / Math.tan(rad(fov) / 2);
const dirVec = (yaw: number, el: number): Vec3 => [Math.sin(yaw) * Math.cos(el), Math.sin(el), Math.cos(yaw) * Math.cos(el)];
const at = (t: Vec3, yaw: number, el: number, d: number): Vec3 => { const u = dirVec(yaw, el); return [t[0] + d * u[0], t[1] + d * u[1], t[2] + d * u[2]]; };

interface Zone {
  ref: { yaw: number; el: number };                         // from the target toward the middle of the zone
  clamp(yaw: number, el: number): { yaw: number; el: number };
  range(yaw: number, el: number): [number, number] | null;  // distances from the target that are inside
  contains(p: Vec3, slack?: number): boolean;               // slack: extra tolerance, for checking rounded keys
  minD: number;
  why: string;
  shape: ZoneShape;
}

/** Distances at which a camera in direction `el` stays above MIN_Y. */
function floorBounds(targetY: number, el: number): [number, number] | null {
  const s = Math.sin(el);
  if (s > 1e-4) return [Math.max(0, (MIN_Y - targetY) / s), Infinity];
  if (targetY < MIN_Y) return null;
  return [0, s < -1e-4 ? (targetY - MIN_Y) / -s : Infinity];
}

function makeZone(ctx: PlanContext, t: Vec3, diag: number): Zone {
  const p = ctx.photoCamera.position, v: Vec3 = [p[0] - t[0], p[1] - t[1], p[2] - t[2]];
  const D = Math.hypot(...v) || 1e-6;
  const ref = { yaw: Math.atan2(v[0], v[2]), el: Math.asin(clamp(v[1] / D, -1, 1)) };
  const minD = Math.max(ctx.safeVolume.minDistM, 0.6 * diag + 0.15);

  if (ctx.kind === "panorama") {
    const R = ctx.panoRadiusM;
    return {
      ref, minD,
      clamp: (yaw, el) => ({ yaw, el }),
      range(yaw, el) {
        const u = dirVec(yaw, el), b = u[0] * v[0] + u[1] * v[1] + u[2] * v[2], disc = b * b - (D * D - R * R);
        const fb = floorBounds(t[1], el);
        if (disc < 0 || !fb) return null;
        const lo = Math.max(b - Math.sqrt(disc), minD, fb[0]), hi = Math.min(b + Math.sqrt(disc), fb[1]);
        return hi - lo >= 0.02 ? [lo, hi] : null;
      },
      contains: (c, slack = 0) => Math.hypot(c[0] - p[0], c[1] - p[1], c[2] - p[2]) <= R + slack && Math.hypot(c[0] - t[0], c[1] - t[1], c[2] - t[2]) >= minD - slack && c[1] >= MIN_Y - slack,
      why: `a 360 room only holds up within ${R.toFixed(1)} m of where it was captured`,
      shape: { kind: "panorama", centre: [...p] as Vec3, radiusM: R },
    };
  }

  const yawLim = rad(ctx.safeVolume.maxYawDeg), pitch = rad(ctx.safeVolume.maxPitchDeg);
  const elLo = Math.max(ref.el - pitch, rad(1)), elHi = Math.max(elLo, Math.min(ref.el + pitch, rad(80)));
  const maxD = Math.max(D, minD + 0.01);
  return {
    ref, minD,
    clamp: (yaw, el) => ({ yaw: ref.yaw + clamp(wrap(yaw - ref.yaw), -yawLim, yawLim), el: clamp(el, elLo, elHi) }),
    range(_yaw, el) {
      const fb = floorBounds(t[1], el);
      if (!fb) return null;
      const lo = Math.max(minD, fb[0]), hi = Math.min(maxD, fb[1]);
      return hi >= lo ? [lo, hi] : null;
    },
    contains(c, slack = 0) {
      const w: Vec3 = [c[0] - t[0], c[1] - t[1], c[2] - t[2]], d = Math.hypot(...w);
      const el = Math.asin(clamp(w[1] / d, -1, 1)), a = slack;
      return Math.abs(wrap(Math.atan2(w[0], w[2]) - ref.yaw)) <= yawLim + a && el >= elLo - a && el <= elHi + a && d >= minD - a && d <= maxD + a && c[1] >= MIN_Y - a;
    },
    why: `this room was only captured within ${ctx.safeVolume.maxYawDeg}° of its front view`,
    shape: { kind: "stage", apex: [...t] as Vec3, refYaw: ref.yaw, halfYaw: yawLim, minD, maxD },
  };
}

/** For a camera the user placed: it may stand anywhere, as long as it is above the floor and outside the product. */
function freeZone(zone: Zone, t: Vec3): Zone {
  return {
    ...zone,
    clamp: (yaw, el) => ({ yaw, el }),
    range(_yaw, el) { const fb = floorBounds(t[1], el); return fb ? [Math.max(0.05, fb[0]), Math.min(40, fb[1])] : null; },
    contains: (c, slack = 0) => c[1] >= MIN_Y - slack && Math.hypot(c[0] - t[0], c[1] - t[1], c[2] - t[2]) >= 0.05 - slack,
    why: "the camera would go through the floor or the product",
  };
}

/** The allowed direction closest to the wanted one: clamp, then lean toward the middle of the zone until a
 *  camera fits on that line of sight. */
function fitDir(zone: Zone, yaw: number, el: number) {
  const c = zone.clamp(yaw, el);
  if (zone.range(c.yaw, c.el)) return c;
  const mix = (s: number) => ({ yaw: c.yaw + wrap(zone.ref.yaw - c.yaw) * s, el: c.el + (zone.ref.el - c.el) * s });
  let lo = 0, hi = 1;
  for (let i = 0; i < 24; i++) { const m = (lo + hi) / 2, d = mix(m); if (zone.range(d.yaw, d.el)) hi = m; else lo = m; }
  return mix(Math.min(1, hi + 0.15)); // some way past the edge, so the camera has room to travel
}

interface Pose { yaw: number; el: number; d: number; fov: number }

/** Largest step 0..max along `pos` for which every point on the way is inside the zone. */
function reach(zone: Zone, max: number, pos: (a: number) => Vec3) {
  const ok = (a: number) => { for (let j = 0; j <= 10; j++) if (!zone.contains(pos((a * j) / 10), 1e-6)) return false; return true; };
  if (max <= 0) return 0;
  if (ok(max)) return max;
  let lo = 0, hi = max;
  for (let i = 0; i < 22; i++) { const m = (lo + hi) / 2; if (ok(m)) lo = m; else hi = m; }
  return lo;
}

const FRAMING_ORDER: PFraming[] = ["wide", "medium", "close", "detail"];
const EASING: Record<PlanShot["move"], Shot["easing"]> = { static: "linear", orbit: "linear", dolly_in: "ease-out", dolly_out: "ease-out", crane_up: "ease-in-out", crane_down: "ease-in-out", to_next: "ease-in-out" };
const ANGLE_LABEL: Record<PAngle, string> = { front: "front", front34L: "front, 35° to the left", front34R: "front, 35° to the right", sideL: "left side", sideR: "right side", back: "back" };

interface Solved { it: PlanShot; id: string; t: Vec3; zone: Zone; poses: Pose[]; path: Shot["path"]; move: PlanShot["move"]; changes: Change[]; warnings: string[]; outside: boolean; fillOf: (p: Pose) => number }

export function planShots(brief: PlanBrief, ctx: PlanContext): PlanResult {
  const FPS = PLAN_LIMITS.fps;
  const [w, h, dp] = ctx.product.size, diag = Math.hypot(w, h, dp);
  const centre: Vec3 = [ctx.product.base[0], ctx.product.base[1] + h / 2, ctx.product.base[2]];
  const roomZone = makeZone(ctx, centre, diag);
  const intents = brief.shots.slice(0, PLAN_LIMITS.maxShots);
  const fovRange: [number, number] = [mmToFov(LENS_RANGE_MM[1]), mmToFov(LENS_RANGE_MM[0])];

  // ---- pass 1: each shot's own camera, without timing ----
  const solved: Solved[] = intents.map((it, i) => {
    const changes: Change[] = [], warnings: string[] = [];
    const part = it.focus === "top" ? 0.3 : it.focus === "base" ? -0.3 : 0;
    const t: Vec3 = [centre[0], centre[1] + part * h, centre[2]];
    const extent = diag * (part ? 0.6 : 1);
    const room = makeZone(ctx, t, diag);
    const placed = it.place?.position && it.place.position.every(Number.isFinite) ? (it.place.position as Vec3) : null;
    const zone = placed ? freeZone(room, t) : room;
    const solve = (fill: number, d: number) => clamp(deg(2 * Math.atan(extent / (fill * 2 * d))), fovRange[0], fovRange[1]);
    const fillOf = (p: Pose) => extent / (2 * p.d * Math.tan(rad(p.fov) / 2));
    const wantMm = LENS_MM[it.lens] ?? LENS_MM.normal, wantFill = FILL[it.framing] ?? FILL.medium;

    let base: Pose, dMin: number, dMax: number, outside = false;
    if (placed) {
      // The user's camera: position kept exactly, the lens does the framing.
      const c: Vec3 = [placed[0], Math.max(MIN_Y, placed[1]), placed[2]];
      const v: Vec3 = [c[0] - t[0], c[1] - t[1], c[2] - t[2]], d = Math.max(0.05, Math.hypot(...v));
      base = { yaw: Math.atan2(v[0], v[2]), el: Math.asin(clamp(v[1] / d, -1, 1)), d, fov: solve(wantFill, d) };
      [dMin, dMax] = [Math.min(d, room.minD), Math.max(d, 40)];
      outside = !room.contains(c, 0.02) && d >= room.minD;
      if (outside) warnings.push(ctx.kind === "panorama" ? "This camera is farther from the capture point than the camera range. The preview has gaps here, and the finish may invent this part of the room." : "This camera is outside the arc the room was captured from. The preview has grey gaps here, and the finish may invent this part of the room.");
      if (d < room.minD) warnings.push("This camera is very close to the product.");
    } else {
      const wantYaw = ctx.product.rotationY + rad(ANGLE_DEG[it.angle] ?? 0), wantEl = rad(HEIGHT_DEG[it.height] ?? HEIGHT_DEG.eye);
      const dir = fitDir(zone, wantYaw, wantEl);
      if (Math.abs(deg(wrap(dir.yaw - wantYaw))) > 8) {
        const rel = Math.round(deg(wrap(dir.yaw - ctx.product.rotationY)));
        changes.push({ field: "angle", from: ANGLE_LABEL[it.angle], to: `${Math.abs(rel)}° to the ${rel < 0 ? "left" : "right"} of the front`, why: zone.why });
      }
      if (Math.abs(deg(dir.el - wantEl)) > 6) changes.push({ field: "height", from: `${it.height} (${HEIGHT_DEG[it.height]}° up)`, to: `${Math.round(deg(dir.el))}° up`, why: zone.why });
      const fallback = zone.shape.kind === "stage" ? zone.shape.maxD : 1;
      [dMin, dMax] = zone.range(dir.yaw, dir.el) ?? [fallback, fallback];
      const d0 = clamp(extent / (wantFill * 2 * Math.tan(rad(mmToFov(wantMm)) / 2)), dMin, dMax);
      base = { yaw: dir.yaw, el: dir.el, d: d0, fov: solve(wantFill, d0) };
      const mm = fovToMm(base.fov);
      if (Math.abs(mm / wantMm - 1) > 0.15) changes.push({ field: "lens", from: `${it.lens} (${wantMm} mm)`, to: `${Math.round(mm)} mm`, why: d0 > dMin + EPS ? "the camera cannot back away any farther here" : "the camera cannot come any closer here" });
    }
    const mm0 = fovToMm(base.fov);
    if (Math.abs(fillOf(base) / wantFill - 1) > 0.15) changes.push({ field: "framing", from: it.framing, to: `${Math.round(fillOf(base) * 100)}% of the frame instead of ${Math.round(wantFill * 100)}%`, why: `the lens stops at ${fillOf(base) < wantFill ? LENS_RANGE_MM[1] : LENS_RANGE_MM[0]} mm` });

    let poses: Pose[] = [base, base], path: Shot["path"] = "linear", move = it.move;
    if (it.move === "orbit" || it.move === "crane_up" || it.move === "crane_down") {
      const yawMove = it.move === "orbit";
      const want = yawMove ? rad(clamp(Math.abs(it.orbitDeg ?? 30), 5, 120)) : rad(16);
      const forward = yawMove ? (it.orbitDeg ?? 30) >= 0 : it.move === "crane_up";
      const pos = (sign: number) => (a: number) => (yawMove ? at(t, base.yaw + sign * a, base.el, base.d) : at(t, base.yaw, base.el + sign * a, base.d));
      let a = 0, b = 0;
      if (placed) b = reach(zone, want, pos(forward ? 1 : -1)); // a placed camera STARTS where it was put
      else {
        a = reach(zone, want / 2, pos(-1)); b = reach(zone, want / 2, pos(1));
        if (a < want / 2 - EPS) b = reach(zone, want - a, pos(1)); else if (b < want / 2 - EPS) a = reach(zone, want - b, pos(-1));
      }
      const span = a + b;
      if (span < rad(2)) {
        move = "static";
        changes.push({ field: "move", from: it.move, to: "static", why: zone.why });
      } else {
        if (span < want * 0.85) changes.push({ field: "move", from: `${yawMove ? "orbit" : "crane"} ${Math.round(deg(want))}°`, to: `${Math.round(deg(span))}°`, why: zone.why });
        const [from, to] = placed ? [0, forward ? b : -b] : forward ? [-a, b] : [b, -a];
        const n = Math.max(1, Math.ceil(deg(span) / 30));
        poses = Array.from({ length: n + 1 }, (_, k) => { const o = from + ((to - from) * k) / n; return yawMove ? { ...base, yaw: base.yaw + o } : { ...base, el: base.el + o }; });
        path = "orbit";
      }
    } else if (it.move === "dolly_in" || it.move === "dolly_out") {
      const step = it.move === "dolly_in" ? 1 : -1, at0 = FRAMING_ORDER.indexOf(it.framing);
      const endFraming = it.endFraming && it.endFraming !== it.framing ? it.endFraming : FRAMING_ORDER[at0 + step];
      const endFill = endFraming ? FILL[endFraming] : wantFill * (step > 0 ? 1.4 : 0.7);
      const d1 = clamp((base.d * fillOf(base)) / endFill, dMin, dMax);
      const end: Pose = { ...base, d: d1, fov: clamp(deg(2 * Math.atan(extent / (endFill * 2 * d1))), fovRange[0], fovRange[1]) };
      poses = [base, end];
      const mm1 = fovToMm(end.fov);
      if (Math.abs(mm1 / mm0 - 1) > 0.15) changes.push({ field: "move", from: it.move === "dolly_in" ? "push-in" : "pull-out", to: `partly a zoom, ${Math.round(mm0)} to ${Math.round(mm1)} mm`, why: Math.abs(base.d - d1) < 0.05 ? "the camera has no room to travel here" : `the camera can only travel ${Math.abs(base.d - d1).toFixed(2)} m here` });
      if (Math.abs(fillOf(end) / endFill - 1) > 0.15) changes.push({ field: "framing", from: `ends ${endFraming ?? "tighter"}`, to: `ends at ${Math.round(fillOf(end) * 100)}% of the frame`, why: "distance and lens are both at their limit" });
    }
    const taken = intents.slice(0, i).map((x, k) => x.id || `s${k + 1}`);
    const id = it.id && !taken.includes(it.id) ? it.id : `s${i + 1}`;
    return { it, id, t, zone, poses, path, move, changes, warnings, outside, fillOf };
  });

  // ---- pass 2: how each shot is reached from the one before ----
  const keyOf = (s: Solved, p: Pose, time: number): CameraKey => {
    const c = at(s.t, p.yaw, p.el, p.d);
    return { t: r4(time), position: [r4(c[0]), r4(c[1]), r4(c[2])], target: [r4(s.t[0]), r4(s.t[1]), r4(s.t[2])], fovY: r4(p.fov) };
  };
  const stub = (keys: CameraKey[], path: Shot["path"]): Shot => ({ id: "x", startS: 0, endS: 1, keys, path, easing: "linear", transitionIn: "move", locked: false, source: {} as ShotIntent });
  /** How the camera gets from one pose to another: an arc around the product keeps it framed and the camera
   *  out of it; a straight line is the fallback; null when neither stays above the floor and inside the room
   *  (the room's limits apply only when both cameras respect them). */
  const wayBetween = (a: Solved, pa: Pose, b: Solved, pb: Pose): Shot["path"] | null => {
    const ca = at(a.t, pa.yaw, pa.el, pa.d), cb = at(b.t, pb.yaw, pb.el, pb.d);
    const strict = roomZone.contains(ca, 0.05) && roomZone.contains(cb, 0.05);
    const ok = (path: Shot["path"]) => {
      const shot = stub([keyOf(a, pa, 0), keyOf(b, pb, 1)], path);
      for (let k = 0; k <= 24; k++) {
        const p = sampleShot(shot, k / 24).position;
        if (p[1] < MIN_Y - 0.01 || Math.hypot(p[0] - centre[0], p[1] - centre[1], p[2] - centre[2]) < Math.min(roomZone.minD, pa.d, pb.d) - 0.02) return false;
        if (strict && !roomZone.contains(p, 0.06)) return false;
      }
      return true;
    };
    return ok("orbit") ? "orbit" : ok("linear") ? "linear" : null;
  };
  // "Move to the next camera": the shot ends exactly where the next shot starts.
  const toNext: ({ path: Shot["path"] } | null)[] = solved.map((s, i) => {
    if (s.move !== "to_next") return null;
    const b = solved[i + 1];
    if (!b) { s.move = "static"; s.changes.push({ field: "move", from: "move to the next camera", to: "static", why: "it is the last shot" }); return null; }
    return { path: wayBetween(s, s.poses[0], b, b.poses[0]) ?? "linear" };
  });
  const travels: ({ path: Shot["path"]; seconds: number } | null)[] = solved.map((s, i) => {
    if (i === 0 || s.it.transitionIn !== "move" || toNext[i - 1]) return null; // after a to_next shot there is nothing to travel
    const a = solved[i - 1], pa = a.poses[a.poses.length - 1], pb = s.poses[0];
    const path = wayBetween(a, pa, s, pb);
    if (!path) { s.changes.push({ field: "join", from: "move", to: "cut", why: "there is no way between these two cameras that stays inside what the room can show" }); return null; }
    const ua = dirVec(pa.yaw, pa.el), ub = dirVec(pb.yaw, pb.el);
    const arc = deg(Math.acos(clamp(ua[0] * ub[0] + ua[1] * ub[1] + ua[2] * ub[2], -1, 1)));
    const [lo, hi] = PLAN_LIMITS.travelS;
    return { path, seconds: clamp(Math.max(s.it.travelS ?? PLAN_LIMITS.travelDefaultS, arc / 30), lo, hi) }; // at most about 30 degrees a second
  });

  // ---- pass 3: timing. Shots 2 to 6 s, travels 1 to 3 s, the ad 15 s at most, everything on a frame ----
  const L = PLAN_LIMITS;
  let durs = solved.map((s) => clamp(Number(s.it.durationS) || 3, L.minShotS, L.maxShotS));
  const travelSum = () => travels.reduce((a, tr) => a + (tr?.seconds ?? 0), 0), sum = () => durs.reduce((a, b) => a + b, 0);
  // Too long for one ad: shorten the shots (not below their minimum), then the moves between them, and as a
  // last resort turn the latest moves into cuts.
  if (sum() + travelSum() > L.maxTotalS) { const k = Math.max(0, L.maxTotalS - travelSum()) / sum(); durs = durs.map((d) => Math.max(L.minShotS, d * k)); }
  if (sum() + travelSum() > L.maxTotalS && travelSum() > 0) {
    const k = Math.max(0, L.maxTotalS - sum()) / travelSum();
    travels.forEach((tr) => { if (tr) tr.seconds = Math.max(L.travelS[0], tr.seconds * k); });
  }
  for (let i = travels.length - 1; i > 0 && sum() + travelSum() > L.maxTotalS + 1e-9; i--) {
    if (!travels[i]) continue;
    travels[i] = null;
    solved[i].changes.push({ field: "join", from: "move", to: "cut", why: `the ad would run past ${L.maxTotalS} s` });
  }
  const shotFrames = durs.map((d) => Math.round(d * FPS)), travelFrames = travels.map((tr) => (tr ? Math.round(tr.seconds * FPS) : 0));
  // Rounding to whole frames can push the ad a frame or two past the limit: take them off the longest shots.
  const cap = L.maxTotalS * FPS, floor = L.minShotS * FPS;
  for (let over = shotFrames.reduce((a, b) => a + b, 0) + travelFrames.reduce((a, b) => a + b, 0) - cap; over > 0; over--) {
    const k = shotFrames.indexOf(Math.max(...shotFrames));
    if (shotFrames[k] <= floor) break;
    shotFrames[k]--;
  }

  // ---- pass 4: the ShotList ----
  const shots: Shot[] = [], report: ShotReport[] = [], takes: Take[] = [];
  let frame = 0;
  solved.forEach((s, i) => {
    const joinedBefore = !!travels[i] || (i > 0 && !!toNext[i - 1]), joinedAfter = !!travels[i + 1] || !!toNext[i];
    const stillBefore = i > 0 && solved[i - 1].move === "static", still = s.move === "static";
    let travel: ShotReport["travel"] = null;
    if (travels[i]) {
      const a = solved[i - 1], n = travelFrames[i], start = frame;
      frame += n;
      // Keep moving through the join; only ease next to a shot that stands still.
      const easing: Shot["easing"] = stillBefore && still ? "ease-in-out" : stillBefore ? "ease-in" : still ? "ease-out" : "linear";
      shots.push({
        id: `${s.id}-in`, startS: start / FPS, endS: frame / FPS, keys: [keyOf(a, a.poses[a.poses.length - 1], 0), keyOf(s, s.poses[0], n / FPS)],
        path: travels[i]!.path, easing, transitionIn: "move", locked: false,
        source: { id: `${s.id}-in`, framing: s.it.framing, anchor: "front", move: "static", durationS: n / FPS, transitionIn: "move" },
      });
      travel = { frames: [start, frame], seconds: n / FPS };
    }
    const dur = shotFrames[i] / FPS, start = frame;
    frame += shotFrames[i];
    if (Math.abs(dur - s.it.durationS) > 0.05) s.changes.push({ field: "duration", from: `${s.it.durationS} s`, to: `${dur.toFixed(2)} s`, why: `shots run ${L.minShotS} to ${L.maxShotS} s and the ad ${L.maxTotalS} s at most` });
    const next = toNext[i] ? solved[i + 1] : null;
    const keys = next ? [keyOf(s, s.poses[0], 0), keyOf(next, next.poses[0], dur)] : s.poses.map((p, k) => keyOf(s, p, (dur * k) / (s.poses.length - 1)));
    // Into a shot that moves on, arrive at speed; into one that stands still, settle.
    const glide: Shot["easing"] = next && next.move === "static" ? "ease-in-out" : "ease-in";
    // What the older parts of the pipeline call this shot. Only `id` and `transitionIn` are read downstream.
    const source: ShotIntent = {
      id: s.id, framing: s.it.framing, anchor: s.it.angle === "front34L" ? "front34L" : s.it.angle === "front34R" ? "front34R" : s.it.angle === "front" ? "front" : "side",
      move: s.move, durationS: dur, transitionIn: joinedBefore ? "move" : "cut", note: s.it.note,
    };
    const shot: Shot = { id: s.id, startS: start / FPS, endS: frame / FPS, keys, path: next ? toNext[i]!.path : s.path, easing: next ? glide : (joinedBefore || joinedAfter) && !still ? "linear" : EASING[s.move], transitionIn: joinedBefore ? "move" : "cut", locked: !!s.it.place, source };
    let inZone = true;
    const zone = next ? freeZone(s.zone, s.t) : s.zone; // a glide to the next camera goes wherever that camera is
    for (let f = 0; f <= shotFrames[i]; f++) if (!zone.contains(sampleShot(shot, f / FPS).position, 2e-3)) { inZone = false; break; } // 2 mm, 0.1 deg: keys are rounded
    shots.push(shot);
    const first = s.poses[0], last = next ? next.poses[0] : s.poses[s.poses.length - 1];
    report.push({
      id: s.id, changes: s.changes, warnings: s.warnings, lensMm: [Math.round(fovToMm(first.fov)), Math.round(fovToMm(last.fov))],
      distanceM: [r4(first.d), r4(last.d)], fill: [r4(s.fillOf(first)), r4(s.fillOf(last))], frames: [start, frame], travel,
      placed: !!s.it.place, outside: s.outside, start: keys[0].position, inZone,
    });
    if (joinedBefore && takes.length) { const tk = takes[takes.length - 1]; tk.shotIds.push(s.id); tk.frames[1] = frame; tk.seconds = (tk.frames[1] - tk.frames[0]) / FPS; }
    else takes.push({ shotIds: [s.id], frames: [travel ? travel.frames[0] : start, frame], seconds: (frame - (travel ? travel.frames[0] : start)) / FPS });
  });

  return { shotList: { version: 1, fps: 24, width: 1280, height: 720, totalS: frame / FPS, shots }, report, takes, zone: roomZone.shape };
}

/** The allowed point nearest to `p` for a camera looking at the product: used by "pull inside". */
export function nearestAllowed(p: Vec3, ctx: PlanContext): Vec3 {
  const [w, h, dp] = ctx.product.size, diag = Math.hypot(w, h, dp);
  const t: Vec3 = [ctx.product.base[0], ctx.product.base[1] + h / 2, ctx.product.base[2]];
  const zone = makeZone(ctx, t, diag);
  const v: Vec3 = [p[0] - t[0], p[1] - t[1], p[2] - t[2]], d = Math.max(0.05, Math.hypot(...v));
  const dir = fitDir(zone, Math.atan2(v[0], v[2]), Math.asin(clamp(v[1] / d, -1, 1)));
  const r = zone.range(dir.yaw, dir.el);
  const c = at(t, dir.yaw, dir.el, r ? clamp(d, r[0] + 0.01, r[1] - 0.01) : d);
  return [r4(c[0]), r4(c[1]), r4(c[2])];
}

/** What the planner is told: which of its words this scene can actually deliver. */
export function summarize(ctx: PlanContext): SceneSummary {
  const one = (s: Partial<PlanShot>) => planShots({ title: "", mood: "", shots: [{ id: "p", framing: "medium", angle: "front", height: "eye", focus: "center", lens: "normal", move: "static", durationS: 3, ...s }] }, ctx);
  const reachableAngles = ANGLES.filter((a) => !one({ angle: a }).report[0].changes.some((c) => c.field === "angle"));
  const reachableHeights = HEIGHTS.filter((x) => !one({ height: x }).report[0].changes.some((c) => c.field === "height"));
  const orbit = one({ angle: reachableAngles[0] ?? "front", move: "orbit", orbitDeg: 120 }).shotList.shots[0];
  const yawOf = (k: CameraKey) => Math.atan2(k.position[0] - k.target[0], k.position[2] - k.target[2]);
  const span = orbit.path === "orbit" ? orbit.keys.slice(1).reduce((a, k, i) => a + Math.abs(deg(wrap(yawOf(k) - yawOf(orbit.keys[i])))), 0) : 0;
  return {
    scene: ctx.scene, kind: ctx.kind,
    product: { name: ctx.product.name, sizeM: ctx.product.size.map((x) => Math.round(x * 100) / 100) as [number, number, number] },
    reachableAngles, reachableHeights, maxOrbitDeg: Math.round(span),
    note: ctx.kind === "panorama"
      ? `A 360 room seen from near its centre: the camera stays within ${ctx.panoRadiusM.toFixed(1)} m of that point. Variety comes from framing, lens and height more than from big camera travel.`
      : `A stage view: the room only exists within ${ctx.safeVolume.maxYawDeg} degrees either side of its front view. The camera can come close or stay back.`,
  };
}
