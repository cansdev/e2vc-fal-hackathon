// server/postprocess/objectsErase.ts: the scene's image with every movable object erased, for filling the
// holes the objects leave in the background splat. fal-ai/bria/eraser, $0.04 per image:
// one image for a sweep scene, one per flat view that holds a hole for a 360 scene.
// The masks come from local-gpu/fill_background.py prepare; the results are used by fill_background.py apply.
//
// Usage: npm run stage -- objectsErase '{"scene":"gen-living"}'      (PAID)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, upload } from "../fal.js";

interface Prep { image: string; image_url?: string | null; mask: string; views?: { key: string; image: string; mask: string }[] }

export async function objectsErase(i: { scene: string }) {
  const dir = join("scenes", i.scene, "objects", "fill");
  const prep = JSON.parse(readFileSync(join(dir, "input.json"), "utf8")) as Prep;
  const erase = async (imageUrl: string, mask: string, out: string) => {
    const r = await run<{ image: { url: string } }>("objects_clean", "fal-ai/bria/eraser", {
      image_url: imageUrl,
      mask_url: await upload(mask, "image/png"),
      mask_type: "automatic", // the mask comes from a segmentation model, not a brush
    });
    const res = await fetch(r.data.image.url);
    if (!res.ok) throw new Error(`download failed ${res.status}: ${r.data.image.url}`);
    writeFileSync(join(dir, out), Buffer.from(await res.arrayBuffer()));
    return { file: join(dir, out), requestId: r.requestId, seconds: +r.seconds.toFixed(1), cached: r.cached };
  };
  const images = prep.views?.length
    ? await Promise.all(prep.views.map(async (v) => erase(await upload(v.image, "image/png"), v.mask, `clean_${v.key}.png`)))
    : [await erase(prep.image_url ?? (await upload(prep.image, "image/png")), prep.mask, "clean.png")];
  return { scene: i.scene, images };
}
