// STARTER VERSION, not wired to the CLI: it lets the LLM output coordinates, which ARCHITECTURE section 6
// forbids. Build step 7 replaces it with intents (shared/scene.ts) + compileShots.
import { run } from "../fal.js";
import { EP, DirectorInput } from "../endpoints.js";
import { ShotList } from "./shotlist.js";

const SYSTEM = `You are a commercial director planning camera coverage of ONE product in a 3D set.
World: Y-up, meters, product centred at origin resting on floor y=0, product bounding size given below.
Return ONLY JSON matching:
{"title":string,"totalDuration":number<=15,"shots":[{"id":string,"duration":number,
 "start":{"position":[x,y,z],"target":[x,y,z],"fov":number},"end":{...same},
 "move":"static|orbit|dolly|crane|bullet_time","transitionIn":"cut|continuous","intent":string}]}
Rules: keep cameras outside the product bounds, prefer the photographed side (+Z) for hero frames,
the first shot has transitionIn "cut", durations sum to totalDuration.`;

export async function direct(brief: string, productSizeM: [number, number, number], model = "google/gemini-3.8-flash") {
  const input: DirectorInput = {
    model,
    system_prompt: SYSTEM,
    prompt: `Product size (w,h,d) in m: ${productSizeM.join(", ")}\nBrief: ${brief}`,
    temperature: 0.4,
    max_tokens: 2000,
  };
  const { data } = await run<{ output: string }>("director", EP.director, input as unknown as Record<string, unknown>);
  const text = (data as any).output ?? JSON.stringify(data);
  const json = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  return ShotList.parse(JSON.parse(json)); // throws if the LLM drifts; retry once in the UI
}
