// server/ask.ts: ask the fal Agent from the CLI. One running conversation, every exchange kept in agent.jsonl.
// Usage: npm run ask -- "@inputs/agent/question.md" [--image=https://...] [--video=https://...] [--new]
//        npm run ask -- "short question"
// Never approves anything: if the Agent asks to run or spend, the request is printed and left pending.
import "dotenv/config";
import { AgentRequestError, fal } from "@fal-ai/client";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { upload } from "./fal.js";

fal.config({ credentials: process.env.FAL_KEY });

const STATE = ".cache/agent-conversation.json";
const LOG = "agent.jsonl";
const PREAMBLE =
  "[From Claude Code, the coding agent on the Coverage repo. Advice only this turn: do not run models, " +
  "generate media, or spend credits. Answer briefly and concretely.]\n\n";

const args = process.argv.slice(2);
const raw = args.find((a) => !a.startsWith("--"));
if (!raw) {
  console.error('usage: npm run ask -- "@file.md" | "question" [--image=URL ...] [--new]');
  process.exit(1);
}
const question = raw.startsWith("@") ? readFileSync(raw.slice(1), "utf8") : raw;
// A local path is uploaded to fal storage first (the Agent can only read URLs).
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", mp4: "video/mp4" };
const toUrl = (v: string) => (/^https?:\/\//.test(v) ? v : upload(v, MIME[v.split(".").pop()!.toLowerCase()] ?? "application/octet-stream"));
const images = await Promise.all(args.filter((a) => a.startsWith("--image=")).map((a) => toUrl(a.slice("--image=".length))));
const videos = await Promise.all(args.filter((a) => a.startsWith("--video=")).map((a) => toUrl(a.slice("--video=".length))));

try {
  let conversation: string | undefined =
    !args.includes("--new") && existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")).id : undefined;
  if (!conversation) {
    conversation = (await fal.agent.conversations.create({ title: "Coverage: questions from Claude Code" })).id;
    mkdirSync(".cache", { recursive: true });
    writeFileSync(STATE, JSON.stringify({ id: conversation }));
  }

  const text = PREAMBLE + question;
  const res = await fal.agent.run(
    {
      conversation,
      input: images.length || videos.length
        ? [{ role: "user", content: [
            { type: "input_text", text },
            ...images.map((image_url) => ({ type: "input_image" as const, image_url })),
            ...videos.map((file_url) => ({ type: "input_file" as const, file_url, mime_type: "video/mp4" })),
          ] }]
        : text,
    },
    { timeoutMs: 10 * 60_000, onAccepted: (r) => console.error(`accepted ${r.id}, waiting...`) },
  );

  const pending = res.pending_inputs.map((p) => ({ id: p.id, kind: p.kind, prompt: p.prompt }));
  appendFileSync(LOG, JSON.stringify({
    ts: new Date().toISOString(), conversation, responseId: res.id, status: res.status, phase: res.fal.phase,
    question, images, videos, answer: res.output_text, pending, usage: res.usage, error: res.error,
  }) + "\n");

  console.log(`\n--- fal Agent (${res.status}, ${res.fal.phase}) ---\n${res.output_text}`);
  if (res.error) console.log(`\nerror: ${res.error.code}: ${res.error.message}`);
  if (pending.length) console.log(`\nPENDING, not answered (needs the user):\n${JSON.stringify(pending, null, 2)}`);
  console.log(`\nusage: ${JSON.stringify(res.usage)}`);
} catch (e) {
  if (e instanceof AgentRequestError) console.error(`Agent request failed (HTTP ${e.status ?? "?"}): ${e.message}`, e.cause ?? "");
  else console.error(e);
  process.exit(1);
}
