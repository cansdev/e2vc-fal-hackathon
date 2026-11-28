// Scene page: text prompt -> scene.ply, then orbit it. The splat is built once (server/sceneBuild.ts) and is a
// fixed asset afterwards. URL: /scene.html[?scene=<name>]
import { SparkRenderer, SplatMesh } from "@sparkjsdev/spark";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { SceneManifest } from "../shared/scene";
import { createProductLayer } from "./product";

type Manifest = Pick<SceneManifest, "set" | "safeVolume"> & { generated?: { kind?: "panorama"; prompt: string; stillUrl: string } };
type Kind = "sweep" | "panorama";
interface SceneRow { name: string; prompt: string | null; kind: Kind; hasSplat: boolean; building: boolean; stage: string | null; error: string | null }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// ---- viewer ----
const main = document.querySelector("main")!;
const renderer = new THREE.WebGLRenderer({ antialias: false });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setClearColor(0x6b6f76); // where nothing was captured: a neutral grey, so it reads as "not built", not as a black hole
main.prepend(renderer.domElement);
const scene = new THREE.Scene();
scene.add(new SparkRenderer({ renderer }));
const camera = new THREE.PerspectiveCamera(50, 1, 0.05, 200);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

// Where the product will stand: the origin of every scene, on the floor.
const spot = new THREE.Group();
const ring = new THREE.Mesh(new THREE.RingGeometry(0.28, 0.3, 64), new THREE.MeshBasicMaterial({ color: 0x6ea8ff, side: THREE.DoubleSide }));
ring.rotation.x = -Math.PI / 2;
ring.position.y = 0.01;
const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.004, 0.5), new THREE.MeshBasicMaterial({ color: 0x6ea8ff }));
pole.position.y = 0.25;
spot.add(ring, pole);
scene.add(spot);
// The product standing in the room (web/product.ts). The spot marker steps aside while a product is on it.
const product = createProductLayer({ scene, camera, renderer, main, onPlaced: (has) => (spot.visible = !has && $<HTMLInputElement>("spot").checked) });

let splat: SplatMesh | null = null;
let current: { name: string; manifest: Manifest } | null = null;

function resize() {
  const w = main.clientWidth, h = main.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  fitLens();
}
new ResizeObserver(resize).observe(main);
resize();
// Look-around mode, for 360 degree scenes: the camera stands inside the room. Drag turns the head, the wheel
// and W A S D walk, Q / E go down / up. Nothing stops it at the walls: walking through one is how you leave.
const look = { on: false, yaw: 0, pitch: 0, keys: new Set<string>(), drag: null as null | { x: number; y: number } };
const isLook = () => current?.manifest.generated?.kind === "panorama";
function aimLook() {
  camera.quaternion.setFromEuler(new THREE.Euler(look.pitch, look.yaw, 0, "YXZ"));
}
renderer.domElement.addEventListener("pointerdown", (e) => { if (look.on) { look.drag = { x: e.clientX, y: e.clientY }; renderer.domElement.setPointerCapture(e.pointerId); } });
renderer.domElement.addEventListener("pointerup", () => (look.drag = null));
renderer.domElement.addEventListener("pointermove", (e) => {
  if (!look.on || !look.drag) return;
  const k = THREE.MathUtils.degToRad(camera.fov) / main.clientHeight; // a drag moves the picture with the pointer
  look.yaw += (e.clientX - look.drag.x) * k;
  look.pitch = THREE.MathUtils.clamp(look.pitch + (e.clientY - look.drag.y) * k, -1.5, 1.5);
  look.drag = { x: e.clientX, y: e.clientY };
  aimLook();
});
renderer.domElement.addEventListener("wheel", (e) => {
  if (!look.on) return;
  e.preventDefault();
  camera.position.addScaledVector(camera.getWorldDirection(new THREE.Vector3()), -e.deltaY * 0.002);
}, { passive: false });
window.addEventListener("keydown", (e) => { if (look.on && !(e.target instanceof HTMLTextAreaElement)) look.keys.add(e.key.toLowerCase()); });
window.addEventListener("keyup", (e) => look.keys.delete(e.key.toLowerCase()));
let lastTick = performance.now();
renderer.setAnimationLoop(() => {
  const now = performance.now(), dt = Math.min(0.1, (now - lastTick) / 1000);
  lastTick = now;
  if (look.on) {
    const k = look.keys, step = (k.has("shift") ? 3 : 1.2) * dt;
    const fwd = new THREE.Vector3(-Math.sin(look.yaw), 0, -Math.cos(look.yaw)), right = new THREE.Vector3(Math.cos(look.yaw), 0, -Math.sin(look.yaw));
    if (k.has("w") || k.has("arrowup")) camera.position.addScaledVector(fwd, step);
    if (k.has("s") || k.has("arrowdown")) camera.position.addScaledVector(fwd, -step);
    if (k.has("d") || k.has("arrowright")) camera.position.addScaledVector(right, step);
    if (k.has("a") || k.has("arrowleft")) camera.position.addScaledVector(right, -step);
    if (k.has("e")) camera.position.y += step;
    if (k.has("q")) camera.position.y -= step;
  } else controls.update();
  renderer.render(scene, camera);
});

/** The start view is the generated image's own camera: same position, same aim, and a lens no wider than
 *  the image, so the first thing on screen has no empty edges. The orbit pivot is the point on that camera's
 *  line of sight directly above the product spot. */
function startView() {
  const pc = current!.manifest.set.photoCamera;
  const p = new THREE.Vector3(...pc.position), d = new THREE.Vector3(...pc.target).sub(p).normalize();
  const t = -(p.x * d.x + p.z * d.z) / (d.x * d.x + d.z * d.z);
  const pivot = new THREE.Vector3(0, p.y + t * d.y, 0);
  const off = p.clone().sub(pivot);
  return { p, pivot, dist: off.length(), polar: Math.acos(off.y / off.length()) };
}

function fitLens() {
  if (!current) return;
  if (isLook()) { camera.fov = 70; camera.updateProjectionMatrix(); return; } // inside the room: a normal wide lens
  const pc = current.manifest.set.photoCamera;
  const half = THREE.MathUtils.degToRad(pc.fovY) / 2;
  // As tall as the image allows, but never wider than the image.
  camera.fov = THREE.MathUtils.radToDeg(2 * Math.min(half, Math.atan((Math.tan(half) * pc.aspect) / camera.aspect)));
  camera.updateProjectionMatrix();
}

function applyLimits() {
  if (!current) return;
  const on = $<HTMLInputElement>("limit").checked, sv = current.manifest.safeVolume, s = startView();
  const yaw = THREE.MathUtils.degToRad(sv.maxYawDeg);
  // The capture camera sat on +Z looking at the origin, so azimuth 0 is the middle of the captured range.
  controls.minAzimuthAngle = on ? -yaw : -Infinity;
  controls.maxAzimuthAngle = on ? yaw : Infinity;
  // The capture rose about 8 degrees above the start view and never went below it.
  controls.minPolarAngle = on ? s.polar - THREE.MathUtils.degToRad(10) : 0;
  controls.maxPolarAngle = on ? s.polar + THREE.MathUtils.degToRad(1) : Math.PI;
  controls.minDistance = on ? s.dist * 0.5 : 0.2;
  controls.maxDistance = on ? s.dist : 60;
  controls.enablePan = !on; // panning would walk the camera out of the captured range
}

function home() {
  if (!current) return;
  look.on = isLook();
  controls.enabled = !look.on;
  $("limitBox").hidden = look.on;
  $("lookHint").hidden = !look.on;
  if (look.on) {
    // Stand where the panorama was taken, facing the product spot.
    const pc = current.manifest.set.photoCamera;
    camera.position.set(...pc.position);
    const d = new THREE.Vector3(...pc.target).sub(camera.position).normalize();
    look.yaw = Math.atan2(-d.x, -d.z);
    look.pitch = Math.asin(d.y);
    fitLens();
    aimLook();
    return;
  }
  const s = startView();
  controls.target.copy(s.pivot);
  camera.position.copy(s.p);
  fitLens();
  controls.update();
}

async function loadScene(name: string) {
  const res = await fetch(`/${name}/scene.json?t=${Date.now()}`);
  if (!res.ok) throw new Error(`scene "${name}" has no scene.json`);
  const manifest = (await res.json()) as Manifest;
  if (!manifest.set.splatUrl) throw new Error(`scene "${name}" has no splat (it was not built from a prompt)`);
  if (splat) { scene.remove(splat); splat.dispose(); splat = null; }
  $("empty").textContent = "Loading the splat…";
  $("empty").hidden = false;
  const next = new SplatMesh({ url: `/${name}/${manifest.set.splatUrl}` });
  await next.initialized;
  splat = next;
  scene.add(splat);
  current = { name, manifest };
  product.load(name, manifest).catch(showError);
  let count = 0;
  splat.forEachSplat(() => { count++; });
  $("info").textContent = `${name} · ${count.toLocaleString()} Gaussians`;
  $("empty").hidden = true;
  $("hud").hidden = false;
  const still = $<HTMLImageElement>("still");
  still.src = manifest.generated?.stillUrl ?? "";
  still.style.display = manifest.generated?.stillUrl ? "block" : "none";
  if (manifest.generated?.prompt && !$<HTMLTextAreaElement>("prompt").value) $<HTMLTextAreaElement>("prompt").value = manifest.generated.prompt;
  applyLimits();
  home();
  // Optional start view for links and checks: ?az=<deg>&el=<deg>&dist=<m> (around the product spot).
  const q = new URLSearchParams(location.search);
  if (q.get("free") === "1") { $<HTMLInputElement>("limit").checked = false; applyLimits(); }
  if (isLook() && (q.has("yaw") || q.has("pitch") || q.has("step"))) {
    // ?yaw=<deg>&pitch=<deg>: turn the head, 0 = facing the product spot. ?step=<forward m>,<right m>: walk first.
    const [fwd = 0, right = 0] = (q.get("step") ?? "").split(",").map(Number);
    camera.position.add(new THREE.Vector3(-Math.sin(look.yaw) * fwd + Math.cos(look.yaw) * right, 0, -Math.cos(look.yaw) * fwd - Math.sin(look.yaw) * right));
    look.yaw += THREE.MathUtils.degToRad(Number(q.get("yaw") ?? 0));
    look.pitch = THREE.MathUtils.degToRad(Number(q.get("pitch") ?? 0));
    aimLook();
  } else if (q.has("az") || q.has("el") || q.has("dist")) {
    const s0 = startView();
    const sph = new THREE.Spherical(Number(q.get("dist") ?? s0.dist), q.has("el") ? THREE.MathUtils.degToRad(90 - Number(q.get("el"))) : s0.polar, THREE.MathUtils.degToRad(Number(q.get("az") ?? 0)));
    camera.position.setFromSpherical(sph).add(controls.target);
    controls.update();
  }
  if (!q.has("az") && !q.has("yaw")) history.replaceState(null, "", `?scene=${name}`);
  document.title = `Scene: ${name}`;
  await refreshList();
  document.body.dataset.ready = "1";
}

// ---- list of scenes ----
async function refreshList() {
  const { scenes } = (await (await fetch("/api/scenes")).json()) as { scenes: SceneRow[] };
  const ul = $("scenes");
  ul.replaceChildren(...scenes.filter((s) => s.hasSplat || s.building || s.error).map((s) => {
    const li = document.createElement("li"), b = document.createElement("button"), small = document.createElement("small");
    b.textContent = (s.kind === "panorama" ? "360° · " : "") + s.name + (s.building ? " (building)" : s.error ? " (failed)" : "");
    small.textContent = s.prompt ?? "";
    b.append(small);
    b.disabled = !s.hasSplat;
    b.classList.toggle("active", current?.name === s.name);
    b.addEventListener("click", () => loadScene(s.name).catch(showError));
    li.append(b);
    return li;
  }));
  return scenes;
}

// ---- building a scene ----
function showProgress(stage: string | null, kind: Kind = "sweep") {
  $("progress").hidden = false;
  // A 360 scene has no video and no camera recovery: those two steps are not shown for it.
  const steps = [...document.querySelectorAll<HTMLLIElement>("#steps li")];
  for (const li of steps) {
    li.hidden = kind === "panorama" && (li.dataset.stage === "video" || li.dataset.stage === "cameras");
    const label = li.dataset[kind];
    if (label) li.textContent = label;
  }
  const shown = steps.filter((li) => !li.hidden), at = shown.findIndex((li) => li.dataset.stage === stage);
  shown.forEach((li, k) => {
    li.classList.toggle("ok", stage === "done" || (at >= 0 && k < at));
    li.classList.toggle("now", k === at);
  });
}
function showError(e: unknown) {
  $("progress").hidden = false;
  $("error").textContent = String(e instanceof Error ? e.message : e);
  $("empty").textContent = "Describe a scene on the left, or pick one you have already built.";
}

async function follow(name: string) {
  $<HTMLButtonElement>("go").disabled = true;
  $("error").textContent = "";
  try {
    for (;;) {
      const st = await fetch(`/${name}/status.json?t=${Date.now()}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (st) {
        showProgress(st.stage, st.kind ?? "sweep");
        if (st.error) throw new Error(st.error);
        if (st.done) break;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    await loadScene(name);
  } finally {
    $<HTMLButtonElement>("go").disabled = false;
    await refreshList();
  }
}

$("go").addEventListener("click", async () => {
  const prompt = $<HTMLTextAreaElement>("prompt").value.trim();
  $("error").textContent = "";
  const res = await fetch("/api/scene", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt, mode: document.querySelector<HTMLInputElement>("input[name=mode]:checked")!.value }) });
  const body = await res.json();
  if (!res.ok && !body.name) return showError(body.error);
  if (body.existing) return loadScene(body.name).catch(showError);
  showProgress("queued", body.kind);
  follow(body.name).catch(showError);
});
$("limit").addEventListener("change", applyLimits);
$("spot").addEventListener("change", (e) => (spot.visible = (e.target as HTMLInputElement).checked));
$("home").addEventListener("click", home);

// ---- start ----
const scenes = await refreshList();
const wanted = new URLSearchParams(location.search).get("scene");
const building = scenes.find((s) => s.building);
if (building) { showProgress(building.stage, building.kind); follow(building.name).catch(showError); }
else if (wanted && scenes.some((s) => s.name === wanted && s.hasSplat)) loadScene(wanted).catch(showError);
