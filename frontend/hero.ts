// The home page's hero: the product on a stage, two cameras flying one orbit around it. Drag to look around;
// "Through the lens" shows the picture the lead camera takes. One lap is the clip the chip names: 120 frames,
// 5.0 s at 24 fps, and the chip counts the frame the cameras are on.
// The static picture and drawn orbit in index.html stay as the fallback until the model has loaded (or if WebGL
// is missing). The model is assets/hero/cap.glb, a web-sized copy of products/gpu-poor-cap/cap.glb
// (textures 1024 px WebP, 0.58 MB instead of 9.2 MB).
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { Line2 } from "three/addons/lines/Line2.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";

const FPS = 24, FRAMES = 120, LAP_S = FRAMES / FPS;
const BLUE = 0x3d6fe0;
const ORBIT = { radius: 1.3, height: 0.34 }; // metres in model units: the product is scaled to 1 across
const TARGET = new THREE.Vector3(0, 0.2, 0);  // where the shot cameras aim: the middle of the product
const PLAY = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>`;
const PAUSE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.5 5.5h3v13h-3zM13.5 5.5h3v13h-3z" fill="currentColor"/></svg>`;

const stage = document.querySelector<HTMLElement>(".stage");
if (stage) start(stage).catch((e) => console.warn("hero: staying on the still picture:", e));

async function start(stage: HTMLElement) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setClearColor(0x000000, 0); // the stage's CSS gradient shows through
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  const canvas = renderer.domElement;
  canvas.className = "hero-canvas";

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();

  // ---- the product: longest side 1, standing on y = 0, centred ----
  const gltf = await new GLTFLoader().loadAsync("assets/hero/cap.glb");
  const product = gltf.scene;
  const box = new THREE.Box3().setFromObject(product), size = box.getSize(new THREE.Vector3());
  const scale = 1 / Math.max(size.x, size.y, size.z);
  product.scale.setScalar(scale);
  const c = box.getCenter(new THREE.Vector3());
  product.position.set(-c.x * scale, -box.min.y * scale, -c.z * scale);
  product.rotation.y = -0.5;
  scene.add(product);

  // A soft contact shadow: a radial gradient on the floor, no shadow maps needed.
  const shadowTex = (() => {
    const cv = Object.assign(document.createElement("canvas"), { width: 128, height: 128 });
    const g = cv.getContext("2d")!, grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
    grd.addColorStop(0, "rgba(20,22,30,0.45)"); grd.addColorStop(0.55, "rgba(20,22,30,0.18)"); grd.addColorStop(1, "rgba(20,22,30,0)");
    g.fillStyle = grd; g.fillRect(0, 0, 128, 128);
    return new THREE.CanvasTexture(cv);
  })();
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 1.2), new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false }));
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.001;
  scene.add(shadow);

  // ---- the orbit the cameras fly ----
  const onOrbit = (a: number) => new THREE.Vector3(Math.cos(a) * ORBIT.radius, ORBIT.height, Math.sin(a) * ORBIT.radius);
  const ring = new LineGeometry();
  ring.setPositions(Array.from({ length: 129 }, (_, k) => onOrbit((k / 128) * Math.PI * 2).toArray()).flat());
  const ringMat = new LineMaterial({ color: BLUE, linewidth: 2.2, transparent: true, opacity: 0.9 });
  // Guides: drawn in the overview, hidden when looking through the lens (the camera sits on the ring itself).
  const guides = new THREE.Group();
  scene.add(guides);
  guides.add(new Line2(ring, ringMat));
  // Keyframe dots, as in the studio's timeline: every 30 frames.
  const dotGeo = new THREE.SphereGeometry(0.022, 16, 12), dotMat = new THREE.MeshBasicMaterial({ color: BLUE });
  for (let k = 0; k < 4; k++) { const d = new THREE.Mesh(dotGeo, dotMat); d.position.copy(onOrbit((k / 4) * Math.PI * 2 + 0.4)); guides.add(d); }

  // ---- two shot cameras: a body, a lens hood and (lead only) the edges of what it sees ----
  const lens = new THREE.PerspectiveCamera(40, 16 / 9, 0.05, 20); // the lead camera's actual lens (vertical fov)
  function gizmo(withFrustum: boolean) {
    const g = new THREE.Group(), m = new THREE.MeshStandardMaterial({ color: BLUE, roughness: 0.45, metalness: 0.1 });
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.075, 0.13), m);
    const hood = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.03, 0.06, 20, 1, true), m);
    hood.rotation.x = Math.PI / 2; hood.position.z = 0.09; // Object3D.lookAt turns +Z to the target (only cameras use -Z)
    (hood.material as THREE.MeshStandardMaterial).side = THREE.DoubleSide;
    g.add(body, hood);
    if (withFrustum) {
      const far = 0.55, h = Math.tan(THREE.MathUtils.degToRad(lens.fov / 2)) * far, w = h * lens.aspect, o = [0, 0, 0.12];
      const corners = [[-w, -h], [w, -h], [w, h], [-w, h]].map(([x, y]) => [x, y, far]);
      const segs: number[] = [];
      for (let i = 0; i < 4; i++) segs.push(...o, ...corners[i], ...corners[i], ...corners[(i + 1) % 4]);
      const geo = new LineSegmentsGeometry().setPositions(segs);
      g.add(new LineSegments2(geo, new LineMaterial({ color: BLUE, linewidth: 1.4, transparent: true, opacity: 0.55 })));
    }
    scene.add(g);
    return g;
  }
  const lead = gizmo(true), second = gizmo(false);

  // ---- the viewer: drag to orbit; no zoom, so the page still scrolls ----
  const view = new THREE.PerspectiveCamera(30, 16 / 9, 0.05, 50);
  view.position.setFromSpherical(new THREE.Spherical(4.6, THREE.MathUtils.degToRad(64), THREE.MathUtils.degToRad(28))).add(TARGET);
  const controls = new OrbitControls(view, canvas);
  controls.target.copy(TARGET);
  controls.enableZoom = false;
  controls.enablePan = false;
  controls.enableDamping = true;
  controls.minPolarAngle = THREE.MathUtils.degToRad(25);
  controls.maxPolarAngle = THREE.MathUtils.degToRad(86);
  controls.update();
  canvas.style.touchAction = "pan-y"; // a vertical swipe still scrolls the page on phones

  // ---- the controls in the corner, and the live frame counter ----
  const ui = document.createElement("div");
  ui.className = "hero-ui";
  ui.innerHTML = `
    <div class="seg" role="group" aria-label="View">
      <button type="button" data-view="overview" class="on">Overview</button>
      <button type="button" data-view="lens">Through the lens</button>
    </div>
    <button type="button" class="play" aria-label="Pause">${PAUSE}</button>`;
  const hint = Object.assign(document.createElement("span"), { className: "hero-hint", textContent: "drag to look around" });
  const chip = stage.querySelector<HTMLElement>(".chip");
  const playBtn = ui.querySelector<HTMLButtonElement>(".play")!;
  let mode: "overview" | "lens" = "overview";
  for (const b of ui.querySelectorAll<HTMLButtonElement>("[data-view]")) b.addEventListener("click", () => {
    mode = b.dataset.view as typeof mode;
    for (const x of ui.querySelectorAll<HTMLButtonElement>("[data-view]")) x.classList.toggle("on", x === b);
    controls.enabled = mode === "overview";
    stage.classList.toggle("lens", mode === "lens");
    draw();
  });

  // ---- time: a running clock that can pause; the cameras' place on the lap comes from it ----
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let playing = !reduced, t = 0, last = performance.now();
  const setPlaying = (on: boolean) => {
    playing = on; last = performance.now();
    playBtn.innerHTML = on ? PAUSE : PLAY;
    playBtn.setAttribute("aria-label", on ? "Pause" : "Play");
  };
  setPlaying(playing);
  playBtn.addEventListener("click", () => setPlaying(!playing));
  controls.addEventListener("start", () => hint.classList.add("gone"));

  function place(cam: THREE.Object3D, a: number) {
    cam.position.copy(onOrbit(a));
    cam.lookAt(TARGET);
  }
  function draw() {
    const frame = Math.floor((t * FPS) % FRAMES), a = (t / LAP_S) * Math.PI * 2;
    place(lead, a);
    place(second, a + Math.PI);
    if (chip) chip.textContent = `orbit · frame ${String(frame + 1).padStart(3, "0")} / ${FRAMES} · ${((t % LAP_S)).toFixed(2)} s · ${FPS} fps`;
    if (mode === "lens") {
      lens.position.copy(lead.position);
      lens.lookAt(TARGET);
      lead.visible = second.visible = guides.visible = false;
      renderer.render(scene, lens);
      lead.visible = second.visible = guides.visible = true;
    } else {
      controls.update();
      renderer.render(scene, view);
    }
  }

  // ---- size and the render loop; asleep while the stage is off screen or the tab is hidden ----
  function resize() {
    const w = stage.clientWidth, h = stage.clientHeight;
    renderer.setSize(w, h, false);
    view.aspect = lens.aspect = w / h;
    view.updateProjectionMatrix(); lens.updateProjectionMatrix();
    draw();
  }
  let onScreen = true, raf = 0;
  const loop = (now: number) => {
    raf = 0;
    if (!onScreen || document.hidden) return;
    if (playing) t += (now - last) / 1000;
    last = now;
    draw();
    raf = requestAnimationFrame(loop);
  };
  const wake = () => { if (!raf && onScreen && !document.hidden) { last = performance.now(); raf = requestAnimationFrame(loop); } };
  new IntersectionObserver(([e]) => { onScreen = e.isIntersecting; wake(); }).observe(stage);
  document.addEventListener("visibilitychange", wake);

  stage.prepend(canvas);
  stage.append(ui, hint);
  new ResizeObserver(resize).observe(stage);
  resize();
  stage.classList.add("live"); // hides the still picture and the drawn orbit
  wake();
}
