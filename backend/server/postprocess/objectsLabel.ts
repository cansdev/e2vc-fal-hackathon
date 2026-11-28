// server/postprocess/objectsLabel.ts: have a vision model check what each object of a scene really is.
// The detector's labels are guesses (a sideboard as "table", a radiator as "sideboard"), and they now reach
// the finish prompt. One call: the numbered contact sheet from local-gpu/label_sheet.py -> a name per object
// and whether it is a fixture of the building. Results are written into scenes/<name>/objects.json:
//   label     the checked name
//   fixed     true for a radiator, window, door...: stays where it is, is not movable, is not listed as furniture
//
// Usage: npm run stage -- objectsLabel '{"scene":"gen-living"}'      (PAID, per token, a fraction of a cent)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, upload } from "../fal.js";

interface Item { n: number; id: string; label: string }
interface Answer { n: number; label: string; fixed: boolean }

const SYSTEM = "You name furniture in photos for a 3D scene tool. You answer with JSON only, no prose and no code fences.";

function parse(text: string, items: Item[]): Answer[] {
  // The answer may carry the model's reasoning before the JSON: take the last array that parses.
  const b = text.lastIndexOf("]");
  let arr: unknown;
  for (let a = text.lastIndexOf("[", b); a >= 0 && arr === undefined; a = a > 0 ? text.lastIndexOf("[", a - 1) : -1) {
    try { const v = JSON.parse(text.slice(a, b + 1)); if (Array.isArray(v) && v.length && typeof v[0] === "object") arr = v; } catch { /* keep looking */ }
  }
  if (!Array.isArray(arr)) throw new Error("no JSON array in the answer");
  return items.map((it) => {
    const r = (arr as Record<string, unknown>[]).find((x) => Number(x?.n) === it.n);
    const label = typeof r?.label === "string" ? r.label.trim().toLowerCase() : "";
    if (!r || !/^[a-z][a-z -]{1,39}$/.test(label) || label.split(/\s+/).length > 3 || typeof r.fixed !== "boolean") throw new Error(`bad or missing entry for number ${it.n}`);
    return { n: it.n, label, fixed: r.fixed };
  });
}

/** `fresh`: ask again even when labels/result.json already answers the same numbered objects (a rebuild reuses it). */
export async function objectsLabel(i: { scene: string; model?: string; fresh?: boolean }) {
  const dir = join("scenes", i.scene, "objects", "labels");
  const prep = JSON.parse(readFileSync(join(dir, "input.json"), "utf8")) as { sheet: string; items: Item[] };
  const model = i.model ?? "google/gemini-3.8-flash";
  const image = () => upload(prep.sheet, "image/png");
  const ask = (extra: string) =>
    `The image is a contact sheet of ${prep.items.length} numbered crops from one room. In each crop ONE object is outlined in magenta; ` +
    `name that object, not what surrounds it.\n` +
    `For every number give:\n` +
    `- "label": what the outlined object is, a lowercase noun phrase of 1 to 3 words, e.g. "sofa", "floor lamp", "table lamp", "potted plant", "sideboard", "coffee table", "radiator".\n` +
    `- "fixed": true if it is part of the building or mounted to it and stays put when furniture is rearranged (radiator, window, door, socket, built-in shelf); false for furniture, plants, lamps and loose items.\n` +
    `A detector guessed these names and some are wrong: ${prep.items.map((x) => `${x.n} ${x.label}`).join(", ")}.\n` +
    `Answer with one JSON array, one item per number, in order: [{"n":1,"label":"...","fixed":false}]${extra}`;

  let answers: Answer[] | undefined, raw = "", requestId = "", lastError = "";
  // A rebuild of the same segmentation numbers the same objects with the same detector names: reuse the answers.
  const stored = join(dir, "result.json");
  if (!i.fresh && existsSync(stored)) {
    const old = JSON.parse(readFileSync(stored, "utf8")) as { requestId: string; table: { n: number; id: string; detector: string; label: string; fixed: boolean }[] };
    const same = old.table.length === prep.items.length && prep.items.every((it) => old.table.some((t) => t.n === it.n && t.id === it.id && t.detector === it.label));
    if (same) { answers = old.table.map((t) => ({ n: t.n, label: t.label, fixed: t.fixed })); requestId = old.requestId; }
  }
  // No JSON mode on this endpoint: validate, and ask once more if the answer does not parse.
  for (const extra of answers ? [] : ["", "\nYour previous answer could not be read. Output only the JSON array."]) {
    const r = await run<{ output: string }>("objects_label", "openrouter/router/vision", { model, image_urls: [await image()], system_prompt: SYSTEM, prompt: ask(extra), temperature: 0,
      reasoning: true, // measured: this model answers 422 "Reasoning is mandatory" with reasoning off
    });
    raw = r.data.output;
    requestId = r.requestId;
    try { answers = parse(raw, prep.items); break; } catch (e) { lastError = String(e); }
  }
  if (!answers) throw new Error(`the vision model's answer could not be used (${lastError}): ${raw.slice(0, 300)}`);

  const file = join("scenes", i.scene, "objects.json");
  const doc = JSON.parse(readFileSync(file, "utf8")) as { objects: { id: string; label: string; fixed?: boolean; labelCheck?: unknown }[] };
  const table = prep.items.map((it) => {
    const ans = answers!.find((x) => x.n === it.n)!, o = doc.objects.find((x) => x.id === it.id);
    if (o) {
      o.labelCheck = { detector: it.label, model, requestId };
      o.label = ans.label;
      if (ans.fixed) o.fixed = true; else delete o.fixed;
    }
    return { n: it.n, id: it.id, detector: it.label, label: ans.label, fixed: ans.fixed, changed: ans.label !== it.label };
  });
  writeFileSync(file, JSON.stringify(doc, null, 2));
  writeFileSync(join(dir, "result.json"), JSON.stringify({ model, requestId, table }, null, 2));
  return { scene: i.scene, model, requestId, table };
}
