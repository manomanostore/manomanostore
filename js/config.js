/* =============================================================================
   SITE CONFIG — the ONE place to change brand, colors, currency, backend.
   ============================================================================= */
window.CONFIG = {
  // --- BRAND (placeholder — replace BRAND_NAME with your real store name) ----
  BRAND_NAME: "ManoMano",
  BRAND_TAGLINE: "DIY, home & garden — smarter prices",
  BRAND_SHORT: "ManoMano",          // used for PWA / small spaces

  // --- CURRENCY (USD only, per spec) ---------------------------------------
  CURRENCY_SYMBOL: "$",
  CURRENCY_CODE: "USD",

  // --- GOOGLE SHEETS BACKEND -----------------------------------------------
  // Paste the Apps Script Web App URL here after deploying (see apps-script/README.md).
  // While empty, the site runs fully from /data/products.json and localStorage,
  // so GitHub Pages works immediately. Auth/orders need this URL to persist.
  API_URL: "https://script.google.com/macros/s/AKfycbyU1jP-R0O5z-rMAodXfM8eS4cWR8IPPS3AV8CitwKkg3xT667yiQUGxZhmbg2xYM25/exec",

  // --- MISC -----------------------------------------------------------------
  FREE_SHIPPING_LABEL: "Free shipping",
  SUPPORT_EMAIL: "support@example.com"
};

/* Automatic retry when the backend is busy. Every save on the server waits its
   turn for one lock; a reply flagged { busy: true } means the save was NOT made
   (the turn never came), so sending it again is safe. Up to 3 more tries,
   waiting 2 s, 4 s, then 6 s — the person just sees it take a little longer
   instead of "Server is busy". Only POSTs to the backend are touched. */
(function () {
  if (!window.fetch || window.fetch.__mmRetry) return;
  var raw = window.fetch.bind(window);
  var wrapped = function (url, opts) {
    var api = window.CONFIG && CONFIG.API_URL;
    if (!api || String(url) !== api || !opts || String(opts.method || "").toUpperCase() !== "POST") return raw(url, opts);
    var tries = 0;
    var attempt = function () {
      return raw(url, opts).then(function (res) {
        if (tries >= 3) return res;
        return res.clone().json().then(function (j) {
          if (!j || !j.busy) return res;
          tries++;
          return new Promise(function (ok) { setTimeout(ok, 2000 * tries); }).then(attempt);
        }, function () { return res; });
      });
    };
    return attempt();
  };
  wrapped.__mmRetry = true;
  window.fetch = wrapped;
})();
