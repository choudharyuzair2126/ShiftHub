// Boot config — loaded as a classic (blocking) script in <head> before
// the app module, so the API base and theme are set before first paint.
// Kept external (not inline) so the site can ship a strict CSP
// (script-src 'self') from vercel.json.
//
// API base URL — this is the ONLY place you change between environments.
// Locally: empty ("") so the browser hits the same origin (FastAPI).
// Production: the Render backend URL.
(function () {
  var host = window.location.hostname;
  if (host === "localhost" || host === "127.0.0.1") {
    window.SHIFTHUB_API_BASE = ""; // local dev: same-origin FastAPI
  } else if (host === "shifthub1.vercel.app") {
    window.SHIFTHUB_API_BASE = "https://shifthub-s98x.onrender.com/"; // production
  } else {
    // Preview/staging/unknown host: never silently talk to the
    // production database. Same-origin placeholder + loud warning.
    window.SHIFTHUB_API_BASE = "";
    window.SHIFTHUB_CONFIG_WARNING = "ShiftHub API is not configured for host \"" + host +
      "\" — using same-origin. Set SHIFTHUB_API_BASE for this environment.";
    if (window.console) console.warn(window.SHIFTHUB_CONFIG_WARNING);
    document.addEventListener("DOMContentLoaded", function () {
      var bar = document.createElement("div");
      bar.setAttribute("role", "alert");
      bar.style.cssText = "position:fixed;left:0;right:0;bottom:0;z-index:99999;background:#b45309;color:#fff;padding:.6rem 1rem;font:600 .85rem sans-serif;text-align:center";
      bar.textContent = "⚠ " + window.SHIFTHUB_CONFIG_WARNING;
      document.body.appendChild(bar);
    });
  }
  try {
    var t = localStorage.getItem("sh_theme");
    document.documentElement.setAttribute("data-theme", t === "dark" ? "dark" : "light");
  } catch (e) { /* storage unavailable: keep the light default */ }
})();
