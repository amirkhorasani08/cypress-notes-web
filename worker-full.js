// Cypress Notes admin + subscription backend (Cloudflare Worker + KV)
// Secrets: ADMIN_PASSWORD (required), SESSION_SECRET (optional, defaults to ADMIN_PASSWORD)
// KV binding: ADMIN_KV
const DEFAULT_CONFIG = {
  wallet: "0x50B8800d8DA051F2ea583f8604dac6F5ecC90724",
  network: "BEP20",
  token: "USDT",
  prices: { "1mo": 1.5, "6mo": 8, "1y": 15, "lifetime": 65 }, // per extra device type, USD
};
const DEVICE_TYPES = ["android", "ios", "windows", "macos", "linux", "web", "telegram"];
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
function entitlement(u) {
  const t = now();
  const active = (u?.grants || []).filter(g => g.lifetime || g.expiresAt > t);
  return { deviceTypes: [...new Set(active.flatMap(g => g.deviceTypes))], grants: active };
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
      u.lastSeenAt = now();
      u.devices[deviceType] = { deviceId: deviceId || null, lastSeenAt: now() };
      await putJSON(env, k, u);
      return json({ ok: true, entitlement: entitlement(u) });
    }
    if (p === "/api/entitlement") {
      const u = await getJSON(env, emailKey(url.searchParams.get("email") || ""), null);
      return json(u ? entitlement(u) : { deviceTypes: [], grants: [] });
    }
    if (p === "/api/redeem") {
      const { email, code } = body;
      const c = await getJSON(env, "code:" + String(code || "").toUpperCase(), null);
      const err = codeValid(c); if (err) return json({ error: err }, 400);
      const em = String(email || "").trim().toLowerCase();
      if (c.allowedEmails?.length && !c.allowedEmails.includes(em)) return json({ error: "email_not_allowed" }, 403);
      if (c.usedBy.includes(em)) return json({ error: "already_redeemed" }, 400);
      let u = await getJSON(env, emailKey(em), null);
      if (!u) u = { email: em, registeredAt: now(), devices: {}, grants: [] };
      u.grants.push({ source: "code:" + c.code, deviceTypes: c.grantDeviceTypes, lifetime: !!c.grantLifetime, expiresAt: c.grantLifetime ? null : now() + c.grantMonths * 30 * 86400e3, grantedAt: now() });
      c.usedBy.push(em);
      await putJSON(env, emailKey(em), u); await putJSON(env, "code:" + c.code, c);
      return json({ ok: true, entitlement: entitlement(u) });
    }
    if (p === "/api/order") { // create payment order: unique amount suffix identifies payer
      const { email, deviceType, plan } = body;
      const cfg = await getJSON(env, "config", DEFAULT_CONFIG);
      if (!cfg.prices[plan] || !DEVICE_TYPES.includes(deviceType)) return json({ error: "bad_request" }, 400);
      const id = crypto.randomUUID().slice(0, 8);
      const amount = +(cfg.prices[plan] + (parseInt(id.slice(0, 3), 16) % 900 + 100) / 1e6).toFixed(6);
      const order = { id, email: String(email).toLowerCase(), deviceType, plan, amount, wallet: cfg.wallet, network: cfg.network, status: "pending", createdAt: now() };
      await putJSON(env, "order:" + id, order);
      return json(order);
    }
    if (p === "/api/order/verify") { // verify USDT BEP20 transfer via BSC RPC receipt logs
      const o = await getJSON(env, "order:" + body.orderId, null);
      if (!o) return json({ error: "order_not_found" }, 404);
      if (o.status === "paid") return json({ ok: true, order: o });
      const r = await fetch(BSC_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [body.txHash] }) }).then(x => x.json()).catch(() => null);
      const logs = r?.result?.logs || [];
      const transferTopic = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
      const paid = logs.some(l => l.address.toLowerCase() === USDT_BSC.toLowerCase() && l.topics[0] === transferTopic &&
        ("0x" + l.topics[2].slice(26)).toLowerCase() === o.wallet.toLowerCase() &&
        Math.abs(Number(BigInt(l.data)) / 1e18 - o.amount) < 1e-9);
      if (!paid) return json({ error: "payment_not_found" }, 400);
      o.status = "paid"; o.txHash = body.txHash; o.paidAt = now();
      let u = await getJSON(env, emailKey(o.email), null);
      if (!u) u = { email: o.email, registeredAt: now(), devices: {}, grants: [] };
      const months = { "1mo": 1, "6mo": 6, "1y": 12 }[o.plan];
      u.grants.push({ source: "order:" + o.id, deviceTypes: [o.deviceType], lifetime: o.plan === "lifetime", expiresAt: o.plan === "lifetime" ? null : now() + months * 30 * 86400e3, grantedAt: now() });
      await putJSON(env, "order:" + o.id, o); await putJSON(env, emailKey(o.email), u);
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
          grantMonths: +body.grantMonths || 1, grantLifetime: !!body.grantLifetime,
          grantDeviceTypes: (body.grantDeviceTypes || []).filter(d => DEVICE_TYPES.includes(d)),
          allowedEmails: (body.allowedEmails||[]).map(e=>String(e).trim().toLowerCase()).filter(Boolean), usedBy: [], createdAt: now(), disabled: false,
        };
        if (!c.grantDeviceTypes.length) return json({ error: "no_device_types" }, 400);
        if (c.mode === "window" && (!c.startAt || !c.endAt || c.endAt <= c.startAt)) return json({ error: "bad_window" }, 400);
        await putJSON(env, "code:" + c.code, c);
        return json(c);
      }
      if (p.startsWith("/api/admin/codes/") && req.method === "DELETE") {
        await env.ADMIN_KV.delete("code:" + decodeURIComponent(p.split("/").pop()).toUpperCase());
        return json({ ok: true });
      }
    }
    if(p==="/"||p==="/index.html") return new Response("<!DOCTYPE html><html lang=\"fa\" dir=\"rtl\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>Cypress Notes Admin</title><style>body{font-family:sans-serif;max-width:900px;margin:20px auto;padding:0 16px;background:#f4f7f6;color:#173b3a}section{background:#fff;border-radius:12px;padding:16px;margin:16px 0}input,select,button{padding:8px;margin:4px;border-radius:8px;border:1px solid #bbb}button{background:#0f766e;color:#fff;border:0;cursor:pointer}table{width:100%;border-collapse:collapse}td,th{border-bottom:1px solid #eee;padding:6px;text-align:right}.on{color:#0f766e;font-weight:bold}</style></head><body>\n<h1>\u0645\u062f\u06cc\u0631\u06cc\u062a Cypress Notes</h1>\n<section id=\"login\"><input type=\"password\" id=\"pw\" placeholder=\"\u0631\u0645\u0632 \u0645\u062f\u06cc\u0631\u06cc\u062a\"><button onclick=\"doLogin()\">\u0648\u0631\u0648\u062f</button></section>\n<div id=\"app\" style=\"display:none\">\n<section><h2>\u0622\u0645\u0627\u0631</h2><div id=\"stats\"></div><button onclick=\"loadAll()\">\u062a\u0627\u0632\u0647\u200c\u0633\u0627\u0632\u06cc</button></section>\n<section><h2>\u06a9\u0627\u0631\u0628\u0631\u0627\u0646</h2><table><thead><tr><th>\u0627\u06cc\u0645\u06cc\u0644</th><th>\u062b\u0628\u062a\u200c\u0646\u0627\u0645</th><th>\u0648\u0636\u0639\u06cc\u062a</th><th>\u062f\u0633\u062a\u06af\u0627\u0647\u200c\u0647\u0627</th></tr></thead><tbody id=\"users\"></tbody></table></section>\n<section><h2>\u06a9\u062f \u062a\u062e\u0641\u06cc\u0641 \u062c\u062f\u06cc\u062f</h2>\n<input id=\"allowedEmails\" placeholder=\"\u0627\u06cc\u0645\u06cc\u0644\u200c\u0647\u0627\u06cc \u0645\u062c\u0627\u0632 (\u0628\u0627 \u06a9\u0627\u0645\u0627\u060c \u062e\u0627\u0644\u06cc=\u0647\u0645\u0647)\" size=\"40\"><br><input id=\"code\" placeholder=\"\u06a9\u062f (\u062e\u0627\u0644\u06cc = \u062a\u0635\u0627\u062f\u0641\u06cc)\">\n<select id=\"mode\" onchange=\"modeChange()\"><option value=\"duration\">\u0645\u062f\u062a\u200c\u062f\u0627\u0631</option><option value=\"window\">\u0628\u0627\u0632\u0647 \u062a\u0627\u0631\u06cc\u062e \u0648 \u0633\u0627\u0639\u062a</option></select>\n<span id=\"dur\"><input id=\"durVal\" type=\"number\" value=\"2\" style=\"width:70px\"><select id=\"durUnit\"><option value=\"1\">\u0633\u0627\u0639\u062a</option><option value=\"24\">\u0631\u0648\u0632</option><option value=\"168\">\u0647\u0641\u062a\u0647</option></select></span>\n<span id=\"win\" style=\"display:none\">\u0627\u0632 <input id=\"startAt\" type=\"datetime-local\"> \u062a\u0627 <input id=\"endAt\" type=\"datetime-local\"></span><br>\n\u062d\u062f\u0627\u06a9\u062b\u0631 \u0627\u0633\u062a\u0641\u0627\u062f\u0647 <input id=\"maxUses\" type=\"number\" value=\"0\" style=\"width:80px\"> (\u06f0 = \u0646\u0627\u0645\u062d\u062f\u0648\u062f)\n\u0645\u0627\u0647 \u0627\u0634\u062a\u0631\u0627\u06a9 <input id=\"months\" type=\"number\" value=\"1\" style=\"width:70px\">\n<label><input type=\"checkbox\" id=\"lifetime\"> \u0645\u0627\u062f\u0627\u0645\u200c\u0627\u0644\u0639\u0645\u0631</label><br>\n\u062f\u0633\u062a\u06af\u0627\u0647\u200c\u0647\u0627: <span id=\"devs\"></span><br><button onclick=\"createCode()\">\u0633\u0627\u062e\u062a \u06a9\u062f</button>\n<table><thead><tr><th>\u06a9\u062f</th><th>\u0627\u0639\u062a\u0628\u0627\u0631</th><th>\u0627\u0633\u062a\u0641\u0627\u062f\u0647</th><th>\u0645\u0627\u0647/\u062f\u0633\u062a\u06af\u0627\u0647</th><th></th></tr></thead><tbody id=\"codes\"></tbody></table></section>\n<section><h2>\u06a9\u06cc\u0641 \u067e\u0648\u0644 \u0648 \u0642\u06cc\u0645\u062a\u200c\u0647\u0627 (\u062f\u0644\u0627\u0631\u060c \u0647\u0631 \u062f\u0633\u062a\u06af\u0627\u0647 \u0627\u0636\u0627\u0641\u0647)</h2>\n\u0622\u062f\u0631\u0633 <input id=\"wallet\" size=\"46\"> \u0634\u0628\u06a9\u0647 <input id=\"network\" size=\"8\"><br>\n\u0645\u0627\u0647\u0627\u0646\u0647 <input id=\"p1\" type=\"number\" step=\"0.1\" style=\"width:70px\"> \u0634\u0634\u200c\u0645\u0627\u0647\u0647 <input id=\"p6\" type=\"number\" step=\"0.1\" style=\"width:70px\">\n\u0633\u0627\u0644\u0627\u0646\u0647 <input id=\"p12\" type=\"number\" step=\"0.1\" style=\"width:70px\"> \u0645\u0627\u062f\u0627\u0645\u200c\u0627\u0644\u0639\u0645\u0631 <input id=\"pl\" type=\"number\" step=\"0.1\" style=\"width:70px\">\n<button onclick=\"saveConfig()\">\u0630\u062e\u06cc\u0631\u0647</button></section></div>\n<script>\nconst DEV=[\"android\",\"ios\",\"windows\",\"macos\",\"linux\",\"web\",\"telegram\"];let tok=localStorage.tok||\"\";\ndevs.innerHTML=DEV.map(d=>`<label><input type=\"checkbox\" class=\"dev\" value=\"${d}\"> ${d}</label>`).join(\" \");\nconst H=()=>({authorization:\"Bearer \"+tok,\"content-type\":\"application/json\"});\nasync function api(p,m=\"GET\",b){const r=await fetch(p,{method:m,headers:H(),body:b?JSON.stringify(b):undefined});if(r.status===401){app.style.display=\"none\";login.style.display=\"block\"}return r.json()}\nasync function doLogin(){const r=await api(\"/api/admin/login\",\"POST\",{password:pw.value});if(r.token){tok=r.token;localStorage.tok=tok;show()}else alert(\"\u0631\u0645\u0632 \u0627\u0634\u062a\u0628\u0627\u0647\")}\nfunction show(){login.style.display=\"none\";app.style.display=\"block\";loadAll()}\nfunction modeChange(){dur.style.display=mode.value===\"duration\"?\"inline\":\"none\";win.style.display=mode.value===\"window\"?\"inline\":\"none\"}\nasync function loadAll(){const s=await api(\"/api/admin/stats\");stats.textContent=`\u06a9\u0644 \u06a9\u0627\u0631\u0628\u0631\u0627\u0646: ${s.totalUsers} | \u0622\u0646\u0644\u0627\u06cc\u0646: ${s.onlineUsers}`;\nconst us=await api(\"/api/admin/users\");users.innerHTML=us.map(u=>`<tr><td>${u.email}</td><td>${new Date(u.registeredAt).toLocaleString(\"fa-IR\")}</td><td class=\"${u.online?\"on\":\"\"}\">${u.online?\"\u0622\u0646\u0644\u0627\u06cc\u0646\":\"\u0622\u0641\u0644\u0627\u06cc\u0646\"}</td><td>${u.devices.join(\", \")}</td></tr>`).join(\"\");\nconst cs=await api(\"/api/admin/codes\");codes.innerHTML=cs.map(c=>`<tr><td>${c.code}</td><td>${c.mode===\"window\"?new Date(c.startAt).toLocaleString(\"fa-IR\")+\" \u062a\u0627 \"+new Date(c.endAt).toLocaleString(\"fa-IR\"):c.durationHours+\" \u0633\u0627\u0639\u062a\"}</td><td>${c.usedBy.length}/${c.maxUses||\"\u221e\"}</td><td>${c.grantLifetime?\"\u0645\u0627\u062f\u0627\u0645\u200c\u0627\u0644\u0639\u0645\u0631\":c.grantMonths+\" \u0645\u0627\u0647\"} / ${c.grantDeviceTypes.join(\",\")}</td><td><button onclick=\"delCode('${c.code}')\">\u062d\u0630\u0641</button></td></tr>`).join(\"\");\nconst cfg=await api(\"/api/admin/config\");wallet.value=cfg.wallet;network.value=cfg.network;p1.value=cfg.prices[\"1mo\"];p6.value=cfg.prices[\"6mo\"];p12.value=cfg.prices[\"1y\"];pl.value=cfg.prices.lifetime}\nasync function createCode(){const b={code:code.value||undefined,mode:mode.value,durationHours:+durVal.value*+durUnit.value,startAt:startAt.value?new Date(startAt.value).getTime():null,endAt:endAt.value?new Date(endAt.value).getTime():null,maxUses:+maxUses.value,grantMonths:+months.value,grantLifetime:lifetime.checked,allowedEmails:allowedEmails.value.split(\",\").map(x=>x.trim()).filter(Boolean),grantDeviceTypes:[...document.querySelectorAll(\".dev:checked\")].map(x=>x.value)};\nconst r=await api(\"/api/admin/codes\",\"POST\",b);if(r.error)alert(r.error);loadAll()}\nasync function delCode(c){await api(\"/api/admin/codes/\"+c,\"DELETE\");loadAll()}\nasync function saveConfig(){await api(\"/api/admin/config\",\"PUT\",{wallet:wallet.value,network:network.value,token:\"USDT\",prices:{\"1mo\":+p1.value,\"6mo\":+p6.value,\"1y\":+p12.value,lifetime:+pl.value}});alert(\"\u0630\u062e\u06cc\u0631\u0647 \u0634\u062f\")}\nif(tok)show();\n</script></body></html>\n",{headers:{"content-type":"text/html;charset=utf-8"}}); return json({error:"not_found"},404);
  }
};
