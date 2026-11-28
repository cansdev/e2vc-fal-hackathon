// Buttons that need a second click: everything that spends money, and deleting.
// The first click turns the button into a warning that says what it costs (or that it deletes); the second click
// within a few seconds goes ahead. A capture listener on the button runs before the button's own click handlers
// and holds the first click back, so the guarded code itself does not change.
export function twoClicks(btn: HTMLButtonElement, o: { armed: () => string; kind?: "paid" | "danger"; ms?: number; when?: () => boolean }) {
  let timer = 0, label = "";
  const disarm = () => {
    clearTimeout(timer);
    if (!btn.classList.contains("armed")) return;
    btn.classList.remove("armed", "paid", "danger");
    if (btn.textContent === btn.dataset.armedText) btn.textContent = label; // unless the page changed it meanwhile
  };
  btn.addEventListener("click", (e) => {
    if (btn.classList.contains("armed")) { disarm(); return; } // second click: let it through
    if (o.when && !o.when()) return;                               // free this time: one click is enough
    e.stopImmediatePropagation();
    e.preventDefault();
    label = btn.textContent ?? "";
    btn.dataset.armedText = o.armed();
    btn.textContent = btn.dataset.armedText;
    btn.classList.add("armed", o.kind ?? "paid");
    timer = window.setTimeout(disarm, o.ms ?? 5000);
  }, true);
  btn.addEventListener("blur", () => setTimeout(disarm, 150));
}

/** "Paid · about $0.80. Click again to go ahead" */
export const paidText = (price: string) => `Paid · ${price}. Click again to go ahead`;
