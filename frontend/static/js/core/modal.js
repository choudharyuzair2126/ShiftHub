// Shared modal identity + global guards (Escape-to-close, body scroll lock).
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
export function closeModalIfCurrent(el) {
  if (!isModalCurrent(el)) return false;
  document.getElementById("modal-root").innerHTML = "";
  return true;
}
export function anyModalOpen() {
  return !!currentModalEl();
}
export function currentPath() {
  return window.location.hash.replace(/^#/, "").split("?")[0] || "/";
}

let installed = false;
export function installModalGuards() {
  if (installed) return;
  installed = true;
  const root = document.getElementById("modal-root");
  if (!root) return;
  let savedOverflow = null;
  const syncScrollLock = () => {
    if (currentModalEl()) {
      if (savedOverflow === null) {
        savedOverflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";
      }
    } else if (savedOverflow !== null) {
      document.body.style.overflow = savedOverflow;
      savedOverflow = null;
    }
  };
  new MutationObserver(syncScrollLock).observe(root, { childList: true });
  syncScrollLock();
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const backdrop = currentModalEl();
    if (!backdrop) return;
    // Clicking the backdrop itself runs each modal's own close path, so
    // dirty-draft confirms and mid-submit guards apply to Escape too.
    backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}
