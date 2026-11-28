// server/postprocess/objectsErase.ts: the scene's image with every object erased, for filling the holes the
// objects leave in the background splat. One fal-ai/bria/eraser call per scene ($0.04).
// The mask comes from local-gpu/fill_background.py prepare; the result is used by fill_background.py apply.
//
// Usage: npm run stage -- objectsErase '{"scene":"gen-living"}'      (PAID)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, upload } from "../fal.js";

export async function objectsErase(i: { scene: string }) {
  const dir = join("scenes", i.scene, "objects", "fill");
  const prep = JSON.parse(readFileSync(join(dir, "input.json"), "utf8")) as { image: string; image_url?: string | null; mask: string };
  const r = await run<{ image: { url: string } }>("objects_clean", "fal-ai/bria/eraser", {
    image_url: prep.image_url ?? (await upload(prep.image, "image/png")),
    mask_url: await upload(prep.mask, "image/png"),
    mask_type: "automatic", // the mask comes from a segmentation model, not a brush
  });
  const res = await fetch(r.data.image.url);
  if (!res.ok) throw new Error(`download failed ${res.status}: ${r.data.image.url}`);
  writeFileSync(join(dir, "clean.png"), Buffer.from(await res.arrayBuffer()));
  return { scene: i.scene, requestId: r.requestId, seconds: +r.seconds.toFixed(1), cached: r.cached, url: r.data.image.url, file: join(dir, "clean.png") };
}
