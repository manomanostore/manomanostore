/* ============================ seller login ============================== */
/* The storefront is seller-only: this page signs sellers in against the
   Sellers sheet (same account they created on "Become a seller"). */
window.SELLER = (function () {
  var KEY = "mm_seller";
  // A sign-in lasts 2 hours (`expires`, set by the server). An expired one — or
  // one saved before sign-ins expired — counts as signed out.
  function current() {
    var s = null;
    try { s = JSON.parse(localStorage.getItem(KEY) || "null"); } catch (e) {}
    if (s && !(s.expires && new Date(s.expires) > new Date())) { logout(); return null; }
    return s;
  }
  function save(s) { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {} }
  function logout() { try { localStorage.removeItem(KEY); } catch (e) {} }
  return { current: current, save: save, logout: logout };
})();

window.SELLERLOGIN = (function () {
  function init() {
    if (SELLER.current()) { location.href = "seller-dashboard.html"; return; }
    var next = new URLSearchParams(location.search).get("next") || "seller-dashboard.html";
    // Sent here because the account was frozen while signed in.
    if (new URLSearchParams(location.search).get("frozen")) msg("Your account has been frozen. Please contact support.", "err");

    document.getElementById("authForm").addEventListener("submit", async function (e) {
      e.preventDefault();
      msg("");
      var raw = document.getElementById("identifier").value;
      var ident = AUTH.loginId(raw);   // email (lowercased) or mobile (digits only)
      var password = document.getElementById("password").value;
      if (!AUTH.isEmail(raw.trim()) && !AUTH.isMobile(raw.trim())) return msg("Please enter a valid email or mobile number.", "err");
      if (!password) return msg("Please enter your password.", "err");
      if (!CONFIG.API_URL) return msg("Sign-in needs the online backend. Please try again later.", "err");

      var btn = document.getElementById("submitBtn");
      btn.disabled = true; btn.textContent = "Signing in…";
      try {
        var passwordHash = await AUTH.hash("seller:" + ident, password);
        var r = await fetch(CONFIG.API_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify({ action: "sellerLogin", identifier: ident, email: ident, passwordHash: passwordHash }) });
        var j = await r.json();
        btn.disabled = false; btn.textContent = "Sign in";
        if (!j.ok) return msg(j.error || "Couldn't sign you in.", "err");
        // First email sign-in of a seller who also has a mobile: link mobile
        // sign-in (needs the password, which only this page has right now).
        if (j.linkPhone && j.seller && AUTH.loginId(j.seller.phone || "").length >= 6) {
          try {
            var phoneHash = await AUTH.hash("seller:" + AUTH.loginId(j.seller.phone), password);
            await fetch(CONFIG.API_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" },
              body: JSON.stringify({ action: "sellerLinkPhone", token: j.token, currentHash: passwordHash, phoneHash: phoneHash }) });
          } catch (e) {}
        }
        j.seller.expires = j.expires;   // 2-hour sign-in (each device has its own)
        SELLER.save(j.seller);
        UI.toast("Welcome back, " + (j.seller.shopName || j.seller.name || "seller") + "!");
        setTimeout(function () { location.href = next; }, 500);
      } catch (x) {
        btn.disabled = false; btn.textContent = "Sign in";
        msg("Can't reach the server right now. Please try again in a moment.", "err");
      }
    });
  }

  function msg(text, kind) {
    var el = document.getElementById("msg");
    el.innerHTML = text ? '<div class="msg '+(kind||"ok")+'">'+UI.esc(text)+'</div>' : "";
  }

  return { init: init };
})();
