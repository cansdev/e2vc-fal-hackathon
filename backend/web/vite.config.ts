import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import { lightsApi } from "./lightsApi";
import { objectsApi } from "./objectsApi";
import { productApi } from "./productApi";
import { shotsApi } from "./shotsApi";

const ROOT = resolve(__dirname, "..");

// POST /api/render?scene=loft&name=test-orbit&ext=mp4|json -> backend/renders/<scene>/<name>.<ext>
// (dev-only stand-in until the server owns exports; see ARCHITECTURE 1)
const saveRenders: Plugin = {
  name: "save-renders",
  configureServer(server) {
    server.middlewares.use("/api/render", (req, res) => {
      const q = new URL(req.url ?? "", "http://x").searchParams;
      const [scene, name, ext] = [q.get("scene") ?? "", q.get("name") ?? "", q.get("ext") ?? ""];
      const ok = req.method === "POST" && /^[\w-]+$/.test(scene) && /^[\w-]+$/.test(name) && (ext === "mp4" || ext === "json" || ext === "jpg");
      if (!ok) { res.statusCode = 400; res.end("bad request"); return; }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const dir = resolve(ROOT, "renders", scene);
        mkdirSync(dir, { recursive: true });
        const body = Buffer.concat(chunks);
        writeFileSync(join(dir, `${name}.${ext}`), body);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ path: `renders/${scene}/${name}.${ext}`, bytes: body.length }));
      });
    });
  },
};

// Text prompt -> scene.ply, for the scene page (web/scene.html).
//   GET  /api/scenes            every scene folder with its status
//   POST /api/scene {prompt}    starts `sceneBuild` as a child process (the FAL key never leaves the server);
//                               progress is scenes/<name>/status.json, served at /<name>/status.json
// One build at a time. Each build is PAID (one image, one depth, one 10 s video, one reconstruction call).
const sceneApi: Plugin = {
  name: "scene-api",
  configureServer(server) {
    let running: { name: string; child: ChildProcess } | null = null;
    const json = (res: import("node:http").ServerResponse, code: number, body: unknown) => {
      res.statusCode = code;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    };
    const read = (f: string) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };

    server.middlewares.use("/api/scenes", (_req, res) => {
      const dir = join(ROOT, "scenes");
      const list = (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []).filter((d) => d.isDirectory()).map((d) => {
        const status = read(join(dir, d.name, "status.json")), scene = read(join(dir, d.name, "scene.json"));
        return {
          name: d.name, prompt: status?.prompt ?? scene?.generated?.prompt ?? null, hasSplat: existsSync(join(dir, d.name, "scene.ply")),
          kind: scene?.generated?.kind ?? status?.kind ?? "sweep", building: running?.name === d.name, stage: status?.stage ?? null, error: status?.error ?? null, updatedAt: status?.updatedAt ?? null,
        };
      });
      json(res, 200, { scenes: list, building: running?.name ?? null });
    });

    // POST /api/scene-delete {name}: the room's folder is MOVED to deleted-scenes/<name>-<time>/ (outside the app,
    // gitignored), so a mistake can be undone by moving it back. Never while it is being built.
    server.middlewares.use("/api/scene-delete", (req, res) => {
      if (req.method !== "POST") return json(res, 405, { error: "POST only" });
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        let name = "";
        try { name = String(JSON.parse(Buffer.concat(chunks).toString("utf8")).name ?? ""); } catch { return json(res, 400, { error: "body must be JSON" }); }
        const dir = join(ROOT, "scenes", name);
        if (!/^[\w-]+$/.test(name) || !existsSync(join(dir, "scene.json")) && !existsSync(join(dir, "status.json"))) return json(res, 404, { error: `no room "${name}"` });
        if (running?.name === name) return json(res, 409, { error: `"${name}" is still being built` });
        const to = join(ROOT, "deleted-scenes", `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
        mkdirSync(join(ROOT, "deleted-scenes"), { recursive: true });
        try { renameSync(dir, to); }
        catch { cpSync(dir, to, { recursive: true }); rmSync(dir, { recursive: true, force: true }); } // a file still open on Windows
        json(res, 200, { ok: true, movedTo: `deleted-scenes/${to.split(/[\\/]/).pop()}` });
      });
    });

    server.middlewares.use("/api/scene", (req, res) => {
      if (req.method !== "POST") return json(res, 405, { error: "POST only" });
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        let body: { prompt?: string; seed?: number; mode?: string };
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return json(res, 400, { error: "body must be JSON" }); }
        const prompt = (body.prompt ?? "").trim();
        if (prompt.length < 10 || prompt.length > 2000) return json(res, 400, { error: "describe the scene in 10 to 2000 characters" });
        if (running) return json(res, 409, { error: `"${running.name}" is still being built; one scene at a time`, name: running.name });
        const seed = Number.isInteger(body.seed) ? (body.seed as number) : 1;
        const words = prompt.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 2).slice(0, 4).join("-");
        // room360: a panorama, you stand inside and can look anywhere (scenePano). stage: one image plus a
        // +-30 degree sweep, sharper but only what is in front of the camera (sceneBuild).
        const mode = body.mode === "stage" ? "stage" : "room360";
        const stage = mode === "stage" ? "sceneBuild" : "scenePano";
        const name = `${words || "scene"}-${mode === "stage" ? "" : "360-"}${createHash("sha256").update(`${prompt}|${seed}`).digest("hex").slice(0, 6)}`;
        const dir = join(ROOT, "scenes", name);
        if (existsSync(join(dir, "scene.ply"))) return json(res, 200, { name, existing: true });
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "input.json"), JSON.stringify({ name, prompt, seed }, null, 2));
        writeFileSync(join(dir, "status.json"), JSON.stringify({ name, prompt, kind: mode === "stage" ? "sweep" : "panorama", done: false, error: null, stage: "queued", message: "Queued", startedAt: new Date().toISOString() }, null, 2));
        const log = openSync(join(dir, "build.log"), "w");
        const child = spawn(process.execPath, [join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"), "server/cli.ts", stage, `@scenes/${name}/input.json`],
          { cwd: ROOT, stdio: ["ignore", log, log], windowsHide: true });
        running = { name, child };
        child.on("exit", (code) => {
          const status = read(join(dir, "status.json"));
          if (code !== 0 && !status?.done) writeFileSync(join(dir, "status.json"), JSON.stringify({ ...status, done: true, stage: "error", error: `the build stopped (exit ${code}); see scenes/${name}/build.log` }, null, 2));
          running = null;
        });
        json(res, 202, { name, existing: false, kind: mode === "stage" ? "sweep" : "panorama" });
      });
    });
  },
};

// scenes/<name>/{scene.json,set.glb,scene.ply} are served at /<name>/... until the server hosts them.
export default defineConfig({ publicDir: "../scenes", server: { port: 5173, strictPort: true }, plugins: [saveRenders, sceneApi, productApi(ROOT), shotsApi(ROOT), lightsApi(ROOT), objectsApi(ROOT)] });
