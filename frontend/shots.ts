// Shots step of the scene page: the cameras of the ad, shared between the user and the planner.
//   - The planner: type what the ad should be, one LLM call answers in fixed words (backend/server/devApi/shotsApi.ts ->
//     server/plan.ts). Everything after that happens here, instantly: shared/plan.ts turns the words into
//     cameras the room can show and says what it had to change.
//   - The user: double-click the floor to stand a camera there, press C for a camera at the current view, drag a
//     camera's dot to move it (Shift: up and down), Delete to remove it. A camera the user placed keeps its
//     position; the planner may change its words (framing, move, timing) but never moves it.
//   - Between two shots: a cut, or a camera move (the camera travels to the next shot; together they are one take).
//   - Timeline under the view: one block per shot, click to edit, double-click to look through it; the ruler
//     above it scrubs; Play plays the cut through the shot cameras at 24 fps with the 16:9 frame marked.
// Saved to scenes/<name>/shots.json as { text, brief, shotList, report, takes }; shotList is the format the
// exporter and finishShots read.
import * as THREE from "three";
import { Line2 } from "three/addons/lines/Line2.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import { sampleFrame, sampleShot } from "../backend/shared/compile";
import { ANGLE_DEG, FILL, fovToMm, MIN_CAMERA_Y, nearestAllowed, planShots, summarize, type PlanContext, type PlanResult } from "../backend/shared/plan";
import { ANGLES, DEFAULT_BRIEF, FOCUSES, FRAMINGS, HEIGHTS, LENSES, MOVES, PLAN_LIMITS, type PFraming, type PlanBrief, type PlanShot } from "../backend/shared/planVocab";
import type { SceneManifest, Vec3 } from "../backend/shared/scene";
import { paidText, twoClicks } from "./confirm";

type Manifest = Pick<SceneManifest, "set" | "safeVolume"> & { generated?: { kind?: string; prompt?: string } };
interface SubjectBox { name: string; base: Vec3; size: Vec3; rotationY: number }
/** Everything the video step needs. */
export interface PlanSnapshot { scene: string; manifest: Manifest; brief: PlanBrief; result: PlanResult; text: string; subject: SubjectBox | null }

const COLORS = ["#ff5a5f", "#3fa7ff", "#ffc93f", "#6fe07a", "#c77dff", "#ff8c42"];
const OUTSIDE = "#ff3b3b";
// Camera paths are coloured by the camera's speed at that moment: one hue, light (slow) -> dark (fast), a sequential
// scale. Steps 250..700 of a blue ramp; the lightest step still reads against white walls because every overlay line
// sits on a dark contour (HALO) that separates it from the room behind.
const SPEED_RAMP = ["#84b9f3", "#6aabf1", "#519ced", "#338ced", "#257de0", "#2370cd", "#1b64be", "#1757ac", "#0f4a96", "#0e3d7e"];
const SPEED_STEP_MS = 0.25; // the scale's top end is the fastest moment of the plan, rounded up to this
const HALO = 0x161821, HALO_OPACITY = 0.5, HALO_PX = 5, CORE_PX = 2.2, PATH_PX = 3.2, PATH_HALO_PX = 6.5;
const speedColor = (() => {
  const ramp = SPEED_RAMP.map((h) => new THREE.Color(h));
  return (v: number, max: number, out: THREE.Color) => {
    const x = THREE.MathUtils.clamp(max > 0 ? v / max : 0, 0, 1) * (ramp.length - 1), i = Math.min(ramp.length - 2, Math.floor(x));
    return out.lerpColors(ramp[i], ramp[i + 1], x - i);
  };
})();
const ASPECT = 16 / 9, FPS = PLAN_LIMITS.fps;
const NOSAVE = new URLSearchParams(location.search).has("nosave"); // for checks that must not touch shots.json
const LABEL: Record<string, string> = {
  wide: "Wide", medium: "Medium", close: "Close", detail: "Detail",
  front: "Front", front34L: "Front, from the left", front34R: "Front, from the right", sideL: "Left side", sideR: "Right side", back: "Back",
  low: "Low", eye: "Eye level", high: "High",
  center: "Centre", top: "Top", base: "Base",
  normal: "Normal lens", tele: "Long lens",
  static: "Static", orbit: "Orbit", dolly_in: "Push in", dolly_out: "Pull out", crane_up: "Crane up", crane_down: "Crane down", to_next: "Move to next camera",
};
const lensLabel = (v: string) => (v === "wide" ? "Wide lens" : LABEL[v]);
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  Object.assign(n, props);
  n.append(...kids);
  return n;
};
const svg = (tag: string, attrs: Record<string, string | number>, text?: string) => {
  const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  if (text) n.textContent = text;
  return n;
};
const typing = (e: Event) => { const t = e.target as HTMLElement | null; return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable); };
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

export function createShotsLayer(o: {
  scene: THREE.Scene; camera: THREE.PerspectiveCamera; renderer: THREE.WebGLRenderer; main: HTMLElement;
  panel: HTMLElement;                     // the Shots step in the sidebar
  subject: () => SubjectBox | null;
  onDrive?: (on: boolean) => void;        // a shot camera took over the view, or gave it back
  onChange?: () => void;                  // the plan changed
  onSelect?: () => void;                  // a shot was picked in the room or the timeline
  onNext?: () => void;
  place?: (text: string) => Promise<string>; // "hang it on the bulletin board": moves the product (product.ts)
}) {
  const canvas = o.renderer.domElement;
  let sceneName = "", manifest: Manifest | null = null;
  let brief: PlanBrief | null = null, result: PlanResult | null = null, selected: string | null = null;
  let panoRadius = 0.8;
  const undo: (PlanBrief | null)[] = [];

  const context = (): PlanContext | null => {
    if (!manifest) return null;
    const product = o.subject() ?? { name: "a 30 cm stand-in box", base: [0, 0, 0] as Vec3, size: [0.3, 0.3, 0.3] as Vec3, rotationY: 0 };
    return { scene: sceneName, kind: manifest.generated?.kind === "panorama" ? "panorama" : "stage", product, photoCamera: manifest.set.photoCamera, safeVolume: manifest.safeVolume, panoRadiusM: panoRadius };
  };
  const indexOf = (id: string | null) => (brief && id ? brief.shots.findIndex((s) => s.id === id) : -1);
  const colorOf = (i: number) => (result?.report[i]?.outside ? OUTSIDE : COLORS[i % COLORS.length]);
  const nextId = () => { let n = 1; while (brief?.shots.some((s) => s.id === `c${n}`)) n++; return `c${n}`; };
  const productCentre = (ctx: PlanContext): Vec3 => [ctx.product.base[0], ctx.product.base[1] + ctx.product.size[1] / 2, ctx.product.base[2]];

  // ======================================================================================================
  // Cameras drawn in the room
  // ======================================================================================================
  const overlay = new THREE.Group();
  o.scene.add(overlay);
  const handles: { mesh: THREE.Mesh; id: string }[] = [];
  let speedMax = SPEED_STEP_MS, pathCount = 0; // the speed scale's top end (m/s), and how many paths are drawn
  const noDepth = <T extends THREE.Material>(m: T) => { m.transparent = true; m.depthTest = false; m.depthWrite = false; return m; };
  function numberSprite(n: number, color: string) {
    const c = document.createElement("canvas");
    c.width = c.height = 64;
    const g = c.getContext("2d")!;
    g.fillStyle = color; g.beginPath(); g.arc(32, 32, 27, 0, Math.PI * 2); g.fill();
    g.lineWidth = 4; g.strokeStyle = `rgba(22, 24, 33, ${HALO_OPACITY + 0.15})`; g.stroke(); // contour against the room
    g.fillStyle = "#0b1220"; g.font = "bold 34px system-ui, sans-serif"; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(String(n), 32, 34);
    const s = new THREE.Sprite(noDepth(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), sizeAttenuation: false })));
    s.scale.set(0.032, 0.032, 1);
    s.renderOrder = 14;
    return s;
  }
  /** Wide lines in screen pixels, drawn over everything. `opacity` < 1 for the contour. */
  const fatMaterial = (p: { color: THREE.ColorRepresentation; px: number; opacity?: number; vertexColors?: boolean; dashed?: boolean }) =>
    noDepth(new LineMaterial({ color: p.color, linewidth: p.px, opacity: p.opacity ?? 1, vertexColors: !!p.vertexColors, dashed: !!p.dashed, dashSize: 0.05, gapSize: 0.035 }));
  function frustum(position: Vec3, target: Vec3, fovY: number, color: string, far: number) {
    const cam = new THREE.PerspectiveCamera(fovY, ASPECT, 0.02, far);
    cam.position.set(...position);
    cam.lookAt(...target);
    cam.updateMatrixWorld();
    // CameraHelper only to get the outline's segments (in the camera's own space); drawn as wide lines on a contour.
    const h = new THREE.CameraHelper(cam);
    const geo = new LineSegmentsGeometry().setPositions(h.geometry.getAttribute("position").array as Float32Array);
    h.dispose();
    const g = new THREE.Group();
    g.matrixAutoUpdate = false;
    g.matrix.copy(cam.matrixWorld);
    g.matrixWorldNeedsUpdate = true;
    const halo = new LineSegments2(geo, fatMaterial({ color: HALO, px: HALO_PX, opacity: HALO_OPACITY }));
    const core = new LineSegments2(geo, fatMaterial({ color, px: CORE_PX }));
    halo.renderOrder = 11; core.renderOrder = 12;
    g.add(halo, core);
    return g;
  }
  function clearOverlay() {
    for (const c of [...overlay.children]) {
      overlay.remove(c);
      c.traverse((x) => {
        const m = x as THREE.Mesh;
        m.geometry?.dispose();
        const mat = m.material as (THREE.Material & { map?: THREE.Texture }) | undefined;
        mat?.map?.dispose();
        mat?.dispose?.();
      });
    }
    handles.length = 0;
    pathCount = 0;
  }
  function drawOverlay() {
    clearOverlay();
    if (!result || !brief) return;
    const index = new Map(brief.shots.map((s, i) => [s.id, i]));
    // Speed (m/s) at every sample of every path first: one scale for the whole plan, so the same colour is the
    // same speed in every shot and in the camera moves between them.
    const N = 64;
    const paths = result.shotList.shots.flatMap((shot) => {
      const travel = !index.has(shot.id);
      const i = index.get(travel ? shot.id.replace(/-in$/, "") : shot.id);
      if (i === undefined) return [];
      const dur = shot.endS - shot.startS, e = Math.min(1 / FPS, dur / 2);
      const at = (t: number) => new THREE.Vector3(...sampleShot(shot, THREE.MathUtils.clamp(t, 0, dur)).position);
      const pts: THREE.Vector3[] = [], speed: number[] = [];
      for (let k = 0; k <= N; k++) {
        const t = (dur * k) / N;
        pts.push(at(t));
        const t0 = Math.max(0, t - e), t1 = Math.min(dur, t + e);
        speed.push(t1 > t0 ? at(t1).distanceTo(at(t0)) / (t1 - t0) : 0);
      }
      return [{ shot, travel, i, dur, pts, speed }];
    });
    const fastest = Math.max(0, ...paths.flatMap((p) => p.speed));
    speedMax = Math.max(SPEED_STEP_MS, Math.ceil(fastest / SPEED_STEP_MS - 1e-9) * SPEED_STEP_MS);
    pathCount = paths.length;
    const c = new THREE.Color();
    for (const { shot, travel, i, dur, pts, speed } of paths) {
      const color = colorOf(i);
      const geo = new LineGeometry();
      geo.setPositions(pts.flatMap((p) => [p.x, p.y, p.z]));
      geo.setColors(speed.flatMap((v) => speedColor(v, speedMax, c).toArray()));
      const halo = new Line2(geo, fatMaterial({ color: HALO, px: PATH_HALO_PX, opacity: HALO_OPACITY, dashed: travel }));
      const line = new Line2(geo, fatMaterial({ color: 0xffffff, px: PATH_PX, vertexColors: true, dashed: travel }));
      if (travel) line.computeLineDistances(); // the distances live on the shared geometry, so the contour dashes with it
      halo.renderOrder = 11; line.renderOrder = 12;
      overlay.add(halo, line);
      if (travel) continue;
      const a = sampleShot(shot, 0), b = sampleShot(shot, dur);
      overlay.add(frustum(a.position, a.target, a.fovY, color, 0.24));
      if (Math.hypot(a.position[0] - b.position[0], a.position[1] - b.position[1], a.position[2] - b.position[2]) > 0.02 || Math.abs(a.fovY - b.fovY) > 1) overlay.add(frustum(b.position, b.target, b.fovY, color, 0.14));
      // The dot you grab. Solid for your cameras, a wire ball for the planner's.
      const placed = !!brief.shots[i].place;
      const handle = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 14), noDepth(new THREE.MeshBasicMaterial({ color, wireframe: !placed })));
      handle.position.set(...a.position);
      handle.renderOrder = 13;
      // Contour: a slightly larger dark ball drawn first, seen as a ring around the dot. Not hit by the picking ray
      // (that tests the handles only, not their children).
      const rim = new THREE.Mesh(new THREE.SphereGeometry(1.3, 20, 14), noDepth(new THREE.MeshBasicMaterial({ color: HALO, opacity: HALO_OPACITY + 0.15, side: THREE.BackSide })));
      rim.renderOrder = 12;
      handle.add(rim);
      if (brief.shots[i].id === selected) handle.add(new THREE.Mesh(new THREE.SphereGeometry(1.8, 20, 14), noDepth(new THREE.MeshBasicMaterial({ color: HALO, wireframe: true, opacity: 0.85 }))));
      overlay.add(handle);
      handles.push({ mesh: handle, id: brief.shots[i].id });
      const tag = numberSprite(i + 1, color);
      tag.position.set(a.position[0], a.position[1] + 0.09, a.position[2]);
      overlay.add(tag);
    }
    if (result.zone.kind === "panorama") {
      const z = result.zone, ring = new THREE.Mesh(new THREE.RingGeometry(z.radiusM * 0.985, z.radiusM, 96), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.5, depthWrite: false, side: THREE.DoubleSide }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(z.centre[0], 0.012, z.centre[2]);
      ring.renderOrder = 12;
      overlay.add(ring);
    }
    overlay.visible = showCams.checked && !driving;
  }
  /** Dots keep about the same size on screen, whatever the distance. */
  function scaleHandles() {
    for (const h of handles) h.mesh.scale.setScalar(Math.max(0.012, o.camera.position.distanceTo(h.mesh.position) * 0.018));
  }

  // ======================================================================================================
  // Timeline under the view
  // ======================================================================================================
  const style = el("style");
  style.textContent = `
    .tl { position: absolute; left: 0; right: 0; bottom: 0; z-index: 5; background: var(--tl-bg); border-top: 1px solid var(--line); padding: 8px 14px 10px; }
    .tl-top { display: flex; gap: 10px; align-items: center; margin-bottom: 6px; font-size: 12.5px; color: var(--dim); }
    .tl-top button { padding: 4px 12px; }
    .tl-top .grow { flex: 1; }
    .tl-time { font: 12px ui-monospace, Consolas, monospace; color: var(--soft); }
    .tl-track { position: relative; }
    .tl-ruler { height: 14px; border-radius: 4px 4px 0 0; background: repeating-linear-gradient(90deg, var(--line-strong) 0 1px, transparent 1px 24px); cursor: ew-resize; }
    .tl-row { display: flex; height: 46px; }
    .tl-block { min-width: 0; position: relative; border-radius: 6px; border: 1px solid var(--line-strong); border-top-width: 3px; background: var(--panel); padding: 4px 8px; cursor: pointer; overflow: hidden; text-align: left; color: inherit; font: inherit; font-size: 12px; line-height: 1.3; }
    .tl-block b { margin-right: 4px; }
    .tl-block small { display: block; color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tl-block .t { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: block; }
    .tl-block.sel { outline: 2px solid var(--sel); outline-offset: -2px; }
    .tl-block .mine { position: absolute; right: 6px; top: 3px; font-size: 10.5px; color: var(--chip-ink); background: var(--chip-bg); border-radius: 4px; padding: 0 4px; }
    .tl-travel { min-width: 0; border-radius: 4px; margin: 8px 0; opacity: .8; }
    .tl-join { position: absolute; top: -4px; transform: translateX(-50%); z-index: 2; padding: 1px 8px; font-size: 11px; border-radius: 999px; background: var(--panel); border: 1px solid var(--line-strong); color: var(--soft); cursor: pointer; }
    .tl-join.move { border-color: var(--accent); color: var(--accent); }
    .tl-head { position: absolute; top: 0; bottom: 0; width: 2px; background: var(--sel); pointer-events: none; z-index: 3; }
    .tl-hint { margin-top: 6px; font-size: 12px; color: var(--dim); }
    .tl-hint kbd { font: 11px ui-monospace, Consolas, monospace; border: 1px solid var(--line-strong); border-radius: 4px; padding: 0 4px; color: var(--soft); }
    .tl-empty { height: 60px; display: grid; place-items: center; color: var(--dim); font-size: 13px; border: 1px dashed var(--line-strong); border-radius: 8px; text-align: center; padding: 0 12px; }
    #shots-ui .row { display: flex; gap: 8px; align-items: center; margin-top: 8px; flex-wrap: wrap; }
    #shots-ui .row > * { min-width: 0; }
    #shots-ui .links { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 8px; font-size: 12.5px; }
    #shots-ui select, #shots-ui input[type=number] { width: 100%; padding: 6px; border-radius: 6px; border: 1px solid var(--line); background: var(--field); color: inherit; font: inherit; font-size: 12.5px; }
    #shots-ui .msg { margin-top: 8px; font-size: 12.5px; }
    #shots-ui .msg.bad { color: var(--bad); }
    #shots-ui .tip { font-size: 12.5px; color: var(--soft); background: var(--tip-bg); border: 1px solid var(--tip-line); border-radius: 8px; padding: 10px 12px; display: grid; gap: 8px; }
    #shots-ui .tip b { color: var(--text); font-weight: 600; }
    #shots-ui .card { border: 1px solid var(--line); border-radius: 10px; padding: 12px; background: var(--panel); }
    #shots-ui .card.none { color: var(--dim); font-size: 13px; border-style: dashed; background: none; }
    #shots-ui .head { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    #shots-ui .head b { font-size: 15px; }
    #shots-ui .head .grow { flex: 1; }
    #shots-ui .head button { padding: 4px 10px; font-size: 12.5px; }
    #shots-ui .owner { font-size: 11px; border-radius: 4px; padding: 1px 6px; border: 1px solid var(--line); color: var(--dim); }
    #shots-ui .owner.mine { background: var(--chip-bg); color: var(--chip-ink); border-color: var(--chip-bg); }
    #shots-ui .dot { width: 11px; height: 11px; border-radius: 50%; flex: none; }
    #shots-ui .note { font-size: 12.5px; margin-top: 6px; }
    #shots-ui .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 10px; }
    #shots-ui .grid label, #shots-ui .join { display: grid; gap: 3px; font-size: 11.5px; color: var(--dim); }
    #shots-ui .join { margin-top: 10px; }
    #shots-ui .seg { display: flex; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
    #shots-ui .seg button { flex: 1; border: none; border-radius: 0; padding: 6px; font-size: 12.5px; background: var(--field); }
    #shots-ui .seg button.on { background: var(--accent); color: var(--accent-ink); font-weight: 600; }
    #shots-ui .facts { margin-top: 10px; font: 11.5px ui-monospace, Consolas, monospace; color: var(--soft); }
    #shots-ui ul.notes { margin: 8px 0 0; padding: 0; list-style: none; display: grid; gap: 6px; font-size: 12.5px; }
    #shots-ui ul.notes li.change { color: var(--warn); }
    #shots-ui ul.notes li.warn { color: var(--bad); }
    #shots-ui ul.notes small { display: block; color: var(--dim); }
    #shots-ui svg.map { display: block; width: 100%; height: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--panel); }
    #shots-ui svg.map text { font: 10px system-ui, sans-serif; fill: var(--dim); }
    #shots-ui input[type=range] { flex: 1; }
    #shots-ui .row.height { margin-top: 10px; font-size: 12px; color: var(--dim); }
    #shots-ui .row.height output { flex: 0 0 52px; text-align: right; font: 12px ui-monospace, Consolas, monospace; color: var(--soft); }`;
  style.textContent += `
    .speed-key { position: absolute; left: 14px; top: 52px; z-index: 4; pointer-events: none; background: var(--overlay); border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px 7px; font-size: 11.5px; color: var(--soft); box-shadow: 0 2px 8px -4px rgba(22, 24, 33, 0.25); }
    .speed-key b { color: var(--text); font-weight: 600; }
    .speed-key .bar { width: 168px; height: 8px; border-radius: 4px; margin: 6px 0 3px; background: linear-gradient(90deg, ${SPEED_RAMP.join(", ")}); box-shadow: 0 0 0 1px rgba(22, 24, 33, 0.35); }
    .speed-key .ticks { display: flex; justify-content: space-between; font: 11px ui-monospace, Consolas, monospace; }`;
  document.head.append(style);

  // Legend for the path colours. Shown whenever the paths are.
  const keyMax = el("span"), keyMid = el("span");
  const speedKey = el("div", { className: "speed-key", hidden: true, title: "The colour along each path is the camera's speed at that moment" },
    el("b", { textContent: "Camera speed" }), el("div", { className: "bar" }), el("div", { className: "ticks" }, el("span", { textContent: "0" }), keyMid, keyMax));
  o.main.append(speedKey);
  function syncKey() {
    const show = overlay.visible && pathCount > 0;
    if (speedKey.hidden === show) speedKey.hidden = !show;
    const max = `${speedMax.toFixed(2)} m/s`, mid = (speedMax / 2).toFixed(2);
    if (keyMax.textContent !== max) { keyMax.textContent = max; keyMid.textContent = mid; }
  }

  const timeline = el("div", { className: "tl", hidden: true });
  const playBtn = el("button", { textContent: "▶ Play" }), backBtn = el("button", { textContent: "Back to the room", hidden: true });
  const timeOut = el("span", { className: "tl-time" }), takesOut = el("span");
  const ruler = el("div", { className: "tl-ruler", title: "Drag to scrub through the cut" });
  const row = el("div", { className: "tl-row" }), joins = el("div"), head = el("div", { className: "tl-head" });
  const track = el("div", { className: "tl-track" }, ruler, row, joins, head);
  const emptyRow = el("div", { className: "tl-empty", textContent: "No shots yet. Describe the ad in the Shots step, or double-click the floor to put a camera there." });
  const hint = el("div", { className: "tl-hint" });
  hint.innerHTML = "Double-click the floor: new camera there · <kbd>C</kbd> camera from your view · drag a dot to move it, <kbd>Shift</kbd>+drag or <kbd>PgUp</kbd> / <kbd>PgDn</kbd> for height · <kbd>Del</kbd> remove · <kbd>Space</kbd> play · <kbd>Esc</kbd> back · <kbd>Ctrl</kbd>+<kbd>Z</kbd> undo";
  timeline.append(el("div", { className: "tl-top" }, playBtn, timeOut, takesOut, el("span", { className: "grow" }), backBtn), track, emptyRow, hint);
  o.main.append(timeline);

  // ======================================================================================================
  // Looking through a shot camera
  // ======================================================================================================
  const frameWrap = el("div", { hidden: true }), frameBox = el("div"), frameTag = el("span");
  frameWrap.style.cssText = "position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:2";
  frameBox.style.cssText = "position:absolute;box-shadow:0 0 0 4000px var(--mask);outline:1px solid var(--mask-edge)";
  frameTag.style.cssText = "position:absolute;left:8px;top:8px;font:12px ui-monospace,Consolas,monospace;background:var(--overlay);color:var(--text);padding:3px 8px;border-radius:4px";
  frameBox.append(frameTag);
  frameWrap.append(frameBox);
  canvas.after(frameWrap);
  // The 16:9 frame sits in the part of the view above the timeline.
  const viewH = () => Math.max(1, o.main.clientHeight - (timeline.hidden ? 0 : timeline.offsetHeight));
  function fitFrame() {
    const w = o.main.clientWidth, h = viewH(), fw = Math.min(w, h * ASPECT), fh = fw / ASPECT;
    frameBox.style.width = `${fw}px`; frameBox.style.height = `${fh}px`;
    frameBox.style.left = `${(w - fw) / 2}px`; frameBox.style.top = `${(h - fh) / 2}px`;
  }
  new ResizeObserver(fitFrame).observe(o.main);
  new ResizeObserver(fitFrame).observe(timeline);

  let driving = false, playing = false, frame = 0, playFrom = 0, playT0 = 0;
  let saved: { p: THREE.Vector3; q: THREE.Quaternion; fov: number } | null = null;
  const total = () => (result ? Math.round(result.shotList.totalS * FPS) : 0);
  function enter(f: number, play: boolean) {
    if (!result || !total()) return;
    if (!driving) {
      saved = { p: o.camera.position.clone(), q: o.camera.quaternion.clone(), fov: o.camera.fov };
      driving = true;
      o.onDrive?.(true);
      frameWrap.hidden = false;
      fitFrame();
    }
    frame = Math.max(0, Math.min(total() - 1, f));
    playing = play;
    playFrom = frame; playT0 = performance.now();
    overlay.visible = false;
    showTransport();
  }
  function leave() {
    if (!driving) return;
    driving = playing = false;
    o.camera.clearViewOffset();
    if (saved) { o.camera.position.copy(saved.p); o.camera.quaternion.copy(saved.q); o.camera.fov = saved.fov; o.camera.updateProjectionMatrix(); }
    saved = null;
    frameWrap.hidden = true;
    overlay.visible = showCams.checked;
    o.onDrive?.(false);
    showTransport();
    movePlayhead();
    mapPlayhead(null);
  }
  /** Called every frame by the page. True while a shot camera owns the view. */
  function drive(now: number) {
    syncKey();
    if (!driving || !result) { scaleHandles(); return false; }
    if (playing) {
      frame = playFrom + Math.floor(((now - playT0) / 1000) * FPS);
      if (frame >= total()) { frame = total() - 1; playing = false; showTransport(); }
    }
    const c = sampleFrame(result.shotList, frame);
    o.camera.position.set(...c.position);
    o.camera.up.set(0, 1, 0);
    o.camera.lookAt(...c.target);
    // The shot's lens is for a 16:9 picture shown in the frame above the timeline. Seen through the whole canvas,
    // the frame's height is viewH of the canvas height, centred viewH / 2 from the top: widen the lens to match
    // and shift the picture up so the frame shows exactly what the shot camera sees.
    const W = o.main.clientWidth, H = o.main.clientHeight, h = viewH();
    const frameH = Math.min(h, W / ASPECT), tanHalf = Math.tan(THREE.MathUtils.degToRad(c.fovY) / 2) * (H / frameH);
    o.camera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(tanHalf));
    o.camera.setViewOffset(W, H, 0, (H - h) / 2, W, H);
    o.camera.updateProjectionMatrix();
    const i = indexOf(c.shot.id.replace(/-in$/, ""));
    const text = `${c.shot.id.endsWith("-in") ? `moving to shot ${i + 1}` : `shot ${i + 1}`} · ${Math.round(fovToMm(c.fovY))} mm · frame ${frame} · ${(frame / FPS).toFixed(2)} s`;
    if (frameTag.textContent !== text) { frameTag.textContent = text; movePlayhead(); mapPlayhead(c.position); }
    return true;
  }

  const pct = (f: number) => `${(100 * f) / Math.max(1, total())}%`;
  function drawTimeline() {
    timeline.hidden = !manifest;
    const has = !!result && !!brief && brief.shots.length > 0;
    track.hidden = !has; emptyRow.hidden = has;
    row.replaceChildren(); joins.replaceChildren();
    playBtn.disabled = !has;
    if (!has) { timeOut.textContent = ""; takesOut.textContent = ""; return; }
    const r = result!, b = brief!;
    b.shots.forEach((s, i) => {
      const rep = r.report[i];
      if (!rep) return;
      const color = colorOf(i);
      if (rep.travel) {
        const t = el("div", { className: "tl-travel", title: `The camera moves to shot ${i + 1} (${rep.travel.seconds.toFixed(1)} s)` });
        t.style.flex = `${rep.travel.frames[1] - rep.travel.frames[0]} 1 0`;
        t.style.background = `repeating-linear-gradient(135deg, ${color}88 0 6px, transparent 6px 12px)`;
        row.append(t);
      }
      const shot = r.shotList.shots.find((x) => x.id === s.id)!;
      const blk = el("button", { className: `tl-block${s.id === selected ? " sel" : ""}`, title: "Click to edit · double-click to look through this camera" },
        el("span", { className: "t" }, el("b", { textContent: String(i + 1) }), `${LABEL[s.framing]} · ${LABEL[shot.source.move] ?? LABEL[s.move]}`),
        el("small", { textContent: `${((rep.frames[1] - rep.frames[0]) / FPS).toFixed(1)} s · ${rep.lensMm[0]} mm` }));
      if (s.place) blk.append(el("span", { className: "mine", textContent: "yours" }));
      blk.style.flex = `${rep.frames[1] - rep.frames[0]} 1 0`;
      blk.style.borderTopColor = color;
      blk.addEventListener("click", () => pick(s.id));
      blk.addEventListener("dblclick", () => enter(rep.frames[0], false));
      row.append(blk);
      if (i > 0 && b.shots[i - 1].move === "to_next" && r.shotList.shots.find((x) => x.id === b.shots[i - 1].id)?.source.move === "to_next") {
        const j = el("span", { className: "tl-join move", textContent: "glides", title: `Shot ${i} moves into this camera: no cut. Change shot ${i}'s move to cut here.` });
        j.style.left = pct(rep.frames[0]);
        joins.append(j);
      } else if (i > 0) {
        const move = s.transitionIn === "move" && !!rep.travel;
        const at = move ? (rep.travel!.frames[0] + rep.travel!.frames[1]) / 2 : rep.frames[0];
        const j = el("button", { className: `tl-join${move ? " move" : ""}`, textContent: move ? "move" : "cut", title: move ? "The camera moves into this shot. Click for a cut instead." : "A cut into this shot. Click to make the camera move here instead." });
        j.style.left = pct(at);
        j.addEventListener("click", (e) => { e.stopPropagation(); edit((bb) => { bb.shots[i] = { ...bb.shots[i], transitionIn: move ? "cut" : "move" }; }); });
        joins.append(j);
      }
    });
    timeOut.textContent = `${r.shotList.totalS.toFixed(1)} s of ${PLAN_LIMITS.maxTotalS} s`;
    takesOut.textContent = `· ${b.shots.length} shot${b.shots.length === 1 ? "" : "s"} · ${r.takes.length} take${r.takes.length === 1 ? "" : "s"}`;
    movePlayhead();
  }
  function movePlayhead() { head.style.left = pct(frame); head.hidden = !driving; }
  function showTransport() {
    playBtn.textContent = playing ? "❚❚ Pause" : "▶ Play";
    backBtn.hidden = !driving;
  }
  // Scrubbing on the ruler
  let scrubbing = false;
  const scrubTo = (e: PointerEvent) => { const b = ruler.getBoundingClientRect(); enter(Math.round(((e.clientX - b.left) / b.width) * total()), false); };
  ruler.addEventListener("pointerdown", (e) => { if (!total()) return; scrubbing = true; ruler.setPointerCapture(e.pointerId); scrubTo(e); });
  ruler.addEventListener("pointermove", (e) => { if (scrubbing) scrubTo(e); });
  ruler.addEventListener("pointerup", () => (scrubbing = false));
  const togglePlay = () => { if (playing) { playing = false; showTransport(); } else enter(driving && frame < total() - 1 ? frame : 0, true); };
  playBtn.addEventListener("click", togglePlay);
  backBtn.addEventListener("click", leave);

  // ======================================================================================================
  // The Shots step in the sidebar
  // ======================================================================================================
  const briefIn = el("textarea", { id: "shotBrief" });
  const planBtn = el("button", { className: "primary", textContent: "Plan shots" });
  const freshBtn = el("button", { className: "link", textContent: "New plan (keeps your cameras)" });
  const standardBtn = el("button", { className: "link", textContent: "Start from three standard shots" });
  const clearBtn = el("button", { className: "link", textContent: "Remove all shots" });
  const msg = el("p", { className: "msg" }), who = el("p", { className: "cost" });
  const fromViewBtn = el("button", { textContent: "Add a camera where I am looking from  (C)" });
  const tip = el("div", { className: "tip" },
    el("span", {}, el("b", { textContent: "Your own cameras: " }), "double-click the floor to stand a camera there, or press C to put one where you are looking from. Drag a dot to move it. The planner keeps your cameras where you put them."),
    fromViewBtn);
  const inspector = el("div");
  const map = svg("svg", { class: "map", viewBox: "0 0 324 220", role: "img", "aria-label": "Top view of the product, the region the camera may use, and each shot's camera path" }) as SVGSVGElement;
  const showCams = el("input", { type: "checkbox", checked: true, id: "shotCams" });
  const radiusIn = el("input", { type: "range", min: "0.2", max: "3", step: "0.05", value: String(panoRadius), id: "shotRadius" }), radiusOut = el("output");
  const radiusRow = el("div", { className: "row", hidden: true }, el("label", { textContent: "Camera range", htmlFor: "shotRadius", title: "How far from where the 360 room was captured the planner may put a camera" }), radiusIn, radiusOut);
  const mapBox = el("details", {}, el("summary", { textContent: "Map from above" }), map,
    el("label", { className: "row check" }, showCams, " show the cameras in the room"), radiusRow);
  const nextBtn = el("button", { className: "next", textContent: "Next: make the video →" });
  nextBtn.addEventListener("click", () => o.onNext?.());
  const ui = el("div", { id: "shots-ui" },
    el("div", {}, el("h2", { textContent: "Describe the ad" }), briefIn, el("div", { className: "row" }, planBtn), el("div", { className: "links" }, freshBtn, standardBtn, clearBtn), msg, who),
    el("div", {}, el("h2", { textContent: "Selected shot" }), inspector),
    tip, mapBox, nextBtn);
  ui.style.cssText = "display:flex;flex-direction:column;gap:16px";
  o.panel.append(ui);
  for (const type of ["keydown", "keyup"]) o.panel.addEventListener(type, (e) => e.stopPropagation());
  const say = (text: string, bad = false) => { msg.textContent = text; msg.classList.toggle("bad", bad); };

  function showAskState() {
    const has = !!brief?.shots.length;
    planBtn.textContent = has ? "Change the shots" : "Plan shots";
    briefIn.placeholder = has
      ? "Ask for a change, for example: make shot 2 tighter, or let the camera move between all shots."
      : "What should the ad be? For example: a calm three-shot ad, open on the room, get close on the logo, end on the front.";
    freshBtn.hidden = !has; clearBtn.hidden = !has; standardBtn.hidden = has;
    nextBtn.hidden = !has;
  }

  // ---- the selected shot ----
  function choose<T extends string>(values: readonly T[], value: T, label: (v: string) => string, onPick: (v: T) => void) {
    const s = el("select", {}, ...values.map((v) => el("option", { value: v, textContent: label(v) })));
    s.value = value;
    s.addEventListener("change", () => onPick(s.value as T));
    return s;
  }
  function number(value: number, min: number, max: number, step: number, onPick: (v: number) => void) {
    const n = el("input", { type: "number", min: String(min), max: String(max), step: String(step), value: String(value) });
    n.addEventListener("change", () => { const v = Number(n.value); if (Number.isFinite(v)) onPick(Math.min(max, Math.max(min, v))); });
    return n;
  }
  const field = (name: string, control: HTMLElement) => el("label", {}, name, control);
  function drawInspector() {
    inspector.replaceChildren();
    const i = indexOf(selected);
    if (!brief || !result || i < 0) {
      inspector.append(el("div", { className: "card none", textContent: brief?.shots.length ? "Click a camera in the room, or a shot in the timeline below, to change it." : "Nothing yet. Plan the shots above, or put your own camera in the room." }));
      return;
    }
    const s = brief.shots[i], rep = result.report[i], color = colorOf(i);
    const set = <K extends keyof PlanShot>(key: K) => (v: PlanShot[K]) => edit((b) => { b.shots[i] = { ...b.shots[i], [key]: v }; });
    const look = el("button", { textContent: "Look through" }), del = el("button", { textContent: "Remove" });
    look.addEventListener("click", () => enter(rep.frames[0], false));
    del.addEventListener("click", () => removeShot(s.id));
    const dot = el("span", { className: "dot" });
    dot.style.background = color;
    const card = el("div", { className: "card" },
      el("div", { className: "head" }, dot, el("b", { textContent: `Shot ${i + 1}` }), el("span", { className: `owner${s.place ? " mine" : ""}`, textContent: s.place ? "your camera" : "planner's camera" }), el("span", { className: "grow" }), look, del));
    if (s.note) card.append(el("p", { className: "note", textContent: s.note }));
    if (i > 0 && brief.shots[i - 1].move === "to_next") card.append(el("p", { className: "note", textContent: `Shot ${i} glides into this camera, so there is no cut here.` }));
    else if (i > 0) {
      const move = s.transitionIn === "move";
      const cutB = el("button", { className: move ? "" : "on", textContent: "Cut to it" }), moveB = el("button", { className: move ? "on" : "", textContent: "Camera moves to it" });
      cutB.addEventListener("click", () => set("transitionIn")("cut"));
      moveB.addEventListener("click", () => set("transitionIn")("move"));
      card.append(el("div", { className: "join" }, `From shot ${i}`, el("div", { className: "seg" }, cutB, moveB)));
      if (move) card.append(el("div", { className: "grid" }, field("The move takes (s)", number(s.travelS ?? PLAN_LIMITS.travelDefaultS, PLAN_LIMITS.travelS[0], PLAN_LIMITS.travelS[1], 0.25, set("travelS")))));
    }
    const grid = el("div", { className: "grid" },
      field("Framing", choose(FRAMINGS, s.framing, (v) => LABEL[v], set("framing"))),
      field("Lens", choose(LENSES, s.lens, lensLabel, set("lens"))),
      field("Move", choose(MOVES, s.move, (v) => LABEL[v], set("move"))),
      field("Seconds", number(s.durationS, PLAN_LIMITS.minShotS, PLAN_LIMITS.maxShotS, 0.5, set("durationS"))));
    if (!s.place) grid.append(field("Camera stands", choose(ANGLES, s.angle, (v) => LABEL[v], set("angle"))), field("Height", choose(HEIGHTS, s.height, (v) => LABEL[v], set("height"))));
    grid.append(field("Aims at", choose(FOCUSES, s.focus, (v) => LABEL[v], set("focus"))));
    if (s.move === "to_next" && i === brief.shots.length - 1) grid.append(el("p", { className: "note", textContent: "This is the last shot, so there is no next camera to move to." }));
    if (s.move === "orbit") grid.append(field("Orbit, degrees (+ = right)", number(s.orbitDeg ?? 30, -120, 120, 5, (v) => set("orbitDeg")(v || 30))));
    if (s.move === "dolly_in" || s.move === "dolly_out") grid.append(field("Ends on", choose(FRAMINGS, s.endFraming ?? (FRAMINGS[FRAMINGS.indexOf(s.framing) + (s.move === "dolly_in" ? 1 : -1)] ?? s.framing), (v) => LABEL[v], set("endFraming"))));
    card.append(grid);
    // Camera height: drag the slider (or PageUp / PageDown). On a planner's camera this makes it yours, at that height.
    const hOut = el("output", { textContent: `${rep.start[1].toFixed(2)} m` });
    const hIn = el("input", { type: "range", min: String(MIN_CAMERA_Y), max: "3", step: "0.01", value: String(rep.start[1]), id: "shotHeight" });
    hIn.addEventListener("input", () => { hOut.textContent = `${hIn.valueAsNumber.toFixed(2)} m`; setHeight(s.id, hIn.valueAsNumber, true); });
    hIn.addEventListener("change", () => setHeight(s.id, hIn.valueAsNumber, false));
    card.append(el("div", { className: "row height" }, el("label", { textContent: "Camera height", htmlFor: "shotHeight" }), hIn, hOut));
    const lens = rep.lensMm[0] === rep.lensMm[1] ? `${rep.lensMm[0]} mm` : `${rep.lensMm[0]} to ${rep.lensMm[1]} mm`;
    const dist = Math.abs(rep.distanceM[0] - rep.distanceM[1]) < 0.01 ? `${rep.distanceM[0].toFixed(2)} m away` : `${rep.distanceM[0].toFixed(2)} to ${rep.distanceM[1].toFixed(2)} m away`;
    card.append(el("div", { className: "facts", textContent: `${lens} · ${dist} · ${((rep.frames[1] - rep.frames[0]) / FPS).toFixed(2)} s` }));
    const notes = el("ul", { className: "notes" });
    for (const w of rep.warnings) notes.append(el("li", { className: "warn", textContent: w }));
    for (const c of rep.changes) notes.append(el("li", { className: "change" }, `${c.field[0].toUpperCase()}${c.field.slice(1)}: ${c.from} changed to ${c.to}`, el("small", { textContent: `Why: ${c.why}.` })));
    if (notes.childElementCount) card.append(notes);
    const actions = el("div", { className: "row" });
    if (rep.outside) {
      const pull = el("button", { textContent: "Move it inside" });
      pull.addEventListener("click", () => { const ctx = context(); if (ctx) edit((b) => { b.shots[i] = { ...b.shots[i], place: { position: nearestAllowed(rep.start, ctx) } }; }); });
      actions.append(pull);
    }
    if (s.place) {
      const give = el("button", { textContent: "Let the planner place it" });
      give.title = "Forget the position you gave this camera; it goes back to the planner's words.";
      give.addEventListener("click", () => { const d = describe(s); edit((b) => { b.shots[i] = { ...b.shots[i], place: null, angle: d.angle, height: d.height }; }); });
      actions.append(give);
    }
    if (actions.childElementCount) card.append(actions);
    inspector.append(card);
  }

  // ---- the map: everything from above ----
  let toMap: (x: number, z: number) => [number, number] = (x, z) => [x, z];
  let mapHead: SVGElement | null = null;
  function drawMap() {
    map.replaceChildren();
    mapHead = null;
    const ctx = context();
    if (!ctx || !result || !brief) return;
    const pts: [number, number][] = [];
    const zone = result.zone, yawDir = (yaw: number, d: number, from: Vec3): [number, number] => [from[0] + d * Math.sin(yaw), from[2] + d * Math.cos(yaw)];
    let zonePts: [number, number][] = [];
    if (zone.kind === "stage") {
      const n = 20, arc = (d: number) => Array.from({ length: n + 1 }, (_, k) => yawDir(zone.refYaw - zone.halfYaw + (2 * zone.halfYaw * k) / n, d, zone.apex));
      zonePts = [...arc(zone.maxD), ...arc(zone.minD).reverse()];
    } else zonePts = Array.from({ length: 48 }, (_, k) => [zone.centre[0] + zone.radiusM * Math.cos((k / 48) * 2 * Math.PI), zone.centre[2] + zone.radiusM * Math.sin((k / 48) * 2 * Math.PI)]);
    pts.push(...zonePts);
    const p = ctx.product, c = Math.cos(p.rotationY), s = Math.sin(p.rotationY);
    const corner = (x: number, z: number): [number, number] => [p.base[0] + x * c + z * s, p.base[2] - x * s + z * c];
    const foot = [corner(-p.size[0] / 2, -p.size[2] / 2), corner(p.size[0] / 2, -p.size[2] / 2), corner(p.size[0] / 2, p.size[2] / 2), corner(-p.size[0] / 2, p.size[2] / 2)];
    pts.push(...foot);
    const index = new Map(brief.shots.map((x, i) => [x.id, i]));
    const paths = result.shotList.shots.map((shot) => {
      const dur = shot.endS - shot.startS, travel = !index.has(shot.id);
      return { travel, i: index.get(travel ? shot.id.replace(/-in$/, "") : shot.id) ?? 0, q: Array.from({ length: 25 }, (_, k) => { const v = sampleShot(shot, (dur * k) / 24).position; return [v[0], v[2]] as [number, number]; }) };
    });
    paths.forEach((x) => pts.push(...x.q));
    const pc = ctx.photoCamera.position;
    pts.push([pc[0], pc[2]]);
    const xs = pts.map((q) => q[0]), zs = pts.map((q) => q[1]), W = 324, H = 220, pad = 22;
    const minX = Math.min(...xs), maxX = Math.max(...xs), minZ = Math.min(...zs), maxZ = Math.max(...zs);
    const k = Math.min((W - 2 * pad) / Math.max(0.2, maxX - minX), (H - 2 * pad) / Math.max(0.2, maxZ - minZ));
    toMap = (x, z) => [W / 2 + (x - (minX + maxX) / 2) * k, H / 2 + (z - (minZ + maxZ) / 2) * k];
    const poly = (q: [number, number][]) => q.map(([x, z]) => toMap(x, z).map((v) => v.toFixed(1)).join(",")).join(" ");
    map.append(svg("polygon", { points: poly(zonePts), fill: "#3d6fe0", "fill-opacity": 0.08, stroke: "#3d6fe0", "stroke-opacity": 0.55, "stroke-dasharray": "4 3" }));
    map.append(svg("polygon", { points: poly(foot), style: "fill: var(--soft)", "fill-opacity": 0.85 }));
    const front = toMap(...corner(0, p.size[2] / 2)), nose = toMap(...corner(0, p.size[2] / 2 + Math.max(0.06, p.size[2] * 0.35)));
    map.append(svg("line", { x1: front[0], y1: front[1], x2: nose[0], y2: nose[1], style: "stroke: var(--soft)", "stroke-width": 1.5 }));
    const cap = toMap(pc[0], pc[2]);
    map.append(svg("path", { d: `M${cap[0] - 4} ${cap[1]}h8M${cap[0]} ${cap[1] - 4}v8`, stroke: "#8b93a1", "stroke-width": 1.2 }));
    map.append(svg("text", { x: Math.min(W - 60, cap[0] + 7), y: cap[1] + 3 }, zone.kind === "panorama" ? "captured here" : "room photo"));
    for (const x of paths) {
      const color = colorOf(x.i), a = toMap(...x.q[0]), b = toMap(...x.q[x.q.length - 1]), b0 = toMap(...x.q[x.q.length - 4]);
      map.append(svg("polyline", { points: poly(x.q), fill: "none", stroke: color, "stroke-width": x.travel ? 1.5 : 2, ...(x.travel ? { "stroke-dasharray": "4 3" } : {}) }));
      if (x.travel) continue;
      const sel = brief.shots[x.i].id === selected;
      map.append(svg("circle", { cx: a[0], cy: a[1], r: sel ? 5 : 3.5, fill: color, style: sel ? "stroke: var(--sel)" : "stroke: none" }));
      const ang = Math.atan2(b[1] - b0[1], b[0] - b0[0]);
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) >= 3) map.append(svg("polygon", { points: "0,-4 8,0 0,4", fill: color, transform: `translate(${b[0].toFixed(1)} ${b[1].toFixed(1)}) rotate(${((ang * 180) / Math.PI).toFixed(1)})` }));
      map.append(svg("text", { x: a[0] + 6, y: a[1] - 5, style: `fill:${color};font-weight:600` }, String(x.i + 1)));
    }
    mapHead = svg("circle", { r: 4, fill: "none", style: "stroke: var(--sel)", "stroke-width": 1.5, visibility: "hidden" });
    map.append(mapHead);
    map.append(svg("text", { x: 8, y: H - 8 }, zone.kind === "panorama" ? `dashed: where the planner may put a camera (${zone.radiusM.toFixed(2)} m)` : "dashed: where the planner may put a camera"));
  }
  function mapPlayhead(p: Vec3 | null) {
    if (!mapHead) return;
    if (!p) { mapHead.setAttribute("visibility", "hidden"); return; }
    const [x, y] = toMap(p[0], p[2]);
    mapHead.setAttribute("cx", x.toFixed(1)); mapHead.setAttribute("cy", y.toFixed(1));
    mapHead.setAttribute("visibility", "visible");
  }

  // ======================================================================================================
  // Changing the plan
  // ======================================================================================================
  function recompute(persist = true) {
    const ctx = context();
    result = ctx && brief?.shots.length ? planShots(brief, ctx) : null;
    if (selected && indexOf(selected) < 0) selected = null;
    radiusRow.hidden = ctx?.kind !== "panorama";
    radiusOut.textContent = `${panoRadius.toFixed(2)} m`;
    if (driving && (!result || frame >= total())) leave();
    who.textContent = ctx && !o.subject() ? "No product is in the room yet, so the shots frame a 30 cm stand-in box on the product spot." : who.textContent;
    drawOverlay();
    drawTimeline();
    if (!sliding) drawInspector();
    drawMap();
    showAskState();
    showTransport();
    if (persist) { save(); o.onChange?.(); }
  }
  function edit(change: (b: PlanBrief) => void, persist = true) {
    undo.push(brief ? structuredClone(brief) : null);
    if (undo.length > 100) undo.shift();
    brief ??= { title: "Your shots", mood: "", shots: [] };
    change(brief);
    if (!brief.shots.length) brief = null;
    recompute(persist);
  }
  function pick(id: string | null) {
    selected = id;
    drawOverlay(); drawTimeline(); drawInspector(); drawMap();
    if (id) o.onSelect?.();
  }
  function removeShot(id: string) {
    const i = indexOf(id);
    if (i < 0) return;
    edit((b) => { b.shots.splice(i, 1); if (i === 0 && b.shots[0]) b.shots[0] = { ...b.shots[0], transitionIn: "cut" }; });
    say(`Shot ${i + 1} removed. Ctrl+Z brings it back.`);
  }
  /** Raise or lower a camera. While a slider is being dragged the card is not rebuilt (that would drop the drag). */
  let sliding: string | null = null;
  function setHeight(id: string, y: number, live: boolean) {
    const i = indexOf(id), rep = result?.report[i];
    if (i < 0 || !rep) return;
    const position: Vec3 = [rep.start[0], +Math.max(MIN_CAMERA_Y, y).toFixed(4), rep.start[2]];
    if (live) {
      if (sliding !== id) { sliding = id; undo.push(structuredClone(brief)); }
      brief!.shots[i] = { ...brief!.shots[i], place: { position } };
      recompute(false);
    } else {
      if (sliding !== id) undo.push(structuredClone(brief));
      sliding = null;
      brief!.shots[i] = { ...brief!.shots[i], place: { position } };
      recompute();
    }
  }
  /** A new camera of the user's, standing at `position`. */
  function addCamera(position: Vec3, framing?: PFraming) {
    if ((brief?.shots.length ?? 0) >= PLAN_LIMITS.maxShots) return say(`An ad has at most ${PLAN_LIMITS.maxShots} shots. Remove one first.`, true);
    const ctx = context();
    if (!ctx) return;
    const id = nextId(), t = productCentre(ctx);
    const d = Math.hypot(position[0] - t[0], position[1] - t[1], position[2] - t[2]);
    const f = framing ?? (d < 0.6 ? "close" : d < 1.6 ? "medium" : "wide");
    edit((b) => { b.shots.push({ id, framing: f, angle: "front", height: "eye", focus: "center", lens: "normal", move: "static", durationS: 3, transitionIn: "cut", note: "", place: { position } }); });
    pick(id);
    say(`Camera ${indexOf(id) + 1} added. Drag its dot to move it, or change what it does below.`);
  }
  /** Words for a camera the user placed, so the planner can reason about it without coordinates. */
  function describe(s: PlanShot): { angle: PlanShot["angle"]; height: PlanShot["height"]; text: string } {
    const ctx = context(), rep = result?.report[indexOf(s.id)];
    if (!ctx || !rep) return { angle: s.angle, height: s.height, text: `${s.angle}, ${s.height}` };
    const t = productCentre(ctx), c = rep.start;
    const v: Vec3 = [c[0] - t[0], c[1] - t[1], c[2] - t[2]], d = Math.hypot(...v);
    const rel = Math.atan2(v[0], v[2]) - ctx.product.rotationY;
    const off = (a: PlanShot["angle"]) => Math.abs(wrap(THREE.MathUtils.degToRad(ANGLE_DEG[a]) - rel));
    const angle = ANGLES.reduce((best, a) => (off(a) < off(best) ? a : best), ANGLES[0]);
    const elev = THREE.MathUtils.radToDeg(Math.asin(v[1] / Math.max(1e-6, d)));
    const height = elev < 8 ? "low" : elev < 20 ? "eye" : "high";
    return { angle, height, text: `stands ${angle}, ${height}, ${d.toFixed(1)} m from the product; currently ${s.framing}, ${s.move}, ${s.durationS} s` };
  }

  let saveTimer = 0, lastBody = "";
  const payload = () => JSON.stringify({ text: briefIn.value.trim(), panoRadiusM: panoRadius, brief, shotList: result?.shotList ?? null, report: result?.report ?? null, takes: result?.takes ?? null });
  /** Keeps scenes/<name>/shots.json equal to what is on screen. Nothing is written when nothing changed. */
  function save() {
    clearTimeout(saveTimer);
    if (NOSAVE) return;
    const scene = sceneName;
    saveTimer = window.setTimeout(() => {
      const body = payload();
      if (body === lastBody || scene !== sceneName) return;
      lastBody = body;
      fetch(`/api/shots?scene=${scene}`, { method: "POST", headers: { "content-type": "application/json" }, body }).catch(() => say("Could not save the shots.", true));
    }, 300);
  }

  async function plan(mode: "change" | "new") {
    const ctx = context(), text = briefIn.value.trim();
    if (!ctx) return;
    if (text.length < 3) { briefIn.focus(); return say(mode === "change" ? "Type the change you want first." : "Type what the ad should be first.", true); }
    planBtn.disabled = true;
    say(mode === "change" ? "Changing the shots… (about 5 to 15 s)" : "Planning the shots… (about 5 to 15 s)");
    const t0 = performance.now();
    const mine = brief?.shots.filter((s) => s.place) ?? [];
    try {
      const res = await fetch("/api/plan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        text, scene: summarize(ctx), current: mode === "change" ? brief : null, fixed: mine.map((s) => ({ id: s.id, where: describe(s).text })),
      }) });
      const out = await res.json();
      if (!res.ok) throw new Error(out.error);
      const before = brief, next = out.brief as PlanBrief;
      // Your cameras keep their positions; any the planner dropped go back in their old place.
      const prev = new Map((before?.shots ?? []).map((s) => [s.id, s]));
      let shots = next.shots.map((s) => (prev.get(s.id)?.place ? { ...s, place: prev.get(s.id)!.place } : s));
      for (const m of mine) if (!shots.some((s) => s.id === m.id)) shots.splice(Math.min(before!.shots.indexOf(m), shots.length), 0, m);
      shots = shots.slice(0, PLAN_LIMITS.maxShots);
      if (shots[0]) shots[0] = { ...shots[0], transitionIn: "cut" };
      leave();
      // Where the product goes, if the message said: placed first, so the cameras are solved around its new spot.
      let placedMsg = "";
      if (next.placement && o.place) {
        say(`Placing the product: ${next.placement}…`);
        try { placedMsg = ` ${await o.place(next.placement)}`; } catch (e) { placedMsg = ` Could not place the product: ${(e as Error).message}`; }
      }
      edit((b) => { b.title = next.title; b.mood = next.mood; b.shots = shots; });
      const took = ((performance.now() - t0) / 1000).toFixed(1);
      if (out.fallback) say(`The planner did not answer, so these are three standard shots. ${out.fallback}`, true);
      else {
        const kept = mine.length ? ` Your ${mine.length === 1 ? "camera stayed" : `${mine.length} cameras stayed`} where you put ${mine.length === 1 ? "it" : "them"}.` : "";
        say(`"${next.title}". ${next.mood}${kept}${placedMsg}`);
        who.textContent = `Planned by ${out.model} in ${took} s${out.cached ? " (same request as before, replayed for free)" : ""}.`;
      }
    } catch (e) {
      say(String((e as Error).message ?? e), true);
    } finally {
      planBtn.disabled = false;
    }
  }
  twoClicks(planBtn, { armed: () => paidText("about 3¢") });
  twoClicks(freshBtn, { armed: () => paidText("about 3¢") });
  planBtn.addEventListener("click", () => plan(brief?.shots.length ? "change" : "new"));
  freshBtn.addEventListener("click", () => plan("new"));
  standardBtn.addEventListener("click", () => { leave(); edit((b) => { b.title = DEFAULT_BRIEF.title; b.mood = DEFAULT_BRIEF.mood; b.shots = structuredClone(DEFAULT_BRIEF.shots); }); say("Three standard shots. Click one to change it, or type a change and press the button."); });
  clearBtn.addEventListener("click", () => { leave(); edit((b) => { b.shots = []; }); say("All shots removed. Ctrl+Z brings them back."); });
  fromViewBtn.addEventListener("click", () => addFromView());
  showCams.addEventListener("change", () => { overlay.visible = showCams.checked && !driving; });
  radiusIn.addEventListener("input", () => { panoRadius = radiusIn.valueAsNumber; recompute(); });

  function addFromView() {
    if (driving) leave();
    const ctx = context();
    if (!ctx) return;
    const p = o.camera.position, t = productCentre(ctx);
    const d = Math.hypot(p.x - t[0], p.y - t[1], p.z - t[2]), extent = Math.hypot(...ctx.product.size);
    const fill = extent / (2 * d * Math.tan(THREE.MathUtils.degToRad(o.camera.fov) / 2));
    const framing = FRAMINGS.reduce((best, f) => (Math.abs(Math.log(FILL[f] / fill)) < Math.abs(Math.log(FILL[best] / fill)) ? f : best), FRAMINGS[0]);
    addCamera([+p.x.toFixed(4), +Math.max(MIN_CAMERA_Y, p.y).toFixed(4), +p.z.toFixed(4)], framing);
  }

  // ======================================================================================================
  // Mouse and keys in the room
  // ======================================================================================================
  const ray = new THREE.Raycaster();
  const aim = (e: MouseEvent) => {
    const b = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1), o.camera);
  };
  const handleAt = (e: MouseEvent) => {
    if (!handles.length || driving || !overlay.visible) return null;
    aim(e);
    const hit = ray.intersectObjects(handles.map((h) => h.mesh), false)[0];
    return hit ? handles.find((h) => h.mesh === hit.object)?.id ?? null : null;
  };
  type Drag = { id: string; plane: THREE.Plane; from: THREE.Vector3; start: THREE.Vector3; vertical: boolean; x: number; y: number; moved: boolean };
  let drag: Drag | null = null;
  o.main.addEventListener("pointerdown", (e) => {
    if (e.target !== canvas || e.button !== 0) return;
    const id = handleAt(e);
    if (!id) return;
    e.stopPropagation();
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    const start = new THREE.Vector3(...result!.report[indexOf(id)].start), vertical = e.shiftKey;
    // Slide in the horizontal plane at the camera's height; with Shift, in an upright plane facing the view.
    const normal = vertical ? o.camera.getWorldDirection(new THREE.Vector3()).setY(0).normalize() : new THREE.Vector3(0, 1, 0);
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, start);
    const from = ray.ray.intersectPlane(plane, new THREE.Vector3());
    if (!from) return;
    drag = { id, plane, from, start, vertical, x: e.clientX, y: e.clientY, moved: false };
    canvas.style.cursor = "grabbing";
  }, true);
  o.main.addEventListener("pointermove", (e) => {
    if (!drag) {
      if (e.target !== canvas || e.buttons) return;
      if (handleAt(e)) canvas.style.cursor = "grab";
      return;
    }
    e.stopPropagation();
    if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 3) return;
    aim(e);
    const p = ray.ray.intersectPlane(drag.plane, new THREE.Vector3());
    if (!p) return;
    const q = drag.start.clone().add(p.sub(drag.from));
    if (drag.vertical) { q.x = drag.start.x; q.z = drag.start.z; } else q.y = drag.start.y;
    q.y = Math.max(MIN_CAMERA_Y, q.y);
    const i = indexOf(drag.id), position: Vec3 = [+q.x.toFixed(4), +q.y.toFixed(4), +q.z.toFixed(4)];
    if (!drag.moved) { drag.moved = true; selected = drag.id; edit((b) => { b.shots[i] = { ...b.shots[i], place: { position } }; }, false); }
    else { brief!.shots[i] = { ...brief!.shots[i], place: { position } }; recompute(false); }
  }, true);
  const drop = (e: PointerEvent) => {
    if (!drag) return;
    e.stopPropagation();
    const d = drag;
    drag = null;
    canvas.style.cursor = "";
    if (d.moved) recompute();
    pick(d.id);
  };
  o.main.addEventListener("pointerup", drop, true);
  o.main.addEventListener("pointercancel", drop, true);
  o.main.addEventListener("dblclick", (e) => {
    if (e.target !== canvas || !manifest) return;
    const id = handleAt(e);
    if (id) { const rep = result!.report[indexOf(id)]; pick(id); enter(rep.frames[0], false); return; }
    if (driving) return;
    aim(e);
    const ctx = context();
    const f = ray.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3());
    if (!ctx || !f || f.distanceTo(o.camera.position) > 25) return say("Double-click on the floor to put a camera there.", true);
    // The camera stands there, a little above the product, looking down at it by about 12 degrees.
    const t = productCentre(ctx), horiz = Math.hypot(f.x - t[0], f.z - t[2]);
    const y = THREE.MathUtils.clamp(t[1] + horiz * Math.tan(THREE.MathUtils.degToRad(12)), 0.15, 2.2);
    addCamera([+f.x.toFixed(4), +y.toFixed(4), +f.z.toFixed(4)]);
  }, true);
  window.addEventListener("keydown", (e) => {
    if (!manifest || typing(e)) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === "z") {
      if (!undo.length) return;
      e.preventDefault();
      leave();
      brief = undo.pop() ?? null;
      recompute();
      return say("Undone.");
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (k === "c") addFromView();
    else if ((k === "delete" || k === "backspace") && selected) { e.preventDefault(); removeShot(selected); }
    else if (k === "escape") { if (driving) leave(); else pick(null); }
    else if (k === " " && result) { e.preventDefault(); togglePlay(); }
    else if ((k === "pageup" || k === "pagedown") && selected && result) {
      e.preventDefault();
      const rep = result.report[indexOf(selected)];
      if (rep) setHeight(selected, rep.start[1] + (k === "pageup" ? 1 : -1) * (e.shiftKey ? 0.2 : 0.05), false);
    }
  });

  showAskState();
  return {
    /** Call when a room has been loaded: shows its saved shots, if it has any. */
    async load(name: string, m: Manifest) {
      leave();
      sceneName = name;
      manifest = m;
      brief = null;
      selected = null;
      undo.length = 0;
      say("");
      who.textContent = "";
      const kept = await fetch(`/${name}/shots.json?t=${Date.now()}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (sceneName !== name) return;
      if (kept?.brief?.shots?.length) brief = kept.brief as PlanBrief;
      if (typeof kept?.panoRadiusM === "number") panoRadius = kept.panoRadiusM;
      radiusIn.value = String(panoRadius);
      briefIn.value = kept?.text ?? "";
      lastBody = kept ? JSON.stringify({ text: kept.text ?? "", panoRadiusM: kept.panoRadiusM, brief: kept.brief ?? null, shotList: kept.shotList ?? null, report: kept.report ?? null, takes: kept.takes ?? null }) : "";
      recompute(false);
      save(); // brings an older shots.json up to the current format
    },
    /** The product moved, turned or changed size: the same plan is solved again around it. */
    refresh() { if (manifest) recompute(!!brief); },
    drive,
    /** Hide (or show) the camera paths and dots, e.g. while the colour preview renders. Returns how to undo it. */
    helpers(on: boolean) { const was = overlay.visible; overlay.visible = on && showCams.checked && !driving; return () => { overlay.visible = was; }; },
    hasPlan: () => !!result,
    plan: (): PlanSnapshot | null => (manifest && brief && result ? { scene: sceneName, manifest, brief, result, text: briefIn.value.trim(), subject: o.subject() } : null),
  };
}
