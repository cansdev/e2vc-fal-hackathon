// server/postprocess/objectsErase.ts: the scene's image with every movable object erased, for filling the
// holes the objects leave in the background splat. fal-ai/bria/eraser, $0.04 per image:
// one image for a sweep scene, one per flat view that holds a hole for a 360 scene.
// The masks come from local-gpu/fill_background.py prepare; the results are used by fill_background.py apply.
//
// Usage: npm run stage -- objectsErase '{"scene":"gen-living"}'      (PAID)
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, upload } from "../fal.js";

interface Prep { image: string; image_url?: string | null; mask: string; views?: { key: string; image: string; mask: string }[] }

/** `fresh`: erase again even when a cleaned picture for the same mask is already there (a rebuild reuses it). */
export async function objectsErase(i: { scene: string; fresh?: boolean }) {
  const dir = join("scenes", i.scene, "objects", "fill");
  const prep = JSON.parse(readFileSync(join(dir, "input.json"), "utf8")) as Prep;
  const sha = (f: string) => createHash("sha256").update(readFileSync(f)).digest("hex").slice(0, 16);
  const erase = async (imageUrl: () => Promise<string>, mask: string, out: string) => {
    // The mask a cleaned picture was made from is noted beside it; pictures from before that note are trusted.
    const note = join(dir, `${out}.mask`);
    if (!i.fresh && existsSync(join(dir, out)) && (!existsSync(note) || readFileSync(note, "utf8") === sha(mask))) return { file: join(dir, out), requestId: "", seconds: 0, cached: true };
    const done = await eraseNow(await imageUrl(), mask, out);
    writeFileSync(note, sha(mask));
    return done;
  };
  const eraseNow = async (imageUrl: string, mask: string, out: string) => {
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
    ? await Promise.all(prep.views.map((v) => erase(() => upload(v.image, "image/png"), v.mask, `clean_${v.key}.png`)))
    : [await erase(async () => prep.image_url ?? (await upload(prep.image, "image/png")), prep.mask, "clean.png")];
  return { scene: i.scene, images };
}
