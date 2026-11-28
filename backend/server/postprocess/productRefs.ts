// server/postprocess/productRefs.ts: render clean product reference images from the product GLB itself.
// White background, soft studio light, fixed angles: the same product reference for every finish call,
// with no room in it (a reference that shows the room is used as a start keyframe; see CLAUDE.md).
// Free and local: headless Chrome + three.js, no fal call.
//
// Usage: npm run stage -- productRefs "@inputs/product-refs-cap.json"
import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, normalize, resolve } from "node:path";

export interface ProductRefsInput {
  glb: string;                       // product model (textured GLB)
  out: string;                       // output folder
  size?: number;                     // square image size in px, default 1024
  rotationY?: number;                // radians; turn the model so its front faces +Z (the world convention)
  views?: { name: string; yawDeg: number; pitchDeg: number }[]; // yaw 0 = camera in front (+Z), positive = toward +X
  // Also write an untextured light-grey copy for the grey-box raw render, and report the scene.json transform
  // that scales the model's longest axis to realSizeM and rests it on the floor.
  proxy?: { out: string; realSizeM: number };
}

/** Untextured light-grey copy of the product (the grey-box previs wants a different grey for the product). */
async function greyProxy(glb: string, out: string) {
  const { NodeIO } = await import("@gltf-transform/core");
  const { ALL_EXTENSIONS } = await import("@gltf-transform/extensions");
  const { prune } = await import("@gltf-transform/functions");
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
  const doc = await io.read(glb);
  for (const m of doc.getRoot().listMaterials()) {
    m.setBaseColorTexture(null).setNormalTexture(null).setMetallicRoughnessTexture(null).setOcclusionTexture(null).setEmissiveTexture(null);
    m.setBaseColorFactor([0.69, 0.69, 0.69, 1]).setMetallicFactor(0).setRoughnessFactor(0.9).setEmissiveFactor([0, 0, 0]); // 0xd8d8d8 in sRGB
  }
  await doc.transform(prune());
  await io.write(out, doc);
}

const VIEWS = [
  { name: "front34R", yawDeg: 35, pitchDeg: 18 },
  { name: "front34L", yawDeg: -35, pitchDeg: 18 },
  { name: "front", yawDeg: 0, pitchDeg: 10 },
  { name: "side", yawDeg: 90, pitchDeg: 10 },
  { name: "back34", yawDeg: 145, pitchDeg: 18 },
  { name: "top", yawDeg: 0, pitchDeg: 70 },
];

const PAGE = `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#fff">
<script type="importmap">{"imports":{"three":"/three/build/three.module.js","three/addons/":"/three/examples/jsm/"}}</script>
<script type="module">
const done = (o) => fetch("/done", { method: "POST", body: JSON.stringify(o) });
try {
  const THREE = await import("three");
  const { GLTFLoader } = await import("three/addons/loaders/GLTFLoader.js");
  const { RoomEnvironment } = await import("three/addons/environments/RoomEnvironment.js");
  const cfg = await (await fetch("/config")).json();
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(cfg.size, cfg.size);
  renderer.toneMapping = THREE.NeutralToneMapping;
  document.body.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xffffff);
  scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
  const model = (await new GLTFLoader().loadAsync("/model.glb")).scene;
  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
  model.position.sub(center);
  const group = new THREE.Group();
  group.add(model);
  group.rotation.y = cfg.rotationY;
  scene.add(group);
  const r = size.length() / 2, fov = 30, d = (r / Math.sin((fov / 2) * Math.PI / 180)) * 1.04;
  const cam = new THREE.PerspectiveCamera(fov, 1, d / 100, d * 4);
  for (const v of cfg.views) {
    const yaw = v.yawDeg * Math.PI / 180, pitch = v.pitchDeg * Math.PI / 180;
    cam.position.set(d * Math.sin(yaw) * Math.cos(pitch), d * Math.sin(pitch), d * Math.cos(yaw) * Math.cos(pitch));
    cam.lookAt(0, 0, 0);
    renderer.render(scene, cam);
    const blob = await new Promise((res) => renderer.domElement.toBlob(res, "image/png"));
    await fetch("/out?name=" + encodeURIComponent(v.name), { method: "POST", body: blob });
  }
  await done({ size: size.toArray(), center: center.toArray() });
} catch (e) { await done({ error: String((e && e.stack) || e) }); }
</script>`;

export async function productRefs(i: ProductRefsInput) {
  const chrome = process.env.CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
  if (!existsSync(chrome)) throw new Error(`Chrome not found at ${chrome}; set CHROME_PATH`);
  if (!existsSync(i.glb)) throw new Error(`no such file: ${i.glb}`);
  const views = i.views ?? VIEWS;
  if (views.some((v) => !/^[\w-]+$/.test(v.name))) throw new Error("view names: letters, digits, - and _ only");
  const size = i.size ?? 1024;
  mkdirSync(i.out, { recursive: true });
  const three = resolve("node_modules", "three");
  const written: string[] = [];

  let finish!: (r: { size?: number[]; center?: number[]; error?: string }) => void;
  const result = new Promise<{ size?: number[]; center?: number[]; error?: string }>((res) => { finish = res; });
  const body = (req: NodeJS.ReadableStream) =>
    new Promise<Buffer>((res) => { const c: Buffer[] = []; req.on("data", (d: Buffer) => c.push(d)); req.on("end", () => res(Buffer.concat(c))); });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const file = (path: string, type: string) => { res.setHeader("content-type", type); createReadStream(path).pipe(res); };
    if (url.pathname === "/") { res.setHeader("content-type", "text/html"); res.end(PAGE); }
    else if (url.pathname === "/config") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ size, views, rotationY: i.rotationY ?? 0 })); }
    else if (url.pathname === "/model.glb") file(i.glb, "model/gltf-binary");
    else if (url.pathname.startsWith("/three/")) {
      const p = normalize(join(three, decodeURIComponent(url.pathname.slice("/three/".length))));
      if (!p.startsWith(three) || !existsSync(p) || !statSync(p).isFile()) { res.statusCode = 404; res.end(); }
      else file(p, "text/javascript");
    } else if (req.method === "POST" && url.pathname === "/out") {
      const name = url.searchParams.get("name") ?? "";
      if (!views.some((v) => v.name === name)) { res.statusCode = 400; res.end(); return; }
      const out = join(i.out, `${name}.png`);
      writeFileSync(out, await body(req));
      written.push(out);
      res.end("ok");
    } else if (req.method === "POST" && url.pathname === "/done") {
      const r = JSON.parse((await body(req)).toString());
      res.end("ok");
      finish(r);
    } else { res.statusCode = 404; res.end(); }
  });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const port = (server.address() as AddressInfo).port;

  const profile = mkdtempSync(join(tmpdir(), "coverage-chrome-"));
  const proc = spawn(chrome, ["--headless=new", "--disable-gpu", "--enable-unsafe-swiftshader", `--window-size=${size + 40},${size + 140}`,
    `--user-data-dir=${profile}`, `http://127.0.0.1:${port}/`], { stdio: "ignore" });
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const r = await Promise.race([
      result,
      new Promise<never>((_, rej) => { timeoutTimer = setTimeout(() => rej(new Error("product render timed out after 3 minutes")), 180_000); }),
      new Promise<never>((_, rej) => proc.on("exit", (c) => { exitTimer = setTimeout(() => rej(new Error(`Chrome exited early with code ${c}`)), 2000); })),
    ]);
    if (r.error) throw new Error(`product render failed in the page: ${r.error}`);
    let proxy;
    if (i.proxy && r.size && r.center) {
      await greyProxy(i.glb, i.proxy.out);
      const scale = i.proxy.realSizeM / Math.max(...r.size);
      const minY = r.center[1] - r.size[1] / 2;
      proxy = {
        file: i.proxy.out,
        sizeM: r.size.map((v) => +(v * scale).toFixed(4)),
        // for scene.json subject.transform (the studio applies scale, rotationY, then position)
        transform: { position: [0, +(-minY * scale).toFixed(4), 0], rotationY: i.rotationY ?? 0, scale: +scale.toFixed(5) },
      };
    }
    return { glb: i.glb, modelSize: r.size, modelCenter: r.center, rotationY: i.rotationY ?? 0, images: written, proxy };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (exitTimer) clearTimeout(exitTimer);
    proc.kill();
    server.close();
    setTimeout(() => rmSync(profile, { recursive: true, force: true }), 500).unref();
  }
}
