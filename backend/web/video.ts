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
import type { ShotList } from "../shared/scene";
import { paidText, twoClicks } from "./confirm";

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  Object.assign(n, props);
  n.append(...kids);
  return n;
};
type Res = "480P" | "768P";
interface Prepared { refs: { label: string; url: string }[]; prompt: string; soundPrompt: string; takes: { ids: string[]; seconds: number }[]; seconds: number; cost: { withSound: Record<Res, number>; withoutSound: Record<Res, number> } }
// latest: when this exact state has no preview yet, the newest one rendered for the same look (shown as out of date).
interface Render { name: string; exists: boolean; input: string; mp4: string; json: string; seconds: number; frames: number; latest?: { name: string; mp4: string; json: string } | null }

export function createVideoPanel(o: { panel: HTMLElement; plan: () => PlanSnapshot | null; saved: () => Promise<void>; renderColour?: (list: ShotList, onProgress: (frame: number, total: number) => void, look: "colour" | "grey", still?: { frames: number[]; take: (frame: number, jpeg: string) => void }) => Promise<Blob> }) {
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
    #video-ui .refs img[src*="/renders/"] { aspect-ratio: 16 / 9; }
    #video-ui .refs figure { margin: 0; display: grid; gap: 4px; }
    #video-ui .refs img { width: 100%; aspect-ratio: 1; object-fit: cover; border-radius: 6px; border: 1px solid var(--line); background: #fff; }
    #video-ui .refs figcaption { font-size: 11.5px; color: var(--dim); }
    #video-ui .seg { display: flex; border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
    #video-ui .seg button { flex: 1; border: none; border-radius: 0; padding: 7px; font-size: 12.5px; background: var(--field); }
    #video-ui .seg button.on { background: var(--accent); color: #0b1220; font-weight: 600; }
    #video-ui label.check { display: flex; gap: 8px; align-items: center; font-size: 13px; color: #b9c2cf; }
    #video-ui textarea { min-height: 140px; font-size: 12.5px; }
    #video-ui .locked { opacity: .45; pointer-events: none; }
    #video-ui .input { border: 1px solid var(--line); border-radius: 8px; padding: 10px; display: grid; gap: 8px; }
    #video-ui .input h2 { margin: 0; }
    #video-ui .input .num { display: inline-grid; place-items: center; width: 18px; height: 18px; border-radius: 50%; background: var(--accent); color: #0b1220; font-size: 11px; font-weight: 700; margin-right: 6px; }
    #video-ui .refs .pending { aspect-ratio: 1; border: 1px dashed #4a515c; border-radius: 6px; display: grid; place-items: center; text-align: center; padding: 8px; font-size: 11.5px; color: var(--dim); }
    #video-ui .lookNote { font-size: 12.5px; color: #b9c2cf; margin: 0; }`;
  document.head.append(style);

  // ---- preview ----
  // colour: rendered from the splat, so the room (walls, paintings, furniture) is in the video and the finish keeps it.
  // grey: the grey-box mesh only (the older recipe; in a 360 room it holds only the front view).
  let look: "clay" | "splat" | "grey" = o.renderColour ? "clay" : "grey";
  const lookSeg = el("div", { className: "seg" });
  // clay: the splat render made grey and soft (room detail without its colour noise), the product plain grey.
  const lookButtons = ([["clay", "Room in grey"], ["splat", "Room in colour"], ["grey", "Grey box"]] as const).filter(([l]) => l === "grey" || o.renderColour).map(([l, text]) => {
    const b = el("button", { textContent: text });
    b.addEventListener("click", () => { look = l; for (const x of lookButtons) x.b.classList.toggle("on", x.l === look); refresh(); });
    lookSeg.append(b);
    return { l, b };
  });
  for (const x of lookButtons) x.b.classList.toggle("on", x.l === look);
  const LOOK_NOTE = {
    clay: "The room as you see it here, in soft grey: walls, paintings and furniture are there, the splat's colour noise is not. Recommended.",
    splat: "The room as you see it here, colour noise included. The final video tends to copy the noise.",
    grey: "Only the room's rough mesh. In a 360 room most views are empty grey.",
  } as const;
  const LOOK_NAME = { clay: "Room in grey", splat: "Room in colour", grey: "Grey box" } as const;
  const lookNote = el("p", { className: "lookNote" });
  const renderBtn = el("button", { className: "primary", textContent: "Render the preview video" });
  const bar = el("div"), barBox = el("div", { className: "bar", hidden: true }, bar);
  const renderMsg = el("p", { className: "msg" });
  const preview = el("video", { controls: true, hidden: true, preload: "metadata", playsInline: true });
  const previewDl = el("a", { className: "dl", textContent: "Download the preview (.mp4)", hidden: true });
  const shotListDl = el("a", { className: "dl", textContent: "Camera data (.json)", hidden: true });
  const previewBox = el("section", {},
    el("h3", {}, "Preview video", el("span", { className: "price free", textContent: "free" })),
    el("p", { textContent: "Every frame through your exact cameras, cuts and timing, rendered in this browser. Pick how the room looks in it:" }),
    lookSeg, lookNote, renderBtn, barBox, renderMsg, preview, el("div", { className: "downloads" }, previewDl, shotListDl));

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
  const num = (n: number, text: string) => el("h2", {}, el("span", { className: "num", textContent: String(n) }), text);
  const videoIn = el("p", { className: "cost" });
  const refsNote = el("p", { className: "cost" });
  const finishBody = el("div", { style: "display:flex;flex-direction:column;gap:10px" },
    el("div", { className: "input" }, num(1, "Video: your preview above"), videoIn),
    el("div", { className: "input" }, num(2, "Pictures"), refs, refsNote),
    el("div", { className: "input" }, num(3, "Description"),
      el("details", {}, el("summary", { textContent: "Show / edit the text" }), promptIn,
        el("p", { className: "cost", textContent: "Says what the room and product are and to clean up the capture's smears. Leave camera words out: the camera comes from the video." }))),
    el("div", {}, el("h2", { textContent: "Quality" }), resSeg),
    el("label", { className: "check" }, soundIn, "Add sound (room tone and soft whooshes, no music)"),
    costOut, finishBtn);
  const finishBox = el("section", {},
    el("h3", {}, "Final video", el("span", { className: "price paid", textContent: "paid" })),
    el("p", { textContent: "Made from these 3 inputs by one model (MiniMax H3 Max, 3D to video): it keeps the preview's cameras and cuts and paints the room and product photoreal over it. Sound is added after." }),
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
    const r = await fetch("/api/plan-render", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scene: p.scene, shotList: p.result.shotList, brief: { title: p.brief.title, mood: p.brief.mood, text: p.text }, dry, look }) });
    const out = await r.json();
    if (!r.ok) throw new Error(out.error);
    return out as Render;
  }

  function showPreview() {
    const has = !!render?.exists;
    lookNote.textContent = LOOK_NOTE[look];
    videoIn.textContent = has
      ? `The "${LOOK_NAME[look]}" preview in the player above. Switch the look above to send a different one.`
      : `Render the "${LOOK_NAME[look]}" preview first.`;
    refsNote.textContent = look === "clay" ? "The product, then pictures of the room's objects (paintings, furniture) cut from colour frames of the preview, for their colours. They are found when you press the button (about 5 cents)."
      : look === "splat" ? "The product, then frames of the colour preview." : "The product, then one picture of the room.";
    // The player never goes empty after a small change (a nudged product, a light, moved furniture): the last
    // preview of this look stays, marked as out of date. Only a preview of the current state unlocks the final video.
    const old = has ? null : render?.latest ?? null, show = has ? render! : old;
    preview.hidden = !show;
    previewDl.hidden = shotListDl.hidden = !show;
    if (show) {
      if (!preview.src.includes(show.mp4)) preview.src = fresh(show.mp4);
      previewDl.href = show.mp4;
      previewDl.download = `${sceneName}-preview-${show.name}.mp4`;
      shotListDl.href = show.json;
      shotListDl.download = `${sceneName}-cameras-${show.name}.json`;
    } else preview.removeAttribute("src");
    renderBtn.textContent = old ? "Render the preview again" : "Render the preview video";
    renderBtn.hidden = has;
    finishBody.classList.toggle("locked", !has);
    if (!rendering) {
      if (old) say(renderMsg, "This preview is from before your last change (shots, product, lights or furniture). Render it again to use it for the final video.", "warn");
      else say(renderMsg, has ? "" : render ? "Not rendered yet for these shots and this look." : "");
    }
  }
  function showCost() {
    for (const { r, b } of resButtons) b.classList.toggle("on", r === res);
    if (!prepared) { costOut.textContent = ""; finishBtn.textContent = "Make the final video"; return; }
    const usd = (soundIn.checked ? prepared.cost.withSound : prepared.cost.withoutSound)[res];
    const n = prepared.takes.length;
    say(costOut, `${n} take${n === 1 ? "" : "s"}, ${prepared.seconds.toFixed(1)} s. About $${usd.toFixed(2)}: an estimate. Each take is billed for at least 5 s, and every picture sent with it adds to the price. Usually 1 to 3 minutes; the takes are made at the same time.`, "warn");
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
          if (look === "clay") refs.append(el("figure", { className: "objectsPending" }, el("div", { className: "pending", textContent: "+ the room's objects, found when you press the button" }), el("figcaption", { textContent: "paintings, furniture..." })));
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
      if (!r.exists && (look === "splat" || look === "clay")) {
        const p = o.plan()!;
        // Grey preview: also keep true-colour stills (the middle of each shot, at most 4): the final video's
        // pictures of the room's objects are cut out of them.
        const list = p.result.shotList, stills: [number, string][] = [];
        const middles = list.shots.filter((s) => !s.id.endsWith("-in")).map((s) => Math.round(((s.startS + s.endS) / 2) * list.fps)).slice(0, 4);
        const mp4 = await o.renderColour!(list, (f, n) => { bar.style.width = `${(100 * f) / n}%`; say(renderMsg, `Rendering frame ${f} of ${n}…`); }, look === "clay" ? "grey" : "colour",
          look === "clay" ? { frames: middles, take: (f, jpeg) => stills.push([f, jpeg]) } : undefined);
        const post = (ext: string, b: BodyInit) => fetch(`/api/render?scene=${sceneName}&name=${r.name}&ext=${ext}`, { method: "POST", body: b }).then((x) => { if (!x.ok) throw new Error(`could not save the ${ext}`); });
        await post("json", JSON.stringify({ scene: sceneName, look, brief: { title: p.brief.title, mood: p.brief.mood, text: p.text }, shotList: p.result.shotList }, null, 2));
        await post("mp4", mp4);
        for (const [f, jpeg] of stills) await fetch(`/api/render?scene=${sceneName}&name=${r.name}-c${f}&ext=jpg`, { method: "POST", body: await (await fetch(jpeg)).blob() });
        render = { ...r, exists: true };
      } else if (!r.exists) {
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
      say(finishMsg, st.stage === "objects" ? `Finding the room's objects in the colour frames… ${m}:${s}` : `Making the final video… ${m}:${s}. Usually 1 to 3 minutes. You can keep working; this page checks back.`);
      if (st.objects?.length) refs.querySelector(".objectsPending")?.remove();
      if (st.objects?.length && refs.childElementCount < 1 + st.objects.length) for (const ob of st.objects as { object: string; url: string }[]) if (![...refs.querySelectorAll("img")].some((im) => (im as HTMLImageElement).src.endsWith(ob.url))) refs.append(el("figure", {}, el("img", { src: ob.url, alt: ob.object }), el("figcaption", { textContent: ob.object })));
      polling = window.setTimeout(checkStatus, 2000);
    } else if (st.state === "done") { lastDone = st; showFinal(st); }
    else if (st.state === "error") { lastDone = null; showFinal(null); say(finishMsg, `${st.error}${st.log ? `\n${st.log}` : ""}`, "bad"); }
    else { lastDone = null; showFinal(null); }
  }
  twoClicks(finishBtn, { armed: () => paidText(`about ${(prepared ? (soundIn.checked ? prepared.cost.withSound : prepared.cost.withoutSound)[res] : 0).toFixed(2)}`), ms: 6000 });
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
