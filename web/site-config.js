// Host-aware wiring for the public site. On the production domain the portal
// lives at /portal/ and the API is the Supabase Edge Function (cross-origin,
// CORS-allowlisted). Any other host (local harness) keeps the /app/ portal and
// same-origin defaults.
(function () {
  "use strict";
  var onProd = /(^|\.)primegames\.co\.tz$/.test(location.hostname);
  window.PG_PORTAL_BASE = onProd ? "/portal/" : "/app/index.html";
  if (onProd) {
    window.PG_API_BASE = "https://poaxanthiifatydqbnqq.supabase.co/functions/v1/app";
  }
  document.addEventListener("DOMContentLoaded", function () {
    var targets = {
      account: window.PG_PORTAL_BASE,
      admin: onProd ? "/admin/login" : "/app/index.html#/admin",
      rules: window.PG_PORTAL_BASE + "#/rules",
    };
    document.querySelectorAll("[data-pg-link]").forEach(function (a) {
      var href = targets[a.getAttribute("data-pg-link")];
      if (href) a.setAttribute("href", href);
    });
  });
})();