// web/pipelineApi.ts: dev-server API for the control panel (web/app.html). Same stand-in pattern as the
// other plugins in vite.config.ts (ARCHITECTURE 1): the server owns files and spawns jobs; the browser never
// sees FAL_KEY. Paid jobs run only with an explicit confirm from the panel, one job at a time.
//   GET  /api/state                     rooms, products, projects, shot templates, running job, spend log
//   POST /api/upload?name=<file>        raw body -> uploads/<sha8>-<file>; returns { path }
//   GET  /api/brief?name=<p>            inputs/shots/<p>.json      PUT same: save an edited shot template
//   GET  /api/estimate?project=&resolution=   finish cost estimate from the raw render's shot list
//   POST /api/job { kind, params, confirm }   start server/uiJob.ts; GET /api/job?id= status + log tail
//   GET  /files/<renders|products|uploads>/... read-only file access for previews
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeFileSync, closeSync, readSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { Plugin } from "vite";

const ROOT = resolve(__dirname, "..");
const SAFE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const RATE: Record<string, number> = { "480P": 0.05, "768P": 0.08, "1080P": 0.16 }; // $/s, CLAUDE.md endpoint table
const MIN_BILLED_S = 5, SOUND_RATE = 0.01, ASK_OVER_USD = 3;
const PAID = new Set(["room", "product", "director", "finish"]);
const TYPES: Record<string, string> = { ".mp4": "video/mp4", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".glb": "model/gltf-binary", ".json": "application/json" };

const json = (res: ServerResponse, code: number, body: unknown) => {
  res.statusCode = code;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
};
const read = <T = any>(f: string): T | null => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };
const body = (req: IncomingMessage) => new Promise<Buffer>((ok) => { const c: Buffer[] = []; req.on("data", (d: Buffer) => c.push(d)); req.on("end", () => ok(Buffer.concat(c))); });
const dirs = (d: string) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : []);
const rel = (...p: string[]) => join(...p).replace(/\\/g, "/");
const fileUrl = (p: string) => (existsSync(join(ROOT, p)) ? `/files/${p.replace(/\\/g, "/")}?v=${Math.round(statSync(join(ROOT, p)).mtimeMs)}` : null);

function tail(file: string, bytes = 12_000) {
  if (!existsSync(file)) return "";
  const size = statSync(file).size, fd = openSync(file, "r"), n = Math.min(bytes, size), buf = Buffer.alloc(n);
  readSync(fd, buf, 0, n, size - n);
  closeSync(fd);
  // drop the progress dots fal.ts prints while polling, and ANSI colours
  return buf.toString("utf8").replace(/\x1b\[[0-9;]*m/g, "").replace(/\.{20,}/g, (m) => `[…${m.length} polls]`);
}

/** Cost of the finish stage for a project, from the shot list of its raw grey render. */
function estimateFinish(project: string, resolution: string) {
  const meta = read<{ shotList: { fps: number; shots: { id: string; startS: number; endS: number }[] } }>(join(ROOT, "renders", project, `${project}-grey.json`));
  if (!meta) return null;
  const rate = RATE[resolution] ?? RATE["480P"];
  const shots = meta.shotList.shots.map((s) => {
    const d = s.endS - s.startS, billed = Math.max(MIN_BILLED_S, d);
    return { id: s.id, seconds: +d.toFixed(3), billedS: billed, usd: +(billed * rate).toFixed(3) };
  });
  const total = shots.reduce((a, s) => a + s.seconds, 0);
  const sound = +(total * SOUND_RATE).toFixed(3);
  const usd = +(shots.reduce((a, s) => a + s.usd, 0) + sound).toFixed(3);
  return { resolution, rate, shots, sound, usd, maxSingleCallUsd: Math.max(...shots.map((s) => s.usd)), note: "0 if this exact input was run before (cache). Reference-image tokens are not included." };
}

function state(running: string | null) {
  // A project points at another scene's set ("../<room>/set.glb", written by the compose job); a room owns its set.
  // Rooms may carry a subject of their own (the scene page places one), so `subject` does not decide this.
  const scenes = dirs(join(ROOT, "scenes")).map((name) => ({ name, m: read<any>(join(ROOT, "scenes", name, "scene.json")) })).filter((s) => s.m?.set?.glbUrl);
  const isProject = (m: any) => !!m.project || /^\.\.\//.test(m.set.glbUrl);
  const rooms = scenes.filter((s) => !isProject(s.m)).map(({ name, m }) => ({
    name, plateUrl: m.set.plateUrl ?? null, shell: !!m.set.shellGlbUrl, splat: !!m.set.splatUrl, prompt: m.generated?.prompt ?? null,
  }));
  // products/<id>/product.json is the scene page's format (server/product.ts): { id, name, glb, proxy, realSizeM }.
  // Ready for the panel = it has that file and the front reference view the finish uses.
  const products = dirs(join(ROOT, "products")).map((name) => {
    const info = read<any>(join(ROOT, "products", name, "product.json"));
    const glbs = readdirSync(join(ROOT, "products", name)).filter((f) => f.endsWith(".glb") && f !== "proxy.glb");
    const glb = info?.glb ? rel("products", name, info.glb) : glbs[0] ? rel("products", name, glbs[0]) : null;
    const front = fileUrl(rel("products", name, "refs", "front.png"));
    return { name, ready: !!(info?.realSizeM && glb && front), noun: info?.name ?? null, realSizeM: info?.realSizeM ?? null, glb, front };
  });
  const projects = scenes.filter((s) => isProject(s.m) && s.m.subject).map(({ name, m }) => {
    const finishDir = rel("renders", name, "finish");
    const report = read<any>(join(ROOT, finishDir, `${name}-grey_480P_shots.json`)) ?? read<any>(join(ROOT, finishDir, `${name}-grey_768P_shots.json`)) ?? read<any>(join(ROOT, finishDir, `${name}-grey_1080P_shots.json`));
    const finishes = ["480P", "768P", "1080P"].map((r) => ({ resolution: r, base: rel(finishDir, `${name}-grey_${r}_shots`) }))
      .filter((f) => existsSync(join(ROOT, `${f.base}.mp4`)))
      .map((f) => ({ resolution: f.resolution, mp4: fileUrl(`${f.base}.mp4`), proof: fileUrl(`${f.base}_proof.mp4`), cuts: fileUrl(`${f.base}_cuts.png`), report: read<any>(join(ROOT, `${f.base}.json`)) }));
    return {
      name, room: m.project?.room ?? (m.set.glbUrl.match(/^\.\.\/([^/]+)\//)?.[1] ?? null), product: m.project?.product ?? null,
      plateUrl: m.set.plateUrl, hasShots: existsSync(join(ROOT, "inputs", "shots", `${name}.json`)),
      raw: fileUrl(rel("renders", name, `${name}-grey.mp4`)), rawPhoto: fileUrl(rel("renders", name, `${name}.mp4`)),
      finishes, lastReport: report ? { cutsExact: report.cutsExact, estCostUsd: report.estCostUsd } : null,
    };
  });
  const templates = existsSync(join(ROOT, "inputs", "shots")) ? readdirSync(join(ROOT, "inputs", "shots")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)) : [];
  // Spend, as far as this repo can see it: paid rows in calls.jsonl, and the panel's own finish estimates.
  const calls = existsSync(join(ROOT, "calls.jsonl")) ? readFileSync(join(ROOT, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
  const byEndpoint: Record<string, number> = {};
  for (const c of calls) if (c.status === "ok") byEndpoint[c.endpoint] = (byEndpoint[c.endpoint] ?? 0) + 1;
  const jobs = dirs(join(ROOT, "jobs")).map((id) => read<any>(join(ROOT, "jobs", id, "status.json"))).filter(Boolean)
    .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  const panelFinishUsd = jobs.filter((j) => j.kind === "finish" && j.state === "done").reduce((a, j) => a + (j.result?.shots ?? []).filter((s: any) => !s.cached).reduce((x: number, s: any) => x + (s.estCostUsd ?? 0), 0) + (j.result?.sound && !j.result.sound.cached ? j.result.sound.estCostUsd ?? 0 : 0), 0);
  return {
    rooms, products, projects, templates, running,
    jobs: jobs.slice(0, 12).map((j) => ({ id: j.id, kind: j.kind, state: j.state, startedAt: j.startedAt, updatedAt: j.updatedAt, project: j.params?.project ?? j.params?.name ?? null })),
    spend: { paidCalls: Object.values(byEndpoint).reduce((a, b) => a + b, 0), byEndpoint, panelFinishUsd: +panelFinishUsd.toFixed(3), budgetUsd: 20 },
  };
}

export const pipelineApi: Plugin = {
  name: "pipeline-api",
  configureServer(server) {
    let running: string | null = null;

    server.middlewares.use("/api/state", (_req, res) => json(res, 200, state(running)));

    server.middlewares.use("/api/upload", async (req, res) => {
      if (req.method !== "POST") return json(res, 405, { error: "POST only" });
      const name = new URL(req.url ?? "", "http://x").searchParams.get("name") ?? "";
      const ext = extname(name).toLowerCase();
      if (![".png", ".jpg", ".jpeg", ".webp", ".glb"].includes(ext)) return json(res, 400, { error: "png, jpg, webp or glb only" });
      const buf = await body(req);
      if (buf.length < 100 || buf.length > 200e6) return json(res, 400, { error: "file is empty or larger than 200 MB" });
      const base = name.slice(0, -ext.length).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 40) || "file";
      const file = rel("uploads", `${createHash("sha256").update(buf).digest("hex").slice(0, 8)}-${base}${ext}`);
      mkdirSync(join(ROOT, "uploads"), { recursive: true });
      writeFileSync(join(ROOT, file), buf);
      json(res, 200, { path: file, url: fileUrl(file), bytes: buf.length });
    });

    server.middlewares.use("/api/brief", async (req, res) => {
      const name = new URL(req.url ?? "", "http://x").searchParams.get("name") ?? "";
      if (!SAFE.test(name)) return json(res, 400, { error: "bad name" });
      const file = join(ROOT, "inputs", "shots", `${name}.json`);
      if (req.method === "GET") { const b = read(file); return b ? json(res, 200, b) : json(res, 404, { error: "no such template" }); }
      if (req.method !== "PUT") return json(res, 405, { error: "GET or PUT" });
      let b: any;
      try { b = JSON.parse((await body(req)).toString("utf8")); } catch { return json(res, 400, { error: "body must be JSON" }); }
      if (typeof b?.text !== "string" || typeof b?.mood !== "string" || !Array.isArray(b?.shots) || !b.shots.length) return json(res, 400, { error: "need text, mood and at least one shot" });
      const total = b.shots.reduce((a: number, s: any) => a + Number(s.durationS || 0), 0);
      if (total > 15.0001) return json(res, 400, { error: `shots add up to ${total.toFixed(2)} s; the finish model takes at most 15 s` });
      writeFileSync(file, JSON.stringify(b, null, 2));
      json(res, 200, { saved: rel("inputs", "shots", `${name}.json`), totalS: total });
    });

    server.middlewares.use("/api/estimate", (req, res) => {
      const q = new URL(req.url ?? "", "http://x").searchParams;
      const project = q.get("project") ?? "";
      if (!SAFE.test(project)) return json(res, 400, { error: "bad project" });
      const e = estimateFinish(project, q.get("resolution") ?? "480P");
      e ? json(res, 200, e) : json(res, 404, { error: "no raw grey render yet: run step 5 first" });
    });

    server.middlewares.use("/api/job", async (req, res) => {
      if (req.method === "GET") {
        const id = new URL(req.url ?? "", "http://x").searchParams.get("id") ?? running ?? "";
        if (!/^[\w-]+$/.test(id)) return json(res, 404, { error: "no job" });
        const st = read(join(ROOT, "jobs", id, "status.json"));
        return st ? json(res, 200, { ...st, running: running === id, log: tail(join(ROOT, "jobs", id, "log.txt")) }) : json(res, 404, { error: "no such job" });
      }
      if (req.method !== "POST") return json(res, 405, { error: "GET or POST" });
      let b: { kind?: string; params?: Record<string, unknown>; confirm?: boolean; confirmOver3?: boolean };
      try { b = JSON.parse((await body(req)).toString("utf8")); } catch { return json(res, 400, { error: "body must be JSON" }); }
      const kind = String(b.kind ?? "");
      if (!["room", "product", "compose", "director", "export", "finish"].includes(kind)) return json(res, 400, { error: `unknown job kind "${kind}"` });
      if (running) return json(res, 409, { error: `job ${running} is still running; one job at a time`, id: running });
      if (PAID.has(kind) && b.confirm !== true) return json(res, 402, { error: "this job calls paid fal endpoints: confirm it in the panel first" });
      const params: Record<string, unknown> = { ...(b.params ?? {}) };
      if (kind === "finish") {
        const e = estimateFinish(String(params.project ?? ""), String(params.resolution ?? "480P"));
        if (!e) return json(res, 400, { error: "no raw grey render yet: run step 5 first" });
        if (e.usd > ASK_OVER_USD && b.confirmOver3 !== true) return json(res, 402, { error: `estimated $${e.usd} (> $${ASK_OVER_USD}): needs the explicit over-$3 confirmation`, estimate: e });
      }
      if (kind === "export") params.port = (req.socket.localPort ?? 5173);
      // uploaded files must stay inside the repo
      for (const k of ["image", "glb", "photo"]) {
        const v = params[k];
        if (typeof v === "string" && !/^https?:\/\//.test(v)) {
          const p = normalize(resolve(ROOT, v));
          if (!p.startsWith(ROOT + sep) || !existsSync(p)) return json(res, 400, { error: `${k}: no such file ${v}` });
          params[k] = rel(p.slice(ROOT.length + 1));
        }
      }
      const id = `${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${kind}`;
      const dir = join(ROOT, "jobs", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "job.json"), JSON.stringify({ id, kind, params }, null, 2));
      writeFileSync(join(dir, "status.json"), JSON.stringify({ id, kind, params, state: "queued", steps: [], startedAt: new Date().toISOString() }, null, 2));
      const log = openSync(join(dir, "log.txt"), "w");
      const child = spawn(process.execPath, [join(ROOT, "node_modules", "tsx", "dist", "cli.mjs"), "server/uiJob.ts", rel("jobs", id, "job.json")],
        { cwd: ROOT, stdio: ["ignore", log, log], windowsHide: true });
      running = id;
      child.on("exit", (code) => {
        const st = read<any>(join(dir, "status.json"));
        if (st && st.state !== "done" && st.state !== "error") writeFileSync(join(dir, "status.json"), JSON.stringify({ ...st, state: "error", error: `the job process stopped (exit ${code}); see jobs/${id}/log.txt` }, null, 2));
        closeSync(log);
        running = null;
      });
      json(res, 202, { id });
    });

    // read-only previews of generated files; nothing outside these folders, nothing secret
    server.middlewares.use("/files", (req, res) => {
      const path = decodeURIComponent(new URL(req.url ?? "", "http://x").pathname).replace(/^\/+/, "");
      const top = path.split("/")[0];
      const p = normalize(resolve(ROOT, path));
      if (!["renders", "products", "uploads"].includes(top) || !p.startsWith(resolve(ROOT, top) + sep) || !existsSync(p) || !statSync(p).isFile()) {
        res.statusCode = 404; return res.end();
      }
      const size = statSync(p).size;
      res.setHeader("content-type", TYPES[extname(p).toLowerCase()] ?? "application/octet-stream");
      res.setHeader("accept-ranges", "bytes");
      res.setHeader("cache-control", "no-cache");
      const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? "");
      if (range) { // <video> seeks with range requests
        const start = range[1] ? Number(range[1]) : 0, end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        res.statusCode = 206;
        res.setHeader("content-range", `bytes ${start}-${end}/${size}`);
        res.setHeader("content-length", String(end - start + 1));
        return createReadStream(p, { start, end }).pipe(res);
      }
      res.setHeader("content-length", String(size));
      createReadStream(p).pipe(res);
    });
  },
};
