// Routes for splitting a scene into movable furniture (server/objectsBuild.ts). Dev-only, like the other plugins.
//   GET  /api/objects/status?scene=<name>   what the scene has (objects.json, the split splats), whether this
//                                           machine can build them, and the running or last build
//   POST /api/objects/build?scene=<name>    start the build (a background process; its progress is in status)
//   POST /api/objects/save?scene=<name>     { transforms: { <id>: { position, rotationY, scale } } } -> objects.json
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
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

/** Names the saved arrangement of a room's furniture (part of a preview render's name, web/shotsApi.ts).
 *  undefined while nothing has been moved: such a room keeps the names it had. */
export function roomKey(ROOT: string, scene: string): string | undefined {
  const doc = readJson(join(ROOT, "scenes", scene, "objects.json")) as { objects?: { id: string; fixed?: boolean; transform?: { position?: number[]; rotationY?: number; scale?: number } }[] } | null;
  const moved = (doc?.objects ?? []).filter((o) => !o.fixed && o.transform && ((o.transform.position ?? []).some((v) => Math.abs(v) > 1e-4) || Math.abs(o.transform.rotationY ?? 0) > 1e-4 || Math.abs((o.transform.scale ?? 1) - 1) > 1e-4));
  return moved.length ? createHash("sha256").update(JSON.stringify(moved.map((o) => [o.id, o.transform]))).digest("hex").slice(0, 12) : undefined;
}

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
      // Where the user moved the furniture to (web/objects.ts). Only the transforms of objects the file already
      // has are written: everything else in objects.json belongs to the build.
      server.middlewares.use("/api/objects/save", (req, res) => {
        const scene = new URL(req.url ?? "", "http://x").searchParams.get("scene");
        const file = safe(scene) ? join(ROOT, "scenes", scene, "objects.json") : "";
        if (req.method !== "POST" || !file || !existsSync(file)) return json(res, 400, { error: "POST /api/objects/save?scene=<scene with objects.json>" });
        if (running.get(scene!)) return json(res, 409, { error: "the furniture of this room is being rebuilt" });
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (c: Buffer) => { size += c.length; if (size > 200_000) req.destroy(); else chunks.push(c); });
        req.on("end", () => {
          try {
            const sent = (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { transforms?: Record<string, { position?: unknown; rotationY?: unknown; scale?: unknown }> }).transforms ?? {};
            const doc = JSON.parse(readFileSync(file, "utf8")) as { objects: { id: string; fixed?: boolean; transform: { position: number[]; rotationY: number; scale: number } }[] };
            const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
            let saved = 0;
            for (const o of doc.objects) {
              const t = sent[o.id];
              if (!t || o.fixed) continue;
              if (!Array.isArray(t.position) || t.position.length !== 3 || !t.position.every(num) || !num(t.rotationY)) throw new Error(`${o.id}: position [x, y, z] and rotationY are needed`);
              o.transform = { position: t.position as number[], rotationY: t.rotationY, scale: num(t.scale) && t.scale > 0 ? t.scale : 1 };
              saved++;
            }
            writeFileSync(file, JSON.stringify(doc, null, 2));
            json(res, 200, { ok: true, saved, key: roomKey(ROOT, scene!) ?? null });
          } catch (e) { json(res, 400, { error: String((e as Error).message ?? e) }); }
        });
      });
    },
  };
}
