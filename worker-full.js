// Cypress Notes admin + subscription backend (Cloudflare Worker + KV)
// Secrets: ADMIN_PASSWORD (required), SESSION_SECRET (optional, defaults to ADMIN_PASSWORD)
// KV binding: ADMIN_KV
const DEFAULT_CONFIG = {
  wallet: "0x50B8800d8DA051F2ea583f8604dac6F5ecC90724",
  network: "BEP20",
  token: "USDT",
  prices: { "1mo": 1.5, "6mo": 8, "1y": 15, "lifetime": 65 }, // per extra device type, USD
};
const DEVICE_TYPES = ["android", "windows", "macos", "linux", "web", "telegram"];
const ONLINE_MS = 5 * 60 * 1000;
const USDT_BSC = "0x55d398326f99059fF775485246999027B3197955";
const BSC_RPC = "https://bsc-dataseed.binance.org";

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type,authorization", "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS" } });
const now = () => Date.now();
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function makeToken(env) { const exp = now() + 12 * 3600e3; return exp + "." + await hmac(env.SESSION_SECRET || env.ADMIN_PASSWORD, String(exp)); }
async function isAdmin(req, env) {
  const t = (req.headers.get("authorization") || "").replace("Bearer ", "");
  const [exp, sig] = t.split(".");
  return exp && +exp > now() && sig === await hmac(env.SESSION_SECRET || env.ADMIN_PASSWORD, exp);
}
const getJSON = async (env, k, d) => { const v = await env.ADMIN_KV.get(k); return v ? JSON.parse(v) : d; };
const putJSON = (env, k, v) => env.ADMIN_KV.put(k, JSON.stringify(v));
const emailKey = e => "user:" + e.trim().toLowerCase();

async function listUsers(env) {
  const { keys } = await env.ADMIN_KV.list({ prefix: "user:" });
  const users = [];
  for (const k of keys) { const u = await getJSON(env, k.name, null); if (u) users.push(u); }
  return users.sort((a, b) => b.registeredAt - a.registeredAt);
}
// Stacking: a new timed grant starts from the latest existing expiry for
// that device type (or now, if none/expired), so buying again adds time
// instead of overlapping. One grant per device type; lifetime unchanged.
function addGrant(u, source, deviceTypes, lifetime, months) {
  const t = now();
  if (lifetime) {
    u.grants.push({ source, deviceTypes, lifetime: true, expiresAt: null, grantedAt: t });
    return;
  }
  const duration = months * 30 * 86400e3;
  const bases = deviceTypes.map(type => {
    let base = t;
    for (const g of u.grants) {
      if (!g.lifetime && g.expiresAt > base && (g.deviceTypes || []).includes(type)) base = g.expiresAt;
    }
    return base;
  });
  deviceTypes.forEach((type, i) => {
    u.grants.push({ source, deviceTypes: [type], lifetime: false, expiresAt: bases[i] + duration, grantedAt: t });
  });
}
function entitlement(u) {
  const t = now();
  const active = (u?.grants || []).filter(g => g.lifetime || g.expiresAt > t);
  return { primaryDeviceType: u?.primaryDeviceType || null, deviceTypes: [...new Set(active.flatMap(g => g.deviceTypes))], grants: active };
}
async function checkCode(env, code, email) {
  const c = await getJSON(env, "code:" + String(code || "").trim().toUpperCase(), null);
  const err = codeValid(c); if (err) return { error: err };
  const em = String(email || "").trim().toLowerCase();
  if (c.allowedEmails?.length && !c.allowedEmails.includes(em)) return { error: "email_not_allowed" };
  if (c.usedBy.includes(em)) return { error: "already_redeemed" };
  return { c, em };
}
function codeValid(c, t = now()) {
  if (!c || c.disabled) return "invalid_code";
  if (c.maxUses && c.usedBy.length >= c.maxUses) return "code_exhausted";
  if (c.mode === "window") { if (t < c.startAt) return "code_not_started"; if (t > c.endAt) return "code_expired"; }
  if (c.mode === "duration" && c.createdAt + c.durationHours * 3600e3 < t) return "code_expired";
  return null;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname;
    if (req.method === "OPTIONS") return json({});
    const body = req.method === "GET" ? {} : await req.json().catch(() => ({}));

    // ---- public / app API ----
    if (p === "/api/config") return json(await getJSON(env, "config", DEFAULT_CONFIG));
    if (p === "/api/register" || p === "/api/heartbeat") {
      const { email, deviceType, deviceId } = body;
      if (!email || !DEVICE_TYPES.includes(deviceType)) return json({ error: "bad_request" }, 400);
      const k = emailKey(email);
      let u = await getJSON(env, k, null);
      if (!u) u = { email: email.trim().toLowerCase(), registeredAt: now(), devices: {}, grants: [] };
      if (!u.primaryDeviceType) u.primaryDeviceType = deviceType;
      u.lastSeenAt = now();
      u.devices[deviceType] = { deviceId: deviceId || null, lastSeenAt: now() };
      await putJSON(env, k, u);
      return json({ ok: true, entitlement: entitlement(u) });
    }
    if (p === "/api/entitlement") {
      const u = await getJSON(env, emailKey(url.searchParams.get("email") || ""), null);
      return json(u ? entitlement(u) : { deviceTypes: [], grants: [] });
    }
    if (p === "/api/code/check") {
      const r = await checkCode(env, body.code, body.email);
      if (r.error) return json({ error: r.error }, 400);
      return json({ ok: true, kind: r.c.kind || "grant", percent: r.c.percent || 0, code: r.c.code });
    }
    if (p === "/api/redeem") {
      const { email, code } = body;
      const c = await getJSON(env, "code:" + String(code || "").toUpperCase(), null);
      const err = codeValid(c); if (err) return json({ error: err }, 400);
      const em = String(email || "").trim().toLowerCase();
      if (c.allowedEmails?.length && !c.allowedEmails.includes(em)) return json({ error: "email_not_allowed" }, 403);
      if (c.usedBy.includes(em)) return json({ error: "already_redeemed" }, 400);
      if (c.kind === "percent") return json({ ok: false, kind: "percent", percent: c.percent, code: c.code, error: "percent_code_use_at_checkout" }, 400);
      let u = await getJSON(env, emailKey(em), null);
      if (!u) u = { email: em, registeredAt: now(), devices: {}, grants: [] };
      addGrant(u, "code:" + c.code, c.grantDeviceTypes, !!c.grantLifetime, c.grantMonths);
      c.usedBy.push(em);
      await putJSON(env, emailKey(em), u); await putJSON(env, "code:" + c.code, c);
      return json({ ok: true, entitlement: entitlement(u) });
    }
    if (p === "/api/order") { // create payment order: unique amount suffix identifies payer
      const { email, deviceType, deviceTypes, plan, discountCode } = body;
      const cfg = await getJSON(env, "config", DEFAULT_CONFIG);
      const types = [...new Set(Array.isArray(deviceTypes) && deviceTypes.length ? deviceTypes : [deviceType])];
      if (!cfg.prices[plan] || !types.length || types.some(d => !DEVICE_TYPES.includes(d))) return json({ error: "bad_request" }, 400);
      let percent = 0, appliedCode = null;
      if (discountCode) {
        const r = await checkCode(env, discountCode, email);
        if (r.error) return json({ error: r.error }, 400);
        if (r.c.kind !== "percent") return json({ error: "not_percent_code" }, 400);
        percent = r.c.percent; appliedCode = r.c.code;
      }
      const baseAmount = +(cfg.prices[plan] * types.length).toFixed(2);
      const discounted = +(baseAmount * (100 - percent) / 100).toFixed(2);
      const id = crypto.randomUUID().slice(0, 8);
      const amount = +(discounted + (parseInt(id.slice(0, 3), 16) % 900 + 100) / 1e6).toFixed(6);
      const order = { id, email: String(email).toLowerCase(), deviceType: types[0], deviceTypes: types, plan, amount, baseAmount, percent, discountCode: appliedCode, wallet: cfg.wallet, network: cfg.network, status: "pending", createdAt: now() };
      await putJSON(env, "order:" + id, order);
      return json(order);
    }
    if (p === "/api/order/verify") { // verify USDT BEP20 transfer via BSC RPC receipt logs
      const o = await getJSON(env, "order:" + body.orderId, null);
      if (!o) return json({ error: "order_not_found" }, 404);
      if (o.status === "paid") return json({ ok: true, order: o });
      const txHash = String(body.txHash || "").trim().toLowerCase();
      const usedTx = await getJSON(env, "tx:" + txHash, null);
      if (usedTx && usedTx.orderId !== o.id) return json({ error: "tx_already_used" }, 400);
      const r = await fetch(BSC_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [txHash] }) }).then(x => x.json()).catch(() => null);
      if (r?.result?.status !== "0x1") return json({ error: "payment_not_found" }, 400);
      const logs = r?.result?.logs || [];
      const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
      const paid = logs.some(l => l.address.toLowerCase() === USDT_BSC.toLowerCase() && l.topics[0] === transferTopic &&
        ("0x" + l.topics[2].slice(26)).toLowerCase() === o.wallet.toLowerCase() &&
        Math.abs(Number(BigInt(l.data)) / 1e18 - o.amount) < 1e-9);
      if (!paid) return json({ error: "payment_not_found" }, 400);
      o.status = "paid"; o.txHash = txHash; o.paidAt = now();
      await putJSON(env, "tx:" + txHash, { orderId: o.id, email: o.email, at: o.paidAt });
      let u = await getJSON(env, emailKey(o.email), null);
      if (!u) u = { email: o.email, registeredAt: now(), devices: {}, grants: [] };
      const months = { "1mo": 1, "6mo": 6, "1y": 12 }[o.plan];
      addGrant(u, "order:" + o.id, o.deviceTypes || [o.deviceType], o.plan === "lifetime", months);
      await putJSON(env, "order:" + o.id, o); await putJSON(env, emailKey(o.email), u);
      if (o.discountCode) { const c = await getJSON(env, "code:" + o.discountCode, null); if (c && !c.usedBy.includes(o.email)) { c.usedBy.push(o.email); await putJSON(env, "code:" + c.code, c); } }
      return json({ ok: true, order: o, entitlement: entitlement(u) });
    }

    // ---- admin API ----
    if (p === "/api/admin/login") {
      if (!env.ADMIN_PASSWORD) return json({ error: "admin_password_secret_not_set" }, 500);
      if (body.password !== env.ADMIN_PASSWORD) return json({ error: "wrong_password" }, 401);
      return json({ token: await makeToken(env) });
    }
    if (p.startsWith("/api/admin/")) {
      if (!await isAdmin(req, env)) return json({ error: "unauthorized" }, 401);
      if (p === "/api/admin/stats") {
        const users = await listUsers(env);
        return json({ totalUsers: users.length, onlineUsers: users.filter(u => now() - (u.lastSeenAt || 0) < ONLINE_MS).length });
      }
      if (p === "/api/admin/users") {
        const users = await listUsers(env);
        return json(users.map(u => ({ email: u.email, registeredAt: u.registeredAt, lastSeenAt: u.lastSeenAt, online: now() - (u.lastSeenAt || 0) < ONLINE_MS, devices: Object.keys(u.devices || {}), entitlement: entitlement(u) })));
      }
      if (p === "/api/admin/config" && req.method === "GET") return json(await getJSON(env, "config", DEFAULT_CONFIG));
      if (p === "/api/admin/config" && req.method === "PUT") { await putJSON(env, "config", { ...DEFAULT_CONFIG, ...body }); return json({ ok: true }); }
      if (p === "/api/admin/codes" && req.method === "GET") {
        const { keys } = await env.ADMIN_KV.list({ prefix: "code:" });
        const codes = []; for (const k of keys) codes.push(await getJSON(env, k.name, null));
        return json(codes.filter(Boolean).sort((a, b) => b.createdAt - a.createdAt));
      }
      if (p === "/api/admin/codes" && req.method === "POST") {
        const c = {
          code: String(body.code || Math.random().toString(36).slice(2, 8)).toUpperCase(),
          mode: body.mode === "window" ? "window" : "duration",
          durationHours: +body.durationHours || 48,
          startAt: body.startAt ? +body.startAt : null, endAt: body.endAt ? +body.endAt : null,
          maxUses: +body.maxUses || 0, // 0 = unlimited
          kind: body.kind === "percent" ? "percent" : "grant",
          percent: Math.round(+body.percent || 0),
          grantMonths: +body.grantMonths || 1, grantLifetime: !!body.grantLifetime,
          grantDeviceTypes: (body.grantDeviceTypes || []).filter(d => DEVICE_TYPES.includes(d)),
          allowedEmails: (body.allowedEmails||[]).map(e=>String(e).trim().toLowerCase()).filter(Boolean), usedBy: [], createdAt: now(), disabled: false,
        };
        if (c.kind === "percent" && (c.percent < 1 || c.percent > 99)) return json({ error: "bad_percent" }, 400);
        if (c.kind !== "percent" && !c.grantDeviceTypes.length) return json({ error: "no_device_types" }, 400);
        if (c.mode === "window" && (!c.startAt || !c.endAt || c.endAt <= c.startAt)) return json({ error: "bad_window" }, 400);
        await putJSON(env, "code:" + c.code, c);
        return json(c);
      }
      if (p.startsWith("/api/admin/codes/") && req.method === "DELETE") {
        await env.ADMIN_KV.delete("code:" + decodeURIComponent(p.split("/").pop()).toUpperCase());
        return json({ ok: true });
      }
    }
    if(p==="/"||p==="/index.html") return new Response("<!DOCTYPE html><html lang=\"fa\" dir=\"rtl\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>Cypress Notes Admin</title><style>\n*{box-sizing:border-box}body{font-family:Tahoma,system-ui,sans-serif;max-width:960px;margin:0 auto;padding:20px 16px 48px;background:linear-gradient(160deg,#e6f4f1,#f4f7f6 40%,#eef2f7);color:#173b3a;min-height:100vh}\nheader{background:linear-gradient(135deg,#0f766e,#115e59 55%,#134e4a);color:#fff;border-radius:20px;padding:26px 24px;margin-bottom:18px;box-shadow:0 12px 30px rgba(15,118,110,.28)}\nheader h1{margin:0;font-size:26px}header p{margin:6px 0 0;opacity:.85;font-size:13px}\nsection{background:#fff;border-radius:18px;padding:20px;margin:16px 0;box-shadow:0 6px 22px rgba(23,59,58,.08);border:1px solid #e3eeec}\nh2{margin:0 0 14px;font-size:18px;color:#115e59}\ninput,select{padding:10px 12px;margin:4px;border-radius:10px;border:1.5px solid #cbd5d1;background:#fbfdfd;font-family:inherit;font-size:14px;transition:border-color .15s,box-shadow .15s}\ninput:focus,select:focus{outline:none;border-color:#0f766e;box-shadow:0 0 0 3px rgba(15,118,110,.15)}\nbutton{padding:10px 20px;margin:4px;border-radius:10px;border:0;background:linear-gradient(135deg,#14b8a6,#0f766e);color:#fff;font-family:inherit;font-size:14px;font-weight:bold;cursor:pointer;box-shadow:0 4px 12px rgba(15,118,110,.3);transition:transform .1s,box-shadow .1s}\nbutton:hover{transform:translateY(-1px);box-shadow:0 6px 16px rgba(15,118,110,.35)}button:active{transform:none}\nbutton.danger{background:linear-gradient(135deg,#f87171,#dc2626);box-shadow:0 4px 12px rgba(220,38,38,.25);padding:6px 14px;font-size:13px}\n.statgrid{display:flex;gap:14px;flex-wrap:wrap}\n.stat{flex:1;min-width:140px;background:linear-gradient(150deg,#f0fdfa,#ccfbf1);border:1px solid #99f6e4;border-radius:16px;padding:16px;text-align:center}\n.stat b{display:block;font-size:32px;color:#0f766e}.stat span{font-size:13px;color:#47635f}\ntable{width:100%;border-collapse:collapse;margin-top:10px;font-size:14px}\nth{background:#f0fdfa;color:#115e59;padding:10px 8px;text-align:right;border-bottom:2px solid #ccfbf1}\ntd{border-bottom:1px solid #eef4f3;padding:9px 8px;text-align:right}\ntr:hover td{background:#f8fcfb}\n.badge{display:inline-block;padding:2px 12px;border-radius:999px;font-size:12px;font-weight:bold}\n.badge.on{background:#dcfce7;color:#15803d}.badge.off{background:#f1f5f9;color:#64748b}\n.devchip{display:inline-block;background:#ecfeff;color:#155e75;border:1px solid #a5f3fc;border-radius:999px;padding:1px 10px;margin:1px;font-size:12px;direction:ltr}\nlabel.devpill{display:inline-block;margin:3px;cursor:pointer}\nlabel.devpill input{display:none}\nlabel.devpill span{display:inline-block;padding:7px 16px;border-radius:999px;border:1.5px solid #cbd5d1;background:#fff;font-size:13px;direction:ltr;transition:all .15s}\nlabel.devpill input:checked+span{background:#0f766e;border-color:#0f766e;color:#fff;font-weight:bold;box-shadow:0 3px 10px rgba(15,118,110,.3)}\n.field{margin:8px 0}.field>label{font-size:13px;color:#47635f;display:block;margin-bottom:2px}\n.row{display:flex;flex-wrap:wrap;gap:8px;align-items:end}.row .field{flex:1;min-width:130px}.row input,.row select{width:100%;margin:4px 0}\n#emailBox{position:relative}\n#chips{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}\n.chip{display:inline-flex;align-items:center;gap:6px;background:#ccfbf1;color:#115e59;border:1px solid #5eead4;border-radius:999px;padding:4px 8px 4px 12px;font-size:13px;direction:ltr}\n.chip button{background:none;box-shadow:none;color:#0f766e;padding:0 2px;margin:0;font-size:15px;line-height:1}\n#suggest{position:absolute;top:100%;right:0;left:0;background:#fff;border:1.5px solid #99f6e4;border-radius:12px;box-shadow:0 14px 34px rgba(23,59,58,.18);z-index:50;max-height:240px;overflow:auto;display:none;margin-top:4px}\n#suggest div{padding:10px 14px;cursor:pointer;direction:ltr;text-align:left;font-size:14px;border-bottom:1px solid #f0fdfa}\n#suggest div:last-child{border-bottom:0}\n#suggest div:hover,#suggest div.active{background:#f0fdfa}\n#suggest .none{cursor:default;color:#94a3b8;text-align:right;direction:rtl}\n.hint{font-size:12px;color:#7d9691}\n.empty{color:#94a3b8;text-align:center;padding:18px}\n#login{text-align:center;padding:36px 20px}#login input{width:min(320px,80%)}\n@media(max-width:600px){header h1{font-size:21px}td,th{padding:7px 4px;font-size:12.5px}}\n</style></head><body>\n<header><h1>\ud83c\udf32 \u0645\u062f\u06cc\u0631\u06cc\u062a Cypress Notes</h1><p>\u06a9\u0627\u0631\u0628\u0631\u0627\u0646\u060c \u06a9\u062f\u0647\u0627\u06cc \u062a\u062e\u0641\u06cc\u0641\u060c \u06a9\u06cc\u0641 \u067e\u0648\u0644 \u0648 \u0642\u06cc\u0645\u062a \u0627\u0634\u062a\u0631\u0627\u06a9</p></header>\n<section id=\"login\"><h2>\u0648\u0631\u0648\u062f \u0645\u062f\u06cc\u0631</h2><input type=\"password\" id=\"pw\" placeholder=\"\u0631\u0645\u0632 \u0645\u062f\u06cc\u0631\u06cc\u062a\" onkeydown=\"if(event.key==='Enter')doLogin()\"><br><button onclick=\"doLogin()\">\u0648\u0631\u0648\u062f</button></section>\n<div id=\"app\" style=\"display:none\">\n<section><h2>\ud83d\udcca \u0622\u0645\u0627\u0631</h2><div class=\"statgrid\">\n<div class=\"stat\"><b id=\"statTotal\">\u2013</b><span>\u06a9\u0644 \u06a9\u0627\u0631\u0628\u0631\u0627\u0646</span></div>\n<div class=\"stat\"><b id=\"statOnline\">\u2013</b><span>\u0622\u0646\u0644\u0627\u06cc\u0646 \u0627\u0644\u0627\u0646</span></div></div>\n<button onclick=\"loadAll()\" style=\"margin-top:14px\">\ud83d\udd04 \u062a\u0627\u0632\u0647\u200c\u0633\u0627\u0632\u06cc</button></section>\n<section><h2>\ud83d\udc65 \u06a9\u0627\u0631\u0628\u0631\u0627\u0646</h2><table><thead><tr><th>\u0627\u06cc\u0645\u06cc\u0644</th><th>\u062b\u0628\u062a\u200c\u0646\u0627\u0645</th><th>\u0648\u0636\u0639\u06cc\u062a</th><th>\u062f\u0633\u062a\u06af\u0627\u0647\u200c\u0647\u0627</th></tr></thead><tbody id=\"users\"></tbody></table></section>\n<section><h2>\ud83c\udf9f\ufe0f \u06a9\u062f \u062a\u062e\u0641\u06cc\u0641 \u062c\u062f\u06cc\u062f</h2>\n<div class=\"field\" id=\"emailBox\"><label>\u0628\u0631\u0627\u06cc \u0686\u0647 \u06a9\u0633\u0627\u0646\u06cc\u061f <span class=\"hint\">(\u062e\u0627\u0644\u06cc = \u0647\u0645\u0647\u061b \u0627\u06cc\u0645\u06cc\u0644 \u062a\u0627\u06cc\u067e \u06a9\u0646 \u062a\u0627 \u0627\u0632 \u06a9\u0627\u0631\u0628\u0631\u0627\u0646 \u067e\u06cc\u0634\u0646\u0647\u0627\u062f \u0628\u062f\u0647\u062f)</span></label>\n<div id=\"chips\"></div>\n<input id=\"allowedEmails\" placeholder=\"\u0634\u0631\u0648\u0639 \u0628\u0647 \u062a\u0627\u06cc\u067e \u0627\u06cc\u0645\u06cc\u0644\u2026\" autocomplete=\"off\" style=\"width:100%;margin:4px 0;direction:ltr;text-align:left\">\n<div id=\"suggest\"></div></div>\n<div class=\"row\">\n<div class=\"field\"><label>\u06a9\u062f</label><input id=\"code\" placeholder=\"\u062e\u0627\u0644\u06cc = \u062a\u0635\u0627\u062f\u0641\u06cc\"></div>\n<div class=\"field\"><label>\u0646\u0648\u0639 \u0627\u0639\u062a\u0628\u0627\u0631</label><select id=\"mode\" onchange=\"modeChange()\"><option value=\"duration\">\u0645\u062f\u062a\u200c\u062f\u0627\u0631</option><option value=\"window\">\u0628\u0627\u0632\u0647 \u062a\u0627\u0631\u06cc\u062e \u0648 \u0633\u0627\u0639\u062a</option></select></div>\n<div class=\"field\" id=\"dur\"><label>\u0645\u062f\u062a \u0627\u0639\u062a\u0628\u0627\u0631</label><div style=\"display:flex;gap:6px\"><input id=\"durVal\" type=\"number\" value=\"2\" style=\"flex:1\"><select id=\"durUnit\" style=\"flex:1\"><option value=\"1\">\u0633\u0627\u0639\u062a</option><option value=\"24\">\u0631\u0648\u0632</option><option value=\"168\">\u0647\u0641\u062a\u0647</option></select></div></div>\n<div class=\"field\" id=\"win\" style=\"display:none\"><label>\u0627\u0632 \u062a\u0627\u0631\u06cc\u062e\u200c\u0648\u0633\u0627\u0639\u062a \u062a\u0627 \u062a\u0627\u0631\u06cc\u062e\u200c\u0648\u0633\u0627\u0639\u062a</label><div style=\"display:flex;gap:6px\"><input id=\"startAt\" type=\"datetime-local\" style=\"flex:1\"><input id=\"endAt\" type=\"datetime-local\" style=\"flex:1\"></div></div>\n</div>\n<div class=\"row\">\n<div class=\"field\"><label>\u062d\u062f\u0627\u06a9\u062b\u0631 \u0627\u0633\u062a\u0641\u0627\u062f\u0647 <span class=\"hint\">(\u06f0 = \u0646\u0627\u0645\u062d\u062f\u0648\u062f)</span></label><input id=\"maxUses\" type=\"number\" value=\"0\"></div>\n<div class=\"field\"><label>\u0646\u0648\u0639 \u06a9\u062f</label><select id=\"kind\" onchange=\"kindChange()\"><option value=\"grant\">\u0627\u0634\u062a\u0631\u0627\u06a9 \u0631\u0627\u06cc\u06af\u0627\u0646 (\u0645\u0627\u0647/\u062f\u0633\u062a\u06af\u0627\u0647)</option><option value=\"percent\">\u062f\u0631\u0635\u062f \u062a\u062e\u0641\u06cc\u0641 \u0627\u0632 \u062e\u0631\u06cc\u062f</option></select></div>\n<div class=\"field\" id=\"percentField\" style=\"display:none\"><label>\u062f\u0631\u0635\u062f \u062a\u062e\u0641\u06cc\u0641 <span class=\"hint\">(\u0645\u062b\u0644\u0627\u064b \u06f3\u06f0 = \u06f3\u06f0\u066a \u0627\u0632 \u0645\u062c\u0645\u0648\u0639 \u062e\u0631\u06cc\u062f)</span></label><input id=\"percent\" type=\"number\" min=\"1\" max=\"99\" value=\"30\"></div>\n<div class=\"field\" id=\"monthsField\"><label>\u0645\u0627\u0647 \u0627\u0634\u062a\u0631\u0627\u06a9</label><input id=\"months\" type=\"number\" value=\"1\"></div>\n<div class=\"field\" id=\"lifetimeField\"><label>&nbsp;</label><label style=\"font-size:14px\"><input type=\"checkbox\" id=\"lifetime\"> \u0645\u0627\u062f\u0627\u0645\u200c\u0627\u0644\u0639\u0645\u0631</label></div>\n</div>\n<div class=\"field\" id=\"devsField\"><label>\u062f\u0633\u062a\u06af\u0627\u0647\u200c\u0647\u0627\u06cc\u06cc \u06a9\u0647 \u0627\u06cc\u0646 \u06a9\u062f \u0641\u0639\u0627\u0644 \u0645\u06cc\u200c\u06a9\u0646\u062f:</label><span id=\"devs\"></span></div>\n<button onclick=\"createCode()\">\u2795 \u0633\u0627\u062e\u062a \u06a9\u062f</button>\n<table><thead><tr><th>\u06a9\u062f</th><th>\u0627\u0639\u062a\u0628\u0627\u0631</th><th>\u0627\u0633\u062a\u0641\u0627\u062f\u0647</th><th>\u0646\u0648\u0639/\u0645\u0642\u062f\u0627\u0631</th><th>\u0628\u0631\u0627\u06cc</th><th></th></tr></thead><tbody id=\"codes\"></tbody></table></section>\n<section><h2>\ud83d\udcb0 \u06a9\u06cc\u0641 \u067e\u0648\u0644 \u0648 \u0642\u06cc\u0645\u062a\u200c\u0647\u0627 <span class=\"hint\">(\u062f\u0644\u0627\u0631\u060c \u0647\u0631 \u062f\u0633\u062a\u06af\u0627\u0647 \u0627\u0636\u0627\u0641\u0647)</span></h2>\n<div class=\"row\"><div class=\"field\" style=\"flex:3\"><label>\u0622\u062f\u0631\u0633 \u06a9\u06cc\u0641 \u067e\u0648\u0644</label><input id=\"wallet\" style=\"direction:ltr;text-align:left\"></div>\n<div class=\"field\"><label>\u0634\u0628\u06a9\u0647</label><input id=\"network\"></div></div>\n<div class=\"row\">\n<div class=\"field\"><label>\u0645\u0627\u0647\u0627\u0646\u0647</label><input id=\"p1\" type=\"number\" step=\"0.1\"></div>\n<div class=\"field\"><label>\u0634\u0634\u200c\u0645\u0627\u0647\u0647</label><input id=\"p6\" type=\"number\" step=\"0.1\"></div>\n<div class=\"field\"><label>\u0633\u0627\u0644\u0627\u0646\u0647</label><input id=\"p12\" type=\"number\" step=\"0.1\"></div>\n<div class=\"field\"><label>\u0645\u0627\u062f\u0627\u0645\u200c\u0627\u0644\u0639\u0645\u0631</label><input id=\"pl\" type=\"number\" step=\"0.1\"></div></div>\n<button onclick=\"saveConfig()\">\ud83d\udcbe \u0630\u062e\u06cc\u0631\u0647</button></section></div>\n<script>\nconst DEV=[\"android\",\"windows\",\"macos\",\"linux\",\"web\",\"telegram\"];let tok=localStorage.tok||\"\";\nconst $=id=>document.getElementById(id);\nconst esc=s=>String(s??\"\").replace(/[&<>\"']/g,c=>({\"&\":\"&amp;\",\"<\":\"&lt;\",\">\":\"&gt;\",'\"':\"&quot;\",\"'\":\"&#39;\"}[c]));\n$(\"devs\").innerHTML=DEV.map(d=>`<label class=\"devpill\"><input type=\"checkbox\" class=\"dev\" value=\"${d}\"><span>${d}</span></label>`).join(\"\");\nconst H=()=>({authorization:\"Bearer \"+tok,\"content-type\":\"application/json\"});\nasync function api(p,m=\"GET\",b){const r=await fetch(p,{method:m,headers:H(),body:b?JSON.stringify(b):undefined});if(r.status===401){$(\"app\").style.display=\"none\";$(\"login\").style.display=\"block\"}return r.json()}\nasync function doLogin(){const r=await api(\"/api/admin/login\",\"POST\",{password:$(\"pw\").value});if(r.token){tok=r.token;localStorage.tok=tok;show()}else alert(\"\u0631\u0645\u0632 \u0627\u0634\u062a\u0628\u0627\u0647\")}\nfunction show(){$(\"login\").style.display=\"none\";$(\"app\").style.display=\"block\";loadAll()}\nfunction kindChange(){const pct=$(\"kind\").value===\"percent\";$(\"percentField\").style.display=pct?\"block\":\"none\";$(\"monthsField\").style.display=pct?\"none\":\"block\";$(\"lifetimeField\").style.display=pct?\"none\":\"block\";$(\"devsField\").style.display=pct?\"none\":\"block\"}\nfunction modeChange(){$(\"dur\").style.display=$(\"mode\").value===\"duration\"?\"block\":\"none\";$(\"win\").style.display=$(\"mode\").value===\"window\"?\"block\":\"none\"}\n// ---- allowed-emails autocomplete with chips ----\nlet userEmails=[],selectedEmails=[],suggestTimer=null,activeIdx=-1;\nfunction renderChips(){$(\"chips\").innerHTML=selectedEmails.map((e,i)=>`<span class=\"chip\">${esc(e)}<button type=\"button\" title=\"\u062d\u0630\u0641\" onclick=\"removeEmail(${i})\">\u00d7</button></span>`).join(\"\")}\nfunction removeEmail(i){selectedEmails.splice(i,1);renderChips();$(\"allowedEmails\").focus()}\nfunction addEmail(e){e=e.trim().toLowerCase();if(e&&!selectedEmails.includes(e))selectedEmails.push(e);renderChips()}\nfunction hideSuggest(){$(\"suggest\").style.display=\"none\";activeIdx=-1}\nfunction showSuggest(){\n  const q=$(\"allowedEmails\").value.split(\",\").pop().trim().toLowerCase();\n  const box=$(\"suggest\");\n  if(!q){hideSuggest();return}\n  const hits=userEmails.filter(e=>e.toLowerCase().includes(q)&&!selectedEmails.includes(e.toLowerCase())).slice(0,8);\n  box.innerHTML=hits.length?hits.map(e=>`<div data-email=\"${esc(e)}\">${esc(e)}</div>`).join(\"\"):'<div class=\"none\">\u06a9\u0627\u0631\u0628\u0631\u06cc \u0628\u0627 \u0627\u06cc\u0646 \u0627\u06cc\u0645\u06cc\u0644 \u067e\u06cc\u062f\u0627 \u0646\u0634\u062f \u2014 \u0645\u06cc\u200c\u062a\u0648\u0627\u0646\u06cc \u06a9\u0627\u0645\u0644\u0634 \u0631\u0627 \u062a\u0627\u06cc\u067e \u0648 Enter \u0628\u0632\u0646\u06cc</div>';\n  box.style.display=\"block\";activeIdx=-1;\n  box.querySelectorAll(\"div[data-email]\").forEach(d=>d.addEventListener(\"mousedown\",ev=>{ev.preventDefault();pickEmail(d.dataset.email)}));\n}\nfunction pickEmail(e){\n  addEmail(e);\n  const parts=$(\"allowedEmails\").value.split(\",\");parts.pop();\n  $(\"allowedEmails\").value=parts.length?parts.join(\",\")+\", \":\"\";\n  hideSuggest();$(\"allowedEmails\").focus();\n}\nasync function refreshUserEmails(){\n  const us=await api(\"/api/admin/users\");\n  if(Array.isArray(us))userEmails=us.map(u=>u.email).filter(Boolean);\n}\n$(\"allowedEmails\").addEventListener(\"input\",()=>{\n  // finished segments (before a comma) become chips right away\n  const v=$(\"allowedEmails\").value;\n  if(v.includes(\",\")){const parts=v.split(\",\");const last=parts.pop();parts.forEach(p=>addEmail(p));$(\"allowedEmails\").value=last.trimStart()}\n  showSuggest();\n  clearTimeout(suggestTimer);suggestTimer=setTimeout(async()=>{await refreshUserEmails();showSuggest()},250);\n});\n$(\"allowedEmails\").addEventListener(\"focus\",async()=>{await refreshUserEmails();showSuggest()});\n$(\"allowedEmails\").addEventListener(\"blur\",()=>setTimeout(hideSuggest,150));\n$(\"allowedEmails\").addEventListener(\"keydown\",ev=>{\n  const items=[...$(\"suggest\").querySelectorAll(\"div[data-email]\")];\n  if(ev.key===\"ArrowDown\"||ev.key===\"ArrowUp\"){ev.preventDefault();if(!items.length)return;\n    activeIdx=ev.key===\"ArrowDown\"?Math.min(activeIdx+1,items.length-1):Math.max(activeIdx-1,0);\n    items.forEach((d,i)=>d.classList.toggle(\"active\",i===activeIdx));}\n  else if(ev.key===\"Enter\"){ev.preventDefault();\n    if(activeIdx>=0&&items[activeIdx])pickEmail(items[activeIdx].dataset.email);\n    else if($(\"allowedEmails\").value.trim()){addEmail($(\"allowedEmails\").value);$(\"allowedEmails\").value=\"\";hideSuggest()}}\n  else if(ev.key===\"Backspace\"&&!$(\"allowedEmails\").value&&selectedEmails.length){selectedEmails.pop();renderChips()}\n  else if(ev.key===\"Escape\")hideSuggest();\n});\nfunction collectAllowedEmails(){\n  const rest=$(\"allowedEmails\").value.split(\",\").map(x=>x.trim().toLowerCase()).filter(Boolean);\n  return [...new Set([...selectedEmails,...rest])];\n}\n// ---- data ----\nasync function loadAll(){\n  const s=await api(\"/api/admin/stats\");\n  $(\"statTotal\").textContent=s.totalUsers??\"\u2013\";$(\"statOnline\").textContent=s.onlineUsers??\"\u2013\";\n  const us=await api(\"/api/admin/users\");\n  if(Array.isArray(us))userEmails=us.map(u=>u.email).filter(Boolean);\n  $(\"users\").innerHTML=(Array.isArray(us)&&us.length)?us.map(u=>`<tr><td style=\"direction:ltr;text-align:left\">${esc(u.email)}</td><td>${new Date(u.registeredAt).toLocaleString(\"fa-IR\")}</td><td><span class=\"badge ${u.online?\"on\":\"off\"}\">${u.online?\"\ud83d\udfe2 \u0622\u0646\u0644\u0627\u06cc\u0646\":\"\u0622\u0641\u0644\u0627\u06cc\u0646\"}</span></td><td>${(u.devices||[]).map(d=>`<span class=\"devchip\">${esc(d)}</span>`).join(\"\")||\"\u2014\"}</td></tr>`).join(\"\"):'<tr><td colspan=\"4\" class=\"empty\">\u0647\u0646\u0648\u0632 \u06a9\u0627\u0631\u0628\u0631\u06cc \u062b\u0628\u062a \u0646\u0634\u062f\u0647</td></tr>';\n  const cs=await api(\"/api/admin/codes\");\n  $(\"codes\").innerHTML=(Array.isArray(cs)&&cs.length)?cs.map(c=>`<tr><td><b style=\"direction:ltr;display:inline-block\">${esc(c.code)}</b></td><td>${c.mode===\"window\"?new Date(c.startAt).toLocaleString(\"fa-IR\")+\" \u062a\u0627 \"+new Date(c.endAt).toLocaleString(\"fa-IR\"):c.durationHours+\" \u0633\u0627\u0639\u062a\"}</td><td>${c.usedBy.length}/${c.maxUses||\"\u221e\"}</td><td>${c.kind===\"percent\"?(\"<b>\"+c.percent+\"\u066a \u062a\u062e\u0641\u06cc\u0641 \u0627\u0632 \u062e\u0631\u06cc\u062f</b>\"):((c.grantLifetime?\"\u0645\u0627\u062f\u0627\u0645\u200c\u0627\u0644\u0639\u0645\u0631\":c.grantMonths+\" \u0645\u0627\u0647\")+\" / \"+(c.grantDeviceTypes||[]).map(d=>`<span class=\"devchip\">${esc(d)}</span>`).join(\"\"))}</td><td>${c.allowedEmails&&c.allowedEmails.length?c.allowedEmails.map(e=>`<span class=\"devchip\">${esc(e)}</span>`).join(\"\"):\"\u0647\u0645\u0647\"}</td><td><button class=\"danger\" onclick=\"delCode('${esc(c.code)}')\">\u062d\u0630\u0641</button></td></tr>`).join(\"\"):'<tr><td colspan=\"6\" class=\"empty\">\u0647\u0646\u0648\u0632 \u06a9\u062f\u06cc \u0633\u0627\u062e\u062a\u0647 \u0646\u0634\u062f\u0647</td></tr>';\n  const cfg=await api(\"/api/admin/config\");$(\"wallet\").value=cfg.wallet;$(\"network\").value=cfg.network;$(\"p1\").value=cfg.prices[\"1mo\"];$(\"p6\").value=cfg.prices[\"6mo\"];$(\"p12\").value=cfg.prices[\"1y\"];$(\"pl\").value=cfg.prices.lifetime;\n}\nasync function createCode(){\n  const b={code:$(\"code\").value||undefined,mode:$(\"mode\").value,durationHours:+$(\"durVal\").value*+$(\"durUnit\").value,startAt:$(\"startAt\").value?new Date($(\"startAt\").value).getTime():null,endAt:$(\"endAt\").value?new Date($(\"endAt\").value).getTime():null,maxUses:+$(\"maxUses\").value,kind:$(\"kind\").value,percent:+$(\"percent\").value,grantMonths:+$(\"months\").value,grantLifetime:$(\"lifetime\").checked,allowedEmails:collectAllowedEmails(),grantDeviceTypes:[...document.querySelectorAll(\".dev:checked\")].map(x=>x.value)};\n  const r=await api(\"/api/admin/codes\",\"POST\",b);\n  if(r.error)alert(r.error);else{selectedEmails=[];renderChips();$(\"allowedEmails\").value=\"\";$(\"code\").value=\"\";alert(\"\u06a9\u062f \u0633\u0627\u062e\u062a\u0647 \u0634\u062f: \"+r.code)}\n  loadAll();\n}\nasync function delCode(c){if(!confirm(\"\u06a9\u062f \"+c+\" \u062d\u0630\u0641 \u0634\u0648\u062f\u061f\"))return;await api(\"/api/admin/codes/\"+encodeURIComponent(c),\"DELETE\");loadAll()}\nasync function saveConfig(){await api(\"/api/admin/config\",\"PUT\",{wallet:$(\"wallet\").value,network:$(\"network\").value,token:\"USDT\",prices:{\"1mo\":+$(\"p1\").value,\"6mo\":+$(\"p6\").value,\"1y\":+$(\"p12\").value,lifetime:+$(\"pl\").value}});alert(\"\u0630\u062e\u06cc\u0631\u0647 \u0634\u062f\")}\nif(tok)show();\n</script></body></html>\n",{headers:{"content-type":"text/html;charset=utf-8"}}); return json({error:"not_found"},404);
  }
};
