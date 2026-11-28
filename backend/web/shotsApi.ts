// Shot plan and video routes for the scene page (web/shots.ts, web/video.ts). Dev-only, like the other plugins
// in vite.config.ts. The fal key never reaches the page: every model call runs on this side.
//   POST /api/plan                 { text, scene, current?, fixed? } -> { brief, model, seconds, cached, fallback }
//                                  One chat call (server/plan.ts). Costs about a cent unless asked before.
//   POST /api/shots?scene=<name>   what the page wants kept -> scenes/<name>/shots.json
//   GET  /renders/<path>           renders and finished videos (with byte ranges, so the player can seek)
//   POST /api/plan-render          { scene, shotList, brief } -> where the preview video goes, and whether it exists.
//                                  The page renders it itself, in a hidden studio frame (web/studio.ts); FREE.
//   POST /api/finish/prepare       { scene, name } -> the references, prompt, takes and cost the final video would use
//   POST /api/finish               { scene, name, resolution, prompt, sound, soundPrompt } -> starts `finishShots`
//                                  as a child process. PAID: one model call per take, plus sound.
//   GET  /api/finish/status?scene=&name=&res=
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, normalize } from "node:path";
import type { Plugin } from "vite";
import { planBrief, type PlanRequest } from "../server/plan";
import { sceneLights } from "./lightsApi";
import type { ShotList, Vec3 } from "../shared/scene";

const json = (res: ServerResponse, code: number, body: unknown) => {
  res.statusCode = code;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
};
const readBody = (req: IncomingMessage, max = 2_000_000) => new Promise<string>((ok, fail) => {
  const chunks: Buffer[] = [];
  let n = 0;
  req.on("data", (c: Buffer) => { n += c.length; if (n > max) { fail(new Error("too large")); req.destroy(); } else chunks.push(c); });
  req.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
  req.on("error", fail);
});
const readJson = (f: string) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const safe = (s: unknown) => typeof s === "string" && /^[\w.-]+$/.test(s) && !s.includes("..");
const TYPES: Record<string, string> = { mp4: "video/mp4", json: "application/json", png: "image/png", jpg: "image/jpeg", log: "text/plain; charset=utf-8" };
const url = (p: string) => "/" + p.replace(/\\/g, "/").replace(/^\/+/, "");

// ---- prices shown before the user pays (estimates; the fal dashboard has the real numbers) ----
// The fal Agent (inputs/agent/14-moves-render-finish.md): every take is billed for at least 5 s, and the two
// reference images add about $0.56 per call; calibrate from the first real charge.
const RATE = { "480P": 0.05, "768P": 0.08 } as const;
const REF_COST = 0.56, MIN_BILLED_S = 5, SOUND_RATE = 0.01;
type Res = keyof typeof RATE;

/** Takes: a shot, or a run of shots joined by camera moves. Cuts separate them; each is one finish call. */
function takesOf(list: ShotList) {
  const takes: { ids: string[]; frames: [number, number] }[] = [];
  for (const s of list.shots) {
    const f: [number, number] = [Math.round(s.startS * list.fps), Math.round(s.endS * list.fps)];
    const last = takes[takes.length - 1];
    if (s.transitionIn === "move" && last) { last.frames[1] = f[1]; if (!s.id.endsWith("-in")) last.ids.push(s.id); }
    else takes.push({ ids: [s.id], frames: f });
  }
  return takes.map((t) => ({ ...t, seconds: (t.frames[1] - t.frames[0]) / list.fps }));
}
function costs(list: ShotList, sound: boolean) {
  const takes = takesOf(list), total = list.totalS;
  const of = (res: Res) => +(takes.reduce((a, t) => a + Math.max(MIN_BILLED_S, t.seconds) * RATE[res] + REF_COST, 0) + (sound ? total * SOUND_RATE : 0)).toFixed(2);
  return { "480P": of("480P"), "768P": of("768P") };
}

export function shotsApi(ROOT: string): Plugin {
  return {
    name: "shots-api",
    configureServer(server) {
      // ---------------------------------------------------------------- the planner
      server.middlewares.use("/api/plan", async (req, res) => {
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        try {
          const body = JSON.parse(await readBody(req)) as PlanRequest;
          const text = String(body.text ?? "").trim();
          if (text.length < 3 || text.length > 2000) return json(res, 400, { error: "describe the ad in 3 to 2000 characters" });
          if (!body.scene?.kind) return json(res, 400, { error: "the scene summary is missing" });
          json(res, 200, await planBrief({ text, scene: body.scene, current: body.current ?? null, fixed: body.fixed ?? [] }));
        } catch (e) { json(res, 500, { error: String((e as Error).message ?? e) }); }
      });

      server.middlewares.use("/api/shots", async (req, res) => {
        const scene = new URL(req.url ?? "", "http://x").searchParams.get("scene") ?? "";
        if (req.method !== "POST" || !safe(scene) || !existsSync(join(ROOT, "scenes", scene, "scene.json"))) return json(res, 400, { error: "POST /api/shots?scene=<existing scene>" });
        try {
          writeFileSync(join(ROOT, "scenes", scene, "shots.json"), JSON.stringify(JSON.parse(await readBody(req)), null, 2));
          json(res, 200, { ok: true });
        } catch (e) { json(res, 400, { error: String(e) }); }
      });

      // ---------------------------------------------------------------- videos on disk
      server.middlewares.use("/renders", (req, res, next) => {
        const rel = normalize(decodeURIComponent((req.url ?? "").split("?")[0])).replace(/^[\\/]+/, "");
        const file = join(ROOT, "renders", rel);
        if (req.method !== "GET" || rel.includes("..") || !existsSync(file) || !statSync(file).isFile()) return next();
        const size = statSync(file).size, type = TYPES[file.split(".").pop()!.toLowerCase()] ?? "application/octet-stream";
        res.setHeader("content-type", type);
        res.setHeader("accept-ranges", "bytes");
        res.setHeader("cache-control", "no-cache");
        const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? "");
        if (range) {
          const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
          const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
          if (start >= size || start > end) { res.statusCode = 416; res.setHeader("content-range", `bytes */${size}`); return res.end(); }
          res.statusCode = 206;
          res.setHeader("content-range", `bytes ${start}-${end}/${size}`);
          res.setHeader("content-length", String(end - start + 1));
          return createReadStream(file, { start, end }).pipe(res);
        }
        res.setHeader("content-length", String(size));
        createReadStream(file).pipe(res);
      });

      // ---------------------------------------------------------------- preview render (free)
      server.middlewares.use("/api/plan-render", async (req, res) => {
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        try {
          const body = JSON.parse(await readBody(req)) as { scene: string; shotList: ShotList; brief?: { title?: string; mood?: string; text?: string }; dry?: boolean };
          const sceneFile = join(ROOT, "scenes", body.scene ?? "", "scene.json");
          if (!safe(body.scene) || !existsSync(sceneFile)) return json(res, 400, { error: "unknown scene" });
          if (!body.shotList?.shots?.length) return json(res, 400, { error: "there are no shots to render" });
          // The same cameras + the same product placement = the same video: rendered once, then reused.
          const scene = readJson(sceneFile);
          // The user's lights are part of the picture too (web/lighting.ts); a scene without any keeps its old name.
          const name = `plan-${sha(JSON.stringify({ shotList: body.shotList, subject: scene?.subject ?? null, set: scene?.set?.glbUrl, v: 1, lights: sceneLights(ROOT, body.scene).key ?? undefined })).slice(0, 10)}-grey`;
          const dir = join(ROOT, "renders", body.scene);
          // dry: only say where it would go (the page asks after every edit); otherwise write what the studio renders.
          if (!body.dry) {
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, `${name}.input.json`), JSON.stringify({ shotList: body.shotList, brief: body.brief ?? {} }, null, 2));
          }
          const done = existsSync(join(dir, `${name}.mp4`)) && existsSync(join(dir, `${name}.json`));
          json(res, 200, {
            name, exists: done, input: url(`renders/${body.scene}/${name}.input.json`),
            mp4: url(`renders/${body.scene}/${name}.mp4`), json: url(`renders/${body.scene}/${name}.json`),
            seconds: body.shotList.totalS, frames: Math.round(body.shotList.totalS * body.shotList.fps),
          });
        } catch (e) { json(res, 400, { error: String((e as Error).message ?? e) }); }
      });

      // ---------------------------------------------------------------- final video (paid)
      /** What the final video would be made from: references, prompt, takes, cost. Nothing is sent anywhere. */
      function prepare(sceneName: string, name: string) {
        if (!safe(sceneName) || !safe(name)) throw new Error("bad scene or render name");
        const meta = readJson(join(ROOT, "renders", sceneName, `${name}.json`)) as { shotList: ShotList; brief?: { title?: string; mood?: string; text?: string } } | null;
        if (!meta?.shotList) throw new Error("render the preview video first");
        const scene = readJson(join(ROOT, "scenes", sceneName, "scene.json"));
        const subject = scene?.subject, pid = subject?.productId as string | undefined;
        if (!subject || !pid) throw new Error("put a product in the room first (step 2)");
        const product = readJson(join(ROOT, "products", pid, "product.json")) ?? {};
        const refsDir = join(ROOT, "products", pid, "refs");
        const views = existsSync(refsDir) ? readdirSync(refsDir).filter((f) => f.endsWith(".png")) : [];
        if (!views.length) throw new Error(`the product "${pid}" has no reference pictures yet (products/${pid}/refs)`);

        // Camera directions of the shots, around the product and in the room.
        const yawOf = (from: Vec3, to: Vec3) => Math.atan2(to[0] - from[0], to[2] - from[2]);
        const pos = subject.transform?.position ?? [0, 0, 0];
        const shotKeys = meta.shotList.shots.filter((s) => !s.id.endsWith("-in")).flatMap((s) => [s.keys[0], s.keys[s.keys.length - 1]]);
        const around = shotKeys.map((k) => yawOf([pos[0], 0, pos[2]], k.position) - (subject.transform?.rotationY ?? 0)); // where the camera stands, seen from the product
        const looking = shotKeys.map((k) => yawOf(k.position, k.target));                                                   // where the camera looks, in the room
        const gap = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
        const farthest = <T extends { yaw: number }>(cands: T[], from: number[]) => cands.reduce((best, c) => (Math.min(...from.map((y) => gap(c.yaw, y))) > Math.min(...from.map((y) => gap(best.yaw, y))) ? c : best), cands[0]);

        // Product reference: a clean render on white from the angle least like any shot (fal Agent), among the
        // views that show the product's front, where a label usually is.
        const PRODUCT_VIEWS = [{ file: "front34R.png", yaw: (35 * Math.PI) / 180 }, { file: "front34L.png", yaw: (-35 * Math.PI) / 180 }, { file: "front.png", yaw: 0 }].filter((v) => views.includes(v.file));
        const productRef = PRODUCT_VIEWS.length ? farthest(PRODUCT_VIEWS, around).file : views[0];

        // Room reference: a view of the room no shot looks along, so it cannot become a shot's start frame.
        // With lights placed, the same view relit (rendered by the page, web/lighting.ts), if it shows the current lighting.
        const lit = sceneLights(ROOT, sceneName);
        const kind = scene?.generated?.kind === "panorama" ? "panorama" : "stage";
        let room: { path: string; shown: string; label: string };
        if (kind === "panorama") {
          // The panorama's four side views: front looks along -Z, right +X, back +Z, left -X (server/scenePano.ts).
          const faces = [{ f: "front", yaw: Math.PI }, { f: "right", yaw: Math.PI / 2 }, { f: "back", yaw: 0 }, { f: "left", yaw: -Math.PI / 2 }]
            .filter((x) => existsSync(join(ROOT, "scenes", sceneName, "pano", `${x.f}.png`)));
          if (!faces.length) throw new Error("this 360 room has no side views (scenes/<name>/pano)");
          const face = farthest(faces, looking).f;
          const relit = lit.picture(face), where = `looking ${face === "front" ? "ahead" : face === "back" ? "behind" : `to the ${face}`} from the capture point`;
          room = relit ? { path: relit, shown: `/${sceneName}/lights/${face}.png`, label: `the room under your lights, ${where}` } : { path: `scenes/${sceneName}/pano/${face}.png`, shown: `/${sceneName}/pano/${face}.png`, label: `the room, ${where}` };
        } else {
          const still = scene?.generated?.stillUrl as string | undefined;
          const local = `scenes/${sceneName}/capture/still.png`;
          const relit = lit.picture("still");
          room = relit ? { path: relit, shown: `/${sceneName}/lights/still.png`, label: "the room picture, under your lights" }
            : still && /^https?:/.test(still) ? { path: still, shown: still, label: "the room picture the scene was built from" }
            : { path: local, shown: `/${sceneName}/capture/still.png`, label: "the room picture the scene was built from" };
        }

        // Prompt (fal Agent's template): what the grey shapes are, nothing about the camera.
        const roomWords = String(scene?.generated?.prompt ?? "the room in the reference image")
          .split(/(?<=[.!?])\s+/).filter((s) => !/\b(camera|lens|mm|wide[- ]angle|photo(graph)?|shot|render(ed)?|panorama|360|view)\b/i.test(s)).join(" ").slice(0, 900);
        const cm = Math.round((subject.realSizeM ?? product.realSizeM ?? 0.3) * 100);
        // Light: the room's own, or the user's lights in words (shared/lights.ts) next to the relit room picture.
        const light = lit.active ? `Match the room's materials from the reference. ${lit.words([pos[0], 0, pos[2]])}` : "Match the room's light and materials from the reference.";
        const productName = product.name ?? pid;
        const prompt = `The video is a grey-box layout of the room shown in the second reference image: ${roomWords} The darker grey shapes are that room's walls, floor and furniture. The light grey object on the floor is the product shown in the first reference image: ${productName}, about ${cm} cm long. Keep exactly its shape, proportions, colours and label, standing on the floor with a soft contact shadow. ${light} Add no new objects or people. Camera, timing and cuts come from the video.`;
        const mood = meta.brief?.mood?.trim();
        const soundPrompt = `${mood ? `${mood.replace(/\.$/, "")}. ` : ""}Quiet room tone, a soft whoosh on camera moves and cuts, subtle product handling sounds. No music, no voices.`;
        const takes = takesOf(meta.shotList);
        return {
          refs: [
            { label: `${productName}, on white`, path: `products/${pid}/refs/${productRef}`, shown: `/products/${pid}/refs/${productRef}` },
            { label: room.label, path: room.path, shown: room.shown },
          ],
          prompt, soundPrompt, takes, seconds: meta.shotList.totalS,
          cost: { withSound: costs(meta.shotList, true), withoutSound: costs(meta.shotList, false) },
        };
      }
      server.middlewares.use("/api/finish/prepare", async (req, res) => {
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        try {
          const b = JSON.parse(await readBody(req));
          const p = prepare(b.scene, b.name);
          json(res, 200, { ...p, refs: p.refs.map(({ label, shown }) => ({ label, url: shown })) });
        } catch (e) { json(res, 400, { error: String((e as Error).message ?? e) }); }
      });

      const jobs = new Map<string, { child: ChildProcess | null; started: number; error: string | null; done: boolean; log: string }>();
      const jobKey = (scene: string, name: string, res: string) => `${scene}/${name}/${res}`;
      const reportPath = (scene: string, name: string, res: string) => join(ROOT, "renders", scene, "finish", `${name}_${res}_shots.json`);
      function finished(scene: string, name: string, res: string) {
        const r = readJson(reportPath(scene, name, res));
        if (!r) return null;
        return {
          video: url(r.final), proof: url(r.proof), cutSheet: r.cutSheet ? url(r.cutSheet) : null,
          seconds: r.seconds, size: r.size, cutsExact: r.cutsExact, estCostUsd: r.estCostUsd, notes: r.notes ?? [],
          takes: (r.shots ?? []).map((s: { id: string; requestId: string; seconds: number; cached: boolean; padded: boolean }) => ({ id: s.id, requestId: s.requestId, seconds: s.seconds, cached: s.cached, padded: s.padded })),
          sound: r.sound ? { requestId: r.sound.requestId, cached: r.sound.cached } : null,
        };
      }
      server.middlewares.use("/api/finish/status", (req, res) => {
        const q = new URL(req.url ?? "", "http://x").searchParams;
        const [scene, name, reso] = [q.get("scene") ?? "", q.get("name") ?? "", q.get("res") ?? ""];
        if (!safe(scene) || !safe(name) || !(reso in RATE)) return json(res, 400, { error: "scene, name and res are needed" });
        const job = jobs.get(jobKey(scene, name, reso));
        if (job && !job.done) return json(res, 200, { state: "running", elapsedS: Math.round((Date.now() - job.started) / 1000) });
        if (job?.error) return json(res, 200, { state: "error", error: job.error, log: job.log });
        const r = finished(scene, name, reso);
        json(res, 200, r ? { state: "done", ...r } : { state: "idle" });
      });
      server.middlewares.use("/api/finish", async (req, res) => {
        if (req.method !== "POST") return json(res, 405, { error: "POST only" });
        try {
          const b = JSON.parse(await readBody(req)) as { scene: string; name: string; resolution: Res; prompt?: string; sound?: boolean; soundPrompt?: string; demo?: boolean };
          if (!(b.resolution in RATE)) return json(res, 400, { error: "quality must be 480P or 768P" });
          if ([...jobs.values()].some((j) => !j.done)) return json(res, 409, { error: "a final video is already being made; one at a time" });
          const p = prepare(b.scene, b.name);
          const prompt = (b.prompt ?? p.prompt).trim().slice(0, 2000);
          if (prompt.length < 20) return json(res, 400, { error: "the description is too short" });
          const dir = join(ROOT, "renders", b.scene, "finish");
          mkdirSync(dir, { recursive: true });
          const base = `${b.name}_${b.resolution}`;
          const input = join(dir, `${base}.input.json`);
          writeFileSync(input, JSON.stringify({
            render: `renders/${b.scene}/${b.name}.json`, reference_image_urls: p.refs.map((r) => r.path), prompt, resolution: b.resolution,
            sound: b.sound === false ? false : { text_prompt: (b.soundPrompt ?? p.soundPrompt).slice(0, 2000) },
          }, null, 2));
          const logFile = join(dir, `${base}.log`);
          const child = spawn(process.execPath, [join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"), "server/cli.ts", "finishShots", `@renders/${b.scene}/finish/${base}.input.json`],
            { cwd: ROOT, stdio: ["ignore", openSync(logFile, "w"), openSync(logFile, "a")], windowsHide: true, env: { ...process.env, ...(b.demo ? { DEMO: "1" } : {}) } });
          const job: { child: ChildProcess | null; started: number; error: string | null; done: boolean; log: string } = { child, started: Date.now(), error: null, done: false, log: "" };
          jobs.set(jobKey(b.scene, b.name, b.resolution), job);
          child.on("exit", (code) => {
            job.done = true;
            job.child = null;
            if (code !== 0) {
              job.log = readFileSync(logFile, "utf8").split("\n").filter(Boolean).slice(-12).join("\n");
              job.error = /DEMO=1/.test(job.log) ? "Not in the cache (replay-only mode): this would need a paid call." : `The final video stopped (exit ${code}). See renders/${b.scene}/finish/${base}.log`;
            }
          });
          json(res, 202, { started: true, takes: p.takes.length });
        } catch (e) { json(res, 400, { error: String((e as Error).message ?? e) }); }
      });
    },
  };
}
