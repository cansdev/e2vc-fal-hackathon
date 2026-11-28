/// <reference types="vite/client" />
// Control panel: room -> product -> project -> shots -> raw render -> finish, one page.
// Talks only to web/pipelineApi.ts; every paid step needs a confirm dialog with its cost.
import type { Anchor, Brief, Framing, Move, ShotIntent } from "../shared/scene";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, any> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "style") el.setAttribute("style", String(v));
    else (el as any)[k] = v;
  }
  el.append(...kids);
  return el;
}
const api = async <T = any>(url: string, init?: RequestInit): Promise<T> => {
  const r = await fetch(url, init);
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(b.error ?? `${r.status} ${r.statusText}`), { status: r.status, body: b });
  return b as T;
};
const post = (url: string, body: unknown) => api(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const slug = (s: string) => s.toLowerCase().trim().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
const usd = (x: number) => `$${x.toFixed(x < 1 ? 3 : 2)}`;
const toast = (msg: string) => { $("jobtext").textContent = msg; };

const FRAMINGS: Framing[] = ["wide", "medium", "close", "detail"];
const ANCHORS: Anchor[] = ["front", "front34L", "front34R", "side", "top", "hero_low"];
const MOVES: Move[] = ["static", "orbit", "dolly_in", "dolly_out", "crane_up", "crane_down", "bullet_time", "push_through"];

interface State {
  rooms: { name: string; plateUrl: string | null; shell: boolean; splat: boolean; prompt: string | null }[];
  products: { name: string; ready: boolean; noun: string | null; realSizeM: number | null; glb: string | null; front: string | null }[];
  projects: { name: string; room: string | null; product: string | null; plateUrl: string; hasShots: boolean; raw: string | null; rawPhoto: string | null;
    finishes: { resolution: string; mp4: string | null; proof: string | null; cuts: string | null; report: any }[]; lastReport: any }[];
  templates: string[];
  running: string | null;
  jobs: { id: string; kind: string; state: string; project: string | null }[];
  spend: { paidCalls: number; panelFinishUsd: number; budgetUsd: number };
}

let S!: State;
const ui = {
  room: localStorage.getItem("cov.room") ?? "",
  product: localStorage.getItem("cov.product") ?? "",
  project: localStorage.getItem("cov.project") ?? "",
  view: "preview" as "preview" | "raw" | "final",
  brief: null as Brief | null,
  briefDirty: false,
  roomUpload: null as null | { path: string; url: string },
  roomUv: null as null | [number, number],
  job: null as string | null,
};
const remember = () => { localStorage.setItem("cov.room", ui.room); localStorage.setItem("cov.product", ui.product); localStorage.setItem("cov.project", ui.project); };
const project = () => S?.projects.find((p) => p.name === ui.project);
const productOf = (name?: string | null) => S?.products.find((p) => p.name === name);

// ---------- tabs ----------
document.querySelectorAll<HTMLElement>("[data-tabs]").forEach((bar) => {
  const group = bar.dataset.tabs!;
  bar.querySelectorAll<HTMLButtonElement>("button[data-tab]").forEach((b) => b.addEventListener("click", () => {
    bar.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    document.querySelectorAll<HTMLElement>(`[data-pane^="${group}:"]`).forEach((p) => (p.hidden = p.dataset.pane !== `${group}:${b.dataset.tab}`));
    if (group === "view") { ui.view = b.dataset.tab as typeof ui.view; renderView(); }
  }));
});
const setViewTab = (v: typeof ui.view) => (document.querySelector<HTMLButtonElement>(`[data-tabs="view"] [data-tab="${v}"]`))?.click();

// ---------- confirm dialog ----------
function confirmCost(title: string, html: string, over3 = false) {
  return new Promise<{ ok: boolean; over3: boolean }>((done) => {
    const d = $<HTMLDialogElement>("confirm");
    $("cftitle").textContent = title;
    $("cfbody").innerHTML = html;
    $("cfover3").hidden = !over3;
    const box = $<HTMLInputElement>("cfover3box");
    box.checked = false;
    const yes = $<HTMLButtonElement>("cfyes");
    yes.disabled = over3;
    box.onchange = () => (yes.disabled = over3 && !box.checked);
    const close = (ok: boolean) => { d.close(); done({ ok, over3: box.checked }); };
    yes.onclick = () => close(true);
    $("cfno").onclick = () => close(false);
    d.oncancel = () => done({ ok: false, over3: false });
    d.showModal();
  });
}

// ---------- jobs ----------
async function startJob(kind: string, params: Record<string, unknown>, paid: { title: string; html: string; over3?: boolean } | null) {
  if (S.running) return alert(`A job is still running (${S.running}). One at a time.`);
  let confirm = false, confirmOver3 = false;
  if (paid) {
    const r = await confirmCost(paid.title, paid.html, paid.over3);
    if (!r.ok) return;
    confirm = true; confirmOver3 = r.over3;
  }
  try {
    const { id } = await post("/api/job", { kind, params, confirm, confirmOver3 });
    ui.job = id;
    S.running = id;
    $("job").classList.remove("hidden");
    pollJob();
  } catch (e) { alert((e as Error).message); }
}

const onDone: Record<string, (r: any) => void> = {
  room: (r) => { ui.room = r.room; },
  product: (r) => { ui.product = r.name; },
  compose: (r) => { ui.project = r.project; ui.brief = null; },
  director: (r) => { ui.brief = r.brief; ui.briefDirty = false; },
  export: () => { setViewTab("raw"); },
  finish: () => { setViewTab("final"); },
};

let pollTimer = 0;
async function pollJob(apply = true) {
  clearTimeout(pollTimer);
  if (!ui.job) return;
  let st: any;
  try { st = await api(`/api/job?id=${ui.job}`); } catch { return; }
  $("jobtitle").textContent = `${st.kind} · ${st.id}`;
  $("jobsteps").replaceChildren(...(st.steps ?? []).map((s: any) => h("span", { className: `chip ${s.state}`, title: s.note ?? "" }, `${s.name}${s.note && s.state !== "running" ? ` · ${String(s.note).slice(0, 60)}` : ""}`)));
  const log = $("joblog");
  const atEnd = log.scrollTop + log.clientHeight >= log.scrollHeight - 20;
  log.textContent = (st.error ? `ERROR: ${st.error}\n\n` : "") + st.log;
  if (atEnd) log.scrollTop = log.scrollHeight;
  const dot = $("jobdot");
  dot.className = `dot ${st.running ? "run" : st.state === "done" ? "ok" : st.state === "error" ? "err" : ""}`;
  $("jobtext").textContent = st.running ? `${st.kind}: ${(st.steps ?? []).find((s: any) => s.state === "running")?.name ?? "starting"}` : `${st.kind} ${st.state}`;
  if (st.running || st.state === "queued" || st.state === "running") { pollTimer = window.setTimeout(pollJob, 1500); return; }
  if (st.state === "done" && apply) onDone[st.kind]?.(st.result);
  if (st.state === "error") $("job").classList.remove("folded");
  remember();
  await refresh();
}
$("jobhead").addEventListener("click", () => $("job").classList.toggle("folded"));

// ---------- step 1: room ----------
function renderRooms() {
  $("rooms").replaceChildren(...S.rooms.map((r) => {
    const c = h("button", { className: `card${r.name === ui.room ? " on" : ""}`, title: r.prompt ?? r.name },
      h("div", { className: "img", style: r.plateUrl ? `background-image:url("${r.plateUrl}")` : "" }, r.plateUrl ? "" : r.splat ? "generated" : "no plate"),
      h("div", { className: "cap" }, `${r.name}${r.shell ? " · shell" : ""}`));
    c.onclick = () => { ui.room = r.name; remember(); renderAll(); };
    return c;
  }));
  $("s-room").textContent = ui.room || "pick one";
  $("st-room").classList.toggle("done", !!S.rooms.find((r) => r.name === ui.room));
}
$<HTMLInputElement>("roomfile").addEventListener("change", async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (!f) return;
  toast("uploading room photo…");
  ui.roomUpload = await api(`/api/upload?name=${encodeURIComponent(f.name)}`, { method: "POST", body: f });
  ui.roomUv = null;
  $<HTMLImageElement>("roomimg").src = ui.roomUpload!.url;
  $("roompick").hidden = false;
  $("roomuvhint").hidden = false;
  $("roommark").style.display = "none";
  if (!$<HTMLInputElement>("roomname").value) $<HTMLInputElement>("roomname").value = slug(f.name.replace(/\.[^.]+$/, ""));
  toast("room photo uploaded");
  syncRoomBuild();
});
$("roompick").addEventListener("click", (e) => {
  const r = $("roomimg").getBoundingClientRect();
  ui.roomUv = [+((e.clientX - r.left) / r.width).toFixed(4), +((e.clientY - r.top) / r.height).toFixed(4)];
  Object.assign($("roommark").style, { display: "block", left: `${ui.roomUv[0] * 100}%`, top: `${ui.roomUv[1] * 100}%` });
  syncRoomBuild();
});
const syncRoomBuild = () => ($<HTMLButtonElement>("roombuild").disabled = !(ui.roomUpload && ui.roomUv && slug($<HTMLInputElement>("roomname").value)));
$("roomname").addEventListener("input", syncRoomBuild);
$("roombuild").addEventListener("click", () => {
  const name = slug($<HTMLInputElement>("roomname").value);
  if (S.rooms.some((r) => r.name === name) || S.projects.some((p) => p.name === name)) return alert(`"${name}" already exists; pick another name.`);
  const shell = $<HTMLInputElement>("roomshell").checked;
  startJob("room", { name, image: ui.roomUpload!.path, subjectUv: ui.roomUv, shell }, {
    title: "Build a room from the photo",
    html: `<p>Paid fal calls: <b>MoGe-3</b> (about $0.015 per megapixel, minimum 1 MP)${shell ? ", <b>bria eraser</b> and <b>flux-2-pro outpaint</b> for the room shell (prices not verified here)" : ""}.</p>
           <p class="muted">Cached by input: the same photo and settings never bill twice. Takes about 1 to 2 minutes.</p>`,
  });
});

// ---------- step 2: product ----------
function renderProducts() {
  $("products").replaceChildren(...S.products.map((p) => {
    const c = h("button", { className: `card${p.name === ui.product ? " on" : ""}` },
      h("div", { className: "img sq", style: p.front ? `background-image:url("${p.front}")` : "" }, p.front ? "" : "not prepared"),
      h("div", { className: "cap" }, `${p.name}${p.realSizeM ? ` · ${Math.round(p.realSizeM * 100)} cm` : ""}`));
    c.onclick = () => { ui.product = p.name; remember(); renderAll(); };
    return c;
  }));
  const p = productOf(ui.product);
  const prep = $("prodprep");
  prep.hidden = !(p && !p.ready);
  if (p && !p.ready) {
    prep.replaceChildren(`${p.name} has a model (${p.glb}) but no reference views yet. `, (() => {
      const b = h("button", {}, "Prepare it (free)");
      b.onclick = () => {
        const size = Number(prompt("Real size of its longest side, in metres:", "0.3"));
        if (!(size > 0)) return;
        startJob("product", { name: p.name, glb: p.glb, realSizeM: size, noun: p.name.replace(/-/g, " ") }, null);
      };
      return b;
    })());
  }
  $("s-product").textContent = p ? (p.ready ? `${p.name}` : `${p.name} (not prepared)`) : "pick one";
  $("st-product").classList.toggle("done", !!p?.ready);
}
const prodSrc = () => (document.querySelector<HTMLButtonElement>('[data-tabs="psrc"] .on')?.dataset.tab ?? "glb");
const syncProdBuild = () => {
  const file = prodSrc() === "glb" ? $<HTMLInputElement>("prodglb").files?.[0] : $<HTMLInputElement>("prodphoto").files?.[0];
  const b = $<HTMLButtonElement>("prodbuild");
  b.disabled = !(file && slug($<HTMLInputElement>("prodname").value));
  b.classList.toggle("paid", prodSrc() === "photo");
};
["prodglb", "prodphoto"].forEach((id) => $(id).addEventListener("change", (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f && !$<HTMLInputElement>("prodname").value) $<HTMLInputElement>("prodname").value = slug(f.name.replace(/\.[^.]+$/, ""));
  syncProdBuild();
}));
$("prodname").addEventListener("input", syncProdBuild);
document.querySelectorAll('[data-tabs="psrc"] button').forEach((b) => b.addEventListener("click", syncProdBuild));
$("prodbuild").addEventListener("click", async () => {
  const fromPhoto = prodSrc() === "photo";
  const f = (fromPhoto ? $<HTMLInputElement>("prodphoto") : $<HTMLInputElement>("prodglb")).files![0];
  const name = slug($<HTMLInputElement>("prodname").value);
  toast("uploading…");
  const up = await api<{ path: string }>(`/api/upload?name=${encodeURIComponent(f.name)}`, { method: "POST", body: f });
  const params = {
    name, [fromPhoto ? "photo" : "glb"]: up.path,
    noun: $<HTMLInputElement>("prodnoun").value || name.replace(/-/g, " "),
    realSizeM: Number($<HTMLInputElement>("prodsize").value), rotationYDeg: Number($<HTMLInputElement>("prodrot").value),
  };
  startJob("product", params, fromPhoto ? {
    title: "Make a 3D product from the photo",
    html: `<p>Runs the repo's <b>product</b> stage (server/product.ts). Paid fal calls: <b>birefnet v2</b> cut-out, then <b>Hunyuan 3D v3.1 Pro</b> image-to-3D (listed at $0.015 per unit; units per call <b>not verified</b>).</p>
           <p class="muted">Then the model is simplified and six reference views are rendered locally (free). Cached by photo.</p>`,
  } : null);
});

// ---------- step 3: project ----------
function renderProject() {
  const sel = $<HTMLSelectElement>("projsel");
  sel.replaceChildren(h("option", { value: "" }, "—"), ...S.projects.map((p) => h("option", { value: p.name, selected: p.name === ui.project }, `${p.name}${p.room ? `  (${p.room} + ${p.product ?? "?"})` : ""}`)));
  $<HTMLSelectElement>("projtpl").replaceChildren(...S.templates.filter((t) => !S.projects.some((p) => p.name === t)).map((t) => h("option", { value: t, selected: t === "hero-3" }, t)));
  const room = S.rooms.find((r) => r.name === ui.room), prod = productOf(ui.product);
  $("projwhat").textContent = room && prod?.ready ? `room: ${room.name} · product: ${prod.name}` : "pick a room (1) and a prepared product (2) first";
  const nameIn = $<HTMLInputElement>("projname-in");
  if (!nameIn.value && room && prod) nameIn.placeholder = `${prod.name}-${room.name}`.slice(0, 40);
  $<HTMLButtonElement>("projcompose").disabled = !(room && prod?.ready);
  $("projname").textContent = ui.project || "none";
  $("s-project").textContent = ui.project || "none";
  $("st-project").classList.toggle("done", !!project());
}
$("projsel").addEventListener("change", (e) => { ui.project = (e.target as HTMLSelectElement).value; ui.brief = null; remember(); renderAll(); loadBrief(); });
$("projcompose").addEventListener("click", () => {
  const nameIn = $<HTMLInputElement>("projname-in");
  const name = slug(nameIn.value || nameIn.placeholder);
  if (!name) return;
  if (S.rooms.some((r) => r.name === name)) return alert(`"${name}" is a room; pick another name.`);
  if (S.projects.some((p) => p.name === name) && !window.confirm(`Project "${name}" exists. Re-compose its scene (its shots are kept)?`)) return;
  startJob("compose", { project: name, room: ui.room, product: ui.product, template: $<HTMLSelectElement>("projtpl").value || "hero-3" }, null);
});

// ---------- step 4: shots ----------
async function loadBrief() {
  const p = project();
  if (!p || !p.hasShots) { ui.brief = null; renderShots(); return; }
  try { ui.brief = await api<Brief>(`/api/brief?name=${p.name}`); ui.briefDirty = false; } catch { ui.brief = null; }
  renderShots();
}
function shotRow(s: ShotIntent, k: number) {
  const sel = (key: keyof ShotIntent, opts: string[]) => {
    const el = h("select", {}, ...opts.map((o) => h("option", { value: o, selected: s[key] === o }, o)));
    el.onchange = () => { (s as any)[key] = el.value; dirty(); };
    return el;
  };
  const num = (key: "durationS" | "orbitDeg", step: number, min: number, max: number) => {
    const el = h("input", { type: "number", step: String(step), min: String(min), max: String(max), value: s[key] == null ? "" : String(s[key]), style: "width:58px" });
    el.oninput = () => { (s as any)[key] = el.value === "" ? undefined : Number(el.value); dirty(); };
    return el;
  };
  const id = h("input", { type: "text", value: s.id, style: "width:78px" });
  id.oninput = () => { s.id = slug(id.value) || `shot${k + 1}`; dirty(); };
  const del = h("button", { title: "remove" }, "×");
  del.onclick = () => { ui.brief!.shots.splice(k, 1); dirty(); renderShots(); };
  return h("tr", {}, h("td", {}, id), h("td", {}, sel("framing", FRAMINGS)), h("td", {}, sel("anchor", ANCHORS)), h("td", {}, sel("move", MOVES)),
    h("td", {}, num("durationS", 0.5, 1.5, 15)), h("td", {}, num("orbitDeg", 15, -90, 90)), h("td", { className: "x" }, del));
}
function dirty() { ui.briefDirty = true; renderShotTotal(); }
function renderShotTotal() {
  const b = ui.brief;
  const total = b ? b.shots.reduce((a, s) => a + (Number(s.durationS) || 0), 0) : 0;
  const t = $("shottotal");
  t.textContent = b ? `${b.shots.length} shots · ${total.toFixed(1)} s of 15 s max${ui.briefDirty ? " · unsaved" : ""}` : "";
  t.classList.toggle("bad", total > 15);
  $<HTMLButtonElement>("saveshots").disabled = !(project() && b && b.shots.length && total <= 15);
}
function renderShots() {
  const b = ui.brief, p = project();
  if (b) {
    if (document.activeElement !== $("brieftext") && !$<HTMLTextAreaElement>("brieftext").value) $<HTMLTextAreaElement>("brieftext").value = b.text;
    if (document.activeElement !== $("briefmood")) $<HTMLInputElement>("briefmood").value = b.mood;
  }
  $("shotrows").replaceChildren(...(b?.shots ?? []).map(shotRow));
  renderShotTotal();
  $<HTMLButtonElement>("direct").disabled = !p;
  $<HTMLButtonElement>("addshot").disabled = !p;
  $("s-shots").textContent = b ? `${b.shots.length} shots, ${b.shots.reduce((a, s) => a + s.durationS, 0).toFixed(1)} s` : p ? "none yet" : "";
  $("st-shots").classList.toggle("done", !!(p?.hasShots && !ui.briefDirty));
}
$("briefmood").addEventListener("input", () => { if (ui.brief) { ui.brief.mood = $<HTMLInputElement>("briefmood").value; dirty(); } });
$("brieftext").addEventListener("input", () => { if (ui.brief) { ui.brief.text = $<HTMLTextAreaElement>("brieftext").value; dirty(); } });
$("addshot").addEventListener("click", () => {
  ui.brief ??= { text: $<HTMLTextAreaElement>("brieftext").value || "Product ad", mood: $<HTMLInputElement>("briefmood").value || "warm natural light, soft room tone", shots: [] };
  ui.brief.shots.push({ id: `shot${ui.brief.shots.length + 1}`, framing: "medium", anchor: "front", move: "orbit", orbitDeg: 30, durationS: 3, transitionIn: "cut" });
  dirty();
  renderShots();
});
$("direct").addEventListener("click", () => {
  const p = project()!;
  const brief = $<HTMLTextAreaElement>("brieftext").value.trim();
  if (brief.length < 10) return alert("Write a brief of at least a sentence first.");
  const prod = productOf(p.product);
  startJob("director", { project: p.name, brief, product: prod?.noun ?? p.product ?? undefined, room: p.room ?? undefined }, {
    title: "Ask the director",
    html: `<p>One paid LLM call (<b>openrouter/router</b>, google/gemini-3.8-flash), well under one cent. A second call only if the first answer is not valid JSON.</p>
           <p class="muted">The current shot table for <b>${p.name}</b> is replaced.</p>`,
  });
});
$("saveshots").addEventListener("click", async () => {
  const p = project()!;
  const b = ui.brief!;
  b.text = $<HTMLTextAreaElement>("brieftext").value || b.text;
  b.mood = $<HTMLInputElement>("briefmood").value || b.mood;
  b.shots.forEach((s, k) => { s.transitionIn = k === 0 ? "cut" : s.transitionIn ?? "cut"; if (!["orbit", "bullet_time"].includes(s.move)) delete s.orbitDeg; });
  try {
    await api(`/api/brief?name=${p.name}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(b, null, 2) });
    ui.briefDirty = false;
    await refresh();
    setViewTab("preview");
    renderView(true);
  } catch (e) { alert((e as Error).message); }
});

// ---------- step 5: raw ----------
function renderRaw() {
  const p = project();
  const ok = !!(p && p.hasShots && !ui.briefDirty);
  $<HTMLButtonElement>("rawgrey").disabled = !ok;
  $<HTMLButtonElement>("rawphoto").disabled = !ok;
  $("s-raw").textContent = p?.raw ? "grey mp4 ready" : p ? "not rendered" : "";
  $("st-raw").classList.toggle("done", !!p?.raw);
}
$("rawgrey").addEventListener("click", () => startJob("export", { project: ui.project, look: "grey" }, null));
$("rawphoto").addEventListener("click", () => startJob("export", { project: ui.project, look: "photo" }, null));

// ---------- step 6: finish ----------
function defaultPrompt() {
  const p = project(), prod = productOf(p?.product);
  const noun = prod?.noun ?? "the product";
  const cm = prod?.realSizeM ? `about ${Math.round(prod.realSizeM * 100)} cm long` : "";
  return `Grey-box previs of the room shown in the room reference image. The light grey object resting on the floor is a stand-in for the product shown in the product reference image: ${noun}${cm ? `, ${cm}` : ""}. ` +
    `Keep the room exactly as in the room reference image: the same light, the same wall and floor materials, the same furniture. Nothing else in the room.`;
}
let lastPromptProject = "";
async function renderFinish() {
  const p = project();
  if (p && lastPromptProject !== p.name) { $<HTMLTextAreaElement>("finprompt").value = defaultPrompt(); lastPromptProject = p.name; }
  const prod = productOf(p?.product);
  $("finrefs").textContent = p ? `References, identical for every shot: ${prod?.front ? `${prod.name}/refs/front.png` : "(no product view)"} + the room plate.` : "";
  const res = $<HTMLSelectElement>("finres").value;
  const run = $<HTMLButtonElement>("finrun");
  run.disabled = true;
  $("s-finish").textContent = p?.finishes.length ? p.finishes.map((f) => f.resolution).join(", ") + (p.lastReport ? ` · cuts exact: ${p.lastReport.cutsExact ? "yes" : "NO"}` : "") : p ? "not finished" : "";
  $("st-finish").classList.toggle("done", !!p?.finishes.length);
  if (!p?.raw) { $("finest").textContent = p ? "Render the grey mp4 (step 5) first." : ""; return; }
  try {
    const e = await api(`/api/estimate?project=${p.name}&resolution=${res}`);
    finEstimate = e;
    const snd = $<HTMLInputElement>("finsound").checked;
    const total = e.usd - (snd ? 0 : e.sound);
    $("finest").innerHTML = `Estimate: <b>${usd(total)}</b> (${e.shots.length} calls at ${usd(e.rate)}/s, each billed ≥ 5 s${snd ? `, sound ${usd(e.sound)}` : ""}). ${e.note}`;
    run.disabled = !!S.running;
  } catch (err) { $("finest").textContent = (err as Error).message; }
}
let finEstimate: any = null;
["finres", "finsound"].forEach((id) => $(id).addEventListener("change", renderFinish));
$("finrun").addEventListener("click", () => {
  const p = project()!, e = finEstimate;
  const snd = $<HTMLInputElement>("finsound").checked;
  const total = e.usd - (snd ? 0 : e.sound);
  startJob("finish", {
    project: p.name, resolution: $<HTMLSelectElement>("finres").value, prompt: $<HTMLTextAreaElement>("finprompt").value,
    sound: snd ? undefined : false, soundPrompt: $<HTMLInputElement>("finsoundprompt").value || undefined,
  }, {
    title: `Finish ${p.name} at ${e.resolution}`,
    html: `<div class="cost">${usd(total)}</div>
      <p>${e.shots.map((s: any) => `${s.id}: ${s.seconds.toFixed(2)} s → billed ${s.billedS} s = ${usd(s.usd)}`).join("<br>")}${snd ? `<br>sound (mirelo sfx 2.0): ${usd(e.sound)}` : ""}</p>
      <p class="muted">minimax/h3-max/3d-to-video, one call per shot, joined frame-exact. ${e.note} Takes about 1 minute per shot.</p>`,
    over3: total > 3,
  });
});

// ---------- stage ----------
let shownFrame = "";
function renderView(force = false) {
  const view = $("view"), p = project();
  $("looklabel").style.display = ui.view === "preview" ? "" : "none";
  if (!p) { view.replaceChildren(h("div", { className: "empty" }, "Pick a room and a product, then compose a project (steps 1–3).")); shownFrame = ""; return; }
  if (ui.view === "preview") {
    if (!p.hasShots) { view.replaceChildren(h("div", { className: "empty" }, "No shots yet: ask the director or add shots (step 4).")); shownFrame = ""; return; }
    const src = `/studio.html?scene=${p.name}&shots=${p.name}&look=${$<HTMLSelectElement>("look").value}`;
    if (!force && shownFrame === src) return;
    shownFrame = src;
    view.replaceChildren(h("iframe", { src: `${src}&t=${Date.now()}` }));
    return;
  }
  shownFrame = "";
  if (ui.view === "raw") {
    const figs = [p.raw && fig("Raw grey-box render: what the finish model follows", p.raw), p.rawPhoto && fig("Raw photo-look render", p.rawPhoto)].filter(Boolean) as HTMLElement[];
    view.replaceChildren(figs.length ? h("div", { className: "vids" }, ...figs) : h("div", { className: "empty" }, "No raw render yet (step 5)."));
    return;
  }
  const f = [...p.finishes].sort((a, b) => ["1080P", "768P", "480P"].indexOf(a.resolution) - ["1080P", "768P", "480P"].indexOf(b.resolution))[0];
  if (!f) { view.replaceChildren(h("div", { className: "empty" }, "Not finished yet (step 6).")); return; }
  const r = f.report ?? {};
  const kv = h("div", { className: "kv" },
    ...[["resolution", f.resolution], ["cuts exact", r.cutsExact === undefined ? "?" : r.cutsExact ? "yes (offset 0)" : "NO"],
      ["cuts", (r.cuts ?? []).map((c: any) => `${c.expectedFrame}→${c.finishedFrame}`).join(", ") || "single shot"],
      ["estimated cost", r.estCostUsd != null ? usd(r.estCostUsd) : "?"],
      ["shots", (r.shots ?? []).map((s: any) => `${s.id}${s.cached ? " (cache)" : ""}`).join(", ")]].flatMap(([k, v]) => [h("span", {}, k), h("span", {}, String(v))]));
  view.replaceChildren(h("div", { className: "vids" },
    ...[f.proof && fig("Proof: raw | finished, same frames, same cuts", f.proof, true), f.mp4 && fig("Finished ad with sound", f.mp4), f.cuts && figImg("Frames on each side of every cut", f.cuts),
      h("figure", {}, h("figcaption", {}, "Run report"), h("div", { style: "padding:10px" }, kv))].filter(Boolean) as HTMLElement[]));
}
function fig(caption: string, src: string, wide = false) {
  return h("figure", { className: wide ? "wide" : "" }, h("video", { src, controls: true, loop: true, muted: false, preload: "metadata" }), h("figcaption", {}, h("span", {}, caption), h("a", { href: src, download: "" }, "download")));
}
const figImg = (caption: string, src: string) => h("figure", {}, h("img", { src }), h("figcaption", {}, h("span", {}, caption), h("a", { href: src, target: "_blank" }, "open")));
$("look").addEventListener("change", () => renderView());
$("reload").addEventListener("click", () => renderView(true));

// ---------- refresh ----------
function renderHeader() {
  $("spendcalls").textContent = String(S.spend.paidCalls);
  $("spendusd").textContent = usd(S.spend.panelFinishUsd);
  if (!S.running && !ui.job) { $("jobdot").className = "dot"; $("jobtext").textContent = "idle"; }
}
function renderAll() {
  renderHeader(); renderRooms(); renderProducts(); renderProject(); renderShots(); renderRaw(); renderFinish(); renderView();
  document.querySelectorAll<HTMLButtonElement>("#steps button.primary, #direct").forEach((b) => { if (S.running) b.disabled = true; });
}
async function refresh() {
  S = await api<State>("/api/state");
  if (ui.project && !project()) ui.project = "";
  if (!ui.project && S.projects.length) ui.project = S.projects[0].name;
  if (!ui.room && S.rooms.length) ui.room = S.rooms[0].name;
  if (!ui.product) ui.product = S.products.find((p) => p.ready)?.name ?? S.products[0]?.name ?? "";
  if (project() && !ui.brief && project()!.hasShots) await loadBrief();
  renderAll();
}

await refresh();
if (S.running) { ui.job = S.running; $("job").classList.remove("hidden"); pollJob(); }
else if (S.jobs[0]) { ui.job = S.jobs[0].id; $("job").classList.remove("hidden"); pollJob(false); }
