/// <reference types="vite/client" />
// Studio (build steps 3-5): set + subject + compiled shots. Preview through the shot camera, see the camera
// paths from outside, and export every frame deterministically into ONE mp4 with hard cuts.
// URL: /studio.html?scene=loft&shots=test-orbit[&box=0.7,0.9,0.7][&export=1]
import { ArrayBufferTarget, Muxer } from "mp4-muxer";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { ShaderPass } from "three/addons/postprocessing/ShaderPass.js";
import { compileShots, sampleFrame, sampleShot, SHOT_FOV_Y } from "../shared/compile";
import type { Brief, SceneManifest, Vec3 } from "../shared/scene";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const qs = new URLSearchParams(location.search);
const sceneName = qs.get("scene") ?? "loft";
const shotsName = qs.get("shots") ?? "test-orbit";
// look=photo: photo-textured set. look=grey: untextured grey-box previs, which is what 3d-to-video expects
// (a textured render let it lock onto the plate and ignore the camera; see ARCHITECTURE 13).
const look = qs.get("look") === "grey" ? "grey" : "photo";
const renderName = look === "grey" ? `${shotsName}-grey` : shotsName;
const HOLE_GREY = 0x808080; // fal Agent: holes neutral mid-grey, never near-black
const status = (s: string) => ($("status").textContent = s);

const briefs = import.meta.glob<Brief>("../inputs/shots/*.json", { eager: true, import: "default" });
const brief = briefs[`../inputs/shots/${shotsName}.json`];
if (!brief) throw new Error(`no shot template inputs/shots/${shotsName}.json`);
const manifest = (await (await fetch(`/${sceneName}/scene.json`)).json()) as Pick<SceneManifest, "set" | "safeVolume"> & Partial<Pick<SceneManifest, "subject">>;

// ---- scene ----
const scene = new THREE.Scene();
const loader = new GLTFLoader();
const setMesh = (await loader.loadAsync(`/${sceneName}/${manifest.set.glbUrl}`)).scene;
scene.add(setMesh);
setMesh.updateMatrixWorld(true);
if (look === "grey") {
  const matte = new THREE.MeshStandardMaterial({ color: 0x8c8c8c, roughness: 1, side: THREE.DoubleSide });
  setMesh.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    m.geometry.computeVertexNormals(); // set.glb ships without normals
    m.material = matte;
    m.receiveShadow = true;
  });
}

// The fitted floor is y = 0 on average; under the subject it can sit a few cm off (a rug, depth noise).
// Probe it so the subject and its shadow rest on what is actually rendered there.
const probe = new THREE.Raycaster();
const hits: number[] = [];
for (const x of [-0.25, 0, 0.25]) for (const z of [-0.25, 0, 0.25]) {
  probe.set(new THREE.Vector3(x, 0.4, z), new THREE.Vector3(0, -1, 0));
  const hit = probe.intersectObject(setMesh, true)[0];
  if (hit && Math.abs(hit.point.y) < 0.2) hits.push(hit.point.y);
}
hits.sort((a, b) => a - b);
const floorY = hits.length ? hits[Math.floor(hits.length / 2)] : 0;

const subject = new THREE.Group();
if (manifest.subject) {
  const s = manifest.subject;
  const model = (await loader.loadAsync(s.proxyGlbUrl ?? s.assetUrl)).scene;
  model.scale.setScalar(s.transform.scale);
  model.rotation.y = s.transform.rotationY;
  model.position.set(...s.transform.position);
  subject.add(model);
} else {
  // Placeholder until the product model exists: a plain proxy box standing on the floor.
  const [w, h, d] = (qs.get("box") ?? "0.7,0.9,0.7").split(",").map(Number);
  const box = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardMaterial({ color: look === "grey" ? 0xd8d8d8 : 0xb8b8b8, roughness: 0.9 }));
  box.position.y = h / 2;
  subject.add(box);
}
subject.traverse((o) => { o.castShadow = true; });
subject.position.y = floorY;
scene.add(subject);
const bounds = new THREE.Box3().setFromObject(subject);
const size = bounds.getSize(new THREE.Vector3());
const subjectSize: Vec3 = [size.x, size.y, size.z];

// Grounding (ARCHITECTURE 5): flat fill + one key light that only exists to cast the contact shadow.
scene.add(new THREE.HemisphereLight(0xffffff, 0xb0a090, 1.6));
const key = new THREE.DirectionalLight(0xffffff, 1.4);
key.position.set(-1.2, 4, -2.2); // from behind, like the plate's windows, so the shadow falls toward the camera side
key.castShadow = true;
key.shadow.mapSize.set(2048, 2048);
key.shadow.radius = 8;
const reach = Math.max(size.x, size.y, size.z) * 2;
Object.assign(key.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 0.1, far: 12 });
key.shadow.camera.updateProjectionMatrix();
scene.add(key);
const FLOOR_LIFT = floorY + 0.008; // just above the rendered floor
const catcher = new THREE.Mesh(new THREE.PlaneGeometry(reach * 3, reach * 3), new THREE.ShadowMaterial({ opacity: 0.45 }));
catcher.rotation.x = -Math.PI / 2;
catcher.position.y = FLOOR_LIFT;
catcher.receiveShadow = true;
if (look === "photo") scene.add(catcher); // the grey set receives the shadow itself
const blobCanvas = Object.assign(document.createElement("canvas"), { width: 256, height: 256 });
const g = blobCanvas.getContext("2d")!;
const grad = g.createRadialGradient(128, 128, 0, 128, 128, 128);
grad.addColorStop(0, "rgba(0,0,0,0.6)");
grad.addColorStop(0.62, "rgba(0,0,0,0.38)");
grad.addColorStop(1, "rgba(0,0,0,0)");
g.fillStyle = grad;
g.fillRect(0, 0, 256, 256);
const blob = new THREE.Mesh(new THREE.PlaneGeometry(size.x * 1.7, size.z * 1.7), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(blobCanvas), transparent: true, depthWrite: false }));
blob.rotation.x = -Math.PI / 2;
blob.position.y = FLOOR_LIFT + 0.001;
scene.add(blob);

// ---- shots ----
const shotList = compileShots(brief.shots, { subjectSize, photoCamera: manifest.set.photoCamera, safeVolume: manifest.safeVolume });
const totalFrames = Math.round(shotList.totalS * shotList.fps);
const { width: W, height: H, fps: FPS } = shotList;

// ---- renderer: always 1280x720 internally, so the preview is the export ----
const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true });
renderer.setPixelRatio(1);
renderer.setSize(W, H, false);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
$("stage").append(renderer.domElement);

const shotCam = new THREE.PerspectiveCamera(SHOT_FOV_Y, W / H, 0.05, 200);
const freeCam = new THREE.PerspectiveCamera(50, W / H, 0.05, 200);
freeCam.position.set(4.5, 4, 7);
const controls = new OrbitControls(freeCam, renderer.domElement);
controls.target.set(0, 0.6, 0);
controls.update();

// Holes: the scene clears to transparent mid-grey; the dilate pass closes thin silhouette gaps with the
// nearest rendered colour and leaves real holes grey.
const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType, samples: 4 }));
const renderPass = new RenderPass(scene, shotCam, null, new THREE.Color(HOLE_GREY), 0);
const dilate = new ShaderPass({
  uniforms: { tDiffuse: { value: null }, texel: { value: new THREE.Vector2(1 / W, 1 / H) }, hole: { value: new THREE.Color(HOLE_GREY) }, radius: { value: 8 } },
  vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
  fragmentShader: `
    uniform sampler2D tDiffuse; uniform vec2 texel; uniform vec3 hole; uniform float radius; varying vec2 vUv;
    void main() {
      vec4 c = texture2D(tDiffuse, vUv);
      if (c.a > 0.5) { gl_FragColor = vec4((c.rgb - hole * (1.0 - c.a)) / c.a, 1.0); return; } // undo the grey mixed in at edges
      // Morphological closing: fill only when rendered pixels sit on BOTH sides within the radius, so thin
      // gaps close and the rims of real holes are left alone.
      vec3 best = hole; float bestD = 1e9;
      for (int k = 0; k < 4; k++) {
        float a = float(k) * 0.7853982;
        vec2 dir = vec2(cos(a), sin(a)) * texel;
        float d1 = 0.0; float d2 = 0.0; vec3 c1 = hole; vec3 c2 = hole;
        for (int r = 1; r <= 12; r++) {
          if (float(r) > radius) break;
          if (d1 == 0.0) { vec4 s = texture2D(tDiffuse, vUv + dir * float(r)); if (s.a > 0.5) { d1 = float(r); c1 = (s.rgb - hole * (1.0 - s.a)) / s.a; } }
          if (d2 == 0.0) { vec4 s = texture2D(tDiffuse, vUv - dir * float(r)); if (s.a > 0.5) { d2 = float(r); c2 = (s.rgb - hole * (1.0 - s.a)) / s.a; } }
        }
        if (d1 > 0.0 && d2 > 0.0 && d1 + d2 < bestD) { bestD = d1 + d2; best = d1 < d2 ? c1 : c2; }
      }
      gl_FragColor = vec4(best, 1.0);
    }`,
});
composer.addPass(renderPass);
composer.addPass(dilate);
composer.addPass(new OutputPass());

// ---- camera paths, seen from outside (debug overlay; only drawn in the overview) ----
const overlay = new THREE.Group();
const COLORS = [0xff5a5f, 0x3fa7ff, 0xffc93f, 0x6fe07a, 0xc77dff, 0xff8c42];
function frustum(position: Vec3, target: Vec3, fovY: number, color: number) {
  const cam = new THREE.PerspectiveCamera(fovY, W / H, 0.05, 0.45);
  cam.position.set(...position);
  cam.lookAt(...target);
  cam.updateMatrixWorld();
  const helper = new THREE.CameraHelper(cam);
  helper.setColors(...(Array(5).fill(new THREE.Color(color)) as [THREE.Color, THREE.Color, THREE.Color, THREE.Color, THREE.Color]));
  return helper;
}
shotList.shots.forEach((shot, i) => {
  const color = COLORS[i % COLORS.length];
  const dur = shot.endS - shot.startS;
  const pts = Array.from({ length: 33 }, (_, k) => new THREE.Vector3(...sampleShot(shot, (dur * k) / 32).position));
  overlay.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color })));
  for (const t of [0, dur]) { const c = sampleShot(shot, t); overlay.add(frustum(c.position, c.target, c.fovY, color)); }
});
overlay.add(frustum(manifest.set.photoCamera.position, manifest.set.photoCamera.target, manifest.set.photoCamera.fovY, 0xffffff));
const marker = new THREE.Mesh(new THREE.SphereGeometry(0.06), new THREE.MeshBasicMaterial({ color: 0xffffff }));
overlay.add(marker, new THREE.GridHelper(10, 10, 0x00ffaa, 0x00ffaa));
scene.add(overlay);

// ---- one function draws frame f; preview, scrubbing and export all go through it ----
let frame = 0;
let view: "shot" | "overview" = "shot";
function draw(f: number) {
  frame = f;
  const c = sampleFrame(shotList, f);
  shotCam.position.set(...c.position);
  shotCam.fov = c.fovY;
  shotCam.lookAt(...c.target);
  shotCam.updateProjectionMatrix();
  marker.position.set(...c.position);
  overlay.visible = view === "overview";
  renderPass.camera = view === "overview" ? freeCam : shotCam;
  composer.render();
  $<HTMLInputElement>("frame").value = String(f);
  $("clock").textContent = `${c.shot.id}  f${f}/${totalFrames - 1}  ${(f / FPS).toFixed(2)}s`;
  return c;
}

// ---- deterministic export: fixed timestep, frame by frame, WebCodecs + mp4-muxer (ARCHITECTURE 7) ----
async function exportMp4() {
  const base = { width: W, height: H, bitrate: 10_000_000, framerate: FPS };
  let config: VideoEncoderConfig | undefined;
  for (const codec of ["avc1.640028", "avc1.4d0028", "avc1.42001f"]) {
    if ((await VideoEncoder.isConfigSupported({ codec, ...base })).supported) { config = { codec, ...base }; break; }
  }
  if (!config) throw new Error("this browser has no H.264 VideoEncoder");
  const muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: "avc", width: W, height: H, frameRate: FPS }, fastStart: "in-memory" });
  let failure: unknown;
  const encoder = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => (failure = e) });
  encoder.configure(config);
  const wasView = view;
  view = "shot";
  for (let f = 0; f < totalFrames; f++) {
    const c = draw(f);
    const vf = new VideoFrame(renderer.domElement, { timestamp: Math.round((f * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
    encoder.encode(vf, { keyFrame: c.firstFrameOfShot || f % FPS === 0 }); // a keyframe on every cut keeps cuts clean
    vf.close();
    while (encoder.encodeQueueSize > 2) await new Promise((r) => setTimeout(r, 1));
    if (failure) throw failure;
    if (f % 12 === 0) { status(`encoding ${f + 1}/${totalFrames}`); await new Promise((r) => setTimeout(r, 0)); }
  }
  await encoder.flush();
  if (failure) throw failure;
  muxer.finalize();
  view = wasView;
  const post = (ext: string, body: BodyInit) => fetch(`/api/render?scene=${sceneName}&name=${renderName}&ext=${ext}`, { method: "POST", body }).then((r) => r.json());
  await post("json", JSON.stringify({ scene: sceneName, look, brief, subjectSize, codec: config.codec, shotList }, null, 2));
  const saved = (await post("mp4", muxer.target.buffer)) as { path: string; bytes: number };
  status(`saved ${saved.path} (${(saved.bytes / 1e6).toFixed(2)} MB, ${totalFrames} frames, ${config.codec})`);
  return saved;
}

// ---- UI ----
function layout() {
  const w = Math.min(window.innerWidth - 24, W);
  $("stage").style.width = `${w}px`;
  $("stage").style.height = `${(w * H) / W}px`;
}
window.addEventListener("resize", layout);
layout();
$("title").textContent = `studio: ${sceneName} / ${renderName}`;
$("shots").textContent = shotList.shots
  .map((s) => `${s.id.padEnd(10)} ${s.startS.toFixed(2)}-${s.endS.toFixed(2)}s  ${s.source.framing} ${s.source.anchor} ${s.source.move}  ${s.path}/${s.easing}  ${s.keys.length} keys`)
  .join("\n") + `\ntotal ${shotList.totalS}s, ${totalFrames} frames @ ${FPS} fps, ${W}x${H}; floor under subject at y=${floorY.toFixed(3)} m (${hits.length}/9 probes)`;
const slider = $<HTMLInputElement>("frame");
slider.max = String(totalFrames - 1);
slider.addEventListener("input", () => draw(Number(slider.value)));
$<HTMLSelectElement>("view").addEventListener("change", (e) => { view = (e.target as HTMLSelectElement).value as typeof view; draw(frame); });
controls.addEventListener("change", () => { if (view === "overview") draw(frame); });
let playing = 0;
$("play").addEventListener("click", () => {
  if (playing) { cancelAnimationFrame(playing); playing = 0; $("play").textContent = "play"; return; }
  $("play").textContent = "pause";
  const t0 = performance.now() - (frame / FPS) * 1000;
  const tick = () => { draw(Math.floor(((performance.now() - t0) / 1000) * FPS) % totalFrames); playing = requestAnimationFrame(tick); };
  tick();
});
$("export").addEventListener("click", () => exportMp4().catch((e) => status(`export failed: ${e}`)));

if (qs.has("view")) { view = qs.get("view") as typeof view; $<HTMLSelectElement>("view").value = view; }
draw(Number(qs.get("frame") ?? 0));
if (qs.get("export") === "1") {
  exportMp4().then((s) => (document.title = `EXPORT_DONE ${s.bytes}`), (e) => { document.title = `EXPORT_FAILED ${e}`; status(`export failed: ${e}`); });
}
