/* =============================================================================
   ManoMano — Google Sheets backend (Google Apps Script Web App)
   -----------------------------------------------------------------------------
   Seller-only marketplace. Handles: shop (seller) registration + login,
   the product catalog, carts (with quantities), orders, and the admin panel.

   Sheets (tabs) used — these are the ONLY tables:
     Users       admin logins for the admin panel (superadmin / manager / staff)
     Sellers     shops that register from "Become a seller" and sign in
     Orders      placed orders
     Categories  product categories (one cat_id per product)
     Products    the catalog
     Carts       cart lines (one row per product in a cart, with a quantity)
     Messages    seller ↔ support chat (text, image links, sent/delivered/seen)

   Every tab uses a numeric `id` column: 1, 2, 3, ... New rows get the next
   number (max id + 1) under a script lock, so concurrent requests never clash.

   SETUP (see apps-script/README.md for the full walkthrough):
     1. Create a Google Sheet.
     2. Extensions > Apps Script. Paste this file. Save.
     3. Run `initSheets` once (authorise when asked). Safe to re-run any time:
        it adds missing tabs/columns and formats ID-like columns as text.
     4. Deploy > New deployment > Web app (Execute as: Me, Access: Anyone).
        Copy the Web App URL into js/config.js -> API_URL.
     5. Open  <web app URL>?action=setupAdmin&username=admin&password=admin
        once to create the first admin, then sign in at admin.html.

   SECURITY NOTE: passwords arrive already hashed (SHA-256 + app pepper +
   salt) from the browser — we NEVER receive or store a plaintext password.
   Sellers salt with "seller:<email>", admins with "admin:<username>". Admins
   also get a short-lived random token (only its SHA-256 is stored). This is a
   demo-grade scheme — fine for a learning/portfolio project, not a bank.
   ============================================================================= */

// Optional: raw URL of your published products.json (used only by seedProducts()).
var CATALOG_URL = "";

// Used ONLY by createAdmin() (run from the editor). Clear ADMIN_PASSWORD after.
var ADMIN_USERNAME = "";
var ADMIN_PASSWORD = "";

// Must match PEPPER in js/auth.js — passwords are hashed the same way in both.
var PASSWORD_PEPPER = "toolnest.v1";

// Sign-ins (admin / manager / staff / seller) last 2 hours, then the person
// signs in again. Each sign-in is its own row in the Sessions sheet, so one
// account can be signed in on several devices at the same time.
var SESSION_HOURS = 2;

// TRC20 USDT address sellers send offline wallet deposits to (shown on the
// recharge screen). Change this to your own address.
var USDT_ADDRESS = "TXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX";

// Shown when a frozen seller tries to sign in (or uses an open session).
var FROZEN_MSG = "Your account has been frozen. Please contact support.";

// Currency symbol stored with every wallet transaction (change once here).
var CURRENCY_SYMBOL = "₹";
// Seller account packages live in the "Packages" sheet and are edited by an
// admin/manager in the admin panel (Packages page). These are only the
// starting values, written to the sheet the first time it's empty.
//   product_limit  how many products the shop can hold (0 = no limit)
//   limit_label    what sellers see for the limit (e.g. "1500+"; blank = the number)
//   profit         the seller's profit, % of the product price, on every product
//   price          upgrade cost in $ (paid from the wallet)
//   days           how long a paid package lasts: 365 (1 year) or 730 (2 years)
//   sort           order low → high; the FIRST package is the free default
var DEFAULT_PACKAGES = [
  { key: "silver",  name: "Silver Shop",  product_limit: 200, limit_label: "",      profit: 20, price: 0,    days: 365, sort: 1 },
  { key: "elite",   name: "Elite Shop",   product_limit: 600, limit_label: "",      profit: 35, price: 500,  days: 365, sort: 2 },
  { key: "premium", name: "Premium Shop", product_limit: 0,   limit_label: "1500+", profit: 45, price: 2000, days: 365, sort: 3 }
];
var _pkgCache = null;   // per request
function loadPackages() {
  if (_pkgCache) return _pkgCache;
  var rows = readRows("packages").filter(function (r) { return r.id !== "" && String(r.key || "").trim(); });
  if (!rows.length) {
    var sh = sheet("packages");
    DEFAULT_PACKAGES.forEach(function (d) { var rec = {}; for (var k in d) rec[k] = d[k]; rec.id = nextId(sh); rec.updatedAt = new Date().toISOString(); appendNamed("packages", rec); });
    rows = readRows("packages").filter(function (r) { return r.id !== "" && String(r.key || "").trim(); });
  }
  var list = rows.map(function (r) {
    var limit = Math.max(0, Math.floor(Number(r.product_limit) || 0));
    return { id: Number(r.id) || r.id, key: String(r.key).trim().toLowerCase(), name: String(r.name || r.key),
             limit: limit, label: String(r.limit_label || "").trim() || (limit ? String(limit) : "Unlimited"),
             profit: Math.max(0, Math.min(100, Number(r.profit) || 0)), price: Math.max(0, round2(r.price)),
             days: Math.max(1, Math.floor(Number(r.days) || 365)), sort: Number(r.sort) || 0 };
  }).sort(function (a, b) { return a.sort - b.sort || (Number(a.id) - Number(b.id)); });
  var map = {}; list.forEach(function (p) { map[p.key] = p; });
  _pkgCache = { list: list, map: map, order: list.map(function (p) { return p.key; }) };
  return _pkgCache;
}
function pkgMap() { return loadPackages().map; }
function pkgOrder() { return loadPackages().order; }

// Order workflow. "shipped" is shown as "On the way" in the panels; older
// "received" orders are read as "pending" (see orderRec).
var ORDER_STATUSES = ["pending", "processing", "shipped", "delivered", "cancelled"];

var SHEETS = {
  users:      { name: "Users",      headers: ["id","username","name","passwordHash","role","status","createdAt","updatedAt","lastLoginAt","tokenHash","tokenExpires","staff_code"],
                textCols: ["username","passwordHash","tokenHash","staff_code"] },
  sellers:    { name: "Sellers",    headers: ["id","name","email","phone","status","shopName","shop_status","staff_code","certType","certFront","certBack","shopImageURL","invite","rating","passwordHash","createdAt","updatedAt","tokenHash","tokenExpires","passwordHashPhone","frozen","frozenAt","txPasswordHash","package","package_expires","last_login"],
                textCols: ["phone","email","passwordHash","staff_code","tokenHash","passwordHashPhone","txPasswordHash","package_expires","last_login"] },
  orders:     { name: "Orders",     headers: ["id","userId","identifier","itemsJson","total","status","createdAt",
                                              "seller_id","customer_name","customer_phone","address","note","created_by","updatedAt","paid_amount","paidAt"],
                textCols: ["identifier","customer_phone"] },
  categories: { name: "Categories", headers: ["id","cat_name","seller_profit","cat_img_url","cat_order"] },
  products:   { name: "Products",   headers: ["id","name","cat_id","price","oldPrice","seller_profit","rating","quanitiy","badge","desc","imageUrl_json","status","createdAt","updatedAt"] },
  carts:      { name: "Carts",      headers: ["cart_id","productId","qty","createdAt","updatedAt"],
                textCols: ["cartId","productId"] },
  banners:    { name: "Banners",    headers: ["id","image_url","order","status"] },
  sellerproducts: { name: "SellerProducts", headers: ["id","seller_id","product_id","name","price","profit","qty","status","createdAt","updatedAt"] },
  sessions:     { name: "Sessions",     headers: ["id","kind","user_id","tokenHash","createdAt","expiresAt"],
                  textCols: ["tokenHash","createdAt","expiresAt"] },
  wallet:       { name: "Wallet",       headers: ["id","seller_id","guarantee","total_visitor","updatedAt"] },
  packages:     { name: "Packages",     headers: ["id","key","name","product_limit","limit_label","profit","price","days","sort","updatedAt"] },
  transactions: { name: "Transactions", headers: ["id","seller_id","type","method","amount","currency","account","voucher","status","note","createdAt","updatedAt"] },
  messages:     { name: "Messages",     headers: ["id","seller_id","sender","admin_id","admin_name","text","images_json","status","createdAt","deliveredAt","seenAt","forwarded","editedAt"] },
  bank_accounts: { name: "bank_accounts", headers: ["id","seller_id","cash_on","bank_on","bank_name","bank_acc_name","bank_acc_no","ifsc","usdt_on","usdt_link","usdt_address","createdAt","updatedAt"],
                   textCols: ["bank_acc_no","ifsc"] },
  // One row per device that opened the shop, seller panel or admin panel.
  visitors:     { name: "Visitors",     headers: ["id","visitor_id","area","ip","country","region","city","isp","timezone","device","model","os","browser","screen","language","page","referrer","user","user_agent","createdAt","lastSeen","visits","blocked","blockedAt","remark","fingerprint"],
                  textCols: ["visitor_id","ip","createdAt","lastSeen","fingerprint"] }
};
// Users (admin) columns: 0 id | 1 username | 2 name | 3 passwordHash | 4 role | 5 status | 6 createdAt | 7 updatedAt | 8 lastLoginAt | 9 tokenHash | 10 tokenExpires
var A = { id:0, user:1, name:2, hash:3, role:4, status:5, created:6, updated:7, lastLogin:8, tokenHash:9, tokenExp:10, staffCode:11 };
// Carts columns: 0 id | 1 cartId | 2 productId | 3 name | 4 price | 5 qty | 6 createdAt | 7 updatedAt
var C = { id:0, cart:1, product:2, name:3, price:4, qty:5, created:6, updated:7 };
var ADMIN_ROLES = ["superadmin", "manager", "staff"];
// What each role may call. Blank/legacy role is treated as superadmin.
var PERMS = {
  stats: ADMIN_ROLES, listOrders: ADMIN_ROLES, updateOrder: ADMIN_ROLES,
  listCatalog: ADMIN_ROLES, saveProduct: ["superadmin", "manager"], changePassword: ADMIN_ROLES,   // staff only view products
  deleteProduct: ["superadmin", "manager"], saveCategory: ["superadmin", "manager"],
  deleteCategory: ["superadmin", "manager"], saveVendor: ADMIN_ROLES,
  deleteVendor: ["superadmin", "manager"], importCatalog: ["superadmin", "manager"],
  saveBanner: ["superadmin", "manager"], deleteBanner: ["superadmin", "manager"],
  listWallet: ADMIN_ROLES, walletFeed: ADMIN_ROLES, addTx: ADMIN_ROLES, updateTx: ["superadmin", "manager"], setGuarantee: ADMIN_ROLES, sellerBank: ADMIN_ROLES, sellerBalance: ADMIN_ROLES, saveSellerBank: ADMIN_ROLES, listPackages: ADMIN_ROLES, savePackage: ["superadmin", "manager"],
  listAdmins: ["superadmin"], saveAdmin: ["superadmin"], deleteAdmin: ["superadmin"],
  chatList: ADMIN_ROLES, chatThread: ADMIN_ROLES, chatSend: ADMIN_ROLES, chatDelete: ["superadmin"], chatClear: ["superadmin"], chatForward: ADMIN_ROLES, chatEdit: ADMIN_ROLES, chatImage: ADMIN_ROLES,
  sellerShop: ADMIN_ROLES, placeOrder: ADMIN_ROLES, editOrder: ADMIN_ROLES, deleteOrder: ADMIN_ROLES,
  listVisitors: ["superadmin", "manager"], visitorBadge: ["superadmin", "manager"], blockVisitor: ["superadmin", "manager"], deleteVisitors: ["superadmin"],
  visitorRemark: ["superadmin", "manager"]
};

/* ----------------------------- HTTP handlers ----------------------------- */

function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) || "health";
  try {
    if (action === "getProducts") return ContentService.createTextOutput(publicCatalogJson()).setMimeType(ContentService.MimeType.JSON);
    if (action === "searchShops") return json(searchShops(e.parameter.q));
    if (action === "getShop")     return json(getShop(e.parameter.id));
    if (action === "setupAdmin")  return json(withLock(function () { return setupAdmin(e.parameter || {}); }));
    if (action === "initSheets")  return json(withLock(function () { initSheets(); return { ok: true, message: "Sheets created / updated (columns added)." }; }));
    return json({ ok: true, status: "alive", brand: "ManoMano" });
  } catch (err) {
    return json({ ok: false, error: String(err) });
  }
}

function doPost(e) {
  var body = {};
  try { body = JSON.parse(e.postData.contents || "{}"); } catch (_) {}
  var action = body.action || "";
  try {
    switch (action) {
      case "registerSeller":return json(registerSeller(body));          // uploads first, locks only to write the row
      case "sellerLogin":   return json(withLock(function () { return sellerLogin(body); }));
      case "sellerLinkPhone":return json(withLock(function () { return sellerLinkPhone(body); }));
      case "sellerProfile": return json(sellerUpdateProfile(body));     // uploads first, locks only to write the row
      case "sellerPassword":return json(withLock(function () { return sellerChangePassword(body); }));
      case "sellerProducts":    return json(sellerListProducts(body));
      case "sellerAddProducts": return json(sellerAddProducts(body));   // reads first, locks only for one batched write
      case "sellerRemoveProduct":return json(withLock(function () { return sellerRemoveProduct(body); }));
      case "sellerWallet":   return json(sellerWallet(body));
      case "sellerBank":     return json(sellerBankGet(body));
      case "sellerBankSave": return json(withLock(function () { return sellerBankSave(body); }));
      case "sellerDeposit":  return json(sellerDeposit(body));          // uploads first, locks only to write the row
      case "sellerWithdraw": return json(withLock(function () { return sellerWithdraw(body); }));
      case "sellerChat":     return json(sellerChat(body));
      case "sellerOrders":   return json(sellerOrders(body));
      case "sellerOrderStatus": return json(withLock(function () { return sellerOrderStatus(body); }));
      case "sellerUpgradePackage": return json(withLock(function () { return sellerUpgradePackage(body); }));
      case "sellerChatSend": return json(sellerChatSend(body));
      case "sellerChatImage":return json(sellerChatImage(body));
      case "sellerChatEdit": return json(withLock(function () { return sellerChatEdit(body); }));
      case "saveCart":      return json(withLock(function () { return saveCart(body); }));
      case "getCart":       return json({ ok: true, cart: getCartItems(String(body.cartId || "")) });
      case "createOrder":   return json(withLock(function () { return createOrder(body); }));
      case "getOrders":     return json({ ok: true, orders: getOrders(body.userId) });
      case "logVisit":      return json(logVisit(body));
      case "adminLogin":    return json(withLock(function () { return adminLogin(body); }));
      case "logout":        return json(withLock(function () { return logoutSession(body); }));
      case "admin":         return json(adminCall(body));
      default:              return json({ ok: false, error: "Unknown action: " + action });
    }
  } catch (err) {
    return json({ ok: false, error: String(err) });
  }
}

/* --------------------------- Catalog cache --------------------------------
   The public catalog (categories + products + banners) is what every shop
   visitor and the seller Storehouse load, so it's kept ready in the script
   cache for 2 minutes instead of being rebuilt from three tabs every time.
   Saving or deleting a product, category or banner clears it at once; a change
   typed straight into the Sheet shows within 2 minutes. Stored in pieces
   because one cache entry holds at most 100 KB. */
var CATALOG_CACHE_SECS = 120, CATALOG_PIECE = 30000;   // 30k chars ≤ 90 KB even in UTF-8
function publicCatalogJson() {
  var cache = CacheService.getScriptCache();
  try {
    var meta = String(cache.get("catalog_meta") || "").split("|");
    if (meta.length === 2) {
      var keys = [], n = Number(meta[1]);
      for (var i = 0; i < n; i++) keys.push("catalog_" + meta[0] + "_" + i);
      var got = cache.getAll(keys), out = "";
      for (var k = 0; k < n; k++) { if (got[keys[k]] == null) { out = null; break; } out += got[keys[k]]; }
      if (out) return out;
    }
  } catch (e) {}
  var s = JSON.stringify({ ok: true, categories: readCategories(), products: readProducts(false), banners: readBanners(false) });
  try {
    var ver = String(Date.now()), parts = {}, count = Math.ceil(s.length / CATALOG_PIECE);
    for (var j = 0; j < count; j++) parts["catalog_" + ver + "_" + j] = s.substr(j * CATALOG_PIECE, CATALOG_PIECE);
    cache.putAll(parts, CATALOG_CACHE_SECS);
    cache.put("catalog_meta", ver + "|" + count, CATALOG_CACHE_SECS);
  } catch (e) {}
  return s;
}
function dropCatalogCache() { try { CacheService.getScriptCache().remove("catalog_meta"); } catch (e) {} }

/* ------------------------------ Visitors ---------------------------------- */

// Public: the website reports a visit once per browser session (IP + location
// come from the visitor's browser, since Apps Script can't see the caller's IP).
// The sheet keeps ONE row per device, newest (last seen) at the top: a returning
// device updates its row (latest IP/page/etc., lastSeen, visits + 1) instead of
// adding a new one. A device is matched by its visitor id, by its device
// fingerprint (js/visit.js — the same in every browser and on every network,
// checked together with the country), or by the same IP + user agent + screen
// / IP + device + OS + screen. Older duplicate
// rows of that device are merged into it. Values are trimmed, length-capped and
// defused so a crafted request can't put a formula into the sheet, and one
// visitor id is counted at most once every 10 minutes, which limits flooding.
// Every reply says whether the device is blocked; { check: true } only asks that
// (the website re-checks during a session) without counting a visit.
function logVisit(b) {
  var v = b && b.visit || {};
  var clean = function (x, n) {
    var t = String(x == null ? "" : x).replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, n || 120);
    return /^[=+\-@]/.test(t) ? "'" + t : t;
  };
  var vid = clean(v.visitorId, 40);
  if (!vid) return { ok: false, error: "Missing visitor id." };
  var rec = {
    visitor_id: vid, area: clean(v.area, 20) || "Website", ip: clean(v.ip, 45),
    country: clean(v.country, 60), region: clean(v.region, 80), city: clean(v.city, 80), isp: clean(v.isp, 120),
    timezone: clean(v.timezone, 60), device: clean(v.device, 20), model: clean(v.model, 60), os: clean(v.os, 40),
    browser: clean(v.browser, 40), screen: clean(v.screen, 30), language: clean(v.language, 20),
    page: clean(v.page, 200), referrer: clean(v.referrer, 200), user: clean(v.user, 80),
    user_agent: clean(v.userAgent, 400), fingerprint: /^fp[0-9a-z]{1,20}$/.test(String(v.fingerprint || "")) ? String(v.fingerprint) : "",
    lastSeen: istNow()
  };
  var fk = fpKey(rec.fingerprint, rec.country);
  var blocked = isVisitorBlocked(vid, rec.ip, rec.user_agent, rec.screen, rec.device, rec.os, fk);
  if (b.check) return { ok: true, blocked: blocked };
  // Throttle per visitor id + area + signed-in user, so moving from the shop to
  // the admin/seller panel (or signing in) still updates the row.
  var cache = CacheService.getScriptCache(), ck = "visit_" + Utilities.base64EncodeWebSafe(vid + "|" + rec.area + "|" + rec.user).slice(0, 200);
  if (cache.get(ck)) return { ok: true, skipped: true, blocked: blocked };
  cache.put(ck, "1", 600);
  // A visit is never worth making a seller or admin wait: try the lock briefly
  // and skip this one if the server is busy (the next visit is counted).
  var out0 = withLock(function () {
    var sh = sheet("visitors"), hdr = visitorHeaders(sh), data = sh.getDataRange().getValues();
    var col = function (name) { return hdr.indexOf(name); };
    var cV = col("visitor_id"), cIp = col("ip"), cUa = col("user_agent"), cSc = col("screen"), cL = col("lastSeen"), cC = col("createdAt");
    var cD = col("device"), cOs = col("os"), cBr = col("browser"), key = deviceKey(rec.ip, rec.device, rec.os, rec.screen);
    var cFp = col("fingerprint"), cCo = col("country");
    // Older rows from before "lastSeen" existed: use their first-seen time so the sort below is right.
    var fill = false;
    for (var f = 1; f < data.length; f++) if (data[f][cL] === "" && data[f][cC] !== "") { data[f][cL] = data[f][cC]; fill = true; }
    if (fill) sh.getRange(2, cL + 1, data.length - 1, 1).setNumberFormat("@").setValues(data.slice(1).map(function (r) { return [r[cL]]; }));
    var hits = [];   // sheet row numbers of this device, top to bottom
    for (var i = 1; i < data.length; i++) {
      var r = data[i];
      var sameId = String(r[cV]) === vid;
      // Same device in any browser (Chrome + Safari on one Mac = one row).
      var sameDevice = (rec.ip && rec.user_agent && String(r[cIp]) === rec.ip &&
                        String(r[cUa]) === rec.user_agent && String(r[cSc]) === rec.screen) ||
                       (key && deviceKey(r[cIp], r[cD], r[cOs], r[cSc]) === key) ||
                       (fk && cFp > -1 && fpKey(r[cFp], r[cCo]) === fk);   // another browser / network
      if (sameId || sameDevice) hits.push(i + 1);
    }
    var out;
    if (!hits.length) {
      // New device: insert it as row 2 (newest at the top) instead of
      // appending and re-sorting the whole sheet.
      rec.id = nextId(sh); rec.createdAt = rec.lastSeen; rec.visits = 1;
      sh.insertRowsAfter(1, 1);
      (SHEETS.visitors.textCols || []).forEach(function (name) { if (col(name) > -1) sh.getRange(2, col(name) + 1).setNumberFormat("@"); });
      sh.getRange(2, 1, 1, hdr.length).setValues([hdr.map(function (h) { return rec[h] === undefined || rec[h] === null ? "" : rec[h]; })]);
      out = { ok: true, created: true, blocked: blocked };
    } else {
      // Keep the oldest row (first seen), add up every row's visit count, refresh the rest.
      var keep = hits[0], old = data[keep - 1], visits = 1, cB = col("blocked"), wasBlocked = false;
      hits.forEach(function (n) { visits += Number(data[n - 1][col("visits")]) || 1; if (truthy(data[n - 1][cB])) wasBlocked = true; });
      rec.id = old[col("id")]; rec.createdAt = old[cC] || rec.lastSeen; rec.visits = visits;
      // The admin's remark survives merging (first non-empty one of this device's rows).
      var cR = col("remark");
      if (cR > -1) hits.forEach(function (n) { if (!rec.remark && String(data[n - 1][cR] || "").trim()) rec.remark = data[n - 1][cR]; });
      // Every browser this device has used, the current one first.
      rec.browser = hits.reduce(function (b, n) { return mergeBrowsers(b, data[n - 1][cBr]); }, rec.browser);
      if (wasBlocked && !truthy(old[cB])) { rec.blocked = "1"; rec.blockedAt = istNow(); }
      (SHEETS.visitors.textCols || []).forEach(function (name) { if (col(name) > -1) sh.getRange(keep, col(name) + 1).setNumberFormat("@"); });
      sh.getRange(keep, 1, 1, hdr.length).setValues([hdr.map(function (h, c) { return rec[h] === undefined ? old[c] : rec[h]; })]);
      for (var k = hits.length - 1; k > 0; k--) sh.deleteRow(hits[k]);   // bottom-up so row numbers stay valid
      // A blocked device's IP/visitor id may have changed: refresh the blocked list.
      if (wasBlocked) { cache.remove("visit_blocked"); blocked = true; }
      // Just seen → move this one row to the top (cheap) rather than sorting.
      if (keep > 2) sh.moveRows(sh.getRange(keep + ":" + keep), 2);
      out = { ok: true, updated: true, visits: visits, blocked: blocked };
    }
    return out;
  }, 4000);
  return out0.busy ? { ok: true, skipped: true, blocked: blocked } : out0;
}

// One device = one record, whichever browser it uses: same public IP + device
// type + OS family + screen size (without the pixel ratio, which changes with
// the browser's zoom). Blank when the IP is unknown.
function deviceKey(ip, device, os, screen) {
  ip = String(ip || "").trim(); if (!ip) return "";
  return [ip, String(device || "").trim(), String(os || "").trim().split(" ")[0], String(screen || "").trim().split(" ")[0]].join("|");
}
// Device fingerprint + country: the same phone/computer in any browser, on any
// network (mobile IPs change all the time). The country keeps two identical
// phone models in different countries apart. Blank without both.
function fpKey(fp, country) {
  fp = String(fp || "").trim(); country = String(country || "").trim().toLowerCase();
  return fp && country ? fp + "|" + country : "";
}
// "Chrome 158, Safari 26": `first` stays in front, `more` adds browsers not listed yet.
function mergeBrowsers(first, more) {
  var fam = function (b) { return String(b).replace(/\s+[\d.]+$/, ""); }, out = [];
  String(first || "").split(/\s*,\s*/).concat(String(more || "").split(/\s*,\s*/)).forEach(function (b) {
    if (b && !out.some(function (x) { return fam(x) === fam(b); })) out.push(b);
  });
  return out.slice(0, 5).join(", ");
}
// Rows that belong to the same device (same visitor id or device key) as one
// group each, newest first — so older duplicate rows still show once.
function groupVisitors(rows) {
  var ms = function (x) { var d = x instanceof Date ? x : new Date(x); return isNaN(d) ? 0 : d.getTime(); };
  var seen = function (r) { return ms(r.lastSeen || r.createdAt); };
  var groups = [], byId = {}, byKey = {}, byFp = {};
  rows.slice().sort(function (a, b) { return seen(b) - seen(a); }).forEach(function (r) {
    var vid = String(r.visitor_id || ""), key = deviceKey(r.ip, r.device, r.os, r.screen), fk = fpKey(r.fingerprint, r.country);
    var g = (vid && byId[vid]) || (key && byKey[key]) || (fk && byFp[fk]);
    if (!g) { g = { row: r, ids: [], visits: 0, createdAt: r.createdAt, browser: "", blocked: false, blockedAt: "", remark: "" }; groups.push(g); }
    if (!g.remark && String(r.remark || "").trim()) g.remark = String(r.remark);
    g.ids.push(r.id); g.visits += Number(r.visits) || 1; g.browser = mergeBrowsers(g.browser, r.browser);
    if (r.createdAt && (!ms(g.createdAt) || ms(r.createdAt) < ms(g.createdAt))) g.createdAt = r.createdAt;
    if (truthy(r.blocked)) { g.blocked = true; g.blockedAt = g.blockedAt || r.blockedAt; }
    if (vid) byId[vid] = g; if (key) byKey[key] = g; if (fk) byFp[fk] = g;
  });
  return groups;
}

function truthy(x) { return x === true || x === 1 || /^(1|true|yes|blocked)$/i.test(String(x || "").trim()); }

// Newest first in the sheet: sort every data row by "lastSeen", descending.
function sortVisitors(sh, hdr) {
  var n = sh.getLastRow() - 1, c = hdr.indexOf("lastSeen") + 1;
  if (n > 1 && c > 0) sh.getRange(2, 1, n, hdr.length).sort({ column: c, ascending: false });
}

// Blocked devices as two lookups — visitor ids, and "ip|user agent|screen" so a
// blocked device that clears its browser data is still recognised. Cached for
// 5 minutes (so a "blocked" cell cleared by hand in the sheet takes effect
// soon); blocking, unblocking, clearing or a blocked device's row changing
// drops the cache at once.
function blockedVisitors() {
  var cache = CacheService.getScriptCache(), hit = cache.get("visit_blocked");
  if (hit) return JSON.parse(hit);
  var set = { ids: {}, fps: {}, keys: {}, fpk: {} };
  readRows("visitors").forEach(function (r) {
    if (!truthy(r.blocked)) return;
    if (r.visitor_id) set.ids[String(r.visitor_id)] = 1;
    var k = deviceKey(r.ip, r.device, r.os, r.screen); if (k) set.keys[k] = 1;
    var f = fpKey(r.fingerprint, r.country); if (f) set.fpk[f] = 1;
    if (r.ip && r.user_agent) set.fps[[r.ip, r.user_agent, r.screen].join("|")] = 1;
  });
  try { cache.put("visit_blocked", JSON.stringify(set), 300); } catch (e) {}
  return set;
}
function isVisitorBlocked(vid, ip, ua, screen, device, os, fk) {
  var set = blockedVisitors(), k = device ? deviceKey(ip, device, os, screen) : "";
  return !!(set.ids[vid] || (ip && ua && set.fps[[ip, ua, screen].join("|")]) || (k && set.keys && set.keys[k]) || (fk && set.fpk && set.fpk[fk]));
}

// Admin: block / unblock one device (row id). A blocked device sees an
// "access blocked" screen instead of the website.
function blockVisitor(p, meData) {
  var sh = sheet("visitors"), hdr = visitorHeaders(sh), data = sh.getDataRange().getValues();
  var cId = hdr.indexOf("id"), row = 0;
  for (var i = 1; i < data.length; i++) if (String(data[i][cId]) === String(p.id)) { row = i + 1; break; }
  if (!row) return { ok: false, error: "Visitor not found — refresh and try again." };
  // Never let an admin block the device they're using (they'd lock themselves out).
  var me = p.self || {}, r = data[row - 1], col = function (n) { return r[hdr.indexOf(n)]; };
  var key = deviceKey(col("ip"), col("device"), col("os"), col("screen")), vid = String(col("visitor_id") || "");
  var fk = fpKey(col("fingerprint"), col("country")), myFk = fpKey(me.fp, me.country);
  var myKey = me.device ? deviceKey(me.ip, me.device, me.os, me.screen) : "";
  if (p.blocked && ((me.vid && String(col("visitor_id")) === String(me.vid)) || (myKey && myKey === key) || (myFk && myFk === fk) ||
      (me.ip && me.ua && String(col("ip")) === String(me.ip) && String(col("user_agent")) === String(me.ua) && String(col("screen")) === String(me.screen))))
    return { ok: false, error: "That's the device you're using now — you can't block yourself." };
  var on = !!p.blocked, at = on ? istNow() : "", cB = hdr.indexOf("blocked") + 1, cBa = hdr.indexOf("blockedAt") + 1;
  // Every row of this device (older duplicates from other browsers too).
  var c = function (i, n) { return data[i][hdr.indexOf(n)]; };
  for (var j = 1; j < data.length; j++) {
    if (j !== row - 1 && !((vid && String(c(j, "visitor_id")) === vid) || (key && deviceKey(c(j, "ip"), c(j, "device"), c(j, "os"), c(j, "screen")) === key) ||
                           (fk && fpKey(c(j, "fingerprint"), c(j, "country")) === fk))) continue;
    sh.getRange(j + 1, cB).setValue(on ? "1" : "");
    sh.getRange(j + 1, cBa).setNumberFormat("@").setValue(at);
  }
  CacheService.getScriptCache().remove("visit_blocked");
  return { blocked: on, blockedAt: at };
}

// Header row of the Visitors tab, adding any columns this version needs that an
// older sheet doesn't have yet (e.g. lastSeen, visits, blocked).
function visitorHeaders(sh) {
  var hdr = sheetHeaders("visitors");
  SHEETS.visitors.headers.forEach(function (h) {
    if (hdr.indexOf(h) < 0) { sh.getRange(1, hdr.length + 1).setValue(h); hdr.push(h); dropRowsCache(); }
  });
  return hdr;
}

// Admin: summary numbers over every device, plus the 2,000 most recently seen.
function listVisitors() {
  var groups = groupVisitors(readRows("visitors")), tz = "Asia/Kolkata";
  var today = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd");
  var weekAgo = Utilities.formatDate(new Date(Date.now() - 6 * 864e5), tz, "yyyy-MM-dd");
  var iso = function (x) { return x instanceof Date ? x.toISOString() : String(x || ""); };
  var ms = function (x) { var d = x instanceof Date ? x : new Date(x); return isNaN(d) ? 0 : d.getTime(); };
  var day = function (x) { var t = ms(x); return t ? Utilities.formatDate(new Date(t), tz, "yyyy-MM-dd") : ""; };
  var devices = { Mobile: 0, Desktop: 0, Tablet: 0 }, countries = {}, nToday = 0, nWeek = 0, nNew = 0, visits = 0, nBlocked = 0;
  groups.forEach(function (g) {
    var r = g.row, seen = r.lastSeen || r.createdAt, d = day(seen);
    if (d === today) nToday++;
    if (d >= weekAgo) nWeek++;
    if (day(g.createdAt) === today) nNew++;
    visits += g.visits;
    if (g.blocked) nBlocked++;
    if (devices[r.device] !== undefined) devices[r.device]++;
    var c = String(r.country || "Unknown"); countries[c] = (countries[c] || 0) + 1;
  });
  var top = Object.keys(countries).map(function (k) { return { country: k, visits: countries[k] }; })
    .sort(function (a, b) { return b.visits - a.visits; }).slice(0, 5);
  var list = groups.map(function (g) {
    var r = g.row;
    return { id: r.id, ids: g.ids, visitorId: String(r.visitor_id || ""), area: String(r.area || "Website"), ip: String(r.ip || ""), country: r.country, region: r.region, city: r.city,
             isp: r.isp, timezone: r.timezone, device: r.device, model: r.model, os: r.os, browser: g.browser, screen: r.screen,
             language: r.language, page: r.page, referrer: r.referrer, user: r.user, userAgent: r.user_agent, fingerprint: String(r.fingerprint || ""),
             createdAt: iso(g.createdAt), lastSeen: iso(r.lastSeen || r.createdAt), visits: g.visits,
             blocked: g.blocked, blockedAt: iso(g.blockedAt), remark: String(g.remark || "").replace(/^'/, "") };
  }).sort(function (a, b) { return ms(b.lastSeen) - ms(a.lastSeen); }).slice(0, 2000);
  return { visitors: list, stats: { total: groups.length, visits: visits, today: nToday, week: nWeek, newToday: nNew, blocked: nBlocked,
           devices: devices, countries: top } };
}

// Admin menu badge: how many devices visited today (IST).
function visitorBadge() {
  var today = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd"), count = 0;
  groupVisitors(readRows("visitors")).forEach(function (g) {   // one per device, like the Visitors page
    var x = g.row.lastSeen || g.row.createdAt, d = x instanceof Date ? x : new Date(x);
    if (!isNaN(d) && Utilities.formatDate(d, "Asia/Kolkata", "yyyy-MM-dd") === today) count++;
  });
  return { today: count };
}

// Superadmin: delete the chosen devices (each with all of its rows). A BLOCKED
// device is never deleted — it stays in the log so it remains blocked.
function deleteVisitors(p) {
  var want = {};
  (Array.isArray(p.ids) ? p.ids : []).slice(0, 5000).forEach(function (id) { if (id !== "" && id != null) want[String(id)] = 1; });
  if (!Object.keys(want).length) return { ok: false, error: "Select the records to delete." };
  visitorHeaders(sheet("visitors"));
  var del = {}, kept = 0, n = 0;
  groupVisitors(readRows("visitors")).forEach(function (g) {
    if (!g.ids.some(function (id) { return want[String(id)]; })) return;
    if (g.blocked) { kept++; return; }
    n++; g.ids.forEach(function (id) { del[String(id)] = 1; });
  });
  var rows = Object.keys(del).length ? deleteRowsWhere("visitors", function (r, hdr) { return del[String(r[hdr.indexOf("id")])] === 1; }) : 0;
  return { deleted: n, rows: rows, keptBlocked: kept };
}

// Admin's note on a device ("" clears it), saved on every row of that device.
function visitorRemark(p) {
  var t = String(p.remark == null ? "" : p.remark).replace(/[\u0000-\u0009\u000b-\u001f]+/g, " ").trim().slice(0, 300);
  if (/^[=+\-@]/.test(t)) t = "'" + t;
  var sh = sheet("visitors"), hdr = visitorHeaders(sh), data = sh.getDataRange().getValues();
  var cId = hdr.indexOf("id"), cR = hdr.indexOf("remark"), g = null;
  groupVisitors(readRows("visitors")).forEach(function (x) { if (!g && x.ids.some(function (id) { return String(id) === String(p.id); })) g = x; });
  if (!g) return { ok: false, error: "Visitor not found — refresh and try again." };
  var ids = {}; g.ids.forEach(function (id) { ids[String(id)] = 1; });
  for (var i = 1; i < data.length; i++) if (ids[String(data[i][cId])]) sh.getRange(i + 1, cR + 1).setNumberFormat("@").setValue(t);
  dropRowsCache();
  return { remark: t.replace(/^'/, "") };
}

/* ------------------------------ Sellers ---------------------------------- */

// A 1/0 (or active/pending) flag → true when "on". Used for a seller's login
// status and their shop_status.
function truthyFlag(v) {
  var s = String(v == null ? "" : v).trim().toLowerCase();
  return (s === "1" || s === "active" || s === "true" || s === "yes" || s === "verified" || s === "on");
}

// Public "Become a seller" registration -> Sellers sheet.
// Rules:
//  - An invitation code is REQUIRED and must match a staff member's staff_code
//    in the Users tab (case-insensitive).
//  - New sellers start LOCKED: status = 0 (can't sign in) and shop_status = 0
//    (shop not verified). A staff/admin/manager sets status = 1 to allow login
//    and shop_status = 1 to mark the shop verified.
//  - The password is hashed in the browser (salt "seller:<email>").
function registerSeller(b) {
  var email = normId(b.email), phone = String(b.phone || "").trim();
  var shop = String(b.shopName || "").trim(), name = String(b.name || "").trim();
  if (!shop)  return { ok: false, error: "Shop name is required." };
  if (!name)  return { ok: false, error: "Your name is required." };
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "Enter a valid email address." };
  if (!email && loginId(phone).length < 6) return { ok: false, error: "Enter your email or a valid mobile number." };
  if (!b.passwordHash) return { ok: false, error: "A password is required." };
  if (!validTxHash(b.txPasswordHash)) return { ok: false, error: "A 6-digit transaction password is required." };

  var invite = String(b.invite || "").trim();
  if (!invite) return { ok: false, error: "An invitation code is required." };
  var codes = readRows("users").map(function (u) { return String(u.staff_code || "").trim().toUpperCase(); });
  if (codes.indexOf(invite.toUpperCase()) < 0)
    return { ok: false, error: "Invalid invitation code." };

  var pid = loginId(phone);
  var taken = function () { return readRows("sellers").some(function (v) { return (email && normId(v.email) === email) || (pid && loginId(v.phone) === pid); }); };
  if (taken()) return { ok: false, error: "A seller account with that email or mobile already exists." };

  // Certificates go up to Drive BEFORE taking the lock (uploads are slow);
  // they're filed under seller/images/<id>/ once the id exists.
  var docFolder = (b.certFront || b.certBack) ? stagingFolder("seller") : null;
  var front = saveSellerDoc(b.certFront, docFolder, "front"), back = saveSellerDoc(b.certBack, docFolder, "back");
  var res = withLock(function () {
    if (taken()) return { ok: false, error: "A seller account with that email or mobile already exists." };
    var sh = sheet("sellers"), id = nextId(sh), now = new Date().toISOString(), code = invite.toUpperCase();
    var rec = {
      id: id, name: name.slice(0, 80), email: email, phone: phone,
      status: 0, shop_status: 0, createdAt: now, updatedAt: now, shopName: shop.slice(0, 100),
      passwordHash: b.passwordHash, staff_code: code, certType: String(b.certType || ""),
      certFront: front, certBack: back, invite: code
    };
    // Registered with BOTH email and mobile → also keep the mobile-salted hash so
    // they can sign in with either.
    if (email && pid.length >= 6 && b.passwordHashPhone) rec.passwordHashPhone = String(b.passwordHashPhone);
    rec.txPasswordHash = txPasswordStore(id, b.txPasswordHash);
    ensureColumns("sellers", ["passwordHashPhone", "txPasswordHash"]);
    appendNamed("sellers", rec);
    return { ok: true, id: id };
  });
  if (!res.ok) { deleteDriveFile(front); deleteDriveFile(back); return res; }
  if (front || back) { var mine = driveChild(driveImagesFolder("seller"), String(res.id)); moveDriveFile(front, mine); moveDriveFile(back, mine); }
  return { ok: true, message: "Thanks! Your shop application has been submitted and is pending review." };
}

// Transaction password: a 6-digit PIN. The browser sends only its hash
// (AUTH.hash("sellertx", pin)); it's stored re-hashed with the seller's id, so
// the same PIN gives a different value for every seller. Never sent back out.
function validTxHash(h) { return /^[0-9a-f]{64}$/.test(String(h || "")); }
function txPasswordStore(sellerId, clientHash) { return sha256(String(clientHash) + "|sellertx|" + sellerId); }
// Check a seller's transaction password. 5 wrong tries lock it for 15 minutes
// (a 6-digit PIN must not be guessable by trying them all). "" when correct,
// else the error object to return.
var TXPW_MAX_FAILS = 5, TXPW_LOCK_SECONDS = 15 * 60;
function checkTxPassword(seller, clientHash) {
  if (!String(seller.txPasswordHash || "")) return { ok: false, txpw: true, error: "You haven't set a transaction password yet. Please contact support." };
  var cache = CacheService.getScriptCache(), ck = "txfail_" + seller.id, fails = Number(cache.get(ck)) || 0;
  if (fails >= TXPW_MAX_FAILS) return { ok: false, txpw: true, locked: true, error: "Too many wrong attempts. Please try again in 15 minutes." };
  if (validTxHash(clientHash) && txPasswordStore(seller.id, clientHash) === String(seller.txPasswordHash)) { cache.remove(ck); return ""; }
  fails++; cache.put(ck, String(fails), TXPW_LOCK_SECONDS);
  var left = TXPW_MAX_FAILS - fails;
  return { ok: false, txpw: true, locked: left <= 0, error: left > 0
    ? "Incorrect transaction password. " + left + " attempt" + (left === 1 ? "" : "s") + " left."
    : "Too many wrong attempts. Please try again in 15 minutes." };
}

// Seller sign-in against the SAME Sellers sheet used at registration. They can
// only sign in once a staff member flips status to 1 (verified).
// The browser salts the password hash with what the seller typed, so:
//   • by email → compare with passwordHash (salted with the email)
//   • by mobile, seller has no email → passwordHash (salted with the mobile)
//   • by mobile, seller also has an email → passwordHashPhone (salted with the
//     mobile). It's created at registration / admin password set / password
//     change, or linked on the seller's next EMAIL sign-in (linkPhone flag).
function sellerSaltId(v) { return normId(v.email) || loginId(v.phone); }
function sellerLogin(b) {
  var id = loginId(b.identifier != null && b.identifier !== "" ? b.identifier : b.email);
  if (!id || !b.passwordHash) return { ok: false, error: "Enter your email or mobile and password." };
  var rows = readRows("sellers").filter(function (r) { return r.id !== ""; });
  var byEmail = rows.filter(function (r) { return normId(r.email) && loginId(r.email) === id; })[0];
  var v = byEmail || rows.filter(function (r) { return id.length >= 6 && loginId(r.phone) === id; })[0];
  if (!v) return { ok: false, error: "Incorrect email/mobile or password." };
  var h = String(b.passwordHash), good = String(v.passwordHash) === h;
  if (!good && !byEmail && v.passwordHashPhone) good = String(v.passwordHashPhone) === h;
  if (!good) {
    if (!byEmail && normId(v.email) && !v.passwordHashPhone)
      return { ok: false, error: "Mobile sign-in isn't set up for this account yet. Sign in once with your email — after that your mobile number works too." };
    return { ok: false, error: "Incorrect email/mobile or password." };
  }
  // Frozen by staff/admin: refused even with the right password (checked after it,
  // so a wrong password never reveals the account state).
  if (truthyFlag(v.frozen)) return { ok: false, frozen: true, error: FROZEN_MSG };
  if (!truthyFlag(v.status))
    return { ok: false, error: "Your shop is pending review. You can sign in once a staff member approves it." };
  var token = Utilities.getUuid() + Utilities.getUuid();
  var expires = createSession("seller", v.id, token);   // one more device; other sign-ins stay valid
  stampSellerLogin(v.id);
  // Signed in by email but mobile sign-in isn't linked yet → the browser (which
  // has the password right now) sends the mobile-salted hash via sellerLinkPhone.
  var linkPhone = !!(byEmail && loginId(v.phone).length >= 6 && !v.passwordHashPhone);
  return { ok: true, token: token, expires: expires, seller: publicSeller(v, token), linkPhone: linkPhone };
}

// Record when a seller last signed in (Indian Standard Time, e.g.
// "2026-12-23T08:12:45+05:30") in the Sellers sheet's last_login column.
// Written straight to the cell so updatedAt (last profile change) is untouched.
// A failure here never blocks the sign-in.
function stampSellerLogin(id) {
  try {
    ensureColumns("sellers", ["last_login"]);
    var sh = sheet("sellers"), r = findRowById(sh, id), c = sheetHeaders("sellers").indexOf("last_login") + 1;
    if (r && c) { sh.getRange(r, c).setNumberFormat("@").setValue(istNow()); dropRowsCache(); }
  } catch (e) {}
}

// Store the mobile-salted password hash (enables sign-in with the mobile). The
// caller proves the password with currentHash (the email-salted hash).
function sellerLinkPhone(b) {
  try {
    var me = requireSeller(b.token);
    if (!b.currentHash || String(me.passwordHash) !== String(b.currentHash)) return { ok: false, error: "Password check failed." };
    if (loginId(me.phone).length < 6 || !b.phoneHash) return { ok: false, error: "No mobile number on this account." };
    ensureColumns("sellers", ["passwordHashPhone"]);
    return saveRecord("sellers", { id: me.id, passwordHashPhone: String(b.phoneHash) }, function () { return ""; });
  } catch (err) { return authErr(err); }
}

// Make sure a sheet has these columns (appended at the END if missing) so a
// feature's columns show up without a manual initSheets run.
function ensureColumns(key, names) {
  var sh = sheet(key);
  var have = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getValues()[0].map(function (x) { return String(x == null ? "" : x).trim(); });
  names.forEach(function (h) { if (have.indexOf(h) < 0) { sh.getRange(1, have.length + 1).setValue(h); have.push(h); dropRowsCache(); } });
}

// "YYYY-MM-DD" from a sheet value (text or a Date the sheet converted).
function ymd(x) {
  if (x instanceof Date) return isNaN(x) ? "" : Utilities.formatDate(x, "Asia/Kolkata", "yyyy-MM-dd");
  var m = /^(\d{4}-\d{2}-\d{2})/.exec(String(x || "").trim());
  return m ? m[1] : "";
}
// A seller's active package. A paid package whose expiry date has passed falls
// back to the free Silver package.
function sellerPackage(v) {
  var P = loadPackages(), base = P.order[0] || "silver";
  var key = String((v && v.package) || "").trim().toLowerCase(), exp = ymd(v && v.package_expires);
  if (!P.map[key]) key = base;
  var today = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
  if (key !== base && exp && exp < today) { key = base; exp = ""; }
  var p = P.map[key] || P.list[0] || { name: "Silver Shop", limit: 200, label: "200", profit: 20, price: 0 };
  return { key: key, name: p.name, limit: p.limit, profit: p.profit, price: p.price, label: p.label, expires: key === base ? "" : exp };
}
function packageList() {
  return loadPackages().list.map(function (p) { return { key: p.key, name: p.name, limit: p.limit, profit: p.profit, price: p.price, label: p.label, days: p.days }; });
}
// Admin/manager edits a package: name, product limit (+ label), profit %, price, days.
function adminSavePackage(p) {
  var row = readRows("packages").filter(function (r) { return r.id !== "" && String(r.id) === String(p.id); })[0];
  if (!row) return { ok: false, error: "Package not found — refresh and try again." };
  var name = String(p.name || "").trim().slice(0, 40);
  if (!name) return { ok: false, error: "Enter a package name." };
  var limit = Number(p.limit), profit = Number(p.profit), price = Number(p.price), days = Number(p.days);
  if (!isFinite(limit) || limit < 0 || Math.floor(limit) !== limit) return { ok: false, error: "Product limit must be a whole number (0 = no limit)." };
  if (!isFinite(profit) || profit < 0 || profit > 100) return { ok: false, error: "Profit must be between 0 and 100%." };
  if (!isFinite(price) || price < 0) return { ok: false, error: "Price must be 0 or more." };
  if (days !== 365 && days !== 730) return { ok: false, error: "Validity must be 1 year or 2 years." };
  var res = saveRecord("packages", { id: row.id, name: name, product_limit: limit, limit_label: String(p.label || "").trim().slice(0, 20),
    profit: round2(profit), price: round2(price), days: days }, function () { return ""; });
  if (!res.ok) return res;
  _pkgCache = null;
  return { ok: true, packages: loadPackages().list };
}
// The seller's profit on a product under their package: price × package %.
function packageProfit(price, pkg) { return round2((Number(price) || 0) * (Number(pkg.profit) || 0) / 100); }

// The seller object the dashboard keeps in localStorage (never the password).
function publicSeller(v, token) {
  var pkg = sellerPackage(v);
  return { id: v.id, name: v.name, email: v.email, phone: String(v.phone || ""), shopName: v.shopName,
           status: 1, shopStatus: truthyFlag(v.shop_status) ? 1 : 0, rating: clampRating(v.rating),
           shopImage: String(v.shopImageURL || ""), token: token || String(v.token || ""),
           package: pkg.key, packageName: pkg.name, packageLimit: pkg.limit, packageLabel: pkg.label,
           packageProfit: pkg.profit, packageExpires: pkg.expires };
}

/* ------------------------------ Sessions ---------------------------------
   One row per sign-in: kind ("admin" / "seller"), the account's id, the
   SHA-256 of the random token (the token itself is never stored) and when it
   expires (SESSION_HOURS after sign-in). Signing in on another device adds a
   row and leaves the others alone, so several devices work at once. Expired
   rows are cleared out whenever someone signs in. Call inside withLock. */
function createSession(kind, userId, token) {
  var sh = sheet("sessions"), now = new Date();
  purgeSessions(function (r) { return !(new Date(r.expiresAt) > now); });
  var exp = new Date(now.getTime() + SESSION_HOURS * 3600 * 1000).toISOString();
  appendNamed("sessions", { id: nextId(sh), kind: kind, user_id: userId, tokenHash: sha256(String(token)), createdAt: now.toISOString(), expiresAt: exp });
  return exp;
}
// The account id behind a token (throws AUTH: … when unknown or expired).
// A checked sign-in is remembered in the script cache for up to 5 minutes, so
// most requests skip reading the Sessions tab. Logging out, a new password or a
// disabled account deletes the session row AND its cache entry (purgeSessions),
// so those still take effect at once.
var SESSION_CACHE_SECS = 300;
function sessionUser(kind, token) {
  if (!token) throw new Error("AUTH: Please sign in again.");
  var h = sha256(String(token)), cache = CacheService.getScriptCache(), now = new Date();
  try {
    var hit = JSON.parse(cache.get("sess_" + h) || "null");
    if (hit && hit.k === kind) {
      if (!(new Date(hit.e) > now)) throw new Error("AUTH: Your session expired. Please sign in again.");
      return String(hit.u);
    }
  } catch (e) { if (/^AUTH: /.test(e.message)) throw e; }
  var row = readRows("sessions").filter(function (r) { return r.kind === kind && String(r.tokenHash) === h; })[0];
  if (!row) throw new Error("AUTH: Your session is no longer valid. Please sign in again.");
  var exp = new Date(row.expiresAt);
  if (!(exp > now)) throw new Error("AUTH: Your session expired. Please sign in again.");
  try { cache.put("sess_" + h, JSON.stringify({ k: kind, u: String(row.user_id), e: exp.toISOString() }), Math.max(1, Math.min(SESSION_CACHE_SECS, Math.floor((exp - now) / 1000)))); } catch (e) {}
  return String(row.user_id);
}
// "Log out" on one device: drop just that sign-in (other devices stay signed in).
function logoutSession(b) {
  var h = b && b.token ? sha256(String(b.token)) : "";
  if (h) purgeSessions(function (r) { return String(r.tokenHash) === h; });
  return { ok: true };
}
// Sign an account out on every device (e.g. a new password was set for them).
function endSessions(kind, userId) {
  purgeSessions(function (r) { return r.kind === kind && String(r.user_id) === String(userId); });
}
// Delete the session rows matching `drop` (bottom-up so row numbers stay valid).
function purgeSessions(drop) {
  var sh = sheet("sessions"), rows = readRows("sessions"), gone = [];
  for (var i = rows.length - 1; i >= 0; i--) if (rows[i].id === "" || drop(rows[i])) {
    sh.deleteRow(i + 2);
    if (rows[i].tokenHash) gone.push("sess_" + rows[i].tokenHash);
  }
  dropRowsCache();
  if (gone.length) try { CacheService.getScriptCache().removeAll(gone); } catch (e) {}
}

// Resolve a seller from their sign-in token (throws AUTH: … when invalid/expired).
function requireSeller(token) {
  var id = sessionUser("seller", token);
  var me = readRows("sellers").filter(function (r) { return r.id !== "" && String(r.id) === id; })[0];
  if (!me) throw new Error("AUTH: Your session is no longer valid. Please sign in again.");
  if (truthyFlag(me.frozen)) throw new Error("AUTH: " + FROZEN_MSG);   // frozen while signed in
  return me;
}

// Seller edits their own profile (name, phone, shop name) and optionally a new
// shop image. The image goes to Drive under seller/images/<id>/ and its URL is
// stored in shopImageURL; the old one is cleaned up.
function sellerUpdateProfile(b) {
  try {
    var me = requireSeller(b.token);
    var patch = { id: me.id };
    if (b.name !== undefined)     patch.name = String(b.name).trim().slice(0, 80);
    if (b.phone !== undefined)    patch.phone = String(b.phone).trim().slice(0, 30);
    // The mobile is part of the sign-in: a seller without an email can't change it
    // here (their password is tied to it); with an email, the old mobile sign-in
    // is dropped and re-linked on their next email sign-in.
    if (patch.phone !== undefined && loginId(patch.phone) !== loginId(me.phone)) {
      if (!normId(me.email)) return { ok: false, error: "Your mobile number is your sign-in ID. Ask support to change it." };
      patch.passwordHashPhone = "";
    }
    if (b.shopName !== undefined) patch.shopName = String(b.shopName).trim().slice(0, 100);
    if (patch.shopName === "" && b.shopName !== undefined) return { ok: false, error: "Shop name can't be empty." };

    var oldImg = String(me.shopImageURL || "");
    if (b.shopImage) {   // uploaded before taking the lock
      var folder = driveChild(driveImagesFolder("seller"), String(me.id));
      var url = uploadImageTo(b.shopImage, "shop-" + me.id, folder, 600);
      if (url) patch.shopImageURL = url;
    }
    var res = withLock(function () { return saveRecord("sellers", patch, validateVendor); });
    if (!res.ok) { if (patch.shopImageURL) deleteDriveFile(patch.shopImageURL); return res; }
    if (patch.shopImageURL && oldImg && oldImg !== patch.shopImageURL) deleteDriveFile(oldImg);

    var v = readRows("sellers").filter(function (r) { return String(r.id) === String(me.id); })[0] || me;
    return { ok: true, seller: publicSeller(v, b.token) };
  } catch (err) { return authErr(err); }
}

// Seller changes their own password. Both the current and new passwords arrive
// already hashed in the browser (salt "seller:<email>"); we verify the current
// hash against the stored one before writing the new one.
function sellerChangePassword(b) {
  try {
    var me = requireSeller(b.token);
    if (!b.currentHash || String(me.passwordHash) !== String(b.currentHash))
      return { ok: false, error: "Your current password is incorrect." };
    if (!b.newHash) return { ok: false, error: "Enter a new password." };
    if (String(b.newHash) === String(me.passwordHash))
      return { ok: false, error: "The new password must be different." };
    ensureColumns("sellers", ["passwordHashPhone"]);
    var patch = { id: me.id, passwordHash: b.newHash, passwordHashPhone: "" };
    if (normId(me.email) && loginId(me.phone).length >= 6 && b.newHashPhone) patch.passwordHashPhone = String(b.newHashPhone);
    var res = saveRecord("sellers", patch, function () { return ""; });
    if (!res.ok) return res;
    return { ok: true };
  } catch (err) { return authErr(err); }
}

/* ---- Public seller stores (website search + store page) ----
   Anyone can find a store by its shop name or the seller's name and open it.
   Only APPROVED sellers (status 1) are listed, and only public details leave
   the server: shop name, shop image, verified flag, rating, join date and the
   products the shop sells. Never the seller's email / phone / password or
   token data, and never stock quantities. */
function shopIso(x) { return x instanceof Date ? x.toISOString() : String(x || ""); }
// The shop's products that are on sale in the public catalog: one entry per
// catalog product (no quantities), newest first.
function shopProducts(sellerId, pub) {
  var seen = {}, out = [];
  readRows("sellerproducts").filter(function (r) {
    return r.id !== "" && String(r.seller_id) === String(sellerId) && String(r.status || "active") === "active";
  }).reverse().forEach(function (r) {
    var p = pub[String(r.product_id)];
    if (!p || seen[String(p.id)]) return;
    seen[String(p.id)] = 1;
    out.push({ id: p.id, name: p.name, price: p.price, oldPrice: p.oldPrice, rating: p.rating, badge: p.badge,
               cat_id: p.cat_id, imageUrl: p.imageUrl, images: p.images });
  });
  return out;
}
// The public catalog as { productId: product }, from the 2-minute catalog cache
// (so opening a shop page or searching shops doesn't rebuild the whole catalog).
function publicCatalogMap() {
  var m = {}, list;
  try { list = JSON.parse(publicCatalogJson()).products || []; } catch (e) { list = readProducts(false); }
  list.forEach(function (p) { m[String(p.id)] = p; });
  return m;
}
function shopCard(v, count) {
  return { id: Number(v.id) || v.id, shopName: String(v.shopName || v.name || "Shop #" + v.id), shopImage: String(v.shopImageURL || ""),
           verified: truthyFlag(v.shop_status), rating: clampRating(v.rating), products: count, since: shopIso(v.createdAt) };
}
function searchShops(q) {
  q = String(q || "").trim().toLowerCase().slice(0, 60);
  if (q.length < 2) return { ok: true, shops: [] };
  var pub = publicCatalogMap();
  var shops = readRows("sellers").filter(function (v) {
    return v.id !== "" && truthyFlag(v.status) && !truthyFlag(v.frozen) && (String(v.shopName || "") + " " + String(v.name || "")).toLowerCase().indexOf(q) > -1;
  }).map(function (v) {
    var c = shopCard(v, shopProducts(v.id, pub).length);
    c._starts = String(v.shopName || "").toLowerCase().indexOf(q) === 0 ? 0 : 1;
    return c;
  }).sort(function (a, b) { return (a._starts - b._starts) || (b.products - a.products) || a.shopName.localeCompare(b.shopName); })
    .slice(0, 12);
  shops.forEach(function (c) { delete c._starts; });
  return { ok: true, shops: shops };
}
function getShop(id) {
  var v = readRows("sellers").filter(function (r) { return r.id !== "" && String(r.id) === String(id); })[0];
  if (!v || !truthyFlag(v.status) || truthyFlag(v.frozen)) return { ok: false, error: "This shop isn't available." };
  var products = shopProducts(v.id, publicCatalogMap());
  return { ok: true, shop: shopCard(v, products.length), products: products };
}

/* ---- A seller's own products (picked from the Storehouse catalog) ---- */

// List the products a seller has added to their shop, refreshed with the
// catalog's current name / price / profit / image.
function sellerListProducts(b) {
  try {
    var me = requireSeller(b.token);
    return { ok: true, products: sellerProductList(me.id) };
  } catch (err) {
    return authErr(err);
  }
}
// The products in one seller's shop (SellerProducts rows), refreshed with the
// catalog's current name / price / profit / image. Used by the seller dashboard
// and by staff placing an order on a seller's behalf.
// qty = units still AVAILABLE in the shop: bought − delivered (delivered orders
// take units out of stock). Computed, so moving an order back from "delivered",
// editing or deleting it puts the units back automatically.
function sellerProductList(sellerId) {
  var cat = {}; readProducts(true).forEach(function (p) { cat[String(p.id)] = p; });
  var dq = sellerDeliveredQty(sellerId);
  var me = readRows("sellers").filter(function (r) { return String(r.id) === String(sellerId); })[0] || {};
  var pkg = sellerPackage(me);   // the seller's profit % comes from their package
  return readRows("sellerproducts").filter(function (r) {
    return r.id !== "" && String(r.seller_id) === String(sellerId);
  }).map(function (r) {
    var p = cat[String(r.product_id)] || {};
    var bought = Math.max(1, Math.floor(Number(r.qty) || 1));
    var delivered = (dq["s" + r.id] || 0) + (dq["p" + r.product_id] || 0);
    return {
      id: Number(r.id) || r.id, productId: Number(r.product_id) || r.product_id,
      name: String(p.name || r.name || ""),
      price: Number(p.price != null ? p.price : r.price) || 0,
      profit: packageProfit(Number(p.price != null ? p.price : r.price) || 0, pkg),
      qty: Math.max(0, bought - delivered), bought: bought, delivered: delivered,
      imageUrl: String(p.imageUrl || ""), status: String(r.status || "active")
    };
  });
}
// Units delivered per shop product ("s<sellerProductId>"), and per catalog
// product ("p<productId>") for older order lines without a shop-product id.
function sellerDeliveredQty(sellerId) {
  var map = {};
  readRows("orders").forEach(function (o) {
    if (o.id === "" || String(o.seller_id) !== String(sellerId) || String(o.status) !== "delivered") return;
    (safeParse(o.itemsJson) || []).forEach(function (it) {
      var key = (it.sellerProductId != null && it.sellerProductId !== "") ? "s" + it.sellerProductId : "p" + it.id;
      map[key] = (map[key] || 0) + Math.max(1, Math.floor(Number(it.qty) || 1));
    });
  });
  return map;
}

// Add catalog products to the seller's shop. Items: [{ productId, qty }].
// Adding products does NOT touch the wallet — no charge and no transaction; the
// wallet money stays the same. A product already in the shop gets the new units
// ADDED to its quantity.
function sellerAddProducts(b) {
  try {
    var me = requireSeller(b.token);
    // De-dupe the batch by productId (last quantity wins).
    var want = {};
    (b.items || []).forEach(function (i) { if (i && i.productId != null) want[String(i.productId)] = Math.max(1, Math.floor(Number(i.qty) || 1)); });
    var pids = Object.keys(want);
    if (!pids.length) return { ok: false, error: "No products selected." };

    var cat = {}; readProducts(true).forEach(function (p) { cat[String(p.id)] = p; });
    var buy = pids.filter(function (pid) { return cat[pid]; });
    if (!buy.length) return { ok: false, error: "Those products are no longer available." };


    var pkg = sellerPackage(me);
    // Everything above only READ. The write below holds the lock, so it's one
    // batched update + one batched append — not a sheet call per product
    // (that used to keep the lock busy for many seconds on "Add all").
    return withLock(function () {
      var sh = sheet("sellerproducts"), data = sh.getDataRange().getValues();
      var hdr = (data[0] || []).map(function (x) { return String(x == null ? "" : x).trim(); });
      if (!hdr.some(function (h) { return h; })) { hdr = SHEETS.sellerproducts.headers.slice(); data = [hdr]; }
      var c = function (n) { return hdr.indexOf(n); }, width = hdr.length;
      var byPid = {}, mineCount = 0, maxId = 0;
      for (var i = 1; i < data.length; i++) {
        var row = data[i], rid = row[c("id")];
        if (rid === "" || rid == null) continue;
        maxId = Math.max(maxId, Number(rid) || 0);
        if (String(row[c("seller_id")]) !== String(me.id)) continue;
        mineCount++; byPid[String(row[c("product_id")])] = i;
      }
      // Package limit: how many different products the shop may hold.
      var adding = buy.filter(function (pid) { return byPid[pid] === undefined; }).length;
      if (pkg.limit > 0 && mineCount + adding > pkg.limit) {
        var room = Math.max(0, pkg.limit - mineCount);
        return { ok: false, limit: true, error: "Your " + pkg.name + " package allows up to " + pkg.limit + " products (you have " + mineCount + ")." +
          (room ? " You can add " + room + " more." : "") + " Upgrade your package to add more products." };
      }
      var now = new Date().toISOString(), added = 0, updated = 0, fresh = [];
      var set = function (row, name, v) { if (c(name) > -1) row[c(name)] = v; };
      buy.forEach(function (pid) {
        var p = cat[pid], qty = want[pid], at = byPid[pid];
        if (at !== undefined) {   // already in the shop: add the units
          var row = data[at];
          set(row, "qty", Math.max(1, Math.floor(Number(row[c("qty")]) || 0)) + qty);
          set(row, "name", p.name); set(row, "price", p.price); set(row, "profit", p.sellerProfit);
          set(row, "status", "active"); set(row, "updatedAt", now);
          updated++;
        } else {
          var rec = { id: ++maxId, seller_id: me.id, product_id: p.id, name: p.name, price: p.price,
                      profit: p.sellerProfit, qty: qty, status: "active", createdAt: now, updatedAt: now };
          fresh.push(hdr.map(function (h) { return rec[h] === undefined ? "" : rec[h]; }));
          added++;
        }
      });
      if (updated) sh.getRange(2, 1, data.length - 1, width).setValues(data.slice(1).map(function (r) {
        r = r.slice(0, width); while (r.length < width) r.push(""); return r; }));
      if (fresh.length) sh.getRange(sh.getLastRow() + 1, 1, fresh.length, width).setValues(fresh);
      return { ok: true, added: added, updated: updated, charged: 0 };
    });
  } catch (err) {
    return authErr(err);
  }
}

// Remove one of the seller's own products (by its SellerProducts row id).
function sellerRemoveProduct(b) {
  try {
    var me = requireSeller(b.token);
    var row = readRows("sellerproducts").filter(function (r) { return String(r.id) === String(b.id) && String(r.seller_id) === String(me.id); })[0];
    if (!row) return { ok: false, error: "Product not found in your shop." };
    return deleteRecord("sellerproducts", b.id);
  } catch (err) {
    return authErr(err);
  }
}

/* ------------------------------ Wallet / money --------------------------- */
// Balances are AUTO-COMPUTED from the Transactions + SellerProducts + Wallet +
// Orders sheets, so nothing drifts:
//   walletMoney    = Σ approved deposits − Σ approved withdrawals
//                    + Σ delivered orders' (amount + profit)
//                    (adding products is free; old "purchase" rows are ignored)
//   pendingBalance = Σ (price × available qty) of the products the seller
//                    stocks (available = bought − delivered)
//   guaranteeMoney = staff-set base (Wallet sheet) + approved guarantee recharges
// Current time in Indian Standard Time as ISO-8601 with its offset, e.g.
// "2026-11-27T00:47:12+05:30" — readable as IST in the Sheet and still parsed
// correctly by every browser. Used for order timestamps.
function istNow() { return Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd'T'HH:mm:ss") + "+05:30"; }

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

function sellerBalances(sellerId) {
  var deposits = 0, withdraws = 0, guaranteeAdds = 0, pendingWithdraw = 0, packages = 0;
  readRows("transactions").forEach(function (t) {
    if (String(t.seller_id) !== String(sellerId)) return;
    // Withdrawal requests still waiting for approval are reserved, so the
    // seller can't request the same money twice.
    if (String(t.type) === "withdraw" && String(t.status || "pending") === "pending") { pendingWithdraw += Number(t.amount) || 0; return; }
    if (String(t.status) !== "approved") return;
    var amt = Number(t.amount) || 0, ty = String(t.type);
    if (ty === "deposit") deposits += amt;
    else if (ty === "withdraw") withdraws += amt;
    else if (ty === "guarantee") guaranteeAdds += amt;
    else if (ty === "package") packages += amt;   // package upgrades paid from the wallet
  });
  var w = readRows("wallet").filter(function (r) { return String(r.seller_id) === String(sellerId); })[0];
  var guaranteeBase = w ? Number(w.guarantee) || 0 : 0;
  var totalVisitors = w ? Math.max(0, Math.floor(Number(w.total_visitor) || 0)) : 0;   // set by staff in "Set guarantee"
  // Delivered orders: their amount moves out of the pending balance and into the
  // wallet together with the seller's profit on them.
  var dv = sellerDelivered(sellerId), deliveredEarnings = dv.earnings, deliveredProfit = dv.profit;
  var orderPaid = sellerOrderPaid(sellerId);   // paid by the seller when moving orders to Processing
  var walletMoney = round2(deposits - withdraws + deliveredEarnings + deliveredProfit - orderPaid - packages);
  var guaranteeMoney = round2(guaranteeBase + guaranteeAdds);
  return {
    walletMoney: walletMoney,
    pendingWithdraw: round2(pendingWithdraw),
    // What can still be requested: wallet − guarantee − pending withdrawal requests.
    withdrawable: Math.max(0, round2(walletMoney - guaranteeMoney - pendingWithdraw)),
    pendingBalance: round2(sellerProductsValue(sellerId)),   // value of the units still in stock
    guaranteeMoney: guaranteeMoney,
    totalVisitors: totalVisitors,
    totalProfit: round2(deliveredProfit),
    totalEarnings: round2(deposits - withdraws + deliveredEarnings - orderPaid - packages),
    orderPaid: round2(orderPaid),
    productCount: readRows("sellerproducts").filter(function (r) { return r.id !== "" && String(r.seller_id) === String(sellerId); }).length
  };
}

// Σ amount (price × qty) and Σ profit (profit × qty) of a seller's DELIVERED orders.
function sellerDelivered(sellerId) {
  var earnings = 0, profit = 0;
  readRows("orders").forEach(function (o) {
    if (o.id === "" || String(o.seller_id) !== String(sellerId) || String(o.status) !== "delivered") return;
    var r = orderRec(o);
    earnings += Number(r.total) || 0;
    (r.items || []).forEach(function (it) { profit += (Number(it.profit) || 0) * Math.max(1, Math.floor(Number(it.qty) || 1)); });
  });
  return { earnings: round2(earnings), profit: round2(profit) };
}

// Order payments: when a seller moves an order to Processing, the order amount
// is taken from their wallet (stored on the order as paid_amount). It counts
// while the order is active — Processing, On the way or Delivered. Cancelled
// (or moved back to Pending by staff) → not counted, i.e. refunded. Delivered
// still adds amount + profit as before, so the seller nets the profit.
function orderPaidActive(o) {
  var st = orderStatus(o.status);
  return Number(o.paid_amount) > 0 && st !== "pending" && st !== "cancelled";
}
function sellerOrderPaid(sellerId) {
  var n = 0;
  readRows("orders").forEach(function (o) { if (o.id !== "" && String(o.seller_id) === String(sellerId) && orderPaidActive(o)) n += Number(o.paid_amount) || 0; });
  return round2(n);
}
// Wallet history entries for those payments (read-only, built from Orders).
function orderPayTxs(sellerId, nameOf) {
  var out = [];
  readRows("orders").forEach(function (o) {
    if (o.id === "" || !orderPaidActive(o)) return;
    if (sellerId != null ? String(o.seller_id) !== String(sellerId) : !(nameOf && nameOf[String(o.seller_id)])) return;
    var r = orderRec(o);
    var what = (r.items || []).map(function (it) { return (it.name || "Product") + " ×" + Math.max(1, Math.floor(Number(it.qty) || 1)); }).join(", ");
    var key = /^ORP\d{13}$/.test(r.identifier) ? r.identifier : "#" + r.id;
    var note = "Order " + key + " — " + what + " · paid to process";
    var tx = { id: "P" + r.id, type: "orderpay", method: "order", amount: round2(o.paid_amount), currency: "$",
               account: "", voucher: "", status: "approved", note: note.length > 300 ? note.slice(0, 297) + "…" : note,
               createdAt: o.paidAt || o.updatedAt || o.createdAt, orderId: r.id, auto: true };
    if (nameOf) { tx.sellerId = Number(o.seller_id) || o.seller_id; tx.sellerName = nameOf[String(o.seller_id)] || ("#" + o.seller_id); }
    out.push(tx);
  });
  return out;
}

// Wallet history entries for DELIVERED orders — the money each delivery added to
// the wallet (order amount + seller profit). Built from the Orders sheet, the
// same source as the balance, so the history always matches the wallet and an
// order moved back from "delivered" drops out of both. Read-only (no sheet row).
function deliveredTxs(sellerId, nameOf) {
  var out = [];
  readRows("orders").forEach(function (o) {
    if (o.id === "" || String(o.status) !== "delivered") return;
    if (sellerId != null ? String(o.seller_id) !== String(sellerId) : !(nameOf && nameOf[String(o.seller_id)])) return;
    var r = orderRec(o), profit = 0;
    (r.items || []).forEach(function (it) { profit += (Number(it.profit) || 0) * Math.max(1, Math.floor(Number(it.qty) || 1)); });
    var what = (r.items || []).map(function (it) { return (it.name || "Product") + " ×" + Math.max(1, Math.floor(Number(it.qty) || 1)); }).join(", ");
    var key = /^ORP\d{13}$/.test(r.identifier) ? r.identifier : "#" + r.id;
    var note = "Order " + key + " — " + what + " · $" + round2(r.total).toFixed(2) + " + $" + round2(profit).toFixed(2) + " profit";
    var tx = { id: "D" + r.id, type: "earning", method: "order", amount: round2((Number(r.total) || 0) + profit), currency: "$",
               account: "", voucher: "", status: "approved", note: note.length > 300 ? note.slice(0, 297) + "…" : note,
               createdAt: o.updatedAt || o.createdAt, orderId: r.id, auto: true };
    if (nameOf) { tx.sellerId = Number(o.seller_id) || o.seller_id; tx.sellerName = nameOf[String(o.seller_id)] || ("#" + o.seller_id); }
    out.push(tx);
  });
  return out;
}
// Newest first across sheet transactions and delivery earnings.
function byDateDesc(a, b) {
  var ta = new Date(a.createdAt).getTime() || 0, tb = new Date(b.createdAt).getTime() || 0;
  return tb - ta;
}

// Σ (price × available qty) over the products still in the seller's shop.
function sellerProductsValue(sellerId) {
  return sellerProductList(sellerId).reduce(function (n, p) { return n + p.price * p.qty; }, 0);
}

function txPublic(r) {
  return { id: Number(r.id) || r.id, type: String(r.type || ""), method: String(r.method || ""), amount: Number(r.amount) || 0,
           currency: String(r.currency || CURRENCY_SYMBOL), account: String(r.account || ""), voucher: String(r.voucher || ""),
           status: String(r.status || "pending"), note: String(r.note || ""), createdAt: r.createdAt };
}
function authErr(err) {
  var m = String(err && err.message || err), out = { ok: false, auth: m.indexOf("AUTH: ") === 0, error: m.replace(/^AUTH: /, "") };
  if (out.error === FROZEN_MSG) out.frozen = true;
  return out;
}

// Seller's wallet screen: balances, the deposit address, and their history.
function sellerWallet(b) {
  try {
    var me = requireSeller(b.token);
    var txs = readRows("transactions").filter(function (r) { return r.id !== "" && String(r.seller_id) === String(me.id) && String(r.type) !== "purchase"; }).map(txPublic).reverse();
    txs = txs.concat(deliveredTxs(me.id), orderPayTxs(me.id)).sort(byDateDesc);   // + delivered earnings − order payments
    var prof = publicSeller(me, ""); delete prof.token;   // current shop details (rating, verified…) for the panel
    return { ok: true, balances: sellerBalances(me.id), depositAddress: USDT_ADDRESS, transactions: txs, seller: prof, packages: packageList() };
  } catch (err) { return authErr(err); }
}

/* ---- A seller's payout / bank account details (one row per seller) ---- */

// The seller's saved payment details, shaped for the form. Empty defaults when
// they haven't configured one yet.
function sellerBankPublic(r) {
  r = r || {};
  var on = function (v) { return truthyFlag(v) ? 1 : 0; };
  return {
    cashOn: on(r.cash_on), bankOn: on(r.bank_on),
    bankName: String(r.bank_name || ""), bankAccName: String(r.bank_acc_name || ""),
    bankAccNo: String(r.bank_acc_no || ""), ifsc: String(r.ifsc || ""),
    usdtOn: on(r.usdt_on), usdtLink: String(r.usdt_link || ""), usdtAddress: String(r.usdt_address || "")
  };
}

// GET the seller's bank/payment account (for editing later).
function sellerBankGet(b) {
  try {
    var me = requireSeller(b.token);
    ensureColumns("bank_accounts", SHEETS.bank_accounts.headers);
    var row = readRows("bank_accounts").filter(function (r) { return String(r.seller_id) === String(me.id); })[0];
    return { ok: true, bank: sellerBankPublic(row) };
  } catch (err) { return authErr(err); }
}

// Create or UPDATE the seller's bank/payment account (upsert by seller_id, so
// a seller can edit it any time).
function sellerBankSave(b) {
  try {
    var me = requireSeller(b.token);
    return bankUpsert(me.id, b);
  } catch (err) { return authErr(err); }
}
// Staff/admin: read or save a seller's payout details (e.g. to add the bank
// account before a withdrawal). Staff only for their own sellers.
function adminSellerBank(p, meData) {
  var sid = p.sellerId, deny = ownsSellerCheck(sid, meData);
  if (deny) return deny;
  if (!readRows("sellers").some(function (r) { return String(r.id) === String(sid); })) return { ok: false, error: "Seller not found." };
  ensureColumns("bank_accounts", SHEETS.bank_accounts.headers);
  var row = readRows("bank_accounts").filter(function (r) { return String(r.seller_id) === String(sid); })[0];
  return { ok: true, bank: sellerBankPublic(row) };
}
function adminSaveSellerBank(p, meData) {
  var sid = p.sellerId, deny = ownsSellerCheck(sid, meData);
  if (deny) return deny;
  if (!readRows("sellers").some(function (r) { return String(r.id) === String(sid); })) return { ok: false, error: "Seller not found." };
  return bankUpsert(sid, p);
}
function bankUpsert(sellerId, b) {
    ensureColumns("bank_accounts", SHEETS.bank_accounts.headers);
    var flag = function (v) { return truthyFlag(v) ? 1 : 0; };
    var patch = {
      seller_id: sellerId,
      cash_on: flag(b.cashOn), bank_on: flag(b.bankOn),
      bank_name: String(b.bankName || "").trim().slice(0, 120),
      bank_acc_name: String(b.bankAccName || "").trim().slice(0, 120),
      bank_acc_no: String(b.bankAccNo || "").trim().slice(0, 60),
      ifsc: String(b.ifsc || "").trim().slice(0, 40),
      usdt_on: flag(b.usdtOn), usdt_link: String(b.usdtLink || "").trim().slice(0, 300),
      usdt_address: String(b.usdtAddress || "").trim().slice(0, 200)
    };
    var cur = readRows("bank_accounts").filter(function (r) { return String(r.seller_id) === String(sellerId); })[0];
    if (cur && cur.id !== "" && cur.id != null) {
      patch.id = cur.id;
      var res = saveRecord("bank_accounts", patch, function () { return ""; });
      if (!res.ok) return res;
    } else {
      var now = new Date().toISOString();
      patch.id = nextId(sheet("bank_accounts")); patch.createdAt = now; patch.updatedAt = now;
      appendNamed("bank_accounts", patch);
    }
    return { ok: true, bank: sellerBankPublic(patch) };
}

// Offline wallet (or guarantee) recharge: creates a PENDING transaction with a
// payment-voucher image; a staff member approves it to credit the balance.
function sellerDeposit(b) {
  try {
    var me = requireSeller(b.token);
    var amount = Number(b.amount) || 0;
    if (!(amount > 0)) return { ok: false, error: "Enter a valid amount." };
    var type = (b.purpose === "guarantee") ? "guarantee" : "deposit", voucher = "";
    // The payment screenshot (voucher) is required.
    if (!/^data:image\//.test(String(b.voucher || ""))) return { ok: false, error: "Please upload the payment screenshot (photo)." };
    // Vouchers live in  seller/images/<sellerId>/transaction/
    var folder = driveChild(driveChild(driveImagesFolder("seller"), String(me.id)), "transaction");
    voucher = uploadImageTo(b.voucher, type + "-" + me.id, folder, 1200);
    if (!voucher) return { ok: false, error: "Couldn't upload the photo. Please try again." };
    var res = withLock(function () {
      var now = new Date().toISOString(), sh = sheet("transactions");
      appendNamed("transactions", { id: nextId(sh), seller_id: me.id, type: type, method: "usdt", amount: round2(amount),
        currency: CURRENCY_SYMBOL, account: "", voucher: voucher, status: "pending", note: "", createdAt: now, updatedAt: now });
      return { ok: true };
    });
    if (!res.ok) { deleteDriveFile(voucher); return res; }
    return { ok: true, message: "Your recharge request has been submitted for review." };
  } catch (err) { return authErr(err); }
}

// Withdrawal request: only allowed up to the current wallet balance; staff approve
// it to release the payout.
function sellerWithdraw(b) {
  try {
    var me = requireSeller(b.token);
    var amount = Number(b.amount) || 0;
    if (!(amount > 0)) return { ok: false, error: "Enter a valid amount." };
    // Guarantee money is locked and pending requests are reserved: the amount
    // (in $, like the wallet) can't be more than wallet − guarantee − pending
    // withdrawals. Checked again when an admin approves it (adminUpdateTx).
    var bal = sellerBalances(me.id), available = bal.withdrawable;
    if (round2(bal.walletMoney - bal.guaranteeMoney) <= 0) return { ok: false, error: "Your wallet money must be above your guarantee money to withdraw." };
    if (available <= 0) return { ok: false, error: "You have no withdrawable money left — your pending withdrawal requests already cover it." };
    if (round2(amount) > available) return { ok: false, error: "You can withdraw up to $" + available.toFixed(2) + " only." };
    var method = (b.method === "bank" ? "bank" : "usdt");
    // Payout account: use what was sent, else fall back to the seller's saved
    // payment details (Payment Settings → bank_accounts) so staff know where to pay.
    var account = String(b.account || "").trim().slice(0, 200) || sellerPayoutAccount(me.id, method);
    if (!account) return { ok: false, error: method === "bank"
      ? "No bank account added yet. Add your bank account before sending a withdrawal request."
      : "No USDT address added yet. Add your USDT address before sending a withdrawal request." };
    var pinErr = checkTxPassword(me, b.txPasswordHash);   // a withdrawal needs the transaction password
    if (pinErr) return pinErr;
    var now = new Date().toISOString(), sh = sheet("transactions");
    appendNamed("transactions", { id: nextId(sh), seller_id: me.id, type: "withdraw", method: method,
      amount: round2(amount), currency: "$", account: account, voucher: "", status: "pending", note: String(b.note || "").slice(0, 300), createdAt: now, updatedAt: now });
    return { ok: true, message: "Your withdrawal request has been submitted." };
  } catch (err) { return authErr(err); }
}

// The seller's saved payout details (Payment Settings → bank_accounts) as one
// line for a withdrawal: bank name • holder • account no • IFSC, or the USDT address.
function sellerPayoutAccount(sellerId, method) {
  var bank = readRows("bank_accounts").filter(function (r) { return String(r.seller_id) === String(sellerId); })[0];
  if (!bank) return "";
  if (method === "bank") return [bank.bank_name, bank.bank_acc_name, bank.bank_acc_no, bank.ifsc].filter(function (x) { return String(x == null ? "" : x).trim(); }).join(" • ").slice(0, 200);
  return String(bank.usdt_address || bank.usdt_link || "").slice(0, 200);
}

/* Admin: review transactions + set a seller's guarantee money.
   A superadmin/manager sees every seller; a STAFF member sees only the sellers
   who registered with that staff member's own staff_code (invite). */
// Which sellers an admin may see: superadmin/manager → all; staff → only the
// sellers who registered with that staff member's own staff_code (invite).
function walletScope(meData) {
  var role = adminRole(meData || []);
  var myCode = String((meData && meData[A.staffCode]) || "").trim().toUpperCase();
  var sellers = readSellers();
  if (role === "staff")
    sellers = sellers.filter(function (s) { return String(s.invite || "").trim().toUpperCase() === myCode && myCode !== ""; });
  var allowed = {}, nameOf = {};
  sellers.forEach(function (s) { allowed[String(s.id)] = true; nameOf[String(s.id)] = s.shopName || s.name || ("#" + s.id); });
  return { sellers: sellers, allowed: allowed, nameOf: nameOf };
}
function adminWallet(meData) {
  var sc = walletScope(meData);
  var txs = readRows("transactions").filter(function (r) { return r.id !== "" && sc.allowed[String(r.seller_id)] && String(r.type) !== "purchase"; }).map(function (r) {
    var pub = txPublic(r); pub.sellerId = Number(r.seller_id) || r.seller_id; pub.sellerName = sc.nameOf[String(r.seller_id)] || ("#" + r.seller_id); return pub;
  }).reverse().concat(deliveredTxs(null, sc.nameOf), orderPayTxs(null, sc.nameOf)).sort(byDateDesc);
  var rows = sc.sellers.map(function (s) { var bal = sellerBalances(s.id);
    return { id: s.id, shopName: s.shopName, name: s.name, email: s.email, guaranteeMoney: bal.guaranteeMoney, walletMoney: bal.walletMoney, pendingBalance: bal.pendingBalance, totalVisitors: bal.totalVisitors,
             pendingWithdraw: bal.pendingWithdraw, withdrawable: bal.withdrawable }; });
  return { transactions: txs, sellers: rows, depositAddress: USDT_ADDRESS };
}

// Lean polling feed for real-time alerts: returns transactions NEWER than
// `sinceId` (scoped to the admin's sellers) plus the current maxId. Staff only
// ever get their own sellers' transactions; admin/manager get everyone's.
function walletFeed(meData, sinceId) {
  var sc = walletScope(meData), since = Number(sinceId) || 0, maxId = since, out = [], badge = 0;
  var today = Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd");
  readRows("transactions").forEach(function (r) {
    if (r.id === "" || !sc.allowed[String(r.seller_id)]) return;
    var id = Number(r.id) || 0;
    if (id > maxId) maxId = id;
    // Menu badge: requests that are new today (IST) or still pending.
    if (String(r.type) !== "purchase") {
      var d = r.createdAt ? new Date(r.createdAt) : null;
      var isToday = d && !isNaN(d) && Utilities.formatDate(d, "Asia/Kolkata", "yyyy-MM-dd") === today;
      if (isToday || String(r.status || "pending") === "pending") badge++;
    }
    if (id > since && String(r.type) !== "purchase") {   // purchases are automatic, not requests
      var pub = txPublic(r); pub.sellerId = Number(r.seller_id) || r.seller_id;
      pub.sellerName = sc.nameOf[String(r.seller_id)] || ("#" + r.seller_id); out.push(pub);
    }
  });
  return { transactions: out, maxId: maxId, badge: badge };
}
function adminUpdateTx(p) {
  if (["approved", "rejected", "pending"].indexOf(p.status) < 0) return { ok: false, error: "Invalid status." };
  var row = readRows("transactions").filter(function (r) { return String(r.id) === String(p.id); })[0];
  if (!row) return { ok: false, error: "Transaction not found." };
  var patch = { id: p.id, status: p.status };
  if (p.note !== undefined) patch.note = String(p.note || "").slice(0, 300);   // keep the existing note unless one is sent
  // On approval the admin converts the seller's ₹ amount to USD at the current
  // rate: they send the final amount and currency ($), which is what the wallet
  // is credited (deposit) or debited (withdraw) in. Balances sum approved amounts.
  var hasAmt = (p.amount !== undefined && p.amount !== "" && p.amount != null && !isNaN(Number(p.amount)) && Number(p.amount) > 0);
  if (hasAmt) patch.amount = round2(Number(p.amount));
  if (p.currency !== undefined && String(p.currency) !== "")
    patch.currency = String(p.currency).slice(0, 8);
  // When the RESULT is an approved WITHDRAWAL, the USD amount can't exceed the
  // seller's withdrawable balance (wallet − guarantee), computed as if this row
  // weren't counted — so re-editing an already-approved withdrawal is correct.
  if (p.status === "approved" && String(row.type) === "withdraw") {
    var usd = hasAmt ? round2(Number(p.amount)) : (Number(row.amount) || 0);
    var already = (String(row.status) === "approved") ? (Number(row.amount) || 0) : 0;   // add back its current deduction
    var bal = sellerBalances(row.seller_id), avail = round2(bal.walletMoney + already - bal.guaranteeMoney);
    if (usd > avail) return { ok: false, error: "Approved amount $" + usd.toFixed(2) + " exceeds the seller's withdrawable balance $" + avail.toFixed(2) + " (wallet − guarantee)." };
  }
  return saveRecord("transactions", patch, function () { return ""; });
}

// A staff/manager/admin records a deposit (or guarantee top-up) or a WITHDRAWAL
// on a seller's behalf. It's created PENDING — a superadmin/manager still has to
// approve it before it credits / debits the wallet. Staff may only do this for
// their OWN sellers. A withdrawal is in USD and can't be more than the seller's
// withdrawable money (wallet − guarantee); with no payout account given, the
// seller's saved payment details are used.
function adminAddDeposit(p, meData) {
  var sid = p.seller_id || p.id;
  if (ownsSellerCheck(sid, meData)) return ownsSellerCheck(sid, meData);
  var amount = Number(p.amount) || 0;
  if (!(amount > 0)) return { ok: false, error: "Enter a valid amount." };
  var s = readRows("sellers").filter(function (r) { return String(r.id) === String(sid); })[0];
  if (!s) return { ok: false, error: "Seller not found." };
  var type = (p.purpose === "guarantee") ? "guarantee" : (p.type === "withdraw" ? "withdraw" : "deposit");
  var method = (p.method === "bank" ? "bank" : "usdt"), account = String(p.account || "").trim().slice(0, 200), currency = CURRENCY_SYMBOL;
  var note = String(p.note || "").trim().slice(0, 300), status = "pending";
  // Deposit currency (₹ or $) chosen in the admin panel.
  if (type !== "withdraw" && (p.currency === "$" || p.currency === "₹")) currency = p.currency;
  // A superadmin/manager may record a deposit as already approved (credits the
  // wallet now) or rejected. Staff deposits always start pending.
  if (type !== "withdraw" && (p.status === "approved" || p.status === "rejected")) {
    if (adminRole(meData) === "staff") return { ok: false, error: "Only a manager or admin can approve or reject a deposit." };
    status = p.status;
  }
  if (type === "withdraw") {
    var bal = sellerBalances(sid), avail = bal.withdrawable;
    var why = "wallet $" + bal.walletMoney.toFixed(2) + " − guarantee $" + bal.guaranteeMoney.toFixed(2) + (bal.pendingWithdraw > 0 ? " − pending $" + bal.pendingWithdraw.toFixed(2) : "");
    if (avail <= 0) return { ok: false, error: "This seller has no withdrawable money (" + why + ")." };
    if (round2(amount) > avail) return { ok: false, error: "Only $" + avail.toFixed(2) + " can be withdrawn (" + why + ")." };
    if (!account) account = sellerPayoutAccount(sid, method);
    if (!account) return { ok: false, error: method === "bank"
      ? "This seller has no bank account yet. Add their bank account first."
      : "This seller has no USDT address yet. Add their USDT address first." };
    currency = "$";   // checked against the wallet in USD
    var by = String(meData[A.name] || meData[A.user] || "staff");
    note = (note ? note + " · " : "") + "Requested by " + by;
  }
  var now = new Date().toISOString(), sh = sheet("transactions");
  appendNamed("transactions", { id: nextId(sh), seller_id: sid, type: type, method: method,
    amount: round2(amount), currency: currency, account: account, voucher: "",
    status: status, note: note.slice(0, 300), createdAt: now, updatedAt: now });
  return { ok: true };
}

// Returns an error object when `meData` is a staff member who does NOT own the
// seller `sid` (seller registered with their staff_code); "" otherwise.
function ownsSellerCheck(sid, meData) {
  if (adminRole(meData || []) !== "staff") return "";
  var myCode = String((meData && meData[A.staffCode]) || "").trim().toUpperCase();
  var s = readRows("sellers").filter(function (r) { return String(r.id) === String(sid); })[0];
  if (!s || myCode === "" || String(s.invite || "").trim().toUpperCase() !== myCode)
    return { ok: false, error: "You can only manage your own sellers." };
  return "";
}
// Guarantee money + the shop's "total visitors" count (shown to the seller on
// their dashboard). Both live on the seller's Wallet row.
function adminSetGuarantee(p, meData) {
  var sid = p.seller_id || p.id;
  // Staff may only manage guarantee for the sellers who registered with their code.
  if (ownsSellerCheck(sid, meData)) return ownsSellerCheck(sid, meData);
  var amount = Math.max(0, Number(p.amount) || 0), now = new Date().toISOString();
  var rec = { guarantee: round2(amount), updatedAt: now };
  if (p.totalVisitors !== undefined && p.totalVisitors !== "") {
    var tv = Number(p.totalVisitors);
    if (!isFinite(tv) || tv < 0) return { ok: false, error: "Total visitors must be 0 or more." };
    rec.total_visitor = Math.floor(tv);
  }
  ensureWalletVisitorColumn();
  var cur = readRows("wallet").filter(function (r) { return String(r.seller_id) === String(sid); })[0];
  if (cur) { rec.id = cur.id; saveRecord("wallet", rec, function () { return ""; }); }
  else { rec.id = nextId(sheet("wallet")); rec.seller_id = sid; if (rec.total_visitor === undefined) rec.total_visitor = 0; appendNamed("wallet", rec); }
  return { ok: true };
}
// Add the Wallet tab's "total_visitor" column right AFTER "guarantee" (older
// sheets don't have it). Everything reads/writes by column name, so inserting
// a column in the middle is safe.
function ensureWalletVisitorColumn() {
  var sh = sheet("wallet"), hdr = sheetHeaders("wallet");
  if (hdr.indexOf("total_visitor") > -1) return;
  var g = hdr.indexOf("guarantee");
  if (g < 0) { ensureColumns("wallet", ["total_visitor"]); return; }
  sh.insertColumnAfter(g + 1);
  sh.getRange(1, g + 2).setValue("total_visitor");
  dropRowsCache();
}

// Sellers for the admin panel: staff only get the sellers who registered with
// their own staff code. Secrets (password / sign-in token hashes) never leave
// the server — just whether a password is set.
function adminSellerList(meData) {
  var nProducts = {};   // products each seller has added to their shop
  readRows("sellerproducts").forEach(function (r) { if (r.id !== "") nProducts[String(r.seller_id)] = (nProducts[String(r.seller_id)] || 0) + 1; });
  return walletScope(meData).sellers.map(function (v) {
    var out = {};
    Object.keys(v).forEach(function (k) { if (k !== "passwordHash" && k !== "passwordHashPhone" && k !== "tokenHash" && k !== "tokenExpires" && k !== "txPasswordHash") out[k] = v[k]; });
    out.hasPassword = !!String(v.passwordHash || "");
    out.hasTxPassword = !!String(v.txPasswordHash || "");
    out.productCount = nProducts[String(v.id)] || 0;
    return out;
  });
}

// Admin users who own a staff code (the code sellers register with) — used by
// superadmins/managers to filter the Sellers page by staff and to assign a
// seller to a staff member. Never includes password/token data.
function staffDirectory() {
  return readRows("users").filter(function (u) { return u.id !== "" && String(u.staff_code || "").trim(); }).map(function (u) {
    return { code: String(u.staff_code).trim().toUpperCase(), name: String(u.name || u.username || ""), username: String(u.username || ""),
             role: String(u.role || "superadmin"), status: String(u.status || "active") };
  });
}

// Add or edit a seller from the admin panel.
//  - Staff: view only — they can't edit a seller; a seller they ADD is tied to their
//    staff code (invite + staff_code), so it shows up in their lists.
//  - superadmin/manager: any seller.
//  - passwordHash (optional) is hashed in the browser like the sign-in page
//    does: salt "seller:<email, or mobile digits>".
//  - email / mobile must be unique (they're the sign-in id).
function adminSaveVendor(p, meData) {
  var staff = adminRole(meData) === "staff";
  var myCode = String(meData[A.staffCode] || "").trim().toUpperCase();
  // Staff only VIEW existing sellers (they can still add a new one under their code).
  if (p.id && staff) return { ok: false, error: "Staff can view sellers but can't edit them. Ask a manager or admin." };
  if (p.id) { var deny = ownsSellerCheck(p.id, meData); if (deny) return deny; }
  else if (staff && !myCode) return { ok: false, error: "Your account has no staff code yet. Ask an admin to run initSheets." };

  // Shop created date (optional, "YYYY-MM-DD" in IST): a real date, not in the future.
  var created = "";
  if (p.createdAt !== undefined && p.createdAt !== "") {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(p.createdAt));
    var d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
    if (!d || d.getUTCDate() !== +m[3] || +m[1] < 2000) return { ok: false, error: "Enter a valid shop created date." };
    if (String(p.createdAt) > Utilities.formatDate(new Date(), "Asia/Kolkata", "yyyy-MM-dd")) return { ok: false, error: "The shop created date can't be in the future." };
    created = p.createdAt + "T00:00:00+05:30";
  }
  var rec = {};
  ["id", "shopName", "name", "email", "phone", "status", "shop_status", "rating"].forEach(function (k) { if (p[k] !== undefined) rec[k] = p[k]; });
  if (rec.email !== undefined) rec.email = normId(rec.email);
  if (rec.phone !== undefined) rec.phone = String(rec.phone).trim().slice(0, 30);
  if (p.passwordHash) {
    rec.passwordHash = String(p.passwordHash);
    rec.passwordHashPhone = p.passwordHashPhone ? String(p.passwordHashPhone) : "";   // mobile sign-in for sellers with email + mobile
    if (p.id) endSessions("seller", p.id);   // new password set by staff → signed out on every device
  }
  // Freeze / unfreeze the account (frozen sellers can't sign in; open sessions end).
  if (p.frozen !== undefined) {
    var fz = p.frozen === true || truthyFlag(p.frozen);
    rec.frozen = fz ? "1" : "";
    if (p.id) {
      var was = readRows("sellers").filter(function (v) { return String(v.id) === String(p.id); })[0];
      if (!was || truthyFlag(was.frozen) !== fz) rec.frozenAt = fz ? istNow() : "";
    } else rec.frozenAt = fz ? istNow() : "";
  }

  if (!staff && p.invite !== undefined) {          // superadmin/manager: assign to a staff member ("" = none)
    var code = String(p.invite || "").trim().toUpperCase();
    if (code && !staffDirectory().some(function (s) { return s.code === code; })) return { ok: false, error: "Unknown staff code." };
    rec.invite = code; rec.staff_code = code;
  }
  if (!p.id) {
    if (staff) { rec.invite = myCode; rec.staff_code = myCode; }
    if (rec.status === undefined) rec.status = 0;
    if (rec.shop_status === undefined) rec.shop_status = 0;
  }
  // The sign-in id (email or mobile) must belong to one seller only.
  var em = rec.email, ph = rec.phone !== undefined ? loginId(rec.phone) : "";
  if (em || ph) {
    var clash = readRows("sellers").some(function (v) {
      if (v.id === "" || String(v.id) === String(p.id || "")) return false;
      return (em && normId(v.email) === em) || (ph && ph.length >= 6 && loginId(v.phone) === ph);
    });
    if (clash) return { ok: false, error: "Another seller already uses that email or mobile number." };
  }
  if (!p.id && rec.passwordHash && !em && ph.length < 6) return { ok: false, error: "Add an email or mobile number so the seller can sign in." };
  // The password hash is tied to the sign-in email (or the mobile when there's no
  // email). Changing that without a new password would lock the seller out.
  if (p.id && !p.passwordHash) {
    var cur = readRows("sellers").filter(function (v) { return String(v.id) === String(p.id); })[0];
    if (cur && String(cur.passwordHash || "")) {
      var next = { email: rec.email !== undefined ? rec.email : cur.email, phone: rec.phone !== undefined ? rec.phone : cur.phone };
      if (sellerSaltId(next) !== sellerSaltId(cur))
        return { ok: false, error: "Set a new password too when you change the seller's sign-in email/mobile." };
      if (rec.phone !== undefined && loginId(rec.phone) !== loginId(cur.phone)) rec.passwordHashPhone = "";   // re-linked on their next email sign-in
    }
  }
  // Account package (set by staff/admin): silver / elite / premium + expiry date.
  if (p.package !== undefined && p.package !== "") {
    var pk = String(p.package).toLowerCase();
    if (!pkgMap()[pk]) return { ok: false, error: "Unknown package." };
    rec.package = pk;
  }
  if (p.packageExpires !== undefined) {
    var pe = String(p.packageExpires || "").trim();
    if (pe && !/^\d{4}-\d{2}-\d{2}$/.test(pe)) return { ok: false, error: "Enter a valid package expiry date." };
    rec.package_expires = rec.package === pkgOrder()[0] ? "" : pe;
  }
  if (p.txPasswordHash !== undefined && p.txPasswordHash !== "" && !validTxHash(p.txPasswordHash))
    return { ok: false, error: "The transaction password must be exactly 6 digits." };
  ensureColumns("sellers", SHEETS.sellers.headers);
  var res = saveRecord("sellers", rec, validateVendor);
  if (!res.ok) return res;
  if (validTxHash(p.txPasswordHash)) {   // needs the row id, so written after the save
    var tsh = sheet("sellers"), trow = findRowById(tsh, res.record.id), tcol = sheetHeaders("sellers").indexOf("txPasswordHash") + 1;
    if (trow && tcol) tsh.getRange(trow, tcol).setNumberFormat("@").setValue(txPasswordStore(res.record.id, p.txPasswordHash));
  }
  if (created) {   // saveRecord never changes createdAt, so write it here
    var sh = sheet("sellers"), row = findRowById(sh, res.record.id), col = sheetHeaders("sellers").indexOf("createdAt") + 1;
    if (row && col) sh.getRange(row, col).setNumberFormat("@").setValue(created);
  }
  return { ok: true, id: res.record.id };
}

// A seller's shop rating: a number from 0 to 5 (shown as stars on the seller
// dashboard). Blank/invalid becomes 0.
function clampRating(v) {
  var n = Number(v);
  if (!isFinite(n)) n = 0;
  return Math.min(5, Math.max(0, n));
}

// Save a seller's certificate (image OR PDF data URL) into a Drive folder and
// return a viewable URL. Returns "" when nothing
// was provided.
function saveSellerDoc(dataUrl, folder, label) {
  var m = /^data:([^;]+);base64,(.*)$/.exec(String(dataUrl || ""));
  if (!m) return "";
  try {
    var mime = m[1], ext = (mime.split("/")[1] || "bin").split("+")[0];
    var blob = Utilities.newBlob(Utilities.base64Decode(m[2]), mime, label + "_" + Date.now() + "." + ext);
    var file = folder.createFile(blob);
    try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
    if (/^image\//i.test(mime)) return "https://drive.google.com/thumbnail?id=" + file.getId() + "&sz=w1200";
    return "https://drive.google.com/file/d/" + file.getId() + "/view";
  } catch (err) { return ""; }
}

// For the admin: expose status as active/pending and shop_status as
// verified/unverified, plus the raw fields the admin may want to see.
function readSellers() {
  return readRows("sellers").filter(function (v) { return v.id !== ""; }).map(function (v) {
    v.id = Number(v.id) || v.id; v.phone = String(v.phone || "");
    v.status = truthyFlag(v.status) ? "active" : "pending";
    v.shopStatus = truthyFlag(v.shop_status) ? "verified" : "unverified";
    v.staffCode = String(v.staff_code || "");
    v.rating = clampRating(v.rating);
    v.frozen = truthyFlag(v.frozen);
    var pkg = sellerPackage(v); v.package = pkg.key; v.packageName = pkg.name; v.package_expires = ymd(v.package_expires);
    return v;
  });
}

/* -------------------------------- Carts ---------------------------------- */
// A cart belongs to a browser-generated cartId (stored in localStorage). Each
// product in the cart is one row with its quantity. saveCart replaces the whole
// cart for a cartId with the posted items, so the sheet mirrors the basket.

function saveCart(b) {
  var cartId = String(b.cartId || "").trim();
  if (!cartId) return { ok: false, error: "Missing cart id." };
  var items = (b.items || []).filter(function (i) { return i && (Number(i.qty) > 0); });
  var sh = sheet("carts"), now = new Date().toISOString();

  // Delete existing rows for this cart (bottom-up so indexes stay valid).
  var rows = sh.getDataRange().getValues();
  for (var i = rows.length - 1; i >= 1; i--) if (String(rows[i][C.cart]) === cartId) sh.deleteRow(i + 1);

  items.slice(0, 200).forEach(function (it) {
    appendRowAsText(sh, [ nextId(sh), cartId, String(it.id || it.productId || ""),
      String(it.name || "").slice(0, 140), Number(it.price) || 0, Math.max(1, Math.floor(Number(it.qty) || 1)), now, now ]);
  });
  return { ok: true, count: items.length };
}

function getCartItems(cartId) {
  cartId = String(cartId || "").trim();
  if (!cartId) return [];
  return readRows("carts").filter(function (r) { return String(r.cartId) === cartId; }).map(function (r) {
    return { productId: String(r.productId || ""), name: String(r.name || ""),
             price: Number(r.price) || 0, qty: Math.max(1, Math.floor(Number(r.qty) || 1)) };
  });
}

/* ------------------------------- Orders ---------------------------------- */
// Orders columns: 0 id | 1 userId | 2 identifier | 3 itemsJson | 4 total | 5 status | 6 createdAt

function createOrder(b) {
  ensureColumns("orders", SHEETS.orders.headers);
  var id = nextId(sheet("orders")), now = istNow();
  appendNamed("orders", { id: id, userId: Number(b.userId) || b.userId || "guest", identifier: normId(b.identifier) || "",
    itemsJson: JSON.stringify(b.items || []), total: Number(b.total) || 0, status: "pending", createdAt: now, updatedAt: now });
  return { ok: true, orderId: id };
}

function getOrders(userId) {
  return readRows("orders").filter(function (o) { return o.id !== "" && String(o.userId) === String(userId); })
    .map(orderRec).reverse();
}

// An order from a readRows() object (columns matched by NAME, so a hand-
// reordered Orders tab still works). If `total` isn't a number (e.g. damaged by
// an old bug that wrote the status into it) it's recomputed from the items.
function orderItemsTotal(items) {
  return round2((items || []).reduce(function (n, it) { return n + (Number(it.price) || 0) * (Number(it.qty) || 1); }, 0));
}
// Stored status → current list ("received", blank or unknown → "pending").
function orderStatus(s) { s = String(s || "").trim().toLowerCase(); return ORDER_STATUSES.indexOf(s) > -1 ? s : "pending"; }
function orderRec(o) {
  var items = safeParse(o.itemsJson), t = Number(o.total);
  return { id: Number(o.id) || o.id, userId: o.userId, identifier: String(o.identifier || ""), items: items,
           total: (o.total === "" || isNaN(t)) ? orderItemsTotal(items) : t, status: orderStatus(o.status), createdAt: o.createdAt,
           sellerId: o.seller_id === "" || o.seller_id == null ? "" : (Number(o.seller_id) || o.seller_id),
           customerName: String(o.customer_name || ""), customerPhone: String(o.customer_phone || ""),
           address: String(o.address || ""), note: String(o.note || ""), createdBy: String(o.created_by || ""),
           updatedAt: o.updatedAt || "" };
}

/* ---- Staff-placed orders (VIP customers who don't order themselves) ----
   A staff member picks a seller, one of that seller's products and a quantity,
   and enters the customer's details. The order is stored with seller_id so it
   shows in that seller's dashboard; staff then move it through the statuses
   (received → processing → shipped → delivered). Staff may only order for the
   sellers who registered with their staff code (same rule as the wallet). */
function adminPlaceOrder(p, meData) {
  var sid = p.sellerId, deny = ownsSellerCheck(sid, meData);
  if (deny) return deny;
  var seller = readRows("sellers").filter(function (r) { return String(r.id) === String(sid); })[0];
  if (!seller) return { ok: false, error: "Seller not found." };
  var name = String(p.customerName || "").trim().slice(0, 100);
  if (!name) return { ok: false, error: "Enter the customer's name." };
  var qty = Math.floor(Number(p.qty) || 0);
  if (qty < 1 || qty > 9999) return { ok: false, error: "Enter a quantity between 1 and 9999." };
  var item = sellerProductList(sid).filter(function (x) { return String(x.id) === String(p.sellerProductId); })[0];
  if (!item) return { ok: false, error: "That product is no longer in this seller's shop." };
  // item.qty = units still available (bought − delivered)
  if (qty > item.qty) return { ok: false, error: item.qty > 0
    ? "Only " + item.qty + " unit" + (item.qty === 1 ? "" : "s") + " of this product left in the seller's shop."
    : "This product is sold out in the seller's shop — the seller needs to add more stock." };
  var price = round2(item.price), total = round2(price * qty), now = istNow();
  ensureColumns("orders", SHEETS.orders.headers);
  var id = nextId(sheet("orders")), key = newOrderKey();
  appendNamed("orders", {
    id: id, userId: "staff", identifier: key,
    itemsJson: JSON.stringify([{ id: item.productId, sellerProductId: item.id, name: item.name, price: price, qty: qty,
                                  profit: round2(item.profit), imageUrl: item.imageUrl }]),
    total: total, status: "pending", createdAt: now, updatedAt: now,
    seller_id: sid, customer_name: name, customer_phone: String(p.customerPhone || "").trim().slice(0, 30),
    address: String(p.address || "").trim().slice(0, 500), note: String(p.note || "").trim().slice(0, 500),
    created_by: String(meData[A.name] || meData[A.user] || "")
  });
  return { ok: true, orderId: id, orderKey: key, total: total };
}

// A seller's own orders (newest first) for their dashboard.
function sellerOrders(b) {
  try {
    var me = requireSeller(b.token);
    var list = readRows("orders").filter(function (o) { return o.id !== "" && String(o.seller_id) === String(me.id); })
      .map(function (o) { var r = orderRec(o); delete r.userId; delete r.createdBy; return r; }).reverse();
    return { ok: true, orders: list };
  } catch (err) { return authErr(err); }
}

// A seller moves one of their OWN orders from Pending to Processing, paying the
// order amount from their wallet (see orderPaidActive). Every other step (On
// the way, Delivered — which credits amount + profit — Cancelled) is done by
// staff/admin.
function sellerOrderStatus(b) {
  try {
    var me = requireSeller(b.token);
    if (b.status !== "processing") return { ok: false, error: "You can only move an order to Processing." };
    var row = readRows("orders").filter(function (o) { return o.id !== "" && String(o.id) === String(b.id) && String(o.seller_id) === String(me.id); })[0];
    if (!row) return { ok: false, error: "Order not found." };
    if (orderStatus(row.status) !== "pending") return { ok: false, error: "Only a pending order can be moved to Processing." };
    var pinErr = checkTxPassword(me, b.txPasswordHash);   // the payment needs the transaction password
    if (pinErr) return pinErr;
    // The order amount is paid from the wallet — it must cover it.
    var amount = round2(orderRec(row).total), bal = sellerBalances(me.id);
    if (!(amount > 0)) return { ok: false, error: "This order has no amount to pay." };
    if (bal.walletMoney < amount)
      return { ok: false, insufficient: true, error: "Insufficient wallet balance: this order needs $" + amount.toFixed(2) + " and your wallet has $" + bal.walletMoney.toFixed(2) + ". Please recharge your wallet." };
    ensureColumns("orders", ["paid_amount", "paidAt"]);
    var now = istNow();
    var res = saveRecord("orders", { id: row.id, status: "processing", paid_amount: amount, paidAt: now }, function () { return ""; });
    if (!res.ok) return res;
    var r = orderRec(res.record); delete r.userId; delete r.createdBy;
    return { ok: true, order: r, paid: amount, balances: sellerBalances(me.id) };
  } catch (err) { return authErr(err); }
}

// A seller upgrades their shop package, paying its price from the wallet
// (transaction password required). Only to a HIGHER package; it's valid for the
// package's days from today. The payment is an approved "package" transaction.
function sellerUpgradePackage(b) {
  try {
    var me = requireSeller(b.token);
    var key = String(b.package || "").toLowerCase(), want = pkgMap()[key], cur = sellerPackage(me), order = pkgOrder();
    if (!want) return { ok: false, error: "Choose a package." };
    if (order.indexOf(key) <= order.indexOf(cur.key)) return { ok: false, error: "You already have " + cur.name + " — choose a higher package." };
    var pinErr = checkTxPassword(me, b.txPasswordHash);
    if (pinErr) return pinErr;
    var bal = sellerBalances(me.id);
    if (bal.walletMoney < want.price)
      return { ok: false, insufficient: true, error: "Insufficient wallet balance: " + want.name + " costs $" + want.price.toFixed(2) + " and your wallet has $" + bal.walletMoney.toFixed(2) + ". Please recharge your wallet." };
    var now = new Date(), exp = Utilities.formatDate(new Date(now.getTime() + want.days * 864e5), "Asia/Kolkata", "yyyy-MM-dd");
    if (want.price > 0) {
      appendNamed("transactions", { id: nextId(sheet("transactions")), seller_id: me.id, type: "package", method: "wallet", amount: round2(want.price), currency: "$",
        account: "", voucher: "", status: "approved", note: "Upgrade " + cur.name + " → " + want.name + " (until " + exp + ")", createdAt: now.toISOString(), updatedAt: now.toISOString() });
    }
    ensureColumns("sellers", ["package", "package_expires"]);
    var res = saveRecord("sellers", { id: me.id, package: key, package_expires: exp }, function () { return ""; });
    if (!res.ok) return res;
    var v = readRows("sellers").filter(function (r) { return String(r.id) === String(me.id); })[0] || me;
    var prof = publicSeller(v, ""); delete prof.token;
    return { ok: true, seller: prof, balances: sellerBalances(me.id), paid: want.price };
  } catch (err) { return authErr(err); }
}

/* ------------------------------ Products --------------------------------- */

// Each category is one row; each product points at exactly one category via cat_id.
// Columns: id | cat_name | cat_img_url | cat_order. Returned in cat_order order
// with a frontend-friendly shape (name / imageUrl / order). The name column is
// read whether it's spelled cat_name, cate_name or name, so a differently-named
// header still works.
function catNameOf(c) {
  return String(c.cat_name !== undefined ? c.cat_name
              : c.cate_name !== undefined ? c.cate_name
              : (c.name || ""));
}
function readCategories() {
  return readRows("categories").filter(function (c) { return c.id !== ""; })
    .map(function (c) {
      return { id: Number(c.id) || c.id,
               name: catNameOf(c),
               imageUrl: String(c.cat_img_url || ""),
               sellerProfit: Math.max(0, Math.min(100, Number(c.seller_profit) || 0)),
               order: Number(c.cat_order) || 0 };
    })
    .sort(function (a, b) { return (a.order - b.order) || (Number(a.id) - Number(b.id)); });
}

// includeHidden=false for the public shop; the admin panel sees everything.
// Each product carries a sellerProfit ($): the stored value, or — when blank —
// computed from its category's seller_profit percentage × price.
function readProducts(includeHidden) {
  var out = [], pmap = categoryProfitMap();
  readRows("products").forEach(function (o) {
    if (o.id === "") return;
    if (!includeHidden && String(o.status) === "hidden") return;
    var cp = cleanProduct(o);
    cp.sellerProfit = productProfit(o, cp, pmap);
    out.push(cp);
  });
  return out;
}

// { categoryId: profitPercent } — used to auto-compute a product's profit.
function categoryProfitMap() {
  var m = {};
  readRows("categories").forEach(function (c) { m[String(c.id)] = Math.max(0, Math.min(100, Number(c.seller_profit) || 0)); });
  return m;
}
// A product's profit in $: the stored seller_profit, else price × category%/100.
function productProfit(o, cp, pmap) {
  var stored = o.seller_profit;
  if (stored !== "" && stored != null && !isNaN(Number(stored))) return Math.max(0, +Number(stored).toFixed(2));
  var pct = (pmap || categoryProfitMap())[String(cp.cat_id)] || 0, price = Number(cp.price) || 0;
  return (pct > 0 && price > 0) ? +(price * pct / 100).toFixed(2) : 0;
}

// Products sheet columns: id | name | cat_id | price | oldPrice | rating |
// quanitiy | badge | desc | imageUrl_json | createdAt | updatedAt.
// imageUrl_json holds one or more image URLs (a JSON array, or newline/comma
// separated). The returned object keeps the fields the storefront expects, with
// safe defaults for ones no longer stored (brand, choice, options, status…).
function parseImages(v) {
  if (v == null || v === "") return [];
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  var s = String(v).trim();
  if (s.charAt(0) === "[") { try { var a = JSON.parse(s); if (Array.isArray(a)) return a.map(String).filter(Boolean); } catch (e) {} }
  return s.split(/[\n,]+/).map(function (x) { return x.trim(); }).filter(Boolean);
}
function cleanProduct(o) {
  var imgs = parseImages(o.imageUrl_json !== undefined ? o.imageUrl_json : o.imageUrl);
  return {
    id: Number(o.id) || o.id,
    name: String(o.name || ""),
    cat_id: Number(o.cat_id) || o.cat_id,
    price: Number(o.price) || 0,
    oldPrice: (o.oldPrice === "" || o.oldPrice == null) ? "" : Number(o.oldPrice),
    rating: Number(o.rating) || 0,
    quantity: (o.quanitiy === "" || o.quanitiy == null) ? "" : Math.max(0, Math.floor(Number(o.quanitiy) || 0)),
    badge: String(o.badge || ""),
    desc: String(o.desc || ""),
    images: imgs,
    imageUrl: imgs[0] || "",
    sellerProfit: (o.seller_profit === "" || o.seller_profit == null) ? 0 : Math.max(0, Number(o.seller_profit) || 0),
    status: String(o.status || "active"),
    createdAt: o.createdAt, updatedAt: o.updatedAt,
    // compatibility defaults so the existing storefront keeps rendering
    brand: "", vendor_id: "", reviews: 0, choice: false, options: ""
  };
}

// Each tab is read from the Sheet at most ONCE per request (reads are the slow
// part: a seller's wallet alone used to read Orders 4 times, the admin wallet
// page did it for every seller). The cache holds the raw values; every call
// still builds fresh objects, so callers may change them freely. It's emptied
// whenever this request writes (saveRecord, appendNamed, …) and when it takes
// or releases the lock, so a save always works on the current data.
var _rowsCache = {};
function dropRowsCache() { _rowsCache = {}; }
function readRows(key) {
  var rows = _rowsCache[key] || (_rowsCache[key] = sheet(key).getDataRange().getValues());
  if (rows.length < 2) return [];
  var h = rows[0], out = [];
  for (var i = 1; i < rows.length; i++) {
    var o = {};
    for (var c = 0; c < h.length; c++) o[String(h[c] == null ? "" : h[c]).trim()] = rows[i][c];
    out.push(o);
  }
  return out;
}

// The tab's ACTUAL header row (trimmed), used so writes line up by column NAME
// instead of a fixed position — a hand-reordered or hand-extended sheet still
// works. Falls back to the canonical headers when the sheet has no header yet.
function sheetHeaders(key) {
  var sh = sheet(key), n = Math.max(sh.getLastColumn(), 1);
  var row = sh.getRange(1, 1, 1, n).getValues()[0].map(function (x) { return String(x == null ? "" : x).trim(); });
  return row.some(function (h) { return h !== ""; }) ? row : SHEETS[key].headers.slice();
}

// Append a record placing each field under its matching header column by NAME.
function appendNamed(key, rec) {
  dropRowsCache();
  var sh = sheet(key), hdr = sheetHeaders(key), r = sh.getLastRow() + 1;
  (SHEETS[key].textCols || []).forEach(function (name) { var c = hdr.indexOf(name) + 1; if (c > 0) sh.getRange(r, c).setNumberFormat("@"); });
  var row = hdr.map(function (h) { return rec[h] === undefined || rec[h] === null ? "" : rec[h]; });
  sh.getRange(r, 1, 1, row.length).setValues([row]);
  return row;
}

// Run manually from the editor to fill Categories + Products from CATALOG_URL.
function seedProducts() {
  if (!CATALOG_URL) throw new Error("Set CATALOG_URL at the top of Code.gs first.");
  var data = JSON.parse(UrlFetchApp.fetch(CATALOG_URL).getContentText());
  var r = importCatalog(data);
  SpreadsheetApp.getActive().toast("Seeded " + r.categories + " categories, " + r.products + " products");
}

function importCatalog(data) {
  var cats = data.categories || [], prods = (data.products || []).map(function (p) {
    p.status = p.status || "active"; return p;
  });
  writeRows("categories", cats);
  writeRows("products", prods);
  dropCatalogCache();
  return { categories: cats.length, products: prods.length };
}

function writeRows(key, items) {
  dropRowsCache();
  var headers = SHEETS[key].headers, sh = sheet(key);
  sh.clearContents();
  var rows = [headers].concat(items.map(function (it) {
    return headers.map(function (k) { return it[k] === undefined || it[k] === null ? "" : it[k]; });
  }));
  sh.getRange(1, 1, rows.length, headers.length).setValues(rows);
}

/* ============================ Support chat =============================== */
// One conversation per seller, between the seller and the support team (any
// admin/manager, or the staff member whose invite code the seller used).
// Messages tab: id | seller_id | sender ("seller"/"support") | admin_id |
// admin_name | text | images_json | status | createdAt | deliveredAt | seenAt
// status only moves forward: sent → delivered (the other side's app fetched
// it) → seen (the other side opened the conversation) — the WhatsApp ticks.
// Images are uploaded to Drive under  seller/images/<sellerId>/chat/.
var CHAT_RANK = { sent: 1, delivered: 2, seen: 3 };
var CHAT_MAX_IMAGES = 6;
function chatRank(v) { return CHAT_RANK[String(v || "sent")] || 1; }

function chatMsgPublic(r) {
  return { id: Number(r.id) || r.id, sender: String(r.sender || ""), text: String(r.text || ""),
           images: parseImages(r.images_json), status: String(r.status || "sent"),
           adminId: r.admin_id === "" ? "" : (Number(r.admin_id) || r.admin_id), adminName: String(r.admin_name || ""),
           createdAt: r.createdAt, seenAt: r.seenAt || "", forwarded: truthy(r.forwarded), editedAt: chatIso(r.editedAt) };
}
function chatIso(x) { return x instanceof Date ? x.toISOString() : String(x || ""); }
function chatDay(x) { var t = chatMs(x); return t ? Utilities.formatDate(new Date(t), "Asia/Kolkata", "yyyy-MM-dd") : ""; }   // IST calendar day
function chatMs(x) { var d = x instanceof Date ? x : new Date(x); return isNaN(d) ? 0 : d.getTime(); }

// Move messages FROM `sender` up to `status` (never backwards). `sellers` is a
// {sellerId: true} set, or null for every seller; only ids <= upToId change.
// Rewrites just the status/time columns. Call inside withLock.
function chatMark(sellers, sender, status, upToId) {
  var sh = sheet("messages"), vals = sh.getDataRange().getValues();
  if (vals.length < 2) return 0;
  var h = vals[0].map(function (x) { return String(x == null ? "" : x).trim(); });
  var cId = h.indexOf("id"), cSel = h.indexOf("seller_id"), cFrom = h.indexOf("sender"), cSt = h.indexOf("status");
  var cDel = h.indexOf("deliveredAt"), cSeen = h.indexOf("seenAt");
  if (cId < 0 || cSel < 0 || cFrom < 0 || cSt < 0) return 0;
  var now = new Date().toISOString(), want = chatRank(status), n = 0;
  for (var i = 1; i < vals.length; i++) {
    var r = vals[i];
    if (r[cId] === "" || String(r[cFrom]) !== sender || Number(r[cId]) > upToId) continue;
    if (sellers && !sellers[String(r[cSel])]) continue;
    if (chatRank(r[cSt]) >= want) continue;
    r[cSt] = status;
    if (cDel > -1 && !r[cDel]) r[cDel] = now;
    if (status === "seen" && cSeen > -1) r[cSeen] = now;
    n++;
  }
  if (!n) return 0;
  dropRowsCache();
  [cSt, cDel, cSeen].forEach(function (c) {
    if (c > -1) sh.getRange(2, c + 1, vals.length - 1, 1).setValues(vals.slice(1).map(function (r) { return [r[c]]; }));
  });
  return n;
}

// One side reads its conversation with seller `sellerId`.
//   viewer   "seller" | "support" — whose app is asking
//   sinceId  only return messages newer than this (0 = the latest 300)
//   mark     "seen" (conversation is open on screen) | "delivered" (background check)
// Returns the new messages, how far the viewer's OWN messages got (for ticks)
// and how many of the other side's messages the viewer hasn't seen.
function chatFetch(sellerId, viewer, sinceId, mark, editSince) {
  var other = viewer === "seller" ? "support" : "seller";
  var rows = readRows("messages").filter(function (r) { return r.id !== "" && String(r.seller_id) === String(sellerId); });
  var maxOther = 0, need = false, want = chatRank(mark);
  rows.forEach(function (r) {
    if (String(r.sender) !== other) return;
    maxOther = Math.max(maxOther, Number(r.id) || 0);
    if (mark && chatRank(r.status) < want) need = true;
  });
  if (need) {
    var set = {}; set[String(sellerId)] = true;
    var done = withLock(function () { return { ok: true, n: chatMark(set, other, mark, maxOther) }; });
    if (done && done.ok) rows.forEach(function (r) {
      if (String(r.sender) === other && Number(r.id) <= maxOther && chatRank(r.status) < want) r.status = mark;
    });
  }
  var lastDelivered = 0, lastSeen = 0, unread = 0, lastId = 0;
  rows.forEach(function (r) {
    var id = Number(r.id) || 0, rk = chatRank(r.status);
    lastId = Math.max(lastId, id);
    if (String(r.sender) === viewer) {
      if (rk >= 2) lastDelivered = Math.max(lastDelivered, id);
      if (rk >= 3) lastSeen = Math.max(lastSeen, id);
    } else if (rk < 3) unread++;
  });
  var since = Number(sinceId) || 0;
  var out = rows.filter(function (r) { return (Number(r.id) || 0) > since; }).map(chatMsgPublic);
  if (!since && out.length > 300) out = out.slice(-300);
  // Ids of every message that still exists, so both apps drop messages the
  // superadmin deleted (or a cleared conversation) on their next refresh.
  var alive = rows.map(function (r) { return Number(r.id) || 0; });
  // Messages the app already has that were edited since it last looked
  // (editSince = the newest edit time it knows, in ms).
  var eSince = Number(editSince) || 0, edits = [];
  rows.forEach(function (r) {
    if ((Number(r.id) || 0) > since || !r.editedAt) return;
    if (chatMs(r.editedAt) > eSince) edits.push({ id: Number(r.id) || r.id, text: String(r.text || ""), editedAt: chatIso(r.editedAt) });
  });
  return { messages: out, alive: alive, edits: edits, lastDelivered: lastDelivered, lastSeen: lastSeen, unread: unread, lastId: lastId };
}

// Save a new message. Images (base64 data URLs) are uploaded BEFORE taking the
// script lock so a slow upload doesn't block everyone else's requests.
function chatSendMsg(sellerId, sender, adminData, text, images) {
  text = String(text == null ? "" : text).replace(/\r\n?/g, "\n").trim().slice(0, 4000);
  images = (Array.isArray(images) ? images : []).filter(function (d) { return /^data:image\//.test(String(d || "")); }).slice(0, CHAT_MAX_IMAGES);
  if (!text && !images.length) return { ok: false, error: "Type a message or add an image." };
  var urls = [];
  if (images.length) {
    var folder = driveChild(driveChild(driveImagesFolder("seller"), String(sellerId)), "chat");
    images.forEach(function (d, i) { var u = uploadImageTo(d, "chat-" + sellerId + "-" + i, folder, 1600); if (u) urls.push(u); });
    if (!urls.length && !text) return { ok: false, error: "Couldn't upload the image. Please try again." };
  }
  var res = withLock(function () {
    ensureColumns("messages", SHEETS.messages.headers);
    var now = new Date().toISOString();
    var rec = { id: nextId(sheet("messages")), seller_id: sellerId, sender: sender,
      admin_id: adminData ? adminData[A.id] : "", admin_name: adminData ? String(adminData[A.name] || adminData[A.user] || "") : "",
      text: text, images_json: urls.length ? JSON.stringify(urls) : "", status: "sent", createdAt: now, deliveredAt: "", seenAt: "" };
    appendNamed("messages", rec);
    return { ok: true, message: chatMsgPublic(rec) };
  });
  if (!res.ok) urls.forEach(deleteDriveFile);
  return res;
}

// Edit the text of one message in seller `sellerId`'s conversation. `mine(row)`
// says whether the person asking may edit it (their own message). Unless
// `anyDay` (superadmin), only a message sent TODAY (IST) can be edited.
// Photos stay as they were. Call inside withLock.
function chatEditMsg(sellerId, id, text, mine, anyDay) {
  text = String(text == null ? "" : text).replace(/\r\n?/g, "\n").trim().slice(0, 4000);
  ensureColumns("messages", SHEETS.messages.headers);
  var sh = sheet("messages"), vals = sh.getDataRange().getValues(), h = vals[0].map(function (x) { return String(x == null ? "" : x).trim(); });
  var cId = h.indexOf("id"), cSel = h.indexOf("seller_id"), cText = h.indexOf("text"), cImg = h.indexOf("images_json"), cEd = h.indexOf("editedAt");
  for (var i = 1; i < vals.length; i++) {
    if (String(vals[i][cId]) !== String(id) || String(vals[i][cSel]) !== String(sellerId)) continue;
    var row = {}; h.forEach(function (k, c) { row[k] = vals[i][c]; });
    if (!mine(row)) return { ok: false, error: "You can only edit messages you sent." };
    if (!anyDay && chatDay(row.createdAt) !== chatDay(new Date())) return { ok: false, error: "You can only edit messages sent today." };
    if (!text && !parseImages(row.images_json).length) return { ok: false, error: "A message can't be empty." };
    if (text === String(row.text || "")) return { ok: true, message: chatMsgPublic(row) };
    var now = new Date().toISOString();
    sh.getRange(i + 1, cText + 1).setNumberFormat("@").setValue(text);   // as plain text, never a formula
    sh.getRange(i + 1, cEd + 1).setNumberFormat("@").setValue(now);
    dropRowsCache();
    row.text = text; row.editedAt = now;
    return { ok: true, message: chatMsgPublic(row) };
  }
  return { ok: false, error: "Message not found — it may have been deleted." };
}

// ---- seller side ----
function sellerChat(b) {
  try {
    var me = requireSeller(b.token);
    var r = chatFetch(me.id, "seller", b.sinceId, b.mark === "seen" ? "seen" : "delivered", b.editSince);
    r.ok = true; return r;
  } catch (err) { return authErr(err); }
}
// A seller edits one of their OWN messages, sent today.
function sellerChatEdit(b) {
  try {
    var me = requireSeller(b.token);
    return chatEditMsg(me.id, b.id, b.text, function (r) { return String(r.sender) === "seller"; });
  } catch (err) { return authErr(err); }
}
function sellerChatSend(b) {
  try {
    var me = requireSeller(b.token);
    return chatSendMsg(me.id, "seller", null, b.text, b.images);
  } catch (err) { return authErr(err); }
}

// ---- admin side (scoped like the wallet: staff only see their own sellers) ----
// The inbox: one row per seller that has messages, newest first, with unread
// counts. Fetching the inbox marks sellers' messages as "delivered".
function adminChatList(meData) {
  var sc = walletScope(meData);
  var rows = readRows("messages").filter(function (r) { return r.id !== "" && sc.allowed[String(r.seller_id)]; });
  if (rows.some(function (r) { return String(r.sender) === "seller" && chatRank(r.status) < 2; })) {
    withLock(function () { chatMark(sc.allowed, "seller", "delivered", Infinity); return { ok: true }; });
  }
  var by = {};
  rows.forEach(function (r) {
    var k = String(r.seller_id), c = by[k] || (by[k] = { last: null, unread: 0 });
    if (!c.last || (Number(r.id) || 0) > (Number(c.last.id) || 0)) c.last = r;
    if (String(r.sender) === "seller" && chatRank(r.status) < 3) c.unread++;
  });
  var sellers = sc.sellers.map(function (s) {
    return { id: Number(s.id) || s.id, shopName: String(s.shopName || ""), name: String(s.name || ""),
             email: String(s.email || ""), phone: String(s.phone || ""), shopImage: String(s.shopImageURL || ""), shopStatus: s.shopStatus };
  });
  var conversations = sellers.filter(function (s) { return by[String(s.id)]; }).map(function (s) {
    var c = by[String(s.id)], m = chatMsgPublic(c.last);
    return { seller: s, unread: c.unread, lastId: m.id, lastAt: m.createdAt, lastSender: m.sender, lastStatus: m.status,
             lastText: m.text || (m.images.length ? "📷 Photo" + (m.images.length > 1 ? " ×" + m.images.length : "") : "") };
  }).sort(function (a, b) { return (Number(b.lastId) || 0) - (Number(a.lastId) || 0); });
  var unread = conversations.reduce(function (n, c) { return n + c.unread; }, 0);
  var maxSellerMsg = rows.reduce(function (m, r) { return String(r.sender) === "seller" ? Math.max(m, Number(r.id) || 0) : m; }, 0);
  return { conversations: conversations, sellers: sellers, unread: unread, maxSellerMsg: maxSellerMsg };
}
function adminChatAllowed(sid, meData) {
  var deny = ownsSellerCheck(sid, meData);
  if (deny) return deny;
  if (!readRows("sellers").some(function (r) { return String(r.id) === String(sid); })) return { ok: false, error: "Seller not found." };
  return "";
}
function adminChatThread(p, meData) {
  var sid = p.sellerId, deny = adminChatAllowed(sid, meData);
  if (deny) return deny;
  return chatFetch(sid, "support", p.sinceId, p.mark === "delivered" ? "delivered" : "seen", p.editSince);
}
// "Copy image" in the chat: the browser can't read Drive images itself
// (cross-origin), so it asks for the picture's bytes. Only an image that is
// actually in this seller's conversation is served — never an arbitrary file.
function chatImageData(sellerId, url) {
  url = String(url || "");
  var id = driveIdFromUrl(url);
  if (!id) return { ok: false, error: "Not a chat image." };
  var inChat = readRows("messages").some(function (r) {
    return String(r.seller_id) === String(sellerId) && parseImages(r.images_json).some(function (u) { return driveIdFromUrl(u) === id; });
  });
  if (!inChat) return { ok: false, error: "Image not found in this conversation." };
  try {
    var blob = DriveApp.getFileById(id).getBlob();
    return { ok: true, dataUrl: "data:" + (blob.getContentType() || "image/jpeg") + ";base64," + Utilities.base64Encode(blob.getBytes()) };
  } catch (e) { return { ok: false, error: "Couldn't read the image." }; }
}
function adminChatImage(p, meData) {
  var deny = adminChatAllowed(p.sellerId, meData);
  return deny || chatImageData(p.sellerId, p.url);
}
function sellerChatImage(b) {
  try { var me = requireSeller(b.token); return chatImageData(me.id, b.url); } catch (err) { return authErr(err); }
}

// Superadmin: delete messages from a conversation — one (p.id) or the selected
// ones (p.ids, up to 200) — and their uploaded images. A photo is kept in Drive
// while a forwarded copy of it is still in another message.
function adminChatDelete(p, meData) {
  var sid = p.sellerId, deny = adminChatAllowed(sid, meData);
  if (deny) return deny;
  var want = {}, n = 0;
  (Array.isArray(p.ids) ? p.ids : [p.id]).slice(0, 200).forEach(function (x) { if (x !== "" && x != null) { want[String(x)] = 1; n++; } });
  if (!n) return { ok: false, error: "Choose a message to delete." };
  var sh = sheet("messages"), vals = sh.getDataRange().getValues(), h = vals[0].map(function (x) { return String(x == null ? "" : x).trim(); });
  var cId = h.indexOf("id"), cSel = h.indexOf("seller_id"), cImg = h.indexOf("images_json"), rows = [], imgs = [];
  for (var i = vals.length - 1; i >= 1; i--) {
    if (!want[String(vals[i][cId])] || String(vals[i][cSel]) !== String(sid)) continue;
    rows.push(i + 1);
    if (cImg > -1) imgs = imgs.concat(parseImages(vals[i][cImg]));
  }
  if (!rows.length) return { ok: false, error: "Message not found — it may already be deleted." };
  var gone = {}; rows.forEach(function (r) { gone[r] = 1; });
  rows.forEach(function (r) { sh.deleteRow(r); });   // bottom-up, so row numbers stay valid
  dropRowsCache();
  deleteChatImages(imgs, vals, gone, cImg);
  var ids = rows.map(function (r) { var v = vals[r - 1][cId]; return Number(v) || v; });
  return { deleted: ids.length === 1 && !Array.isArray(p.ids) ? ids[0] : ids, count: ids.length };
}
// Delete chat photos from Drive unless another (not deleted) message still uses
// them — e.g. a forwarded copy. `gone` = sheet row numbers being deleted.
function deleteChatImages(urls, vals, gone, cImg) {
  if (!urls.length) return;
  var used = {};
  if (cImg > -1) for (var i = 1; i < vals.length; i++) if (!gone[i + 1]) parseImages(vals[i][cImg]).forEach(function (u) { used[driveIdFromUrl(u)] = 1; });
  urls.forEach(function (u) { if (/drive\.google\.com/i.test(u) && !used[driveIdFromUrl(u)]) deleteDriveFile(u); });
}

// Forward messages from one seller's conversation (p.sellerId, p.ids) to other
// sellers' conversations (p.to). Each copy is a new support message from this
// admin, marked "Forwarded", that reuses the same photos (no re-upload). Staff
// may only forward between their own sellers.
function adminChatForward(p, meData) {
  var sid = p.sellerId, deny = adminChatAllowed(sid, meData);
  if (deny) return deny;
  var ids = {}, to = [];
  (Array.isArray(p.ids) ? p.ids : []).slice(0, 50).forEach(function (x) { ids[String(x)] = 1; });
  (Array.isArray(p.to) ? p.to : []).forEach(function (x) { if (to.indexOf(String(x)) < 0) to.push(String(x)); });
  if (!Object.keys(ids).length) return { ok: false, error: "Choose the messages to forward." };
  if (!to.length) return { ok: false, error: "Choose who to forward to." };
  if (to.length > 20) return { ok: false, error: "Forward to at most 20 sellers at a time." };
  for (var t = 0; t < to.length; t++) { var d = adminChatAllowed(to[t], meData); if (d) return d; }
  var src = readRows("messages").filter(function (r) { return r.id !== "" && String(r.seller_id) === String(sid) && ids[String(r.id)]; })
    .sort(function (a, b) { return (Number(a.id) || 0) - (Number(b.id) || 0); });
  if (!src.length) return { ok: false, error: "Those messages no longer exist." };
  ensureColumns("messages", SHEETS.messages.headers);
  var sh = sheet("messages"), hdr = sheetHeaders("messages"), id = nextId(sh) - 1, now = new Date().toISOString(), rows = [];
  var who = String(meData[A.name] || meData[A.user] || "");
  to.forEach(function (target) {
    src.forEach(function (m) {
      var rec = { id: ++id, seller_id: Number(target) || target, sender: "support", admin_id: meData[A.id], admin_name: who,
        text: String(m.text || ""), images_json: String(m.images_json || ""), status: "sent", createdAt: now, deliveredAt: "", seenAt: "", forwarded: "1" };
      rows.push(hdr.map(function (h) { return rec[h] === undefined ? "" : rec[h]; }));
    });
  });
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, hdr.length).setValues(rows);
  dropRowsCache();
  return { forwarded: src.length, to: to.length };
}

// Superadmin: delete every message in one seller's conversation (and their images).
function adminChatClear(p, meData) {
  var sid = p.sellerId, deny = adminChatAllowed(sid, meData);
  if (deny) return deny;
  var sh = sheet("messages"), vals = sh.getDataRange().getValues(), h = vals[0].map(function (x) { return String(x == null ? "" : x).trim(); });
  var cSel = h.indexOf("seller_id"), cImg = h.indexOf("images_json"), n = 0, imgs = [], gone = {};
  // Delete bottom-up in runs of consecutive rows (fast, and row numbers stay valid).
  var i = vals.length - 1;
  while (i >= 1) {
    if (String(vals[i][cSel]) !== String(sid)) { i--; continue; }
    var end = i;
    while (i >= 1 && String(vals[i][cSel]) === String(sid)) {
      if (cImg > -1) imgs = imgs.concat(parseImages(vals[i][cImg]));
      gone[i + 1] = 1; i--;
    }
    sh.deleteRows(i + 2, end - i); n += end - i;
  }
  dropRowsCache();
  deleteChatImages(imgs, vals, gone, cImg);   // photos forwarded to other sellers stay
  return { cleared: n };
}

// Manager/staff edit a message THEY sent today (not another admin's, nor the
// seller's). The superadmin may edit any message in the conversation, any day.
function adminChatEdit(p, meData) {
  var sid = p.sellerId, deny = adminChatAllowed(sid, meData);
  if (deny) return deny;
  if (adminRole(meData) === "superadmin") return chatEditMsg(sid, p.id, p.text, function () { return true; }, true);
  return chatEditMsg(sid, p.id, p.text, function (r) { return String(r.sender) === "support" && String(r.admin_id) === String(meData[A.id]); });
}
function adminChatSend(p, meData) {
  var sid = p.sellerId, deny = adminChatAllowed(sid, meData);
  if (deny) return deny;
  return chatSendMsg(sid, "support", meData, p.text, p.images);
}

/* ================================ Admin ================================== */

// Admin login: username + password (hashed in the browser, salt "admin:<username>").
// Returns a random token; only its SHA-256 is stored, with an expiry.
function adminLogin(b) {
  var sh = sheet("users"), row = findAdmin(sh, b.username);
  if (!row || String(row.data[A.hash]) !== String(b.passwordHash))
    return { ok: false, error: "Incorrect username or password." };
  if (String(row.data[A.status]) === "disabled")
    return { ok: false, error: "This admin account is disabled." };
  var token = Utilities.getUuid() + Utilities.getUuid(), now = new Date();
  var data = padRow(row.data, "users");
  data[A.lastLogin] = now.toISOString();
  writeAdminRow(sh, row.index, data);
  var expires = createSession("admin", data[A.id], token);   // one more device; other sign-ins stay valid
  return { ok: true, token: token, expires: expires, admin: publicAdmin(data) };
}

function requireAdmin(token) {
  if (!token) throw new Error("AUTH: Please sign in to the admin panel.");
  var id;
  try { id = sessionUser("admin", token); }
  catch (e) { throw new Error(/expired/.test(e.message) ? "AUTH: Your admin session expired. Please sign in again." : "AUTH: Your admin session is no longer valid. Please sign in again."); }
  var rows = sheet("users").getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) {
    if (rows[i][A.id] !== "" && String(rows[i][A.id]) === id) {
      if (String(rows[i][A.status]) === "disabled")
        throw new Error("AUTH: This admin account was disabled.");
      return { index: i + 1, data: rows[i] };
    }
  }
  throw new Error("AUTH: Your admin session is no longer valid. Please sign in again.");
}

function adminRole(r) { return String(r[A.role] || "superadmin"); }
function publicAdmin(r) {
  return { id: Number(r[A.id]) || r[A.id], username: String(r[A.user] || ""), name: String(r[A.name] || ""),
           role: adminRole(r), status: String(r[A.status] || "active"), staffCode: String(r[A.staffCode] || ""),
           createdAt: r[A.created], lastLoginAt: r[A.lastLogin] };
}

// Staff code: two uppercase letters + six digits, e.g. "US445734". Generated by
// the system when an admin is created and never changed afterwards (read-only).
function genStaffCode() {
  var L = "ABCDEFGHIJKLMNOPQRSTUVWXYZ", s = L.charAt(Math.floor(Math.random() * 26)) + L.charAt(Math.floor(Math.random() * 26));
  for (var i = 0; i < 6; i++) s += Math.floor(Math.random() * 10);
  return s;
}

function findAdmin(sh, username) {
  var u = normId(username);
  if (!u) return null;
  var rows = sh.getDataRange().getValues();
  for (var i = 1; i < rows.length; i++) if (normId(rows[i][A.user]) === u) return { index: i + 1, data: rows[i] };
  return null;
}

function writeAdminRow(sh, index, data) {
  dropRowsCache();
  sh.getRange(index, 2, 1, data.length - 1).setValues([data.slice(1).map(function (v) { return v === null || v === undefined ? "" : String(v); })]);
}

function validUsername(u) { return /^[a-z0-9._-]{3,32}$/.test(u); }

function adminList() {
  return readRows("users").filter(function (a) { return a.id !== ""; }).map(function (a) {
    return { id: Number(a.id) || a.id, username: String(a.username || ""), name: String(a.name || ""),
             role: String(a.role || "superadmin"), status: String(a.status || "active"), staffCode: String(a.staff_code || ""),
             createdAt: a.createdAt, lastLoginAt: a.lastLoginAt };
  });
}

// Create (no id) or update an admin. New admins need username + passwordHash.
function adminSave(p, me) {
  var sh = sheet("users"), now = new Date().toISOString();
  var name = String(p.name || "").trim().slice(0, 80);
  if (!p.id) {
    var u = normId(p.username);
    if (!validUsername(u)) return { ok: false, error: "Username must be 3–32 characters: letters, numbers, dot, dash or underscore." };
    if (findAdmin(sh, u)) return { ok: false, error: "That username is already taken." };
    if (!p.passwordHash) return { ok: false, error: "Set a password for the new admin." };
    var role = ADMIN_ROLES.indexOf(p.role) > -1 ? p.role : "staff";
    var id = nextId(sh), code = genStaffCode();
    var row = [id, u, name, p.passwordHash, role, "active", now, now, "", "", "", code];
    appendRowAsText(sh, row);
    return { ok: true, admin: publicAdmin(row) };
  }
  var idx = findRowById(sh, p.id);
  if (!idx) return { ok: false, error: "Admin not found." };
  var data = padRow(sh.getRange(idx, 1, 1, SHEETS.users.headers.length).getValues()[0], "users");
  var isMe = idx === me.index;
  if (p.name !== undefined) data[A.name] = name;
  if (p.role !== undefined) {
    if (ADMIN_ROLES.indexOf(p.role) < 0) return { ok: false, error: "Invalid role." };
    if (isMe) return { ok: false, error: "You can't change your own role." };
    data[A.role] = p.role;
  }
  if (p.status !== undefined) {
    if (["active", "disabled"].indexOf(p.status) < 0) return { ok: false, error: "Invalid status." };
    if (isMe && p.status === "disabled") return { ok: false, error: "You can't disable your own account." };
    data[A.status] = p.status;
    if (p.status === "disabled") endSessions("admin", data[A.id]);
  }
  if (p.passwordHash) {
    if (isMe) return { ok: false, error: "Use “Change my password” for your own account." };
    data[A.hash] = p.passwordHash;
    endSessions("admin", data[A.id]);   // new password → signed out on every device
  }
  data[A.updated] = now;
  writeAdminRow(sh, idx, data);
  return { ok: true, admin: publicAdmin(data) };
}

function adminDelete(p, me) {
  var sh = sheet("users"), idx = findRowById(sh, p.id);
  if (!idx) return { ok: false, error: "Admin not found." };
  if (idx === me.index) return { ok: false, error: "You can't delete your own admin account." };
  sh.deleteRow(idx);
  return { ok: true };
}

function adminChangePassword(p, me) {
  if (String(me.data[A.hash]) !== String(p.currentHash)) return { ok: false, error: "Your current password is incorrect." };
  if (!p.newHash) return { ok: false, error: "Enter a new password." };
  var sh = sheet("users"), data = padRow(me.data, "users");
  data[A.hash] = p.newHash; data[A.updated] = new Date().toISOString();
  writeAdminRow(sh, me.index, data);   // keeps the current session's token
  return { ok: true };
}

function adminCall(b) {
  try {
    var me = requireAdmin(b.token);
    var p = b.payload || {};
    var ops = {
      stats:           function () { return adminStats(me.data); },
      listAdmins:      function () { return { admins: adminList(), meId: Number(me.data[A.id]) || me.data[A.id] }; },
      saveAdmin:       function () { return withLock(function () { return adminSave(p, me); }); },
      deleteAdmin:     function () { return withLock(function () { return adminDelete(p, me); }); },
      changePassword:  function () { return withLock(function () { return adminChangePassword(p, me); }); },
      listOrders:      function () { return adminOrderList(me.data); },
      sellerShop:      function () { var d = ownsSellerCheck(p.sellerId, me.data); return d || { products: sellerProductList(p.sellerId) }; },
      placeOrder:      function () { return withLock(function () { return adminPlaceOrder(p, me.data); }); },
      updateOrder:     function () { return withLock(function () { return adminUpdateOrder(p, me.data); }); },
      editOrder:       function () { return withLock(function () { return adminEditOrder(p, me.data); }); },
      deleteOrder:     function () { return withLock(function () { return adminDeleteOrder(p, me.data); }); },
      listCatalog:     function () { return { categories: readCategories(), vendors: adminSellerList(me.data), products: readProducts(true), banners: readBanners(true),
                                                   staff: adminRole(me.data) === "staff" ? [] : staffDirectory(), packages: loadPackages().list }; },
      saveBanner:      function () { return saveBannerRec(p); },        // uploads first, then a short lock
      deleteBanner:    function () { return withLock(function () { return deleteBannerRec(p.id, p.matchUrl); }); },
      saveProduct:     function () {
                         // Staff can't add or edit products (PERMS) — they only view the catalog.
                         return saveProductRec(p); },                     // uploads first, then a short lock
      deleteProduct:   function () { return withLock(function () { return deleteProductRec(p.id); }); },
      saveCategory:    function () { return saveCategoryRec(p); },      // uploads first, then a short lock
      deleteCategory:  function () { return withLock(function () { return deleteCategoryRec(p.id); }); },
      saveVendor:      function () { return withLock(function () { return adminSaveVendor(p, me.data); }); },
      deleteVendor:    function () { return deleteSellerRec(p.id); },     // sheets under the lock, then the Drive clean-up
      listWallet:      function () { return adminWallet(me.data); },
      walletFeed:      function () { return walletFeed(me.data, p.sinceId); },
      addTx:           function () { return withLock(function () { return adminAddDeposit(p, me.data); }); },
      updateTx:        function () { return withLock(function () { return adminUpdateTx(p); }); },
      setGuarantee:    function () { return withLock(function () { return adminSetGuarantee(p, me.data); }); },
      sellerBank:      function () { return adminSellerBank(p, me.data); },
      sellerBalance:   function () { return adminSellerBalance(p, me.data); },
      listPackages:    function () { return { packages: loadPackages().list }; },
      savePackage:     function () { return withLock(function () { return adminSavePackage(p); }); },
      saveSellerBank:  function () { return withLock(function () { return adminSaveSellerBank(p, me.data); }); },
      chatList:        function () { return adminChatList(me.data); },
      chatThread:      function () { return adminChatThread(p, me.data); },
      chatSend:        function () { return adminChatSend(p, me.data); },
      chatImage:       function () { return adminChatImage(p, me.data); },
      chatDelete:      function () { return withLock(function () { return adminChatDelete(p, me.data); }); },
      chatForward:     function () { return withLock(function () { return adminChatForward(p, me.data); }); },
      chatEdit:        function () { return withLock(function () { return adminChatEdit(p, me.data); }); },
      chatClear:       function () { return withLock(function () { return adminChatClear(p, me.data); }); },
      listVisitors:    function () { return listVisitors(); },
      visitorBadge:    function () { return visitorBadge(); },
      blockVisitor:    function () { return withLock(function () { return blockVisitor(p, me.data); }); },
      deleteVisitors:  function () { return withLock(function () { return deleteVisitors(p); }); },
      visitorRemark:   function () { return withLock(function () { return visitorRemark(p); }); },
      importCatalog:   function () { return withLock(function () {
                           if (readRows("products").length && !p.overwrite) return { ok: false, error: "The Products tab already has data." };
                           var r = importCatalog(p.data || {}); return { ok: true, imported: r }; }); }
    };
    if (!ops[b.op]) return { ok: false, error: "Unknown admin operation: " + b.op };
    if (PERMS[b.op] && PERMS[b.op].indexOf(adminRole(me.data)) < 0)
      return { ok: false, error: "Your role doesn't have access to that action." };
    var res = ops[b.op]();
    if (res && res.ok === false) return res;
    var out = { ok: true }; for (var k in res) out[k] = res[k];
    return out;
  } catch (err) {
    var msg = String(err && err.message || err);
    return { ok: false, auth: msg.indexOf("AUTH: ") === 0, error: msg.replace(/^AUTH: /, "") };
  }
}

// Dashboard numbers. Staff only see THEIR sellers: orders of sellers who
// registered with their staff code (no storefront/other sellers' orders), and
// only those sellers in the seller counts. Admin/manager see everything.
function adminStats(meData) {
  var sc = walletScope(meData), staff = adminRole(meData || []) === "staff";
  var orders = adminOrders().filter(function (o) { return !staff || (o.sellerId !== "" && sc.allowed[String(o.sellerId)]); })
    .map(function (o) { o.sellerName = o.sellerId !== "" ? (sc.nameOf[String(o.sellerId)] || "Seller #" + o.sellerId) : ""; return o; });
  var products = readRows("products");
  var sellers = staff ? readRows("sellers").filter(function (v) { return sc.allowed[String(v.id)]; }) : readRows("sellers");
  var revenue = 0, byStatus = {};
  ORDER_STATUSES.forEach(function (s) { byStatus[s] = 0; });
  orders.forEach(function (o) {
    byStatus[o.status] = (byStatus[o.status] || 0) + 1;
    if (o.status !== "cancelled") revenue += o.total;
  });
  return {
    stats: {
      revenue: revenue, orders: orders.length,
      admins: staff ? 0 : readRows("users").length,
      products: products.length,
      hiddenProducts: products.filter(function (p) { return String(p.status) === "hidden"; }).length,
      vendors: sellers.length,
      pendingVendors: sellers.filter(function (v) { return !truthyFlag(v.status); }).length,
      byStatus: byStatus
    },
    recentOrders: orders.slice(0, 8)
  };
}

// Orders page: every order with seller/customer details, plus the sellers this
// admin may place orders for. Staff only see orders of THEIR sellers (not other
// staff members' sellers, and not storefront orders without a seller).
function adminOrderList(meData) {
  var sc = walletScope(meData), staff = adminRole(meData) === "staff";
  var orders = readRows("orders").filter(function (o) { return o.id !== ""; }).map(orderRec).filter(function (o) {
    return !staff || (o.sellerId !== "" && sc.allowed[String(o.sellerId)]);
  }).map(function (o) {
    o.customer = o.customerName || (/^ORP\d{13}$/.test(o.identifier) ? "" : o.identifier);
    o.sellerName = o.sellerId !== "" ? (sc.nameOf[String(o.sellerId)] || "Seller #" + o.sellerId) : "";
    return o;
  }).reverse();
  var sellers = sc.sellers.map(function (s) { return { id: s.id, shopName: String(s.shopName || ""), name: String(s.name || ""), status: s.status }; });
  return { orders: orders, sellers: sellers };
}

function adminOrders() {
  return readRows("orders").filter(function (o) { return o.id !== ""; }).map(function (o) {
    var r = orderRec(o); r.customer = r.customerName || r.identifier || ""; return r;
  }).reverse();
}

// Status change from the orders table. Written by column NAME (it used to write
// a fixed column, which hit `total` when the tab's columns were reordered —
// such a damaged total is repaired here from the items).
function adminUpdateOrder(p, meData) {
  if (ORDER_STATUSES.indexOf(p.status) < 0) return { ok: false, error: "Invalid order status." };
  var row = readRows("orders").filter(function (o) { return o.id !== "" && String(o.id) === String(p.id); })[0];
  if (!row) return { ok: false, error: "Order not found." };
  if (row.seller_id !== "" && row.seller_id != null) { var deny = ownsSellerCheck(row.seller_id, meData); if (deny) return deny; }
  else if (adminRole(meData) === "staff") return { ok: false, error: "You can only manage your own sellers' orders." };
  var patch = { id: row.id, status: p.status };
  if (row.total === "" || isNaN(Number(row.total))) patch.total = orderItemsTotal(safeParse(row.itemsJson));
  var pay = orderPayPatch(row, p.status, orderRec(row).total, p.txPasswordHash);   // same payment rule as the seller panel
  if (pay.error) return pay.error;
  for (var k in pay.patch) patch[k] = pay.patch[k];
  if (pay.patch.paid_amount !== undefined) ensureColumns("orders", ["paid_amount", "paidAt"]);
  var res = saveRecord("orders", patch, function () { return ""; });
  return res.ok ? { ok: true, paid: pay.paid || 0 } : res;
}

// The seller-panel payment rule, for staff/admin too: an order that moves from
// Pending (or Cancelled) to Processing / On the way / Delivered is paid from the
// seller's wallet — the order amount, which must be in the wallet. Moving it
// back to Pending or Cancelled refunds it (see orderPaidActive). When a paid
// order's amount changes (quantity edited), the payment follows it.
// A payment needs the SELLER's 6-digit transaction password (pinHash =
// AUTH.hash("sellertx", pin) from the browser) — for staff/admin too. Wrong
// tries count towards the seller's 5-try lock (checkTxPassword).
// Returns { patch, paid } or { error }. Orders without a seller aren't paid.
var ORDER_PAID_STATES = ["processing", "shipped", "delivered"];
function orderPayPatch(row, toStatus, newTotal, pinHash) {
  var sid = row.seller_id, from = orderStatus(row.status);
  if (sid === "" || sid == null || ORDER_PAID_STATES.indexOf(toStatus) < 0) return { patch: {} };
  var amount = round2(newTotal), active = orderPaidActive(row), paidNow = active ? round2(row.paid_amount) : 0;
  if (ORDER_PAID_STATES.indexOf(from) > -1 && !active) return { patch: {} };   // older order moved on before payments existed: leave as it was
  if (active && amount === paidNow) return { patch: {} };                     // already paid this amount
  if (!(amount > 0)) return { error: { ok: false, error: "This order has no amount to pay." } };
  var bal = sellerBalances(sid), need = round2(amount - paidNow);             // paid orders only need the difference
  var v = readRows("sellers").filter(function (r) { return String(r.id) === String(sid); })[0] || {};
  if (need > 0 && bal.walletMoney < need) {
    return { error: { ok: false, insufficient: true, error: "Insufficient wallet balance: " + (v.shopName || "the seller") + " has $" + bal.walletMoney.toFixed(2) +
      " in their wallet and this order needs $" + need.toFixed(2) + ". The seller must recharge their wallet first." } };
  }
  if (need > 0) {   // money leaves the wallet → the seller's transaction password
    if (!String(v.txPasswordHash || ""))
      return { error: { ok: false, txpw: true, noPin: true, error: (v.shopName || "This seller") + " hasn't set a transaction password yet. Set one for them in Sellers → Edit seller, then try again." } };
    if (!pinHash)
      return { error: { ok: false, txpw: true, needPin: true, amount: need, walletMoney: bal.walletMoney,
        error: "Enter the seller's transaction password to pay $" + need.toFixed(2) + " from their wallet." } };
    var pinErr = checkTxPassword(v, pinHash);
    if (pinErr) return { error: pinErr };
  }
  return { patch: { paid_amount: amount, paidAt: active ? (row.paidAt || istNow()) : istNow() }, paid: need > 0 ? need : 0 };
}

// Staff/admin: a seller's wallet figures (before paying an order for them).
function adminSellerBalance(p, meData) {
  var sid = p.sellerId, deny = ownsSellerCheck(sid, meData);
  if (deny) return deny;
  if (!readRows("sellers").some(function (r) { return String(r.id) === String(sid); })) return { ok: false, error: "Seller not found." };
  var b = sellerBalances(sid);
  return { walletMoney: b.walletMoney, withdrawable: b.withdrawable, guaranteeMoney: b.guaranteeMoney };
}

// Order key shown to staff/sellers: "ORP" + date/time in IST + 3 random digits
// = 16 characters, e.g. ORP2711260231101 → 27-11-26, minute 02, second 31, 101.
// Re-rolled if it ever collides with an existing key.
function newOrderKey() {
  var used = {};
  readRows("orders").forEach(function (o) { used[String(o.identifier || "")] = true; });
  var stamp = Utilities.formatDate(new Date(), "Asia/Kolkata", "ddMMyymmss"), key;
  for (var i = 0; i < 50; i++) {
    key = "ORP" + stamp + String(100 + Math.floor(Math.random() * 900));
    if (!used[key]) return key;
  }
  return key;
}

// Delete an order. Staff: only orders of their own sellers; storefront orders
// (no seller) need a superadmin/manager.
function adminDeleteOrder(p, meData) {
  var row = readRows("orders").filter(function (o) { return o.id !== "" && String(o.id) === String(p.id); })[0];
  if (!row) return { ok: false, error: "Order not found." };
  if (row.seller_id !== "" && row.seller_id != null) { var deny = ownsSellerCheck(row.seller_id, meData); if (deny) return deny; }
  else if (adminRole(meData) === "staff") return { ok: false, error: "Only an admin or manager can delete shop orders." };
  return deleteRecord("orders", row.id);
}

// Staff edit a staff-placed order: customer details, quantity (total is
// recomputed from the unit price) and status. Staff only for their own sellers.
function adminEditOrder(p, meData) {
  var row = readRows("orders").filter(function (o) { return o.id !== "" && String(o.id) === String(p.id); })[0];
  if (!row) return { ok: false, error: "Order not found." };
  var o = orderRec(row);
  if (o.sellerId === "") return { ok: false, error: "Only orders placed for a seller can be edited here." };
  var deny = ownsSellerCheck(o.sellerId, meData);
  if (deny) return deny;
  var name = String(p.customerName || "").trim().slice(0, 100);
  if (!name) return { ok: false, error: "Enter the customer's name." };
  var qty = Math.floor(Number(p.qty) || 0);
  if (qty < 1 || qty > 9999) return { ok: false, error: "Enter a quantity between 1 and 9999." };
  if (ORDER_STATUSES.indexOf(p.status) < 0) return { ok: false, error: "Invalid order status." };
  var items = o.items.length ? o.items : [];
  if (items.length) items[0].qty = qty;
  var patch = {
    id: row.id, customer_name: name, customer_phone: String(p.customerPhone || "").trim().slice(0, 30),
    address: String(p.address || "").trim().slice(0, 500), note: String(p.note || "").trim().slice(0, 500),
    itemsJson: JSON.stringify(items), total: orderItemsTotal(items), status: p.status
  };
  var pay = orderPayPatch(row, p.status, patch.total, p.txPasswordHash);   // same payment rule as the seller panel
  if (pay.error) return pay.error;
  for (var k in pay.patch) patch[k] = pay.patch[k];
  if (pay.patch.paid_amount !== undefined) ensureColumns("orders", ["paid_amount", "paidAt"]);
  var res = saveRecord("orders", patch, function () { return ""; });
  return res.ok ? { ok: true, total: orderItemsTotal(items), paid: pay.paid || 0 } : res;
}

/* --------------------------- generic CRUD -------------------------------- */

// Create (no id) or update (id) a row from an object, after validation.
function saveRecord(key, obj, validate) {
  var err = validate(obj);
  if (err) return { ok: false, error: err };
  dropRowsCache();
  var cfg = SHEETS[key], sh = sheet(key), now = key === "orders" ? istNow() : new Date().toISOString();
  var hdr = sheetHeaders(key);                     // position by the REAL columns
  var idx = obj.id ? findRowById(sh, obj.id) : 0;
  if (obj.id && !idx) return { ok: false, error: "Record not found — it may have been deleted." };
  var current = {};
  if (idx) {
    var vals = sh.getRange(idx, 1, 1, hdr.length).getValues()[0];
    hdr.forEach(function (h, i) { current[h] = vals[i]; });
  } else {
    current.id = nextId(sh);
    if (hdr.indexOf("createdAt") > -1) current.createdAt = now;
  }
  hdr.forEach(function (h) { if (h !== "id" && h !== "createdAt" && obj[h] !== undefined) current[h] = obj[h]; });
  if (hdr.indexOf("updatedAt") > -1) current.updatedAt = now;
  var row = hdr.map(function (h) { return current[h] === undefined || current[h] === null ? "" : current[h]; });
  var r = idx || (sh.getLastRow() + 1);
  (cfg.textCols || []).forEach(function (n) { var c = hdr.indexOf(n) + 1; if (c > 0) sh.getRange(r, c).setNumberFormat("@"); });
  sh.getRange(r, 1, 1, row.length).setValues([row]);
  return { ok: true, record: current };
}

function deleteRecord(key, id) {
  dropRowsCache();
  var sh = sheet(key), idx = findRowById(sh, id);
  if (!idx) return { ok: false, error: "Record not found." };
  sh.deleteRow(idx);
  return { ok: true };
}

function deleteIfUnused(key, id, fkCol, label) {
  var used = readRows("products").filter(function (p) { return String(p[fkCol]) === String(id); }).length;
  if (used) return { ok: false, error: "This " + label + " still has " + used + " product" + (used === 1 ? "" : "s") + ". Move or delete them first." };
  return deleteRecord(key, id);
}

// Deleting a category also removes its Drive image; deleting a seller removes
// their certificate files — so nothing is left orphaned in Drive.
function deleteCategoryRec(id) {
  var cur = readRows("categories").filter(function (c) { return String(c.id) === String(id); })[0];
  var res = deleteIfUnused("categories", id, "cat_id", "category");
  dropCatalogCache();
  if (res.ok && cur && cur.cat_img_url) deleteDriveFile(cur.cat_img_url);
  return res;
}
// Deleting a seller removes EVERYTHING of theirs, to free space:
//   Sheets  Sellers row + their SellerProducts, Orders, Transactions,
//           Messages (chat), Wallet, bank_accounts and Sessions rows
//   Drive   their whole  seller/images/<id>/  folder — shop image,
//           certificates, chat photos, payment vouchers — plus the
//           certificate files themselves.
// Catalog products are shared by every seller and stay. A chat photo that was
// FORWARDED to another seller is moved into that seller's chat folder first, so
// the other conversation keeps working. The sheet rows go under the lock; the
// slow Drive clean-up runs after it.
var SELLER_TABLES = ["sellerproducts", "orders", "transactions", "messages", "wallet", "bank_accounts"];
function deleteSellerRec(id) {
  var sid = String(id == null ? "" : id).trim();
  if (!sid) return { ok: false, error: "Choose a seller to delete." };
  var cur = null, counts = {}, keepImgs = [];
  var res = withLock(function () {
    cur = readRows("sellers").filter(function (v) { return String(v.id) === sid; })[0];
    if (!cur) return { ok: false, error: "Seller not found — it may already be deleted." };
    // Chat photos of this seller's folder that other sellers' messages still use (forwarded).
    var mine = {};
    readRows("messages").forEach(function (r) { if (String(r.seller_id) === sid) parseImages(r.images_json).forEach(function (u) { mine[driveIdFromUrl(u)] = u; }); });
    readRows("messages").forEach(function (r) {
      if (String(r.seller_id) === sid) return;
      parseImages(r.images_json).forEach(function (u) { var fid = driveIdFromUrl(u); if (mine[fid]) { keepImgs.push({ url: u, to: String(r.seller_id) }); delete mine[fid]; } });
    });
    SELLER_TABLES.forEach(function (key) { counts[key] = deleteRowsWhere(key, "seller_id", sid); });
    endSessions("seller", sid);
    var d = deleteRecord("sellers", sid);
    if (!d.ok) return d;
    return { ok: true };
  });
  if (!res.ok) return res;
  // Drive (outside the lock): keep forwarded photos, then remove the seller's folder.
  keepImgs.forEach(function (k) { try { moveDriveFile(k.url, driveChild(driveChild(driveImagesFolder("seller"), k.to), "chat")); } catch (e) {} });
  deleteDriveFile(cur.certFront); deleteDriveFile(cur.certBack); deleteDriveFile(cur.shopImageURL);
  var folders = 0;
  try { var it = driveImagesFolder("seller").getFoldersByName(sid); while (it.hasNext()) { deleteDriveFolder(it.next()); folders++; } } catch (e) {}
  return { ok: true, removed: { products: counts.sellerproducts || 0, orders: counts.orders || 0, transactions: counts.transactions || 0,
           messages: counts.messages || 0, folders: folders } };
}

// Delete every row of a tab whose `col` equals `value`; returns how many.
// Rows are removed bottom-up in runs of neighbouring rows (keeps each row's
// own cell formats). When the matches are scattered over many runs, the tab is
// rewritten once instead — values AND number formats move up together — which
// is far faster than hundreds of single-row deletes. Call inside withLock.
// `col` may instead be a function(rowValues, headers) → true to delete that row.
function deleteRowsWhere(key, col, value) {
  var sh = sheet(key), last = sh.getLastRow(), width = sh.getLastColumn();
  if (last < 2 || width < 1) return 0;
  var hdr = sheetHeaders(key), pred = typeof col === "function" ? col : null, c = pred ? 0 : hdr.indexOf(col);
  if (c < 0) return 0;
  var rng = sh.getRange(2, 1, last - 1, width), vals = rng.getValues(), hit = [], runs = 0;
  for (var i = 0; i < vals.length; i++) {
    var m = pred ? !!pred(vals[i], hdr) : String(vals[i][c]) === String(value) && vals[i][c] !== "";
    hit.push(m);
    if (m && (i === 0 || !hit[i - 1])) runs++;
  }
  var n = hit.filter(Boolean).length;
  if (!n) return 0;
  if (runs <= 25) {
    for (var j = vals.length - 1; j >= 0; j--) {
      if (!hit[j]) continue;
      var end = j; while (j > 0 && hit[j - 1]) j--;
      sh.deleteRows(j + 2, end - j + 1);
    }
  } else {
    var fmts = rng.getNumberFormats(), keepV = [], keepF = [];
    for (var k = 0; k < vals.length; k++) if (!hit[k]) { keepV.push(vals[k]); keepF.push(fmts[k]); }
    if (keepV.length) { var top = sh.getRange(2, 1, keepV.length, width); top.setNumberFormats(keepF); top.setValues(keepV); }
    sh.deleteRows(2 + keepV.length, n);
  }
  dropRowsCache();
  return n;
}
// Remove a Drive folder with everything in it: permanently when the advanced
// "Drive API" service is enabled, else to the Drive trash (emptied after 30 days).
function deleteDriveFolder(folder) {
  try { if (typeof Drive !== "undefined" && Drive.Files && Drive.Files.remove) { Drive.Files.remove(folder.getId()); return true; } } catch (e) {}
  try { folder.setTrashed(true); return true; } catch (e) {}
  return false;
}
// Deleting a product also removes its uploaded images + its products/images/<id> folder.
function deleteProductRec(id) {
  var cur = readRows("products").filter(function (x) { return String(x.id) === String(id); })[0];
  var res = deleteRecord("products", id);
  dropCatalogCache();
  if (res.ok) {
    if (cur) parseImages(cur.imageUrl_json).forEach(function (u) { if (/drive\.google\.com/i.test(u)) deleteDriveFile(u); });
    try { var it = driveImagesFolder("products").getFoldersByName(String(id)); while (it.hasNext()) it.next().setTrashed(true); } catch (e) {}
  }
  return res;
}

// Validates create (no id) fully, and partial updates (e.g. a status-only
// toggle) by only checking fields that were actually sent.
function validateProduct(p) {
  var creating = !p.id;
  if (p.name !== undefined) p.name = String(p.name).trim().slice(0, 140);
  if (creating && !p.name) return "Product name is required.";

  if (p.price !== undefined && p.price !== "" && p.price != null) p.price = Number(p.price);
  if (creating && !(Number(p.price) > 0)) return "Price must be greater than 0.";
  if (p.price !== undefined && p.price !== "" && p.price != null && !(Number(p.price) > 0)) return "Price must be greater than 0.";

  if (p.oldPrice !== undefined) p.oldPrice = (p.oldPrice === "" || p.oldPrice == null) ? "" : Number(p.oldPrice);
  if (p.oldPrice !== undefined && p.oldPrice !== "" && p.price !== undefined && p.price !== "" && p.price != null && Number(p.oldPrice) <= Number(p.price))
    return "Old price must be higher than the price (or leave it empty).";

  if ((creating || p.cat_id !== undefined) && !findRowById(sheet("categories"), p.cat_id)) return "Choose a valid category.";
  if (p.badge !== undefined && ["", "deal", "bestseller"].indexOf(String(p.badge)) < 0) return "Invalid badge.";
  if (p.status !== undefined) { if (["active", "hidden"].indexOf(String(p.status)) < 0) return "Invalid status."; }
  else if (creating) p.status = "active";

  if (p.rating !== undefined) p.rating = (p.rating === "" || p.rating == null) ? 0 : Math.min(5, Math.max(0, Number(p.rating) || 0));
  else if (creating) p.rating = 0;
  if (p.quanitiy !== undefined) p.quanitiy = (p.quanitiy === "" || p.quanitiy == null) ? 0 : Math.max(0, Math.floor(Number(p.quanitiy) || 0));
  // Seller profit ($): if left blank, auto-compute from the category's percentage
  // × price; a value sent by the admin is kept as a manual override.
  if (p.seller_profit !== undefined && p.seller_profit !== "" && p.seller_profit != null) {
    p.seller_profit = Math.max(0, +Number(p.seller_profit).toFixed(2)) || 0;
  } else if ((p.seller_profit === "" || p.seller_profit === undefined) && p.price !== undefined && p.price !== "" && p.price != null && p.cat_id !== undefined) {
    var pct = categoryProfitMap()[String(p.cat_id)] || 0, price = Number(p.price) || 0;
    p.seller_profit = (pct > 0 && price > 0) ? +(price * pct / 100).toFixed(2) : 0;
  }
  if (p.desc !== undefined) p.desc = String(p.desc).slice(0, 2000);
  if (p.imageUrl_json !== undefined) {
    var imgs = parseImages(p.imageUrl_json).filter(function (u) { return /^(https?:\/\/|images\/)/i.test(u); }).slice(0, 8);
    p.imageUrl_json = JSON.stringify(imgs);
  }
  return "";
}
function validateCategory(c) {
  // Accept the name under any spelling (cat_name / cate_name / name) and write it
  // back to the actual column key (cat_name), so a form/sheet mismatch can't drop
  // the name. Only touch the name when one was sent (partial updates stay intact).
  if (c.cat_name !== undefined || c.cate_name !== undefined || c.name !== undefined)
    c.cat_name = catNameOf(c).trim();
  if (!c.id && !c.cat_name) return "Category name is required.";
  if (c.cat_img_url && !/^(https?:\/\/|images\/)/i.test(String(c.cat_img_url)))
    return "Category image must be an uploaded file or an https:// URL.";
  if (c.cat_order !== undefined)
    c.cat_order = (c.cat_order === "" || c.cat_order == null) ? 0 : Math.max(0, Math.floor(Number(c.cat_order) || 0));
  if (c.seller_profit !== undefined)
    c.seller_profit = (c.seller_profit === "" || c.seller_profit == null) ? 0 : Math.max(0, Math.min(100, Number(c.seller_profit) || 0));
  return "";
}

// saveCategory wrapper: if the admin attached an image (base64 data URL), upload
// it to Drive  categories/images, store the URL, and delete the PREVIOUS image
// from Drive so replaced files never pile up.
function saveCategoryRec(p) {
  var oldUrl = "", url = "";
  if (p.id && p.imageData) {
    var cur = readRows("categories").filter(function (c) { return String(c.id) === String(p.id); })[0];
    if (cur) oldUrl = String(cur.cat_img_url || "");
  }
  if (p.imageData) {   // uploaded before taking the lock
    url = saveCategoryImage(p.imageData, catNameOf(p) || "category");
    if (url) p.cat_img_url = url;
    delete p.imageData;
  }
  var res = withLock(function () { return saveRecord("categories", p, validateCategory); });
  dropCatalogCache();
  if (!res.ok) { if (url) deleteDriveFile(url); return res; }
  if (oldUrl && p.cat_img_url && oldUrl !== p.cat_img_url) deleteDriveFile(oldUrl);
  return res;
}

// Delete a file we stored in Drive, given one of our image/cert URLs. Prefers
// PERMANENT deletion via the advanced Drive service (enable it in the Apps
// Script project: Services → “Drive API”); falls back to Trash (auto-purged in
// ~30 days) when that service isn't enabled.
function driveIdFromUrl(url) {
  url = String(url || "");
  var m = /[?&]id=([a-zA-Z0-9_-]+)/.exec(url) || /\/file\/d\/([a-zA-Z0-9_-]+)/.exec(url) || /\/d\/([a-zA-Z0-9_-]+)/.exec(url);
  return m ? m[1] : "";
}
function deleteDriveFile(url) {
  var id = driveIdFromUrl(url);
  if (!id) return false;
  try { if (typeof Drive !== "undefined" && Drive.Files && Drive.Files.remove) { Drive.Files.remove(id); return true; } } catch (e) {}
  try { DriveApp.getFileById(id).setTrashed(true); return true; } catch (e) {}
  return false;
}

// Upload a base64 image into a Drive folder, make it link-viewable, and return
// an embeddable image URL. Returns "" if nothing valid was provided.
function uploadImageTo(dataUrl, name, folder, w) {
  var m = /^data:([^;]+);base64,(.*)$/.exec(String(dataUrl || ""));
  if (!m) return "";
  try {
    var ext = (m[1].split("/")[1] || "png").split("+")[0];
    var fname = String(name).replace(/[^a-z0-9]+/gi, "_").toLowerCase().slice(0, 40) + "_" + Date.now() + "." + ext;
    var blob = Utilities.newBlob(Utilities.base64Decode(m[2]), m[1], fname);
    var file = folder.createFile(blob);
    try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
    return "https://drive.google.com/thumbnail?id=" + file.getId() + "&sz=w" + (w || 1000);
  } catch (err) { return ""; }
}
function saveCategoryImage(dataUrl, name) { return uploadImageTo(dataUrl, name, driveImagesFolder("categories"), 1000); }
function saveBannerImage(dataUrl, name)   { return uploadImageTo(dataUrl, name, driveImagesFolder("banners"), 1600); }
// A product's uploads live in  products/images/<productId>/  so each product's
// photos are grouped in their own Drive folder.
function saveProductImage(dataUrl, pid, name) {
  var folder = driveChild(driveImagesFolder("products"), String(pid));
  return uploadImageTo(dataUrl, name || ("p" + pid), folder, 1200);
}

// saveProduct wrapper: a product can have up to 4 images. The form sends kept
// image URLs in imageUrl_json and NEW uploads (base64) in imageData[]. Because
// each product's images go in  products/images/<id>/, we save the row FIRST (so
// a new product gets its id), then upload into that id's folder, write the final
// list, and delete any of OUR old Drive images that were removed.
function saveProductRec(p) {
  var newImages = Array.isArray(p.imageData) ? p.imageData : (p.imageData ? [p.imageData] : []);
  delete p.imageData;
  var kept = parseImages(p.imageUrl_json).filter(function (u) { return /^(https?:\/\/|images\/)/i.test(u); }).slice(0, 4);

  // 1) Upload new photos FIRST, without holding the lock (Drive uploads are
  //    slow). A new product has no id yet, so they wait in products/images/_uploads.
  var room = Math.max(0, 4 - kept.length), staging = newImages.length ? stagingFolder("products") : null, uploads = [];
  newImages.slice(0, room).forEach(function (d) { var u = uploadImageTo(d, "product", staging, 1200); if (u) uploads.push(u); });
  var all = kept.concat(uploads).slice(0, 4);

  // 2) Save the row under a short lock (previous images read for cleanup).
  var oldImgs = [];
  var res = withLock(function () {
    if (p.id) { var cur = readRows("products").filter(function (x) { return String(x.id) === String(p.id); })[0]; if (cur) oldImgs = parseImages(cur.imageUrl_json); }
    p.imageUrl_json = JSON.stringify(all);
    return saveRecord("products", p, validateProduct);
  });
  dropCatalogCache();
  if (!res.ok) { uploads.forEach(deleteDriveFile); return res; }

  // 3) File the new photos under products/images/<id>/ (their URLs don't change)
  //    and delete any of OUR old Drive images that were removed.
  if (uploads.length) { var folder = driveChild(driveImagesFolder("products"), String(res.record.id)); uploads.forEach(function (u) { moveDriveFile(u, folder); }); }
  oldImgs.forEach(function (u) { if (all.indexOf(u) < 0 && /drive\.google\.com/i.test(u)) deleteDriveFile(u); });
  return res;
}
function driveImagesFolder(top) { return driveChild(driveChild(DriveApp.getRootFolder(), top), "images"); }
function driveChild(parent, name) {
  var it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

/* ------------------------------ Banners ---------------------------------- */
// Homepage hero banners — one row per slide: id | image_url | order | link.
// Shown on the storefront in `order`; clicking a slide follows `link` (or the
// deals page when blank).
// includeHidden=true for the admin panel; the public shop sees active only.
// status accepts 1/0 or active/hidden; anything not explicitly off counts active.
function bannerActive(v) {
  var s = String(v == null ? "" : v).trim().toLowerCase();
  return !(s === "0" || s === "hidden" || s === "inactive" || s === "false" || s === "no");
}
// Locate the Banners columns tolerantly: match each header name (trimmed, case-
// insensitive) and fall back to the fixed layout id|image_url|order|status by
// POSITION. This is why banners — a tab people add by hand — can't be broken by
// a mistyped header such as "ID", "id " or a stray space in cell A1: the id is
// still read from column A even when its header text isn't exactly "id".
function bannerCols() {
  var rows = sheet("banners").getDataRange().getValues();
  var hdr = (rows[0] || []).map(function (x) { return String(x == null ? "" : x).trim().toLowerCase(); });
  function col(name, fallback) { var i = hdr.indexOf(name); return i >= 0 ? i : fallback; }
  return { rows: rows, id: col("id", 0), url: col("image_url", 1), order: col("order", 2), status: col("status", 3) };
}
function readBanners(includeHidden) {
  var b = bannerCols(), out = [];
  for (var i = 1; i < b.rows.length; i++) {
    var r = b.rows[i], id = r[b.id], url = String(r[b.url] == null ? "" : r[b.url]);
    if (!url) continue;                     // a banner must have an image
    out.push({ id: Number(id) || id, imageUrl: url,
               order: Number(r[b.order]) || 0, status: bannerActive(r[b.status]) ? "active" : "hidden" });
  }
  return out.filter(function (x) { return includeHidden || x.status === "active"; })
    .sort(function (a, c) { return (a.order - c.order) || (Number(a.id) - Number(c.id)); });
}

function validateBanner(b) {
  // Store status as 1 (show) / 0 (hide) to match the Sheet's column. New banners
  // default to shown; a status-only update just flips visibility.
  if (b.status !== undefined) b.status = bannerActive(b.status) ? 1 : 0;
  else if (!b.id) b.status = 1;
  if (b.order !== undefined) b.order = (b.order === "" || b.order == null) ? 0 : Math.max(0, Math.floor(Number(b.order) || 0));
  if (!b.id && !b.image_url && !b.imageData) return "A banner image is required.";
  return "";
}

// Find a banner's row id by its current image URL — a fallback so edits/toggles
// still work even if the client couldn't send an id.
function bannerRowIdByUrl(url) {
  url = String(url || "");
  if (!url) return "";
  var b = bannerCols();
  for (var i = 1; i < b.rows.length; i++) {
    if (String(b.rows[i][b.url] == null ? "" : b.rows[i][b.url]) === url) return b.rows[i][b.id];
  }
  return "";
}
function saveBannerRec(p) {
  if ((p.id === "" || p.id == null) && p.matchUrl) p.id = bannerRowIdByUrl(p.matchUrl);
  delete p.matchUrl;
  var oldUrl = "", url = "";
  if (p.id && p.imageData) {
    var cur = readRows("banners").filter(function (b) { return String(b.id) === String(p.id); })[0];
    if (cur) oldUrl = String(cur.image_url || "");
  }
  if (p.imageData) {   // uploaded before taking the lock
    url = saveBannerImage(p.imageData, "banner");
    if (url) p.image_url = url;
    delete p.imageData;
  }
  var res = withLock(function () { return saveRecord("banners", p, validateBanner); });
  dropCatalogCache();
  if (!res.ok) { if (url) deleteDriveFile(url); return res; }
  if (oldUrl && p.image_url && oldUrl !== p.image_url) deleteDriveFile(oldUrl);
  return res;
}
function deleteBannerRec(id, matchUrl) {
  if ((id === "" || id == null) && matchUrl) id = bannerRowIdByUrl(matchUrl);
  var cur = readRows("banners").filter(function (b) { return String(b.id) === String(id); })[0];
  var res = deleteRecord("banners", id);
  dropCatalogCache();
  if (res.ok && cur && cur.image_url) deleteDriveFile(cur.image_url);
  return res;
}
function validateVendor(v) {
  // Only touch fields that were actually sent, so a status-only update (e.g.
  // approving a pending shop) doesn't blank the seller's name / shop name.
  // status (login) and shop_status (shop verified) are stored as 1 / 0.
  if (v.name !== undefined) v.name = String(v.name).trim();
  if (v.shopName !== undefined) v.shopName = String(v.shopName).trim();
  if (!v.id && !v.shopName && !v.name) return "Shop name is required.";
  if (v.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email)) return "Enter a valid email address.";
  if (v.status !== undefined) v.status = truthyFlag(v.status) ? 1 : 0;
  if (v.shop_status !== undefined) v.shop_status = truthyFlag(v.shop_status) ? 1 : 0;
  if (v.rating !== undefined) v.rating = (v.rating === "" || v.rating == null) ? 0 : clampRating(v.rating);
  return "";
}

/* -------------------------- Editor-run helpers --------------------------- */

// One-time web bootstrap: create the FIRST admin by opening a URL in the browser:
//   <web app URL>?action=setupAdmin&username=admin&password=admin
// It only works while the Users tab has no admin yet, then self-disables.
function setupAdmin(p) {
  var sh = sheet("users");
  if (readRows("users").filter(function (a) { return a.id !== ""; }).length)
    return { ok: false, error: "An admin already exists — web setup is disabled. Add more admins from the admin panel." };
  var u = normId(p.username || ""), pw = String(p.password || "");
  if (!validUsername(u)) return { ok: false, error: "username must be 3–32 characters: letters, numbers, dot, dash or underscore." };
  if (pw.length < 4) return { ok: false, error: "password must be at least 4 characters." };
  var now = new Date().toISOString();
  var hash = sha256(PASSWORD_PEPPER + "|admin:" + u + "|" + pw);
  appendRowAsText(sh, [nextId(sh), u, "Administrator", hash, "superadmin", "active", now, now, "", "", "", genStaffCode()]);
  return { ok: true, message: "Admin '" + u + "' created. You can sign in now. (Web setup is now disabled.)" };
}

// Create an admin login from ADMIN_USERNAME / ADMIN_PASSWORD (top of this file),
// or reset that admin's password. Run from the editor, then clear ADMIN_PASSWORD.
function createAdmin() {
  var u = normId(ADMIN_USERNAME);
  if (!validUsername(u)) throw new Error("Set ADMIN_USERNAME (3–32 letters, numbers, . _ -) at the top of Code.gs.");
  if (String(ADMIN_PASSWORD).length < 4) throw new Error("Set ADMIN_PASSWORD (at least 4 characters) at the top of Code.gs.");
  initSheets();
  var hash = sha256(PASSWORD_PEPPER + "|admin:" + u + "|" + ADMIN_PASSWORD);
  var sh = sheet("users"), row = findAdmin(sh, u), now = new Date().toISOString();
  if (row) {
    var data = padRow(row.data, "users");
    data[A.hash] = hash; data[A.status] = "active"; data[A.updated] = now;
    writeAdminRow(sh, row.index, data);
    endSessions("admin", data[A.id]);
    SpreadsheetApp.getActive().toast("Password reset for admin '" + u + "'. Now clear ADMIN_PASSWORD and Save.");
  } else {
    appendRowAsText(sh, [nextId(sh), u, "Administrator", hash, "superadmin", "active", now, now, "", "", "", genStaffCode()]);
    SpreadsheetApp.getActive().toast("Admin '" + u + "' created. Now clear ADMIN_PASSWORD and Save.");
  }
}

// Renumbers the Orders tab's ids to 1, 2, 3, ... in row order. Safe to re-run.
function migrateToNumericIds() {
  var lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    initSheets();
    var orders = sheet("orders");
    var o = orders.getDataRange().getValues();
    for (var j = 1; j < o.length; j++) o[j][0] = j;
    if (o.length > 1) orders.getRange(2, 1, o.length - 1, 1).setValues(o.slice(1).map(function (r) { return [r[0]]; }));
    SpreadsheetApp.getActive().toast("Renumbered " + (o.length - 1) + " orders");
  } finally { lock.releaseLock(); }
}

/* ------------------------------ Helpers ---------------------------------- */

// Creates missing tabs, adds any missing header columns (fills defaults for new
// role/status columns), and formats identifier-like columns as plain text.
function initSheets() {
  ensureWalletVisitorColumn();   // Wallet: total_visitor goes right after guarantee
  Object.keys(SHEETS).forEach(function (k) {
    var cfg = SHEETS[k], sh = sheet(k);
    var have = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getValues()[0].map(function (x) { return String(x == null ? "" : x).trim(); });
    // Add any missing expected column at the END — never reorder or rename the
    // columns you already have, so a hand-edited tab can't get corrupted.
    cfg.headers.forEach(function (h) { if (have.indexOf(h) < 0) { sh.getRange(1, have.length + 1).setValue(h); have.push(h); } });
    (cfg.textCols || []).forEach(function (name) {
      var col = have.indexOf(name) + 1;
      if (col > 0) sh.getRange(1, col, sh.getMaxRows(), 1).setNumberFormat("@");
    });
  });
  // Give every row a numeric id — so rows added by hand in the Sheet (e.g. a
  // banner pasted straight in) still work with edit/delete, which key off id.
  Object.keys(SHEETS).forEach(backfillIds);
  fillBlank("users", "role", "superadmin");
  fillBlank("users", "status", "active");
  fillBlank("sellers", "status", 0);
  fillBlank("products", "status", "active");
  backfillStaffCodes();
}

// Give any admin missing a staff_code one (2 letters + 6 digits), so accounts
// that existed before this column still get a code. New codes only; existing
// ones are left untouched.
function backfillStaffCodes() {
  var sh = sheet("users"), c = sheetHeaders("users").indexOf("staff_code") + 1, last = sh.getLastRow();
  if (!c || last < 2) return;
  var rng = sh.getRange(2, c, last - 1, 1), v = rng.getValues(), changed = false;
  v.forEach(function (row) { if (String(row[0] == null ? "" : row[0]).trim() === "") { row[0] = genStaffCode(); changed = true; } });
  if (changed) { rng.setNumberFormat("@"); rng.setValues(v); }
}

// Fill blank ids in a tab (whose first column is "id") with the next numbers,
// leaving existing ids untouched.
function backfillIds(key) {
  if (SHEETS[key].headers[0] !== "id") return;
  var sh = sheet(key), last = sh.getLastRow();
  if (last < 2) return;
  var rng = sh.getRange(2, 1, last - 1, 1), ids = rng.getValues(), max = 0, changed = false;
  ids.forEach(function (r) { var n = Number(r[0]); if (n > max) max = n; });
  ids.forEach(function (r) { if (r[0] === "" || r[0] === null) { r[0] = ++max; changed = true; } });
  if (changed) rng.setValues(ids);
}

function fillBlank(key, col, value) {
  var sh = sheet(key), c = sheetHeaders(key).indexOf(col) + 1, last = sh.getLastRow();
  if (!c || last < 2) return;
  var r = sh.getRange(2, c, last - 1, 1), v = r.getValues();
  var changed = false;
  v.forEach(function (row) { if (row[0] === "") { row[0] = value; changed = true; } });
  if (changed) r.setValues(v);
}

function sheet(key) {
  var cfg = SHEETS[key];
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(cfg.name);
  if (!sh) { sh = ss.insertSheet(cfg.name); sh.appendRow(cfg.headers); }
  else if (sh.getLastRow() === 0) { sh.appendRow(cfg.headers); }
  return sh;
}

// Next numeric id for a tab: highest existing numeric id + 1 (ids start at 1).
function nextId(sh) {
  var last = sh.getLastRow();
  if (last < 2) return 1;
  var ids = sh.getRange(2, 1, last - 1, 1).getValues();
  var max = 0;
  for (var i = 0; i < ids.length; i++) { var n = Number(ids[i][0]); if (n > max) max = n; }
  return max + 1;
}

function findRowById(sh, id) {
  if (id === undefined || id === null || id === "") return 0;
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) if (String(ids[i][0]) === String(id)) return i + 2;
  return 0;
}

// Append a row, formatting text columns as text first so Sheets doesn't turn
// "0123456789" into the number 123456789.
function appendRowAsText(sh, values) {
  dropRowsCache();
  var key = Object.keys(SHEETS).filter(function (k) { return SHEETS[k].name === sh.getName(); })[0];
  var cfg = SHEETS[key], row = sh.getLastRow() + 1;
  (cfg.textCols || []).forEach(function (name) {
    var col = cfg.headers.indexOf(name) + 1;
    if (col > 0) sh.getRange(row, col).setNumberFormat("@");
  });
  sh.getRange(row, 1, 1, values.length).setValues([values]);
}

function padRow(r, key) {
  var d = r.slice();
  while (d.length < SHEETS[key].headers.length) d.push("");
  return d;
}

function sha256(s) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, s, Utilities.Charset.UTF_8)
    .map(function (b) { return ("0" + ((b + 256) % 256).toString(16)).slice(-2); }).join("");
}

// Every write takes the one script lock, so two requests never write the
// same sheet at once. Keep the work inside it SHORT (no Drive uploads, no
// row-by-row loops) — others wait for it. If the lock can't be had within
// LOCK_WAIT_MS nothing was written, so the reply is flagged busy and the
// browser retries it automatically (js/config.js).
var LOCK_WAIT_MS = 30000;
function withLock(fn, waitMs) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(waitMs || LOCK_WAIT_MS)) return { ok: false, busy: true, error: "Server is busy, please try again." };
  dropRowsCache();   // read what's in the Sheet now, not before the wait
  try { return fn(); } finally { dropRowsCache(); lock.releaseLock(); }
}
// Move one of our Drive files (by its URL) into a folder. The file id — and so
// the stored URL — stays the same.
function moveDriveFile(url, folder) {
  var id = driveIdFromUrl(url);
  if (!id || !folder) return;
  try { DriveApp.getFileById(id).moveTo(folder); } catch (e) {}
}
// Uploads that arrive before the record (and its id) exists wait here.
function stagingFolder(top) { return driveChild(driveImagesFolder(top), "_uploads"); }

function normId(s) { return String(s || "").trim().toLowerCase(); }
// Canonical sign-in id: an email is lowercased; a mobile becomes digits only.
// Used so a seller can register and sign in with EITHER email or mobile.
function loginId(s) { s = String(s == null ? "" : s).trim(); return /@/.test(s) ? s.toLowerCase() : s.replace(/[^\d]/g, ""); }
function safeParse(s) { try { return JSON.parse(s); } catch (_) { return []; } }

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
