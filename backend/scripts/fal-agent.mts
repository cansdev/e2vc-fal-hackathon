// fal Agent SDK helper (alpha, @fal-ai/client@1.11.0-alpha.4). Docs: docs/fal/agent/sdk/.
// Run from backend/. Transcripts go to docs/fal/consults/ (gitignored, local only).
// The alpha is installed under the alias "fal-agent-sdk" so server/ keeps the stable @fal-ai/client.
//
//   npm run fal-agent -- skills                 read-only: mirror every skill the agent can load
//   npm run fal-agent -- ask "question"         consult the agent; generation is blocked
//   npm run fal-agent -- ask --file brief.md
//   npm run fal-agent -- ask --continue <response_id> "follow-up"
//
// Spend guards for `ask` (only model runs are billed; agent reasoning is free):
//   1. per-response override reviewBeforeGenerating: true, so generation needs approval
//   2. every approval request is answered "reject"
//   3. any fal.operation (a model run) appearing in the output cancels the response immediately
//   4. the prompt itself says: plan and advise only, generate nothing
//   5. the conversation's generation cost is read back and printed after every run
import { createFalClient } from "fal-agent-sdk";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

if (!process.env.FAL_KEY) throw new Error("FAL_KEY missing: run with --env-file=.env");
const agent = createFalClient({ credentials: process.env.FAL_KEY, retry: { maxRetries: 3 } }).agent;

const [cmd, ...rest] = process.argv.slice(2);

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

async function mirrorSkills() {
  const OUT = "docs/fal/agent-skills";
  const list = await agent.skills.list();
  const rows: string[] = [];
  for (const s of list) {
    const full = await agent.skills.retrieve(s.id);
    const dir = full.origin === "fal" ? "fal" : "user";
    write(
      join(OUT, dir, `${full.name}.md`),
      [`name: ${full.name}`, `id: ${full.id}`, `origin: ${full.origin}`, `disabled: ${full.disabled}`, `shadowed: ${full.shadowed}`,
        `updatedAt: ${full.updatedAt ?? ""}`, `sourceRepo: ${full.sourceRepo ?? ""}`, "", full.description, "", "---", "", full.body].join("\n"),
    );
    for (const [p, body] of Object.entries(full.references ?? {})) write(join(OUT, dir, full.name, p), body);
    const refs = Object.keys(full.references ?? {}).length;
    const assets = Object.keys(full.assets ?? {}).length;
    rows.push(`| [${full.name}](${dir}/${full.name}.md) | ${full.origin} | ${full.disabled ? "disabled" : ""}${full.shadowed ? " shadowed" : ""} | ${refs} | ${assets} | ${full.description.replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 200)} |`);
    process.stdout.write(".");
  }
  write(join(OUT, "INDEX.md"), [
    "# fal Agent skills (via Agent SDK `skills.list` / `skills.retrieve`)", "",
    `Mirrored ${new Date().toISOString()}. ${list.length} skills. Bodies and references verbatim.`, "",
    "| Skill | Origin | Flags | Refs | Assets | Description |", "|---|---|---|---|---|---|", ...rows, "",
  ].join("\n"));
  console.log(`\n${list.length} skills -> ${OUT}/`);
}

const GUARD =
  "IMPORTANT: Advice and planning only. Do NOT generate, edit, upscale or run any media model, " +
  "and do not request approval to do so. Answer in text. If a step would need a model run, name the " +
  "exact endpoint id and parameters you would use instead of running it.\n\n";

async function ask() {
  let previous: string | undefined;
  const args = [...rest];
  if (args[0] === "--continue") { args.shift(); previous = args.shift(); }
  const text = args[0] === "--file" ? readFileSync(args[1], "utf8") : args.join(" ");
  if (!text.trim()) throw new Error("empty question");

  const t0 = Date.now();
  let last: any;
  let cancelled = false;
  let id: string | undefined;
  const request: any = {
    input: GUARD + text,
    ...(previous ? { previous_response_id: previous } : {}),
    fal: { generation_settings_overrides: { reviewBeforeGenerating: true } },
  };

  for (;;) {
    const stream = id ? agent.responses.stream(id) : agent.stream(request, { onAccepted: (r: any) => { id = r.id; console.log(`response ${r.id}`); } });
    for await (const r of stream as AsyncIterable<any>) {
      last = r; id = r.id;
      const ops = (r.output ?? []).filter((o: any) => o.type === "fal.operation");
      if (ops.length && !cancelled) {
        cancelled = true;
        console.error(`\n!! model run detected (${ops.map((o: any) => o.endpoint_id ?? o.id).join(", ")}); cancelling`);
        await agent.responses.cancel(r.id);
      }
      const acts = r.fal?.activities ?? [];
      const runningAct = acts.filter((a: any) => a.status === "running").map((a: any) => a.label);
      process.stdout.write(`\r[${((Date.now() - t0) / 1000).toFixed(0)}s] ${r.status}/${r.fal?.phase} ${runningAct.join(", ").slice(0, 80).padEnd(80)}`);
    }
    // stopped: answer approvals with reject; leave clarifying questions for the human
    const approvals = (last?.pending_inputs ?? []).filter((p: any) => p.kind === "approval" || p.approval || p.target);
    if (last?.fal?.phase === "waiting_for_input" && approvals.length) {
      for (const p of approvals) {
        console.error(`\n!! approval requested (${p.id}); rejecting`);
        await agent.responses.answer(last.id, { input_request_id: p.id, answer: { kind: "approval", decision: "reject" } });
      }
      continue;
    }
    break;
  }

  const secs = (Date.now() - t0) / 1000;
  const conv = last?.fal?.conversation_id;
  let costUsd: number | null = null;
  try {
    const s: any = await agent.conversations.generationSummary(conv);
    costUsd = (s.totalCostNanoUsd ?? 0) / 1e9;
  } catch (e) { console.error("\ncost summary unavailable:", String(e)); }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = `docs/fal/consults/${stamp}-${last.id}`;
  write(`${base}.json`, JSON.stringify({
    request, secs, costUsd, status: last.status, phase: last.fal?.phase, conversation: conv,
    output_text: last.output_text, pending_inputs: last.pending_inputs, activities: last.fal?.activities,
    activated_skills: last.fal?.activated_skills, model_usage: last.fal?.model_usage, output: last.output, error: last.error,
  }, null, 2));
  write(`${base}.md`, [
    `# fal Agent: ${last.id}`, "", `- status: ${last.status} / ${last.fal?.phase}`, `- seconds: ${secs.toFixed(1)}`,
    `- generation cost (conversation): $${costUsd ?? "unknown"}`, `- activated skills: ${(last.fal?.activated_skills ?? []).join(", ")}`,
    `- conversation: ${conv}`, "", "## Question", "", text, "", "## Answer", "", last.output_text ?? "",
    ...(last.pending_inputs?.length ? ["", "## Pending questions", "", "```json", JSON.stringify(last.pending_inputs, null, 2), "```"] : []),
    "", "## Tool activity", "", ...(last.fal?.activities ?? []).map((a: any) => `- [${a.kind}] ${a.label}${a.name ? ` (${a.name})` : ""} ${a.duration_ms ? `${a.duration_ms} ms` : ""}`),
  ].join("\n"));
  console.log(`\n\nstatus ${last.status}, ${secs.toFixed(1)} s, generation cost $${costUsd}${cancelled ? " (CANCELLED a model run)" : ""}`);
  console.log(`saved ${base}.md`);
  console.log(`continue with: npm run fal-agent -- ask --continue ${last.id} "..."`);
}

if (cmd === "skills") await mirrorSkills();
else if (cmd === "ask") await ask();
else console.log("usage: fal-agent skills | ask [--file f | --continue id] \"question\"");
