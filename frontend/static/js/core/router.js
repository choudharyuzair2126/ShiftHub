import { session } from "./store.js";

export class Router {
  constructor() {
    this.handlers = new Map();
  }
  on(path, handler) { this.handlers.set(path, handler); return this; }
  navigate(path) { window.location.hash = path.startsWith("#") ? path : `#${path}`; }
  current() {
    const hash = window.location.hash.replace(/^#/, "") || "/";
    const [path, qs = ""] = hash.split("?");
    return { path, params: Object.fromEntries(new URLSearchParams(qs)) };
  }
  async resolve() {
    const { path, params } = this.current();
    let handler = this.handlers.get(path);
    if (!handler) {
      for (const [pattern, h] of this.handlers.entries()) {
        const rx = new RegExp("^" + pattern
          .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          .replace(/:\w+/g, "([^/]+)") + "$");
        const m = path.match(rx);
        if (m) {
          const keys = (pattern.match(/:\w+/g) || []).map(k => k.slice(1));
          const dyn = Object.fromEntries(keys.map((k, i) => {
            let v = m[i + 1];
            try { v = decodeURIComponent(v); } catch { /* keep raw */ }
            return [k, v];
          }));
          handler = (ctx) => h({ ...ctx, params: { ...params, ...dyn } });
          break;
        }
      }
    }
    if (!handler) {
      handler = () => {
        const u = session.user;
        const ctas = u?.is_suspended
          ? `<a href="#/suspended" class="btn btn--primary mt-4">Go to account status</a>`
          : u?.is_deactivated
            ? `<a href="#/deactivated" class="btn btn--primary mt-4">Reactivate account</a>`
            : u?.role === "admin"
          ? `<a href="#/admin" class="btn btn--primary mt-4">Open Admin Panel</a>`
          : u
            ? `<a href="#/dashboard" class="btn btn--primary mt-4">Go to Dashboard</a> <a href="#/jobs" class="btn btn--ghost mt-4">Browse jobs</a>`
            : `<a href="#/" class="btn btn--primary mt-4">Go home</a> <a href="#/jobs" class="btn btn--ghost mt-4">Browse jobs</a>`;
        return `<div class="container section"><div class="empty"><div class="empty__icon">🔍</div><h3>Page not found</h3><p>The page you're looking for doesn't exist.</p><div class="flex gap-2" style="justify-content:center;flex-wrap:wrap">${ctas}</div></div></div>`;
      };
    }
    const html = await handler({ params });
    return { html, path };
  }
}