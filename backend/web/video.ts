// Video step of the scene page: the preview video (free) and the final video (paid), both playable and
// downloadable here.
//   1. Preview: every frame of the shot plan in flat grey, the exact cameras, cuts and timing. Rendered in THIS
//      browser by the studio page in a hidden frame (web/studio.ts, WebCodecs, deterministic), saved under
//      renders/<scene>/. The same shots and product placement give the same file, so it is rendered once.
//   2. Final: the finish model paints the room and the product over the preview, one call per take (cuts split
//      takes, camera moves do not), joined locally with frame-exact cuts, then sound (server/postprocess/
//      finishShots.ts, started by web/shotsApi.ts). The page shows the references, the description and an
//      estimated price before anything is spent.
import type { PlanSnapshot } from "./shots";

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  Object.assign(n, props);
  n.append(...kids);
  return n;
};
type Res = "480P" | "768P";
interface Prepared { refs: { label: string; url: string }[]; prompt: string; soundPrompt: string; takes: { ids: string[]; seconds: number }[]; seconds: number; cost: { withSound: Record<Res, number>; withoutSound: Record<Res, number> } }
interface Render { name: string; exists: boolean; input: string; mp4: string; json: string; seconds: number; frames: number }

export function createVideoPanel(o: { panel: HTMLElement; plan: () => PlanSnapshot | null; saved: () => Promise<void> }) {
  const style = el("style");
  style.textContent = `
    #video-ui { display: flex; flex-direction: column; gap: 22px; }
    #video-ui section { display: flex; flex-direction: column; gap: 10px; }
    #video-ui h3 { margin: 0; font-size: 15px; display: flex; gap: 8px; align-items: baseline; }
    #video-ui h3 .price { font-size: 11px; font-weight: 600; border-radius: 4px; padding: 1px 6px; }
    #video-ui h3 .free { background: #1d3527; color: var(--ok); }
    #video-ui h3 .paid { background: #3a2f17; color: var(--warn); }
    #video-ui video { width: 100%; border-radius: 8px; background: #000; border: 1px solid var(--line); }
    #video-ui .bar { height: 6px; border-radius: 3px; background: var(--field); overflow: hidden; }
    #video-ui .bar > div { height: 100%; width: 0; background: var(--accent); transition: width .2s; }
    #video-ui .msg { font-size: 12.5px; }
    #video-ui .msg.bad { color: var(--bad); white-space: pre-wrap; }
    #video-ui .msg.warn { color: var(--warn); }
    #video-ui .downloads { display: flex; gap: 8px; flex-wrap: wrap; }
    #video-ui a.dl { display: inline-block; padding: 7px 12px; border-radius: 8px; border: 1px solid var(--line); background: #1c2028; color: var(--text); text-decoration: none; font-size: 13px; }
    #video-ui a.dl:hover { border-color: #3a404a; }
    #video-ui .refs { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    #video-ui .refs figure { margin: 0; display: grid; gap: 4px; }
    #video-ui .refs img { width: 100%; aspect-ratio: 1; object-fit: cover; border-radius: 6px; border: 1px solid var(--line); background: #fff; }
    #video-ui .refs figcaption { font-size: 11.5px; color: var(--dim); }
    #video-ui .seg { display: flex; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
    #video-ui .seg button { flex: 1; border: none; border-radius: 0; padding: 7px; font-size: 12.5px; background: var(--field); }
    #video-ui .seg button.on { background: var(--accent); color: #0b1220; font-weight: 600; }
    #video-ui label.check { display: flex; gap: 8px; align-items: center; font-size: 13px; color: #b9c2cf; }
    #video-ui textarea { min-height: 140px; font-size: 12.5px; }
    #video-ui .locked { opacity: .45; pointer-events: none; }`;
  document.head.append(style);

  // ---- preview ----
  const renderBtn = el("button", { className: "primary", textContent: "Render the preview video" });
  const bar = el("div"), barBox = el("div", { className: "bar", hidden: true }, bar);
  const renderMsg = el("p", { className: "msg" });
  const preview = el("video", { controls: true, hidden: true, preload: "metadata", playsInline: true });
  const previewDl = el("a", { className: "dl", textContent: "Download the preview (.mp4)", hidden: true });
  const shotListDl = el("a", { className: "dl", textContent: "Camera data (.json)", hidden: true });
  const previewBox = el("section", {},
    el("h3", {}, "Preview video", el("span", { className: "price free", textContent: "free" })),
    el("p", { textContent: "Every frame in flat grey: the exact cameras, cuts and timing, without the look. Rendered in this browser, usually under a minute." }),
    renderBtn, barBox, renderMsg, preview, el("div", { className: "downloads" }, previewDl, shotListDl));

  // ---- final ----
  const refs = el("div", { className: "refs" });
  const promptIn = el("textarea", { id: "finishPrompt" });
  const resSeg = el("div", { className: "seg" });
  let res: Res = "768P";
  const resButtons = (["480P", "768P"] as Res[]).map((r) => {
    const b = el("button", { textContent: r === "768P" ? "768p · sharper" : "480p · cheaper" });
    b.addEventListener("click", () => { res = r; showCost(); checkStatus(); });
    resSeg.append(b);
    return { r, b };
  });
  const soundIn = el("input", { type: "checkbox", checked: true, id: "finishSound" });
  const costOut = el("p", { className: "msg" });
  const finishBtn = el("button", { className: "primary", textContent: "Make the final video" });
  const finishMsg = el("p", { className: "msg" });
  const final = el("video", { controls: true, hidden: true, preload: "metadata", playsInline: true });
  const sideIn = el("input", { type: "checkbox", id: "finishSide" });
  const sideRow = el("label", { className: "check", hidden: true }, sideIn, "Side by side with the preview");
  const finalDl = el("a", { className: "dl", textContent: "Download the final video (.mp4)", hidden: true });
  const proofDl = el("a", { className: "dl", textContent: "Side by side (.mp4)", hidden: true });
  const finishBody = el("div", { style: "display:flex;flex-direction:column;gap:10px" },
    el("div", {}, el("h2", { textContent: "Pictures sent with every take" }), refs),
    el("details", {}, el("summary", { textContent: "Description sent with every take" }), promptIn,
      el("p", { className: "cost", textContent: "Says what the grey shapes are. Leave camera words out: the camera comes from the video." })),
    el("div", {}, el("h2", { textContent: "Quality" }), resSeg),
    el("label", { className: "check" }, soundIn, "Add sound (room tone and soft whooshes, no music)"),
    costOut, finishBtn);
  const finishBox = el("section", {},
    el("h3", {}, "Final video", el("span", { className: "price paid", textContent: "paid" })),
    el("p", { textContent: "The finish model paints the real room and product over the preview. Each take is one call, so every camera and cut stays exactly as planned." }),
    finishBody, finishMsg, final, sideRow, el("div", { className: "downloads" }, finalDl, proofDl));

  const empty = el("p", { className: "lead", textContent: "Plan some shots first (step 3)." });
  const ui = el("div", { id: "video-ui" }, empty, previewBox, finishBox);
  o.panel.append(ui);
  for (const type of ["keydown", "keyup"]) o.panel.addEventListener(type, (e) => e.stopPropagation());
  const say = (p: HTMLElement, text: string, kind: "" | "bad" | "warn" = "") => { p.textContent = text; p.className = `msg${kind ? ` ${kind}` : ""}`; };

  let sceneName = "", render: Render | null = null, prepared: Prepared | null = null, rendering = false, polling = 0;
  const fresh = (u: string) => `${u}?t=${Date.now()}`;

  /** What the current plan would render to, without writing anything. */
  async function lookup(dry: boolean): Promise<Render | null> {
    const p = o.plan();
    if (!p) return null;
    const r = await fetch("/api/plan-render", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scene: p.scene, shotList: p.result.shotList, brief: { title: p.brief.title, mood: p.brief.mood, text: p.text }, dry }) });
    const out = await r.json();
    if (!r.ok) throw new Error(out.error);
    return out as Render;
  }

  function showPreview() {
    const has = !!render?.exists;
    preview.hidden = !has;
    previewDl.hidden = shotListDl.hidden = !has;
    if (has) {
      if (!preview.src.includes(render!.mp4)) preview.src = fresh(render!.mp4);
      previewDl.href = render!.mp4;
      previewDl.download = `${sceneName}-preview-${render!.name}.mp4`;
      shotListDl.href = render!.json;
      shotListDl.download = `${sceneName}-cameras-${render!.name}.json`;
    } else preview.removeAttribute("src");
    renderBtn.textContent = has ? "Render again" : "Render the preview video";
    renderBtn.hidden = has;
    finishBody.classList.toggle("locked", !has);
    if (!has && !rendering) say(renderMsg, render ? "Not rendered yet for these shots." : "");
  }
  function showCost() {
    for (const { r, b } of resButtons) b.classList.toggle("on", r === res);
    if (!prepared) { costOut.textContent = ""; finishBtn.textContent = "Make the final video"; return; }
    const usd = (soundIn.checked ? prepared.cost.withSound : prepared.cost.withoutSound)[res];
    const n = prepared.takes.length;
    say(costOut, `${n} take${n === 1 ? "" : "s"}, ${prepared.seconds.toFixed(1)} s. About $${usd.toFixed(2)}: an estimate. Each take is billed for at least 5 s, and most of the price is the two pictures. Usually 1 to 3 minutes; the takes are made at the same time.`, "warn");
    finishBtn.textContent = `Make the final video · about $${usd.toFixed(2)}`;
  }
  soundIn.addEventListener("change", showCost);

  async function refresh() {
    const p = o.plan();
    empty.hidden = !!p;
    previewBox.hidden = finishBox.hidden = !p;
    if (!p) return;
    try {
      render = await lookup(true);
      showPreview();
      prepared = null;
      refs.replaceChildren();
      if (render?.exists) {
        const r = await fetch("/api/finish/prepare", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scene: p.scene, name: render.name }) });
        const out = await r.json();
        if (!r.ok) { say(finishMsg, out.error, "bad"); finishBtn.disabled = true; }
        else {
          prepared = out as Prepared;
          finishBtn.disabled = false;
          if (!promptIn.dataset.edited) promptIn.value = prepared.prompt;
          refs.replaceChildren(...prepared.refs.map((x) => el("figure", {}, el("img", { src: x.url, alt: x.label, loading: "lazy" }), el("figcaption", { textContent: x.label }))));
          say(finishMsg, "");
        }
      }
      showCost();
      await checkStatus();
    } catch (e) { say(renderMsg, String((e as Error).message ?? e), "bad"); }
  }
  promptIn.addEventListener("input", () => (promptIn.dataset.edited = "1"));

  // ---- rendering the preview in a hidden studio frame ----
  renderBtn.addEventListener("click", async () => {
    if (rendering) return;
    rendering = true;
    renderBtn.disabled = true;
    barBox.hidden = false;
    bar.style.width = "0";
    say(renderMsg, "Loading the room…");
    let frameEl: HTMLIFrameElement | null = null, onMsg: ((e: MessageEvent) => void) | null = null, timer = 0;
    try {
      await o.saved(); // the product's latest position is in scene.json
      const r = await lookup(false);
      if (!r) throw new Error("plan some shots first");
      render = r;
      if (!r.exists) {
        await new Promise<void>((ok, fail) => {
          const watchdog = () => { clearTimeout(timer); timer = window.setTimeout(() => fail(new Error("The render stopped answering. Try again.")), 90_000); };
          onMsg = (e: MessageEvent) => {
            const m = e.data as { source?: string; name?: string; type?: string; frame?: number; total?: number; error?: string };
            if (e.origin !== location.origin || m?.source !== "coverage-studio" || m.name !== r.name) return;
            watchdog();
            if (m.type === "progress") { bar.style.width = `${(100 * (m.frame ?? 0)) / (m.total || 1)}%`; say(renderMsg, `Rendering frame ${m.frame} of ${m.total}…`); }
            else if (m.type === "done") ok();
            else if (m.type === "error") fail(new Error(m.error ?? "the render failed"));
          };
          window.addEventListener("message", onMsg);
          watchdog();
          frameEl = el("iframe", { src: `/studio.html?${new URLSearchParams({ scene: sceneName, plan: r.input, name: r.name, look: "grey", export: "1" })}`, title: "preview renderer" });
          frameEl.setAttribute("aria-hidden", "true");
          frameEl.style.cssText = "position:fixed;left:-4000px;top:0;width:1304px;height:860px;border:0;opacity:0;pointer-events:none";
          document.body.append(frameEl);
        });
        render = { ...r, exists: true };
      }
      bar.style.width = "100%";
      say(renderMsg, `Done: ${r.frames} frames, ${r.seconds.toFixed(1)} s.`);
      preview.src = fresh(r.mp4);
      await refresh();
    } catch (e) {
      say(renderMsg, String((e as Error).message ?? e), "bad");
    } finally {
      clearTimeout(timer);
      if (onMsg) window.removeEventListener("message", onMsg);
      (frameEl as HTMLIFrameElement | null)?.remove();
      rendering = false;
      renderBtn.disabled = false;
      setTimeout(() => (barBox.hidden = true), 800);
    }
  });

  // ---- the final video ----
  function showFinal(out: { video: string; proof: string; cutsExact?: boolean; estCostUsd?: number; takes?: { cached: boolean }[]; notes?: string[] } | null) {
    final.hidden = finalDl.hidden = proofDl.hidden = sideRow.hidden = !out;
    if (!out) { final.removeAttribute("src"); return; }
    const want = sideIn.checked ? out.proof : out.video;
    if (!final.src.includes(want)) final.src = fresh(want);
    finalDl.href = out.video; finalDl.download = `${sceneName}-final-${res}.mp4`;
    proofDl.href = out.proof; proofDl.download = `${sceneName}-side-by-side-${res}.mp4`;
    const cached = out.takes?.every((t) => t.cached);
    say(finishMsg, `Final video ready${out.cutsExact === false ? "; a cut moved, see the side-by-side" : ", every cut on its frame"}.${cached ? " (Replayed from earlier calls, nothing spent this time.)" : ""}${out.notes?.length ? `\n${out.notes.join("\n")}` : ""}`);
  }
  let lastDone: Parameters<typeof showFinal>[0] = null;
  sideIn.addEventListener("change", () => showFinal(lastDone));
  async function checkStatus() {
    clearTimeout(polling);
    if (!render?.exists) { showFinal(null); return; }
    const q = new URLSearchParams({ scene: sceneName, name: render.name, res });
    const st = await fetch(`/api/finish/status?${q}`).then((r) => r.json()).catch(() => null);
    if (!st) return;
    finishBtn.disabled = st.state === "running" || !prepared;
    if (st.state === "running") {
      const m = Math.floor(st.elapsedS / 60), s = String(st.elapsedS % 60).padStart(2, "0");
      say(finishMsg, `Making the final video… ${m}:${s}. Usually 1 to 3 minutes. You can keep working; this page checks back.`);
      polling = window.setTimeout(checkStatus, 2000);
    } else if (st.state === "done") { lastDone = st; showFinal(st); }
    else if (st.state === "error") { lastDone = null; showFinal(null); say(finishMsg, `${st.error}${st.log ? `\n${st.log}` : ""}`, "bad"); }
    else { lastDone = null; showFinal(null); }
  }
  finishBtn.addEventListener("click", async () => {
    if (!render?.exists || !prepared) return;
    finishBtn.disabled = true;
    say(finishMsg, "Starting…");
    const r = await fetch("/api/finish", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      scene: sceneName, name: render.name, resolution: res, prompt: promptIn.value, sound: soundIn.checked, soundPrompt: prepared.soundPrompt,
      demo: new URLSearchParams(location.search).has("replay"),
    }) });
    const out = await r.json();
    if (!r.ok) { finishBtn.disabled = false; return say(finishMsg, out.error, "bad"); }
    await checkStatus();
  });

  let changeTimer = 0;
  return {
    load(name: string) {
      sceneName = name;
      render = null; prepared = null; lastDone = null;
      delete promptIn.dataset.edited;
      preview.removeAttribute("src");
      showFinal(null);
      say(renderMsg, ""); say(finishMsg, "");
      refresh();
    },
    /** The shots or the product changed: the preview may no longer match them. */
    planChanged() { clearTimeout(changeTimer); changeTimer = window.setTimeout(refresh, 500); },
  };
}
