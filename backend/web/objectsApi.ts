// Routes for splitting a scene into movable furniture (server/objectsBuild.ts). Dev-only, like the other plugins.
//   GET  /api/objects/status?scene=<name>   what the scene has (objects.json, the split splats), whether this
//                                           machine can build them, and the running or last build
//   POST /api/objects/build?scene=<name>    start the build (a background process; its progress is in status)
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import type { Plugin } from "vite";
import { pythonGpu } from "../server/objectsBuild";

const json = (res: ServerResponse, code: number, body: unknown) => {
  res.statusCode = code;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
};
const readJson = (f: string) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const safe = (s: unknown): s is string => typeof s === "string" && /^[\w-]+$/.test(s);

export function objectsApi(ROOT: string): Plugin {
  const running = new Map<string, boolean>();
  return {
    name: "objects-api",
    configureServer(server) {
      server.middlewares.use("/api/objects/status", (req, res) => {
        const scene = new URL(req.url ?? "", "http://x").searchParams.get("scene");
        if (!safe(scene) || !existsSync(join(ROOT, "scenes", scene, "scene.json"))) return json(res, 400, { error: "GET /api/objects/status?scene=<existing scene>" });
        const dir = join(ROOT, "scenes", scene), doc = readJson(join(dir, "objects.json"));
        const files = !!doc && existsSync(join(dir, doc.background?.splatUrl ?? "objects/background.ply"))
          && (doc.objects ?? []).every((o: { splatUrl?: string }) => !o.splatUrl || existsSync(join(dir, o.splatUrl)));
        const last = readJson(join(dir, "objects", "status.json"));
        json(res, 200, {
          split: !!doc, files, objects: doc?.objects?.length ?? 0,
          // Stored paid results make a rebuild free; a scene never split pays for its calls.
          stored: existsSync(join(dir, "objects", "labels", "result.json")),
          canBuild: existsSync(pythonGpu()), python: pythonGpu(),
          running: !!running.get(scene),
          build: last && { ...last, state: running.get(scene) ? "running" : last.state === "running" ? "failed" : last.state, ...(last.state === "running" && !running.get(scene) ? { error: "the build stopped (the server restarted?)" } : {}) },
        });
      });
      server.middlewares.use("/api/objects/build", (req, res) => {
        const scene = new URL(req.url ?? "", "http://x").searchParams.get("scene");
        if (req.method !== "POST" || !safe(scene) || !existsSync(join(ROOT, "scenes", scene, "scene.json"))) return json(res, 400, { error: "POST /api/objects/build?scene=<existing scene>" });
        if (running.get(scene)) return json(res, 409, { error: "already building" });
        if (!existsSync(pythonGpu())) return json(res, 400, { error: `this machine has no furniture-splitting environment (local-gpu/README.md): ${pythonGpu()}` });
        const log = join(ROOT, "scenes", scene, "objects", "run.log");
        mkdirSync(join(ROOT, "scenes", scene, "objects"), { recursive: true });
        running.set(scene, true);
        const child = spawn(process.execPath, [join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"), "server/cli.ts", "objectsBuild", JSON.stringify({ scene })],
          { cwd: ROOT, stdio: ["ignore", openSync(log, "w"), openSync(log, "a")], windowsHide: true });
        child.on("exit", () => running.set(scene, false));
        child.on("error", () => running.set(scene, false));
        json(res, 202, { started: true });
      });
    },
  };
}
