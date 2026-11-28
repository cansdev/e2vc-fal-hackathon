// server/fal.ts: the ONLY place that talks to fal. Owns FAL_KEY, the response cache and calls.jsonl.
import "dotenv/config";
import { ApiError, fal, type QueueStatus } from "@fal-ai/client";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

fal.config({ credentials: process.env.FAL_KEY });

const LOG = process.env.CALL_LOG ?? "calls.jsonl";
const CACHE_DIR = process.env.CACHE_DIR ?? ".cache";
const SHARED_CACHE_DIR = "cache-shared";
const isDemo = () => process.env.DEMO === "1";

export interface CallRecord {
  ts: string;                // ISO time the request was submitted
  stage: string;
  endpoint: string;
  input: Record<string, unknown>;
  requestId: string;
  seconds: number;           // wall clock from submit, includes queue
  status: "ok" | "error";
  error?: string;
}

export interface RunResult<T> {
  data: T;
  requestId: string;
  seconds: number;
  cached: boolean;
}

interface CacheEntry { endpoint: string; input: Record<string, unknown>; requestId: string; seconds: number; data: unknown }
interface Pending { endpoint: string; requestId: string; ts: string }

/** JSON with sorted keys, so the same input always hashes the same. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

export const cacheKey = (endpoint: string, input: Record<string, unknown>) =>
  createHash("sha256").update(endpoint + canonical(input)).digest("hex");

const cachePath = (key: string) => join(CACHE_DIR, `${key}.json`);
const pendingPath = (key: string) => join(CACHE_DIR, `${key}.pending.json`);

export function writeCache(entry: CacheEntry) {
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(cachePath(cacheKey(entry.endpoint, entry.input)), JSON.stringify(entry, null, 2));
}

/** Every model call goes through here.
 *  1. Cache hit -> return it, no network, no log row (the paid call is already in calls.jsonl).
 *  2. DEMO=1 and no cache -> throw. Demo mode never spends money.
 *  3. Otherwise queue.submit + status polling. The requestId is written to a .pending file right
 *     after submit, so a crashed or Ctrl-C'd run resumes the SAME job next time instead of paying twice. */
export async function run<T = unknown>(
  stage: string,
  endpoint: string,
  input: Record<string, unknown>,
  onStatus?: (s: QueueStatus) => void,
): Promise<RunResult<T>> {
  const key = cacheKey(endpoint, input);
  // .cache is per machine and gitignored. cache-shared/ is committed: responses a teammate needs to re-run a
  // committed scene or test without paying again. Same file format, read-only here.
  const hit = [cachePath(key), join(SHARED_CACHE_DIR, `${key}.json`)].find((f) => existsSync(f));
  if (hit) {
    const c = JSON.parse(readFileSync(hit, "utf8")) as CacheEntry;
    return { data: c.data as T, requestId: c.requestId, seconds: c.seconds, cached: true };
  }
  if (isDemo()) throw new Error(`DEMO=1 and no cached response for ${endpoint} (${key}.json)`);

  mkdirSync(CACHE_DIR, { recursive: true });
  let pending: Pending | undefined = existsSync(pendingPath(key))
    ? (JSON.parse(readFileSync(pendingPath(key), "utf8")) as Pending)
    : undefined;
  const ts = pending?.ts ?? new Date().toISOString();
  const elapsed = () => (Date.now() - Date.parse(ts)) / 1000;
  const log = (rec: Omit<CallRecord, "ts" | "stage" | "endpoint" | "input" | "seconds">) =>
    appendFileSync(LOG, JSON.stringify({ ts, stage, endpoint, input, seconds: elapsed(), ...rec }) + "\n");

  try {
    if (!pending) {
      const q = await fal.queue.submit(endpoint, { input });
      pending = { endpoint, requestId: q.request_id, ts };
      writeFileSync(pendingPath(key), JSON.stringify(pending));
    }
    const { requestId } = pending;
    await fal.queue.subscribeToStatus(endpoint, { requestId, logs: true, onQueueUpdate: onStatus });
    const res = await fal.queue.result(endpoint, { requestId });
    const seconds = elapsed();
    writeCache({ endpoint, input, requestId, seconds, data: res.data });
    rmSync(pendingPath(key), { force: true });
    log({ requestId, status: "ok" });
    return { data: res.data as T, requestId, seconds, cached: false };
  } catch (e) {
    // fal answered with an error: the job is dead, so drop the pending marker and let a retry resubmit.
    // Anything else (network drop while polling) keeps the marker so the next run resumes the job.
    if (e instanceof ApiError) rmSync(pendingPath(key), { force: true });
    log({ requestId: pending?.requestId ?? "", status: "error", error: String(e) });
    throw e; // report failures, don't hide them
  }
}

/** Upload a local file (e.g. the raw mp4) to fal storage and get a public URL.
 *  Cached by file content, so the same bytes always give the same URL and model calls on it stay cacheable. */
export async function upload(path: string, mime: string): Promise<string> {
  const buf = await readFile(path);
  const dir = join(CACHE_DIR, "uploads"), name = createHash("sha256").update(buf).digest("hex") + ".json";
  const file = join(dir, name);
  // cache-shared/uploads is committed: a teammate gets the SAME url for the same bytes, so the model calls
  // made on that url are found in cache-shared too.
  const known = [file, join(SHARED_CACHE_DIR, "uploads", name)].find((f) => existsSync(f));
  if (known) return (JSON.parse(readFileSync(known, "utf8")) as { url: string }).url;
  if (isDemo()) throw new Error(`DEMO=1 and ${path} has not been uploaded before`);
  const url = await fal.storage.upload(new Blob([buf], { type: mime }));
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ url, path, mime, ts: new Date().toISOString() }));
  return url;
}
