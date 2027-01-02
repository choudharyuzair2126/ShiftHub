// Shared modal identity + global guards (Escape-to-close, body scroll
// lock, dialog semantics, focus trap/restore) and a small a11y pass
// for dynamically rendered markup (label association, icon-button
// names). Views render raw HTML strings, so these invariants are
// enforced centrally here instead of in every template.
//
// Identity: capture the backdrop element right after a modal is rendered.
// If that exact node is no longer connected, the modal was closed or
// replaced meanwhile, so a late async completion must not close (or
// resurrect over) whatever is open now.
export function currentModalEl() {
  return document.querySelector("#modal-root .modal-backdrop");
}
export function isModalCurrent(el) {
  return !!el && el.isConnected && currentModalEl() === el;
}
export function anyModalOpen() {
  return !!currentModalEl();
}
export function currentPath() {
  return window.location.hash.replace(/^#/, "").split("?")[0] || "/";
}

let labelSeq = 0;
// Associate `<div class="field"><label>X</label><input></div>` pairs
// (no for/id anywhere in the templates) and name placeholder-only
// controls, so screen readers announce every field. Only scans the
// subtree that was just added, never the whole document per mutation.
function enhanceA11y(scope) {
  if (!scope || scope.nodeType !== 1) return;
  const fields = scope.matches?.(".field") ? [scope]
    : [...scope.querySelectorAll(".field")];
  for (const field of fields) {
    const label = field.querySelector(":scope > label");
    if (!label || label.htmlFor || label.querySelector("input, select, textarea")) continue;
    const control = field.querySelector("input:not([type=hidden]), select, textarea");
    if (!control) continue;
    if (!control.id) control.id = `field-${++labelSeq}`;
    label.htmlFor = control.id;
  }
  const controls = scope.matches?.("input, select, textarea") ? [scope]
    : [...scope.querySelectorAll("input, select, textarea")];
  for (const control of controls) {
    if (control.type === "hidden" || control.getAttribute("aria-label")
        || control.getAttribute("aria-labelledby")) continue;
    if (control.labels && control.labels.length) continue;
    if (control.closest("label")) continue;
    const hint = control.getAttribute("placeholder");
    if (hint) control.setAttribute("aria-label", hint.replace(/…$/, ""));
  }
  // Icon-only close buttons (✕) get an accessible name.
  const buttons = scope.matches?.("button") ? [scope]
    : [...scope.querySelectorAll("button")];
  for (const btn of buttons) {
    if (!btn.getAttribute("aria-label") && btn.textContent.trim() === "✕") {
      btn.setAttribute("aria-label", "Close");
    }
  }
}

const FOCUSABLE = "a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), "
  + "select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

let installed = false;
export function installModalGuards() {
  if (installed) return;
  installed = true;
  const root = document.getElementById("modal-root");
  if (!root) return;
  let savedOverflow = null;
  let savedFocus = null; // element that opened the modal, for restore
  let activeBackdrop = null;

  const syncModal = () => {
    const backdrop = currentModalEl();
    if (backdrop) {
      if (savedOverflow === null) {
        savedOverflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";
      }
      if (backdrop !== activeBackdrop) {
        // New (or replaced) modal: remember the opener only when focus
        // is outside the modal root (a loading->content swap must not
        // overwrite it with a node that is about to be disconnected).
        if (!root.contains(document.activeElement)
            && document.activeElement !== document.body) {
          savedFocus = document.activeElement;
        }
        activeBackdrop = backdrop;
        const dialog = backdrop.querySelector("[data-modal]") || backdrop;
        dialog.setAttribute("role", "dialog");
        dialog.setAttribute("aria-modal", "true");
        const heading = dialog.querySelector("h1, h2, h3");
        if (heading) {
          if (!heading.id) heading.id = `modal-title-${++labelSeq}`;
          dialog.setAttribute("aria-labelledby", heading.id);
        } else if (!dialog.getAttribute("aria-label")) {
          dialog.setAttribute("aria-label", "Dialog");
        }
        if (!dialog.hasAttribute("tabindex")) dialog.setAttribute("tabindex", "-1");
        enhanceA11y(backdrop);
        // Move focus inside unless the view already focused a field.
        if (!backdrop.contains(document.activeElement)) {
          const first = dialog.querySelector(
            "input:not([disabled]):not([type=hidden]):not([type=file]), select:not([disabled]), textarea:not([disabled])")
            || dialog.querySelector(FOCUSABLE);
          (first || dialog).focus({ preventScroll: true });
        }
      }
    } else {
      if (savedOverflow !== null) {
        document.body.style.overflow = savedOverflow;
        savedOverflow = null;
      }
      if (activeBackdrop) {
        activeBackdrop = null;
        if (savedFocus && savedFocus.isConnected) {
          savedFocus.focus({ preventScroll: true });
        }
        savedFocus = null;
      }
    }
  };
  new MutationObserver(syncModal).observe(root, { childList: true });
  syncModal();

  // Label/icon-name pass for every dynamically rendered subtree.
  enhanceA11y(document.body);
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      for (const node of m.addedNodes) enhanceA11y(node);
    }
  }).observe(document.body, { childList: true, subtree: true });

  document.addEventListener("keydown", (e) => {
    const backdrop = currentModalEl();
    if (!backdrop) return;
    if (e.key === "Escape") {
      // Clicking the backdrop itself runs each modal's own close path, so
      // dirty-draft confirms and mid-submit guards apply to Escape too.
      backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      return;
    }
    if (e.key !== "Tab") return;
    // Focus trap: Tab wraps inside the open dialog.
    const dialog = backdrop.querySelector("[data-modal]") || backdrop;
    const items = [...dialog.querySelectorAll(FOCUSABLE)]
      .filter(el => el.offsetParent !== null || el === document.activeElement || el.classList.contains("visually-hidden"));
    if (!items.length) { e.preventDefault(); dialog.focus(); return; }
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first
        || !dialog.contains(document.activeElement))) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && (document.activeElement === last
        || !dialog.contains(document.activeElement))) {
      e.preventDefault(); first.focus();
    }
  });
}
