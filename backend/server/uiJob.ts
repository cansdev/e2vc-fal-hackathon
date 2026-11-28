// server/uiJob.ts: runs ONE pipeline job for the control panel (web/app.html) in its own process.
// Usage: tsx server/uiJob.ts jobs/<id>/job.json
// The panel's dev-server plugin (web/pipelineApi.ts) writes job.json, spawns this, and reads jobs/<id>/status.json.
// FAL_KEY is read here (server/fal.ts), never by the browser. Every fal call still goes through server/fal.ts:
// cached by input, logged to calls.jsonl, resumable after a crash.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, normalize } from "node:path";
import { getBounds, NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { product } from "./product.js";
import { upload } from "./fal.js";
import { buildSet } from "./set.js";
import { productRefs } from "./postprocess/productRefs.js";
import { finishShots } from "./postprocess/finishShots.js";
import { directIntents } from "./director/intents.js";
import type { SceneManifest } from "../shared/scene.js";

type Step = { name: string; state: "pending" | "running" | "done" | "error" | "skipped"; startedAt?: string; endedAt?: string; note?: string };
interface Job { id: string; kind: string; params: Record<string, any> }

const jobFile = process.argv[2];
if (!jobFile) throw new Error("usage: tsx server/uiJob.ts jobs/<id>/job.json");
const job = JSON.parse(readFileSync(jobFile, "utf8")) as Job;
const statusFile = join(dirname(jobFile), "status.json");
const status: Record<string, any> = { id: job.id, kind: job.kind, params: job.params, state: "running", steps: [] as Step[], result: null, error: null, startedAt: new Date().toISOString() };
const save = () => { status.updatedAt = new Date().toISOString(); writeFileSync(statusFile, JSON.stringify(status, null, 2)); };
const plan = (...names: string[]) => { status.steps = names.map((name) => ({ name, state: "pending" })); save(); };
async function step<T>(name: string, fn: () => Promise<T>, note?: (r: T) => string): Promise<T> {
  const s = (status.steps as Step[]).find((x) => x.name === name)!;
  Object.assign(s, { state: "running", startedAt: new Date().toISOString() });
  save();
  console.log(`\n=== ${name}`);
  try {
    const r = await fn();
    Object.assign(s, { state: "done", endedAt: new Date().toISOString(), note: note?.(r) });
    save();
    return r;
  } catch (e) {
    Object.assign(s, { state: "error", endedAt: new Date().toISOString(), note: String((e as Error)?.message ?? e) });
    save();
    throw e;
  }
}
const skip = (name: string, note: string) => { Object.assign((status.steps as Step[]).find((x) => x.name === name)!, { state: "skipped", note }); save(); };

const SAFE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const safeName = (n: unknown, what: string) => { if (typeof n !== "string" || !SAFE.test(n)) throw new Error(`${what}: lowercase letters, digits, - and _ only`); return n; };
const readJson = <T>(f: string) => JSON.parse(readFileSync(f, "utf8")) as T;
const readJsonOr = <T>(f: string, d: T): T => { try { return readJson<T>(f); } catch { return d; } };
const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
const toUrl = async (p: string) => (/^https?:\/\//.test(p) ? p : upload(p, MIME[extname(p).toLowerCase()] ?? "application/octet-stream"));
/** a set-relative URL ("set.glb") as seen from another scene folder ("../loft/set.glb") */
const fromRoom = (room: string, u?: string) => (!u ? undefined : /^(https?:|\/|\.\.\/)/.test(u) ? u : `../${room}/${u}`);

const kinds: Record<string, (p: Record<string, any>) => Promise<unknown>> = {
  // Room photo -> metric set. PAID: MoGe-3, plus bria eraser + flux outpaint when the shell is on. Cached by input.
  async room(p) {
    const name = safeName(p.name, "room name");
    plan("upload photo", "MoGe-3 + set build");
    const image_url = await step("upload photo", () => toUrl(p.image), (u) => u);
    const r = await step("MoGe-3 + set build", () => buildSet({ name, moge: { image_url }, subjectUv: p.subjectUv, shell: p.shell ? true : undefined }),
      (r: any) => `${r?.report?.mesh?.triangles ?? "?"} tris`);
    return { room: name, report: r };
  },

  // Product -> products/<id>/ in the format the scene page uses (server/product.ts, web/productApi.ts):
  // product.json { id, name, glb, proxy, thumb, realSizeM }, files relative to the folder, refs/ on white.
  // From a photo: the repo's own `product` stage (PAID: birefnet cut-out + Hunyuan 3D). From a GLB: free.
  async product(p) {
    const id = safeName(p.name, "product name");
    const dir = join("products", id);
    const realSizeM = Number(p.realSizeM);
    if (!(realSizeM >= 0.01 && realSizeM <= 10)) throw new Error("real size: the longest side in metres, 0.01 to 10");
    const name = String(p.noun || id);
    if (p.photo) {
      plan("cut-out + 3D model + references");
      return step("cut-out + 3D model + references", () => product({ id, name, photo: p.photo, realSizeM }), () => "products/" + id);
    }
    if (!p.glb) throw new Error("give a product GLB or a product photo");
    mkdirSync(dir, { recursive: true });
    const existing = readJsonOr<Record<string, unknown>>(join(dir, "product.json"), {});
    plan("product model", "reference views + proxy");
    const glbName = await step("product model", async () => {
      const keep = typeof existing.glb === "string" ? join(dir, existing.glb) : null;
      if (keep && normalize(keep) === normalize(p.glb)) return String(existing.glb); // preparing a product already in the folder
      copyFileSync(p.glb, join(dir, "model.glb"));
      return "model.glb";
    }, (f) => f);
    const rotationY = ((Number(p.rotationYDeg) || 0) * Math.PI) / 180;
    const r = await step("reference views + proxy", () => productRefs({
      glb: join(dir, glbName), out: join(dir, "refs"), rotationY, proxy: { out: join(dir, "proxy.glb"), realSizeM },
    }), (r) => `${r.images.length} views`);
    const info = { ...existing, id, name, glb: glbName, proxy: "proxy.glb", thumb: "refs/front34R.png", realSizeM, rotationY, modelSize: r.modelSize };
    writeFileSync(join(dir, "product.json"), JSON.stringify(info, null, 2));
    return info;
  },

  // Room + product -> scenes/<project>/scene.json (free). Seeds a shot template if the project has none.
  // The subject transform is computed from the model the studio will load (proxy if any): scale to realSizeM,
  // turn by rotationY, then stand it bottom-centre on the origin.
  async compose(p) {
    const project = safeName(p.project, "project name");
    const room = safeName(p.room, "room");
    const productId = safeName(p.product, "product");
    plan("compose scene");
    return step("compose scene", async () => {
      if (project === room) throw new Error("the project needs its own name, not the room's");
      const roomScene = readJson<SceneManifest>(join("scenes", room, "scene.json"));
      const prod = readJson<{ glb: string; proxy?: string; realSizeM: number; rotationY?: number }>(join("products", productId, "product.json"));
      const pdir = join("products", productId);
      const modelFile = prod.proxy && existsSync(join(pdir, prod.proxy)) ? join(pdir, prod.proxy) : join(pdir, prod.glb);
      const doc = await new NodeIO().registerExtensions(ALL_EXTENSIONS).read(modelFile);
      const { min, max } = getBounds(doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0]);
      const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
      const scale = prod.realSizeM / Math.max(...size);
      const rot = prod.rotationY ?? 0;
      const cx = ((min[0] + max[0]) / 2) * scale, cz = ((min[2] + max[2]) / 2) * scale;
      // three.js: rotation about Y maps (x, z) -> (x cos + z sin, -x sin + z cos); cancel the turned centre
      const position: [number, number, number] = [+(-(cx * Math.cos(rot) + cz * Math.sin(rot))).toFixed(4), +(-min[1] * scale).toFixed(4), +(-(-cx * Math.sin(rot) + cz * Math.cos(rot))).toFixed(4)];
      const dir = join("scenes", project);
      mkdirSync(dir, { recursive: true });
      const manifest: SceneManifest & { project: Record<string, string> } = {
        version: 1,
        subject: {
          assetUrl: `/products/${productId}/${prod.glb}`,
          ...(prod.proxy && existsSync(join(pdir, prod.proxy)) ? { proxyGlbUrl: `/products/${productId}/${prod.proxy}` } : {}),
          realSizeM: prod.realSizeM, sourcePhotoUrl: "", transform: { position, rotationY: rot, scale: +scale.toFixed(6) },
        },
        set: { ...roomScene.set, glbUrl: fromRoom(room, roomScene.set.glbUrl)!, shellGlbUrl: fromRoom(room, roomScene.set.shellGlbUrl), splatUrl: fromRoom(room, roomScene.set.splatUrl) },
        safeVolume: roomScene.safeVolume,
        referenceImageUrls: [],
        project: { room, product: productId, composedAt: new Date().toISOString() },
      };
      writeFileSync(join(dir, "scene.json"), JSON.stringify(manifest, null, 2));
      const shots = join("inputs", "shots", `${project}.json`);
      if (!existsSync(shots)) copyFileSync(join("inputs", "shots", `${p.template ?? "hero-3"}.json`), shots);
      return { project, scene: `scenes/${project}/scene.json`, shots, transform: manifest.subject.transform };
    });
  },

  // Written brief -> shot intents (PAID, a fraction of a cent: one LLM call through openrouter/router).
  async director(p) {
    const project = safeName(p.project, "project name");
    plan("director (LLM)", "save shot template");
    const brief = await step("director (LLM)", () => directIntents({ brief: String(p.brief ?? ""), product: p.product, room: p.room }), (b) => `${b.shots.length} shots`);
    return step("save shot template", async () => {
      const { requestIds, ...b } = brief;
      const file = join("inputs", "shots", `${project}.json`);
      writeFileSync(file, JSON.stringify(b, null, 2));
      return { file, brief: b, requestIds };
    });
  },

  // Raw render (free): headless Chrome drives studio.html and saves renders/<project>/<project>-grey.mp4 + .json.
  async export(p) {
    const project = safeName(p.project, "project name");
    const look = p.look === "photo" ? "photo" : "grey";
    plan("headless render");
    return step("headless render", () => new Promise((res, rej) => {
      const child = spawn(process.execPath, [join("node_modules", "tsx", "dist", "cli.mjs"), "server/export.ts", project, project, look],
        { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, STUDIO_PORT: String(p.port ?? 5173) }, windowsHide: true });
      child.on("exit", (code) => (code === 0 ? res({ mp4: `renders/${project}/${project}${look === "grey" ? "-grey" : ""}.mp4` }) : rej(new Error(`export exited with code ${code}`))));
    }));
  },

  // Photoreal finish (PAID): one H3 Max call per shot, joined frame-exact locally, + sound + proof video.
  async finish(p) {
    const project = safeName(p.project, "project name");
    const scene = readJson<SceneManifest & { project?: { product: string } }>(join("scenes", project, "scene.json"));
    const product = scene.project?.product;
    const front = product && join("products", product, "refs", "front.png");
    const refs = [front && existsSync(front) ? front : undefined, scene.set.plateUrl].filter(Boolean) as string[];
    plan("finish + sound + proof");
    return step("finish + sound + proof", () => finishShots({
      render: join("renders", project, `${project}-grey.json`),
      resolution: p.resolution ?? "480P",
      reference_image_urls: refs,
      prompt: String(p.prompt ?? "").slice(0, 2000) || undefined,
      sound: p.sound === false ? false : { text_prompt: p.soundPrompt || undefined },
    }), (r: any) => `cuts exact: ${r.cutsExact}, est $${r.estCostUsd}`);
  },
};

const fn = kinds[job.kind];
if (!fn) throw new Error(`unknown job kind ${job.kind}`);
save();
fn(job.params).then(
  (result) => { status.state = "done"; status.result = result; save(); console.log("\nDONE"); },
  (e) => { status.state = "error"; status.error = String((e as Error)?.stack ?? e); save(); console.error(e); process.exitCode = 1; },
);
