// Product routes for the scene page (web/product.ts). Dev-only, like the other plugins in vite.config.ts.
//   GET  /products/<id>/<file>              the product folder, read-only (model.glb, proxy.glb, refs, ...)
//   GET  /api/products                      every product with its status
//   POST /api/subject?scene=<name>          body { subject } or { subject: null }: written into scenes/<name>/scene.json.
//                                           Only that block changes; the splat and the set are never touched.
//   POST /api/product-model?name=&size=&file=  body = one GLB (the page converts .obj, .fbx, .stl, ... to GLB first,
//                                           web/modelImport.ts). Starts the `productModel` stage: FREE, no model call.
//   GET  /vendor/draco/<file>               three.js's Draco decoder, for compressed GLBs (served locally).
//   POST /api/place                         { scene, text }: "hang it on the bulletin board" -> where that is in the
//                                           room picture (server/place.ts: Sonnet + fal-ai/sam-3/image, about a cent).
//   POST /api/product?name=&size=&ext=      body = the photo's bytes. Starts the `product` stage (server/product.ts)
//                                           as a child process: PAID, one cut-out call and one image-to-3D call.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, normalize } from "node:path";
import type { Plugin } from "vite";
import { place } from "../server/place";
import { upload } from "../server/fal";

const TYPES: Record<string, string> = { glb: "model/gltf-binary", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", json: "application/json" };
const read = (f: string) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const json = (res: ServerResponse, code: number, body: unknown) => {
  res.statusCode = code;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
};
const body = (req: IncomingMessage, max: number) => new Promise<Buffer>((ok, fail) => {
  const chunks: Buffer[] = [];
  let n = 0;
  req.on("data", (c: Buffer) => { n += c.length; if (n > max) { fail(new Error("too large")); req.destroy(); } else chunks.push(c); });
  req.on("end", () => ok(Buffer.concat(chunks)));
  req.on("error", fail);
});

export function productApi(ROOT: string): Plugin {
  const dir = join(ROOT, "products");
  return {
    name: "product-api",
    configureServer(server) {
      const running = new Map<string, ChildProcess>();

      server.middlewares.use("/products", (req, res, next) => {
        const rel = normalize(decodeURIComponent((req.url ?? "").split("?")[0])).replace(/^[\\/]+/, "");
        const file = join(dir, rel);
        if (req.method !== "GET" || rel.includes("..") || !existsSync(file) || !statSync(file).isFile()) return next();
        res.setHeader("content-type", TYPES[file.split(".").pop()!.toLowerCase()] ?? "application/octet-stream");
        res.setHeader("cache-control", "no-cache");
        createReadStream(file).pipe(res);
      });

      server.middlewares.use("/api/products", (_req, res) => {
        const list = (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []).filter((d) => d.isDirectory()).map((d) => {
          const p = read(join(dir, d.name, "product.json")), status = read(join(dir, d.name, "status.json"));
          const url = (f?: string) => (f ? `/products/${d.name}/${f}` : null);
          return {
            id: d.name, name: p?.name ?? status?.name ?? d.name, glbUrl: url(p?.glb), proxyGlbUrl: url(p?.proxy), thumbUrl: url(p?.thumb),
            realSizeM: p?.realSizeM ?? status?.realSizeM ?? null, building: running.has(d.name), stage: status?.stage ?? null,
            message: status?.message ?? null, error: status?.error ?? null,
          };
        });
        json(res, 200, { products: list.filter((p) => p.glbUrl || p.building || p.error) });
      });

      server.middlewares.use("/api/subject", async (req, res) => {
        const scene = new URL(req.url ?? "", "http://x").searchParams.get("scene") ?? "";
        const file = join(ROOT, "scenes", scene, "scene.json");
        if (req.method !== "POST" || !/^[\w-]+$/.test(scene) || !existsSync(file)) return json(res, 400, { error: "POST /api/subject?scene=<existing scene>" });
        try {
          const { subject } = JSON.parse((await body(req, 100_000)).toString("utf8"));
          const { subject: _old, ...rest } = read(file);
          // Keep `subject` right after `version`, where hand-written scene files have it.
          const { version, ...others } = rest;
          writeFileSync(file, JSON.stringify(subject ? { version, subject, ...others } : { version, ...others }, null, 2));
          json(res, 200, { ok: true });
        } catch (e) { json(res, 400, { error: String(e) }); }
      });

      // three.js's Draco decoder, served from node_modules so compressed GLBs load without a CDN.
      const dracoDir = join(ROOT, "node_modules", "three", "examples", "jsm", "libs", "draco", "gltf");
      server.middlewares.use("/vendor/draco", (req, res, next) => {
        const name = (req.url ?? "").split("?")[0].replace(/^\/+/, "");
        const file = join(dracoDir, name);
        if (!/^[\w.-]+$/.test(name) || !existsSync(file)) return next();
        res.setHeader("content-type", name.endsWith(".wasm") ? "application/wasm" : "text/javascript");
        createReadStream(file).pipe(res);
      });

      server.middlewares.use("/api/product-model", async (req, res) => {
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        const q = new URL(req.url ?? "", "http://x").searchParams;
        const name = (q.get("name") ?? "").trim().slice(0, 60) || "model", size = Number(q.get("size")), sourceFile = (q.get("file") ?? "").slice(0, 120);
        if (!(size >= 0.01 && size <= 10)) return json(res, 400, { error: "give the product's longest side in metres (0.01 to 10)" });
        let glb: Buffer;
        try { glb = await body(req, 200 * 1024 * 1024); } catch { return json(res, 413, { error: "the model must be under 200 MB" }); }
        if (glb.length < 100 || glb.readUInt32LE(0) !== 0x46546c67) return json(res, 400, { error: "that is not a GLB file" }); // "glTF" magic
        if (running.size) return json(res, 409, { error: `"${[...running.keys()][0]}" is still being made; one product at a time` });
        // Same file = same product: it is never prepared twice.
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "model";
        const id = `${slug}-${createHash("sha256").update(glb).digest("hex").slice(0, 6)}`;
        const out = join(dir, id);
        if (existsSync(join(out, "product.json"))) return json(res, 200, { id, existing: true });
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, "source.glb"), glb);
        writeFileSync(join(out, "input.json"), JSON.stringify({ id, name, glb: `products/${id}/source.glb`, realSizeM: size, sourceFile }, null, 2));
        writeFileSync(join(out, "status.json"), JSON.stringify({ id, name, realSizeM: size, done: false, error: null, stage: "queued", message: "Queued", startedAt: new Date().toISOString() }, null, 2));
        const log = openSync(join(out, "build.log"), "w");
        const child = spawn(process.execPath, [join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"), "server/cli.ts", "productModel", `@products/${id}/input.json`],
          { cwd: ROOT, stdio: ["ignore", log, log], windowsHide: true });
        running.set(id, child);
        child.on("exit", (code) => {
          const status = read(join(out, "status.json"));
          if (code !== 0 && !status?.done) writeFileSync(join(out, "status.json"), JSON.stringify({ ...status, done: true, stage: "error", error: status?.error ?? `the build stopped (exit ${code}); see products/${id}/build.log` }, null, 2));
          running.delete(id);
        });
        json(res, 202, { id, existing: false });
      });

      // Where placing by words put the product before, per room: scenes/<name>/placements.json. The page records
      // every placement that worked (POST /api/place-record). When the live search fails, times out or finds
      // nothing in the view, /api/place answers with the recorded pose instead of an error, and says so.
      // "locked": true (set by hand in the file) keeps a rehearsed placement: it is never overwritten, and the page always uses it.
      type Recorded = { text: string; target: string; phrase: string; productId?: string; pose: { position: number[]; rotation: number[] }; at: string; locked?: boolean };
      const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
      const recordsFile = (scene: string) => join(ROOT, "scenes", scene, "placements.json");
      const records = (scene: string) => ((read(recordsFile(scene))?.placements ?? []) as Recorded[]);
      /** The same sentence, else the same object, else an object the sentence names. */
      function recordedFor(scene: string, text: string, target?: string | null) {
        const all = records(scene), t = norm(text), g = norm(target);
        return all.find((r) => norm(r.text) === t) ?? (g ? all.find((r) => norm(r.target) === g) : undefined) ?? all.find((r) => norm(r.target) && ` ${t} `.includes(` ${norm(r.target)} `)) ?? null;
      }
      const LIVE_TIMEOUT_MS = Number(process.env.PLACE_TIMEOUT_MS ?? 25_000);

      server.middlewares.use("/api/place-record", async (req, res) => {
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        try {
          const b = JSON.parse((await body(req, 100_000)).toString("utf8")) as Partial<Recorded> & { scene?: string };
          const scene = b.scene ?? "";
          if (!/^[\w-]+$/.test(scene) || !existsSync(join(ROOT, "scenes", scene, "scene.json"))) return json(res, 400, { error: "unknown scene" });
          const ok3 = (a: unknown) => Array.isArray(a) && a.length === 3 && a.every((v) => Number.isFinite(v));
          if (!norm(b.text) || !norm(b.target) || !ok3(b.pose?.position) || !ok3(b.pose?.rotation)) return json(res, 400, { error: "text, target and pose are needed" });
          const rec: Recorded = { text: String(b.text).slice(0, 500), target: String(b.target).slice(0, 80), phrase: String(b.phrase ?? "").slice(0, 200), productId: b.productId, pose: { position: b.pose!.position, rotation: b.pose!.rotation }, at: new Date().toISOString() };
          if (records(scene).some((r) => r.locked && norm(r.text) === norm(rec.text))) return json(res, 200, { ok: true, kept: "locked" });
          const rest = records(scene).filter((r) => norm(r.text) !== norm(rec.text));
          writeFileSync(recordsFile(scene), JSON.stringify({ placements: [rec, ...rest].slice(0, 30) }, null, 2));
          json(res, 200, { ok: true });
        } catch (e) { json(res, 400, { error: String((e as Error).message ?? e) }); }
      });

      server.middlewares.use("/api/place", async (req, res) => {
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        let sceneName = "", text = "";
        try {
          // image: the view the user is looking at (a JPEG data URL); point: where they clicked in it, in its pixels.
          const b = JSON.parse((await body(req, 12 * 1024 * 1024)).toString("utf8")) as { scene?: string; text?: string; image?: string; point?: [number, number] | null; recordedOnly?: boolean };
          const file = join(ROOT, "scenes", b.scene ?? "", "scene.json");
          text = String(b.text ?? "").trim();
          if (!/^[\w-]+$/.test(b.scene ?? "") || !existsSync(file)) return json(res, 400, { error: "unknown scene" });
          if (text.length < 3 || text.length > 500) return json(res, 400, { error: "say where it goes in 3 to 500 characters" });
          sceneName = b.scene!;
          // recordedOnly: no model call, only where these words went before (the page asks when it could not use a live answer).
          if (b.recordedOnly) return json(res, 200, { intent: null, found: null, recorded: recordedFor(sceneName, text) });
          const scene = read(file), pid = scene?.subject?.productId;
          const live = async () => {
            let picture = scene?.set?.plateUrl as string | undefined;
            const m = /^data:image\/(jpeg|png);base64,(.+)$/.exec(b.image ?? "");
            if (m) {
              // Saved once by content, uploaded once by content: the same view and words are free the second time.
              const bytes = Buffer.from(m[2], "base64"), f = join(ROOT, ".cache", "place", `${createHash("sha256").update(bytes).digest("hex").slice(0, 20)}.${m[1] === "png" ? "png" : "jpg"}`);
              mkdirSync(join(ROOT, ".cache", "place"), { recursive: true });
              if (!existsSync(f)) writeFileSync(f, bytes);
              picture = await upload(f, `image/${m[1]}`);
            }
            if (!picture) throw new Error("this room has no picture to look in");
            const p = pid ? read(join(dir, pid, "product.json")) : null;
            const product = `${p?.name ?? "the product"}, about ${Math.round((scene?.subject?.realSizeM ?? p?.realSizeM ?? 0.3) * 100)} cm across`;
            return place({ text, room: scene.generated?.prompt ?? "an interior", product, plateUrl: picture, point: Array.isArray(b.point) ? b.point : null });
          };
          // With a recorded answer to fall back on, the live search gets a deadline; without one it runs as long as it needs.
          const hasRecord = !!recordedFor(sceneName, text);
          let timer: ReturnType<typeof setTimeout> | undefined;
          const out = await Promise.race([
            live(),
            ...(hasRecord ? [new Promise<never>((_, fail) => { timer = setTimeout(() => fail(new Error(`the live search took over ${Math.round(LIVE_TIMEOUT_MS / 1000)} s`)), LIVE_TIMEOUT_MS); })] : []),
          ]).finally(() => clearTimeout(timer));
          if (!out.found) {
            const recorded = recordedFor(sceneName, text, out.intent.target);
            if (recorded) return json(res, 200, { ...out, recorded, why: `"${out.intent.target}" was not found in the view` });
          }
          // previous: where these words went before, so the page can put the product in exactly the same place.
          json(res, 200, { ...out, previous: recordedFor(sceneName, text, out.intent.target) });
        } catch (e) {
          const why = String((e as Error).message ?? e);
          const recorded = sceneName ? recordedFor(sceneName, text) : null;
          if (recorded) return json(res, 200, { intent: null, found: null, recorded, why });
          json(res, 500, { error: why });
        }
      });

      server.middlewares.use("/api/product", async (req, res) => {
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        const q = new URL(req.url ?? "", "http://x").searchParams;
        const name = (q.get("name") ?? "").trim().slice(0, 60) || "product", size = Number(q.get("size")), ext = (q.get("ext") ?? "").toLowerCase();
        if (!(size >= 0.01 && size <= 10)) return json(res, 400, { error: "give the product's longest side in metres (0.01 to 10)" });
        if (!["jpg", "jpeg", "png", "webp"].includes(ext)) return json(res, 400, { error: "the photo must be a JPG, PNG or WEBP" });
        let photo: Buffer;
        try { photo = await body(req, 8 * 1024 * 1024); } catch { return json(res, 413, { error: "the photo must be under 8 MB" }); }
        if (photo.length < 1000) return json(res, 400, { error: "the photo is empty" });
        if (running.size) return json(res, 409, { error: `"${[...running.keys()][0]}" is still being made; one product at a time` });
        // Same photo = same product: it is never paid for twice.
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "product";
        const id = `${slug}-${createHash("sha256").update(photo).digest("hex").slice(0, 6)}`;
        const out = join(dir, id);
        if (existsSync(join(out, "product.json"))) return json(res, 200, { id, existing: true });
        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, `photo.${ext}`), photo);
        writeFileSync(join(out, "input.json"), JSON.stringify({ id, name, photo: `products/${id}/photo.${ext}`, realSizeM: size }, null, 2));
        writeFileSync(join(out, "status.json"), JSON.stringify({ id, name, realSizeM: size, done: false, error: null, stage: "queued", message: "Queued", startedAt: new Date().toISOString() }, null, 2));
        const log = openSync(join(out, "build.log"), "w");
        const child = spawn(process.execPath, [join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"), "server/cli.ts", "product", `@products/${id}/input.json`],
          { cwd: ROOT, stdio: ["ignore", log, log], windowsHide: true });
        running.set(id, child);
        child.on("exit", (code) => {
          const status = read(join(out, "status.json"));
          if (code !== 0 && !status?.done) writeFileSync(join(out, "status.json"), JSON.stringify({ ...status, done: true, stage: "error", error: status?.error ?? `the build stopped (exit ${code}); see products/${id}/build.log` }, null, 2));
          running.delete(id);
        });
        json(res, 202, { id, existing: false });
      });
    },
  };
}
