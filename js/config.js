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

/* Loading bar. A thin bar slides across the top of the page whenever someone is
   waiting: a request to the backend that they started (a tap, a form, opening a
   page) and that takes more than a moment, or a tap on a link to another page.
   Background checks (chat, notifications, visitor logging) never show it, so it
   doesn't flicker on its own. window.MMLOAD.start()/done() for anything else. */
(function () {
  if (window.MMLOAD) return;
  var bar = null, active = 0, showT = 0, trickle = 0, hideT = 0, width = 0, lastAct = 0, born = Date.now();
  var QUIET = /"(?:action|op)"\s*:\s*"(?:logVisit|walletFeed|visitorBadge|chatList|chatThread|sellerChat|logout)"/;
  function el() {
    if (bar) return bar;
    if (!document.body) return null;
    var st = document.createElement("style");
    st.textContent = "#mmLoad{position:fixed;left:0;top:0;height:3px;width:0;z-index:2147483000;pointer-events:none;opacity:0;" +
      "background:linear-gradient(90deg,#43cdb4,#b6e94f);box-shadow:0 0 8px rgba(67,205,180,.7);border-radius:0 3px 3px 0;" +
      "transition:width .25s ease,opacity .3s ease}#mmLoad.on{opacity:1}" +
      "#mmLoad::after{content:'';position:absolute;right:0;top:0;height:100%;width:80px;background:linear-gradient(90deg,transparent,rgba(255,255,255,.8));animation:mmLoadGlow 1s linear infinite}" +
      "@keyframes mmLoadGlow{0%{opacity:.2}50%{opacity:1}100%{opacity:.2}}" +
      "#mmPageLoad{position:fixed;left:50%;top:50%;z-index:2147482999;pointer-events:none;opacity:0;transform:translate(-50%,-50%) scale(.92);" +
      "transition:opacity .2s ease,transform .2s ease;display:flex;flex-direction:column;align-items:center;gap:12px;padding:22px 30px;min-width:150px;" +
      "background:rgba(255,255,255,.97);border:1px solid #e7ebf2;border-radius:18px;box-shadow:0 14px 40px rgba(22,35,63,.18);font:600 14px system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#16233f}" +
      "#mmPageLoad.on{opacity:1;transform:translate(-50%,-50%) scale(1)}" +
      "#mmPageLoad i{width:42px;height:42px;border-radius:50%;border:4px solid #e7ebf2;border-top-color:#43cdb4;border-right-color:#16233f;animation:mmSpin .75s linear infinite}" +
      "@keyframes mmSpin{to{transform:rotate(360deg)}}" +
      "@media (prefers-reduced-motion:reduce){#mmLoad,#mmLoad::after{transition:none;animation:none}#mmPageLoad i{animation-duration:2s}}";
    document.head.appendChild(st);
    bar = document.createElement("div"); bar.id = "mmLoad"; bar.setAttribute("aria-hidden", "true");
    document.body.appendChild(bar);
    return bar;
  }
  function set(w) { width = w; var b = el(); if (b) b.style.width = w + "%"; }
  function show() {
    var b = el(); if (!b) return;
    clearTimeout(hideT); b.style.transition = "none"; set(0); void b.offsetWidth; b.style.transition = "";
    b.classList.add("on"); set(18);
    clearInterval(trickle);
    trickle = setInterval(function () { if (width < 90) set(width + (90 - width) * 0.12); }, 300);   // eases towards 90%
  }
  function start(delay) {
    active++;
    if (active > 1 || showT || (bar && bar.classList.contains("on"))) return;
    showT = setTimeout(function () { showT = 0; if (active > 0) show(); }, delay == null ? 250 : delay);
  }
  function done() {
    active = Math.max(0, active - 1);
    if (active) return;
    clearTimeout(showT); showT = 0;
    if (!bar || !bar.classList.contains("on")) return;
    clearInterval(trickle); set(100);
    hideT = setTimeout(function () { bar.classList.remove("on"); setTimeout(function () { if (!active) set(0); }, 300); }, 220);
  }
  // Centered "Loading…" card for a page / view that has nothing to show yet.
  var card = null, pageN = 0, pageT = 0;
  function cardEl() {
    if (card) return card;
    if (!el()) return null;   // also adds the styles
    card = document.createElement("div"); card.id = "mmPageLoad"; card.setAttribute("role", "status");
    document.body.appendChild(card);
    return card;
  }
  function pageStart(delay) {
    pageN++;
    if (pageN > 1 || pageT) return;
    pageT = setTimeout(function () {
      pageT = 0; if (!pageN) return;
      var c = cardEl(); if (!c) return;
      var hi = (document.documentElement.lang || "").indexOf("hi") === 0 || (function () { try { return localStorage.getItem("mm_lang") === "hi"; } catch (e) { return false; } })();
      c.innerHTML = "<i></i><span>" + (hi ? "लोड हो रहा है…" : "Loading…") + "</span>";
      c.classList.add("on");
    }, delay == null ? 350 : delay);
  }
  function pageDone() {
    pageN = Math.max(0, pageN - 1);
    if (pageN) return;
    clearTimeout(pageT); pageT = 0;
    if (card) card.classList.remove("on");
  }
  window.MMLOAD = { start: start, done: done, pageStart: pageStart, pageDone: pageDone };

  // Requests the person is waiting for: started while the page opens or soon after they did something.
  ["pointerdown", "keydown", "submit"].forEach(function (t) { document.addEventListener(t, function () { lastAct = Date.now(); }, true); });
  var prev = window.fetch;
  if (prev && !prev.__mmLoad) {
    var f = function (url, opts) {
      var api = window.CONFIG && CONFIG.API_URL, u = String(url && url.url || url || "");
      var body = opts && typeof opts.body === "string" ? opts.body : "";
      var now = Date.now(), waiting = now - born < 6000 || now - lastAct < 2500;
      if (!api || u.indexOf(api) !== 0 || !waiting || QUIET.test(body)) return prev.apply(this, arguments);
      start();
      var p = prev.apply(this, arguments);
      p.then(done, done);
      return p;
    };
    f.__mmRetry = prev.__mmRetry; f.__mmLoad = true;
    window.fetch = f;
  }

  // Tapping a link to another page of the site: show the bar until it opens.
  document.addEventListener("click", function (e) {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target.closest && e.target.closest("a[href]");
    if (!a || (a.target && a.target !== "_self") || a.hasAttribute("download")) return;
    var href = a.getAttribute("href") || "";
    if (!href || href.charAt(0) === "#" || /^(javascript|mailto|tel|sms|whatsapp):/i.test(href)) return;
    try {
      var to = new URL(a.href, location.href);
      if (to.origin !== location.origin) return;
      if (to.pathname === location.pathname && to.search === location.search) return;   // same page (hash link)
    } catch (x) { return; }
    start(0); pageStart();
    setTimeout(function () { done(); pageDone(); }, 8000);   // never stuck if the page didn't change
  });
  // Coming back with the Back button (page restored from cache): no bar.
  window.addEventListener("pageshow", function (e) {
    if (!e.persisted) return;
    if (bar) { active = 0; clearInterval(trickle); bar.classList.remove("on"); set(0); }
    pageN = 1; pageDone();
  });
})();

/* Saved seller-dashboard data (mm_sdc_*) belongs to whoever is signed in: when
   no seller is signed in on this device any more (logged out, session ended),
   delete it so the next person can't see it. */
(function () {
  try {
    var s = JSON.parse(localStorage.getItem("mm_seller") || "null");
    if (s && s.token && s.expires && new Date(s.expires) > new Date()) return;
    for (var i = localStorage.length - 1; i >= 0; i--) { var k = localStorage.key(i); if (k && k.indexOf("mm_sdc_") === 0) localStorage.removeItem(k); }
  } catch (e) {}
})();
