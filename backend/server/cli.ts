// Usage: npm run stage -- <stage> "@inputs/file.json"      (PowerShell-safe)
//        npm run stage -- <stage> '{"image_url":"https://..."}'
// DEMO=1 serves only from .cache and never calls fal.
import { readFileSync } from "node:fs";
import * as P from "./pipeline.js";
import { buildSet } from "./set.js";
import { finishShots } from "./postprocess/finishShots.js";
import { productRefs } from "./postprocess/productRefs.js";
import { objectsBuild } from "./objectsBuild.js";
import { objectsComplete } from "./postprocess/objectsComplete.js";
import { objectsErase } from "./postprocess/objectsErase.js";
import { objectsLabel } from "./postprocess/objectsLabel.js";
import { flatProduct } from "./flatProduct.js";
import { product, productGlb, productModel } from "./product.js";
import { sceneBuild } from "./sceneBuild.js";
import { sceneCapture } from "./sceneCapture.js";
import { panoTest, scenePano } from "./scenePano.js";

const [stage, raw] = process.argv.slice(2);
const fns: Record<string, (i: any) => Promise<unknown>> = { ...P, set: buildSet, finishShots, productRefs, product, sceneCapture, sceneBuild, panoTest, scenePano, productGlb, productModel, flatProduct, objectsBuild, objectsComplete, objectsErase, objectsLabel };
if (!stage || !fns[stage]) {
  console.error("stages:", Object.keys(fns).join(", "));
  process.exit(1);
}
const input = !raw ? {} : JSON.parse(raw.startsWith("@") ? readFileSync(raw.slice(1), "utf8") : raw);

fns[stage](input)
  .then((r) => console.log("\n" + JSON.stringify(r, null, 2)))
  .catch((e) => { console.error(e); process.exit(1); });
