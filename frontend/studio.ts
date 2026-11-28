/// <reference types="vite/client" />
// Studio (build steps 3-5): set + subject + compiled shots. Preview through the shot camera, see the camera
// paths from outside, and export every frame deterministically into ONE mp4 with hard cuts.
// URL: /studio.html?scene=loft&shots=test-orbit[&box=0.7,0.9,0.7][&export=1]
//      /studio.html?scene=<name>&plan=/renders/<scene>/<render>.input.json&name=<render>&look=grey&export=1
//      (a shot plan from the scene page, rendered in a hidden frame there; progress goes to the parent page)
import { ArrayBufferTarget, Muxer } from "mp4-muxer";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { FullScreenQuad } from "three/addons/postprocessing/Pass.js";
import { compileShots, sampleFrame, sampleShot, SHOT_FOV_Y } from "../backend/shared/compile";
import { GREY_FLOOR, lightsActive } from "../backend/shared/lights";
import type { Brief, SceneManifest, ShotList, Vec3 } from "../backend/shared/scene";
import { createRig, fetchLights, STUDIO_UNIT } from "./lightRig";
import { loadRoomProxy } from "./roomProxy";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const qs = new URLSearchParams(location.search);
const sceneName = qs.get("scene") ?? "loft";
const shotsName = qs.get("shots") ?? "test-orbit";
// look=photo: photo-textured set. look=grey: untextured grey-box previs, which is what 3d-to-video expects
// (a textured render let it lock onto the plate and ignore the camera; see ARCHITECTURE 13).
const look = qs.get("look") === "grey" ? "grey" : "photo";
const renderName = qs.get("name") ?? (look === "grey" ? `${shotsName}-grey` : shotsName);
const HOLE_GREY = 0x808080; // fal Agent: holes neutral mid-grey, never near-black
const status = (s: string) => ($("status").textContent = s);
// When rendering for the scene page, tell it how far along we are.
const tell = (m: Record<string, unknown>) => { if (window.parent !== window) window.parent.postMessage({ source: "coverage-studio", name: renderName, ...m }, location.origin); };
window.addEventListener("error", (e) => tell({ type: "error", error: String(e.message) }));
window.addEventListener("unhandledrejection", (e) => tell({ type: "error", error: String((e.reason as Error)?.message ?? e.reason) }));

const briefs = import.meta.glob<Brief>("../inputs/shots/*.json", { eager: true, import: "default" });
// A plan from the scene page carries its own, already solved shot list (shared/plan.ts).
const planUrl = qs.get("plan");
const plan = planUrl ? ((await (await fetch(planUrl)).json()) as { shotList: ShotList; brief?: { title?: string; mood?: string; text?: string } }) : null;
const brief: Brief | undefined = plan ? { text: plan.brief?.text || plan.brief?.title || "", mood: plan.brief?.mood ?? "", shots: [] } : briefs[`../inputs/shots/${shotsName}.json`];
if (!brief) throw new Error(`no shot template inputs/shots/${shotsName}.json`);
const manifest = (await (await fetch(`/${sceneName}/scene.json`)).json()) as Pick<SceneManifest, "set" | "safeVolume"> & Partial<Pick<SceneManifest, "subject">>;

// ---- scene ----
const scene = new THREE.Scene();
const loader = new GLTFLoader();
// The user's lights (scenes/<name>/lights.json, placed in the scene page: web/lighting.ts). Grey look only:
// the same rig as the live view, in white, with real shadows from the room and the product. The room's own
// flat light is dimmed with the room dimmer, but never below GREY_FLOOR, so the model can still read the shapes.
const userLights = look === "grey" ? await fetchLights(sceneName) : null;
const relit = lightsActive(userLights) && qs.get("lights") !== "0";
const roomLight = relit ? Math.max(GREY_FLOOR, userLights!.room) : 1;
// A 360 scene's set.glb only covers the view ahead; everywhere else the grey render is an empty hole. A shadow
// needs a floor to fall on, so with lights on, the whole-room mesh made from the splat (web/roomProxy.ts) stands
// in for set.glb. ?room=full uses it without lights, ?room=set never.
const fullRoom = look === "grey" && (manifest as { generated?: { kind?: string } }).generated?.kind === "panorama" && qs.get("room") !== "set" && (relit || qs.get("room") === "full");
const setMesh = fullRoom ? await loadRoomProxy(sceneName, manifest) : (await loader.loadAsync(`/${sceneName}/${manifest.set.glbUrl}`)).scene;
scene.add(setMesh);
setMesh.updateMatrixWorld(true);
// Room shell: real floor and wall behind the mesh, so its holes show the room instead of nothing. ?shell=0 hides it.
const shellMesh = manifest.set.shellGlbUrl && qs.get("shell") !== "0" ? (await loader.loadAsync(`/${sceneName}/${manifest.set.shellGlbUrl}`)).scene : null;
if (shellMesh) scene.add(shellMesh);
if (look === "grey") {
  const matte = new THREE.MeshStandardMaterial({ color: 0x8c8c8c, roughness: 1, side: THREE.DoubleSide });
  [setMesh, shellMesh].forEach((root) => root?.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    if (!m.geometry.attributes.normal) m.geometry.computeVertexNormals(); // set.glb ships without normals
    m.material = matte;
    m.receiveShadow = true;
  }));
}

const subject = new THREE.Group();
if (manifest.subject) {
  const s = manifest.subject;
  const model = (await loader.loadAsync(s.proxyGlbUrl ?? s.assetUrl)).scene;
  model.scale.setScalar(s.transform.scale);
  model.rotation.set(s.transform.tiltX ?? 0, s.transform.rotationY, s.transform.tiltZ ?? 0, "YXZ"); // turn, tilt, roll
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
// Where the product stands on the floor (it can be anywhere in the room, not only on the spot).
const foot = new THREE.Box3().setFromObject(subject).getCenter(new THREE.Vector3());
const cx = Math.abs(foot.x) < 1e-3 ? 0 : foot.x, cz = Math.abs(foot.z) < 1e-3 ? 0 : foot.z;
// The fitted floor is y = 0 on average; under the subject it can sit a few cm off (a rug, depth noise).
// Probe it so the subject and its shadow rest on what is actually rendered there.
const probe = new THREE.Raycaster();
const hits: number[] = [];
for (const x of [-0.25, 0, 0.25]) for (const z of [-0.25, 0, 0.25]) {
  probe.set(new THREE.Vector3(cx + x, 0.4, cz + z), new THREE.Vector3(0, -1, 0));
  const hit = probe.intersectObject(setMesh, true)[0];
  if (hit && Math.abs(hit.point.y) < 0.2) hits.push(hit.point.y);
}
hits.sort((a, b) => a - b);
const floorY = hits.length ? hits[Math.floor(hits.length / 2)] : 0;
subject.position.y = floorY;
scene.add(subject);
const bounds = new THREE.Box3().setFromObject(subject);
const size = bounds.getSize(new THREE.Vector3());
const subjectSize: Vec3 = [size.x, size.y, size.z];

// Grounding (ARCHITECTURE 5): flat fill + one key light that only exists to cast the contact shadow.
// With the user's lights: the same rig as the live view (white light, gentle on top), and the room casts shadows too.
if (relit) {
  const rig = createRig({ unit: STUDIO_UNIT, neutral: true, gentle: true, mapSize: 2048 });
  rig.update(userLights!);
  scene.add(rig.group);
  [setMesh, shellMesh].forEach((root) => root?.traverse((o) => { o.castShadow = true; }));
}
scene.add(new THREE.HemisphereLight(0xffffff, 0xb0a090, 1.6 * roomLight));
const key = new THREE.DirectionalLight(0xffffff, 1.4 * roomLight);
key.position.set(cx - 1.2, 4, cz - 2.2); // from behind, like the plate's windows, so the shadow falls toward the camera side
key.target.position.set(cx, 0, cz);
scene.add(key.target);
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
catcher.position.set(cx, FLOOR_LIFT, cz);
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
blob.position.set(cx, Math.max(FLOOR_LIFT, bounds.min.y + 0.002) + 0.001, cz); // under the product, on the floor or a table
if (Math.abs(manifest.subject?.transform.tiltX ?? 0) < 0.35 && Math.abs(manifest.subject?.transform.tiltZ ?? 0) < 0.35) scene.add(blob);

// ---- shots ----
const shotList = plan ? plan.shotList : compileShots(brief.shots, { subjectSize, photoCamera: manifest.set.photoCamera, safeVolume: manifest.safeVolume });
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

// Holes (where the single-view set has no surface) are filled instead of left flat grey: a pull-push pyramid
// spreads the surrounding colours into them, weighted toward FAR surfaces, because a hole is the background
// an object was hiding. The fill is slightly darkened so it reads as shading behind the object.
// ?fill=0 turns it off; the overview never fills (the void around the set should stay a void).
// fill=gaps (default): only hairline gaps along silhouettes are closed; real holes stay a flat neutral grey.
// fill=shade: the full blurred fill + soft shade (kept for comparison; it reads as smudges, see ARCHITECTURE 14).
const fillMode = (["0", "gaps", "shade"].includes(qs.get("fill") ?? "") ? qs.get("fill") : "gaps") as "0" | "gaps" | "shade";
const fillOn = fillMode !== "0";
const GAP_LEVELS = 2; // pyramid levels used in gaps mode: closes gaps up to a few pixels wide
renderer.setClearColor(0x000000, 0);
const sceneRT = new THREE.WebGLRenderTarget(W, H, {
  type: THREE.HalfFloatType, samples: 4, depthTexture: new THREE.DepthTexture(W, H),
  generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, // mips give a blurred coverage mask for the soft shade
});
// A pixel next to a hole counts as hole too: the mesh's outermost texels carry smeared edge colours.
const ERODE = `
  float eroded(sampler2D t, vec2 uv, vec2 px) {
    float a = texture2D(t, uv).a;
    for (int k = 0; k < 8; k++) { float ang = float(k) * 0.7853982; a = min(a, textureLod(t, uv + vec2(cos(ang), sin(ang)) * px * 1.5, 0.0).a); }
    return a;
  }`;
const LEVELS = 7;
const rt = (w: number, h: number) => new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
const seedRT = rt(W, H);
const pullRT = Array.from({ length: LEVELS }, (_, i) => rt(Math.ceil(W / 2 ** (i + 1)), Math.ceil(H / 2 ** (i + 1))));
const VERT = "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }";
// Seed: (colour * weight, weight). Only fully covered pixels count; weight grows steeply with distance.
const seed = new FullScreenQuad(new THREE.ShaderMaterial({
  uniforms: { tColor: { value: sceneRT.texture }, tDepth: { value: sceneRT.depthTexture }, near: { value: 0.05 }, far: { value: 200 } },
  vertexShader: VERT,
  fragmentShader: `
    #include <packing>
    uniform sampler2D tColor; uniform sampler2D tDepth; uniform float near; uniform float far; varying vec2 vUv;
    ${ERODE}
    void main() {
      vec4 c = textureLod(tColor, vUv, 0.0);
      float d = -perspectiveDepthToViewZ(texture2D(tDepth, vUv).x, near, far);
      float w = eroded(tColor, vUv, vec2(${1 / W}, ${1 / H})) < 0.999 ? 0.0 : pow(clamp(d / 10.0, 0.05, 1.0), 3.0);
      gl_FragColor = vec4(c.rgb * w, w);
    }`,
}));
const pull = new FullScreenQuad(new THREE.ShaderMaterial({
  uniforms: { src: { value: null as THREE.Texture | null }, texel: { value: new THREE.Vector2() } },
  vertexShader: VERT,
  fragmentShader: `
    uniform sampler2D src; uniform vec2 texel; varying vec2 vUv;
    void main() {
      gl_FragColor = 0.25 * (texture2D(src, vUv + vec2(-0.5, -0.5) * texel) + texture2D(src, vUv + vec2(0.5, -0.5) * texel)
                           + texture2D(src, vUv + vec2(-0.5, 0.5) * texel) + texture2D(src, vUv + vec2(0.5, 0.5) * texel));
    }`,
}));
// Push: coarse to fine. Each level keeps its own colour where it has enough far-weighted data and takes the
// smoothly upsampled coarser level elsewhere, so the fill has no blocks or hard edges.
const pushRT = pullRT.map((t) => rt(t.width, t.height));
const push = new FullScreenQuad(new THREE.ShaderMaterial({
  uniforms: { lv: { value: null as THREE.Texture | null }, coarser: { value: null as THREE.Texture | null }, last: { value: 0 }, hole: { value: new THREE.Color(HOLE_GREY) } },
  vertexShader: VERT,
  fragmentShader: `
    uniform sampler2D lv; uniform sampler2D coarser; uniform float last; uniform vec3 hole; varying vec2 vUv;
    void main() {
      vec4 s = texture2D(lv, vUv);
      vec3 own = s.a > 1e-6 ? s.rgb / s.a : hole;
      vec3 below = last > 0.5 ? hole : texture2D(coarser, vUv).rgb; // nothing coarser: the flat hole colour
      gl_FragColor = vec4(mix(below, own, s.a > 1e-6 ? clamp(s.a / 0.004, 0.0, 1.0) : 0.0), 1.0);
    }`,
}));
const composite = new FullScreenQuad(new THREE.ShaderMaterial({
  uniforms: { tColor: { value: sceneRT.texture }, filled: { value: pushRT[0].texture }, hole: { value: new THREE.Color(HOLE_GREY) }, fill: { value: 1 }, shadeStrength: { value: fillMode === "shade" ? 0.45 : 0 } },
  vertexShader: VERT,
  fragmentShader: `
    uniform sampler2D tColor; uniform sampler2D filled; uniform vec3 hole; uniform float fill; uniform float shadeStrength; varying vec2 vUv;
    ${ERODE}
    void main() {
      vec4 c = textureLod(tColor, vUv, 0.0);
      vec3 own = c.a > 0.0 ? c.rgb / c.a : vec3(0.0);
      if (fill < 0.5) { gl_FragColor = vec4(mix(hole, own, c.a), 1.0); }
      else {
        // Shade, not a cut-out: the darkening follows a BLURRED hole mask, so it is deepest inside a hole and
        // fades out across its edge onto the surfaces around it. No silhouette of the missing region survives.
        float cover = (textureLod(tColor, vUv, 3.0).a + textureLod(tColor, vUv, 4.0).a + textureLod(tColor, vUv, 5.0).a) / 3.0;
        float shade = 1.0 - shadeStrength * smoothstep(0.0, 0.75, 1.0 - cover);
        float a = eroded(tColor, vUv, vec2(${1 / W}, ${1 / H}));
        gl_FragColor = vec4(mix(texture2D(filled, vUv).rgb, own, a) * shade, 1.0);
      }
      #include <colorspace_fragment>
    }`,
}));
if (relit) for (const q of [push, composite]) ((q.material as THREE.ShaderMaterial).uniforms.hole.value as THREE.Color).multiplyScalar(roomLight); // holes dim with the room
function renderFrame(camera: THREE.PerspectiveCamera, fill: boolean) {
  renderer.setRenderTarget(sceneRT);
  renderer.render(scene, camera);
  if (fill) {
    (seed.material as THREE.ShaderMaterial).uniforms.near.value = camera.near;
    (seed.material as THREE.ShaderMaterial).uniforms.far.value = camera.far;
    renderer.setRenderTarget(seedRT);
    seed.render(renderer);
    const u = (pull.material as THREE.ShaderMaterial).uniforms;
    let src = seedRT;
    for (const dst of pullRT) {
      u.src.value = src.texture;
      u.texel.value.set(1 / src.width, 1 / src.height);
      renderer.setRenderTarget(dst);
      pull.render(renderer);
      src = dst;
    }
    const p = (push.material as THREE.ShaderMaterial).uniforms;
    const top = (fillMode === "shade" ? LEVELS : GAP_LEVELS) - 1;
    for (let i = top; i >= 0; i--) {
      p.lv.value = pullRT[i].texture;
      p.coarser.value = i === top ? null : pushRT[i + 1].texture;
      p.last.value = i === top ? 1 : 0;
      renderer.setRenderTarget(pushRT[i]);
      push.render(renderer);
    }
  }
  (composite.material as THREE.ShaderMaterial).uniforms.fill.value = fill ? 1 : 0;
  renderer.setRenderTarget(null);
  composite.render(renderer);
}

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
  renderFrame(view === "overview" ? freeCam : shotCam, fillOn && view === "shot");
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
    if (f % 12 === 0) { status(`encoding ${f + 1}/${totalFrames}`); tell({ type: "progress", frame: f + 1, total: totalFrames }); await new Promise((r) => setTimeout(r, 0)); }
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
  exportMp4().then((s) => { document.title = `EXPORT_DONE ${s.bytes}`; tell({ type: "done", path: s.path, bytes: s.bytes }); }, (e) => { document.title = `EXPORT_FAILED ${e}`; status(`export failed: ${e}`); tell({ type: "error", error: String(e) }); });
}
