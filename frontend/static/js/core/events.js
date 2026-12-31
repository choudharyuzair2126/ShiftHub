// Tiny app-wide event bus: surfaces that change data another open
// surface is showing (AI assistant post/apply, block/unblock) announce
// it here so the visible page updates live instead of needing a
// manual refresh. Listeners must session/route-guard themselves.
export const EVENTS = {
  jobPosted: "shifthub:job-posted",
  applicationCreated: "shifthub:application-created",
  blockChanged: "shifthub:block-changed",
};

export function emit(name, detail = {}) {
  window.dispatchEvent(new CustomEvent(name, { detail }));
}

export function on(name, handler) {
  window.addEventListener(name, handler);
  return () => window.removeEventListener(name, handler);
}
