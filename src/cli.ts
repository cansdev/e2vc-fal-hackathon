import "dotenv/config";

// Usage: npm run stage -- <stage> '<json input>'
// e.g.   npm run stage -- setGeometry '{"image_url":"https://..."}'
import * as P from "./pipeline.js";
import { direct } from "./director/director.js";

const [stage, raw] = process.argv.slice(2);
const input = raw ? JSON.parse(raw) : {};
const fns: Record<string, (i: any) => Promise<unknown>> = {
  ...P,
  director: (i) => direct(i.brief, i.size, i.model),
};
if (!fns[stage]) { console.error("stages:", Object.keys(fns).join(", ")); process.exit(1); }
fns[stage](input).then((r) => console.log("\n" + JSON.stringify(r, null, 2))).catch((e) => { console.error(e); process.exit(1); });
