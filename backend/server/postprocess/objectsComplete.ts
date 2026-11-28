// server/postprocess/objectsComplete.ts: complete the objects that were cut out of a scene splat.
// fal-ai/sam-3/3d-objects, one call per image that shows objects (the still of a sweep scene, or each flat
// view of a panorama scene): the image, one mask per object, and a metric point map. It returns a complete
// splat per object plus its rotation, translation and scale in that image's camera frame.
// Inputs come from local-gpu/prepare_sam3d.py; placing the results into the scene is local-gpu/place_sam3d.py.
//
// Usage: npm run stage -- objectsComplete '{"scene":"gen-living"}'      (PAID, $0.02 per unit, per call)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FalFile, SubjectOutput } from "../endpoints.js";
import { upload } from "../fal.js";
import { subject } from "../pipeline.js";

export interface ObjectsCompleteInput {
  scene: string;
  pointmap?: boolean;   // send the metric point map (default true)
  seed?: number;        // default 1
  only?: string[];      // call keys to run (default: all)
  fresh?: boolean;      // call again even when a stored response.json covers the same objects (a rebuild reuses it)
}

// `fal`: what is actually sent, when it differs from the full image (a retry call sends a crop zoomed onto one object).
interface Call {
  key: string; image?: string | null; image_url?: string | null; masks: { id: string; file: string }[]; pointmap: string;
  fal?: { image: string; masks: string[]; pointmap: string };
}

async function download(url: string, file: string) {
  if (existsSync(file)) return;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed ${res.status}: ${url}`);
  writeFileSync(file, Buffer.from(await res.arrayBuffer()));
}

export async function objectsComplete(i: ObjectsCompleteInput) {
  const dir = join("scenes", i.scene, "objects", "sam3d");
  const prep = JSON.parse(readFileSync(join(dir, "input.json"), "utf8")) as { calls: Call[] };
  const usePointmap = i.pointmap ?? true;
  const variant = usePointmap ? "pointmap" : "nopointmap";
  const calls = prep.calls.filter((c) => !i.only || i.only.includes(c.key));

  // The calls are independent: run them together.
  const results = await Promise.all(calls.map(async (c) => {
    const out = join(dir, variant, c.key);
    mkdirSync(out, { recursive: true });
    const saver = (files: string[]) => async (f: FalFile | null | undefined, name: string) => { if (f?.url) { await download(f.url, join(out, name)); files.push(name); } };
    // A stored answer for the same objects (a rebuild of the same segmentation): fetch its files again, no call.
    const stored = join(out, "response.json");
    if (!i.fresh && existsSync(stored)) {
      const old = JSON.parse(readFileSync(stored, "utf8")) as { requestId: string; objects: string[]; data: SubjectOutput };
      if (JSON.stringify(old.objects) === JSON.stringify(c.masks.map((m) => m.id))) {
        try {
          const files: string[] = [], keep = saver(files);
          await keep(old.data.gaussian_splat, "combined.ply");
          for (const [k, f] of (old.data.individual_splats ?? []).entries()) await keep(f, `${c.masks[k]?.id ?? `object-${k}`}.ply`);
          return { key: c.key, objects: old.objects, requestId: old.requestId, seconds: 0, cached: true, files: files.length };
        } catch (e) { console.warn(`${c.key}: the stored result could not be fetched again (${(e as Error).message}); calling again`); }
      }
    }
    const r = await subject({
      image_url: c.fal ? await upload(c.fal.image, "image/png") : c.image_url ?? (await upload(c.image!, "image/png")),
      mask_urls: await Promise.all((c.fal?.masks ?? c.masks.map((m) => m.file)).map((m) => upload(m, "image/png"))),
      pointmap_url: usePointmap ? await upload(c.fal?.pointmap ?? c.pointmap, "application/octet-stream") : undefined,
      seed: i.seed ?? 1,
    });
    writeFileSync(join(out, "response.json"), JSON.stringify({ requestId: r.requestId, seconds: r.seconds, objects: c.masks.map((m) => m.id), data: r.data }, null, 2));
    const files: string[] = [];
    const save = async (f: FalFile | null | undefined, name: string) => { if (f?.url) { await download(f.url, join(out, name)); files.push(name); } };
    await save(r.data.gaussian_splat, "combined.ply");
    for (const [k, f] of (r.data.individual_splats ?? []).entries()) await save(f, `${c.masks[k]?.id ?? `object-${k}`}.ply`);
    return { key: c.key, objects: c.masks.map((m) => m.id), requestId: r.requestId, seconds: +r.seconds.toFixed(1), cached: r.cached, files: files.length };
  }));
  return { scene: i.scene, variant, calls: results };
}
