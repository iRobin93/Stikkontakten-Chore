// Nettside for admin og ledere: innstillinger, tilstede, oppgaver, møter, frivillige og godkjenninger.
// Kjører i samme Lambda som boten (Function URL, stier under /admin). Innlogging med Discord:
// bare de med admin- eller lederrollen i serveren (eller Discord-tillatelsen Administrator) slipper inn.
// Alle handlinger går gjennom de samme funksjonene som slash-kommandoene (se webApi i index.mjs).
// Sidene lages på serveren uten JavaScript, og all tekst escapes.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const SESSION_COOKIE = "__Host-stk";
const STATE_COOKIE = "__Host-stk_state";
const FLASH_COOKIE = "__Host-stk_flash";
const SESSION_HOURS = 4;
const DISCORD = "https://discord.com/api/v10";

/* ============================================================
 * Små hjelpere
 * ============================================================ */

const esc = (v) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const sign = (secret, data) => createHmac("sha256", secret).update(data).digest("base64url");
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
};

const TZ = "Europe/Oslo";
const fmtDateTime = (iso) =>
  iso
    ? new Date(iso).toLocaleString("nb-NO", {
        timeZone: TZ,
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "";
const osloDate = (iso) => (iso ? new Date(iso).toLocaleDateString("sv-SE", { timeZone: TZ }) : "");
const fmtClock = (iso) =>
  iso ? new Date(iso).toLocaleTimeString("nb-NO", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }) : "";
const fmtDay = (iso) =>
  iso
    ? new Date(iso).toLocaleDateString("nb-NO", { timeZone: TZ, weekday: "short", day: "2-digit", month: "2-digit" })
    : "";
const fmtMinutes = (min) => {
  const m = Math.max(0, Math.round(min));
  const h = Math.floor(m / 60);
  return h ? `${h} t ${m % 60} min` : `${m} min`;
};

function config() {
  return {
    secret: process.env.WEB_SESSION_SECRET ?? "",
    clientId: process.env.DISCORD_CLIENT_ID || process.env.DISCORD_APP_ID || "",
    clientSecret: process.env.DISCORD_CLIENT_SECRET ?? "",
  };
}

function cookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

const SECURITY_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src https://cdn.discordapp.com https://media.discordapp.net data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  // same-origin: ingen referrer til andre sider (f.eks. bildelenker), men nettleseren sender riktig
  // Origin på skjemaer. Med «no-referrer» sendes Origin: null, og alle skjemaer ble avvist.
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

const respond = (statusCode, body, { cookies = [], headers = {} } = {}) => ({
  statusCode,
  headers: { ...SECURITY_HEADERS, ...headers },
  cookies,
  body,
});
const redirect = (location, cookies = []) => ({
  statusCode: 303,
  headers: { Location: location, "Cache-Control": "no-store" },
  cookies,
  body: "",
});

// Bare egne sider som mål for omdirigering (ingen åpen redirect)
const safeBack = (p) => (/^\/admin(\/[\w\-/]*)?(\?[\w=&-]*)?$/.test(p ?? "") ? p : "/admin");

function parseRequest(event) {
  const headers = Object.fromEntries(
    Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const cookies = new Map();
  for (const c of event.cookies ?? (headers.cookie ? headers.cookie.split(/;\s*/) : [])) {
    const n = c.indexOf("=");
    if (n > 0) cookies.set(c.slice(0, n).trim(), c.slice(n + 1).trim());
  }
  const method = event.requestContext?.http?.method ?? "GET";
  let form = new URLSearchParams();
  if (method === "POST" && event.body) {
    const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
    form = new URLSearchParams(raw);
  }
  const host = headers["x-forwarded-host"] ?? headers.host ?? event.requestContext?.domainName ?? "";
  return {
    method,
    path: (event.rawPath ?? "/admin").replace(/\/+$/, "") || "/admin",
    query: new URLSearchParams(event.rawQueryString ?? ""),
    headers,
    cookies,
    form,
    baseUrl: process.env.WEB_BASE_URL?.replace(/\/+$/, "") || `https://${host}`,
  };
}

/* ============================================================
 * Innlogging (Discord OAuth2, bare «identify») og økt
 * ============================================================ */

function readSession(req, secret) {
  const raw = req.cookies.get(SESSION_COOKIE);
  if (!raw || !secret) return null;
  const [body, sig] = raw.split(".");
  if (!body || !sig || !safeEqual(sig, sign(secret, body))) return null;
  try {
    const s = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (!s.uid || !s.sid || Date.now() > s.exp) return null;
    return s;
  } catch {
    return null;
  }
}

function sessionCookie(secret, uid) {
  const body = b64url(
    JSON.stringify({ uid, sid: randomBytes(12).toString("hex"), exp: Date.now() + SESSION_HOURS * 3600000 }),
  );
  return cookie(SESSION_COOKIE, `${body}.${sign(secret, body)}`, SESSION_HOURS * 3600);
}

const csrfFor = (secret, session) => sign(secret, `csrf:${session.sid}`);

async function startLogin(req, cfg) {
  const state = randomBytes(16).toString("hex");
  const url = new URL("https://discord.com/oauth2/authorize");
  url.searchParams.set("client_id", cfg.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "identify");
  url.searchParams.set("redirect_uri", `${req.baseUrl}/admin/callback`);
  url.searchParams.set("state", state);
  url.searchParams.set("prompt", "none");
  return redirect(url.toString(), [cookie(STATE_COOKIE, state, 600)]);
}

async function finishLogin(req, cfg, api) {
  const state = req.query.get("state");
  const code = req.query.get("code");
  const clearState = cookie(STATE_COOKIE, "", 0);
  if (req.query.get("error"))
    return loginPage("Innloggingen ble avbrutt. Prøv igjen.", [clearState]);
  if (!code || !state || !safeEqual(state, req.cookies.get(STATE_COOKIE)))
    return loginPage("Innloggingen kunne ikke bekreftes (utløpt eller åpnet i en annen fane). Prøv igjen.", [clearState]);

  const tokenRes = await fetch(`${DISCORD}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      grant_type: "authorization_code",
      code,
      redirect_uri: `${req.baseUrl}/admin/callback`,
    }),
    signal: AbortSignal.timeout(8000),
  });
  if (!tokenRes.ok) {
    console.warn("OAuth token feilet", tokenRes.status, await tokenRes.text());
    return loginPage("Discord godtok ikke innloggingen. Sjekk at redirect-URL-en er lagt inn (se SETUP.md).", [clearState]);
  }
  const { access_token } = await tokenRes.json();
  const meRes = await fetch(`${DISCORD}/users/@me`, {
    headers: { Authorization: `Bearer ${access_token}` },
    signal: AbortSignal.timeout(8000),
  });
  if (!meRes.ok) return loginPage("Fikk ikke hentet brukeren din fra Discord. Prøv igjen.", [clearState]);
  const me = await meRes.json();
  // Tokenet brukes bare her og lagres ikke

  const access = await api.webStaffCheck(me.id);
  if (!access.ok) return noAccessPage(access.reason, [clearState]);
  console.log("Nettside: innlogging", me.id);
  return redirect("/admin", [clearState, sessionCookie(cfg.secret, me.id)]);
}

/* ============================================================
 * Ruting
 * ============================================================ */

export async function handleWeb(event, api) {
  try {
    return await route(event, api);
  } catch (err) {
    console.error("Nettside feilet", err);
    return respond(500, layout({ title: "Noe gikk galt" }, `<div class="card"><h1>Oi, noe gikk galt</h1><p>Prøv igjen om litt. Feilen er logget.</p><p><a href="/admin">Til forsiden</a></p></div>`));
  }
}

async function route(event, api) {
  const req = parseRequest(event);
  const cfg = config();
  if (!cfg.secret || cfg.secret.length < 32 || !cfg.clientId || !cfg.clientSecret) return setupPage(cfg);

  if (req.path === "/admin/login") return startLogin(req, cfg);
  if (req.path === "/admin/callback") return finishLogin(req, cfg, api);

  const session = readSession(req, cfg.secret);
  if (req.path === "/admin/logout" && req.method === "POST") {
    if (session && safeEqual(req.form.get("csrf"), csrfFor(cfg.secret, session)))
      return redirect("/admin", [cookie(SESSION_COOKIE, "", 0)]);
    return redirect("/admin");
  }
  if (!session) return loginPage();

  api.resetSettingsCache();
  const access = await api.webStaffCheck(session.uid);
  if (!access.ok) return noAccessPage(access.reason, [cookie(SESSION_COOKIE, "", 0)]);
  const ctx = {
    req,
    api,
    user: access.user,
    csrf: csrfFor(cfg.secret, session),
    flash: readFlash(req),
    settings: await api.loadSettings(),
  };

  if (req.method === "POST") {
    // Skjemaer fra andre nettsider avvises. «null» (personvernutvidelser o.l.) slippes forbi,
    // siden CSRF-nøkkelen under uansett må stemme.
    const origin = req.headers.origin;
    if (origin && origin !== "null" && origin !== req.baseUrl)
      return respond(403, layout({ title: "Avvist" }, `<div class="card"><h1>Skjemaet ble avvist</h1><p>Det kom fra en annen adresse (${esc(origin)}) enn nettsiden (${esc(req.baseUrl)}). Åpne nettsiden på nytt og prøv igjen. Bruker du eget domene, sett <code>WEB_BASE_URL</code>.</p><p><a href="/admin">Til forsiden</a></p></div>`));
    if (!safeEqual(req.form.get("csrf"), ctx.csrf))
      return redirect(safeBack(req.form.get("back")), [flashCookie("err", "Skjemaet var utløpt. Prøv igjen.")]);
    const action = req.path.replace(/^\/admin\/do\//, "");
    const handler = ACTIONS[action];
    if (!handler) return respond(404, "Ukjent handling");
    let result;
    try {
      result = await handler(ctx, req.form);
    } catch (err) {
      console.error("Handling feilet", action, err);
      result = { err: "Noe gikk galt. Prøv igjen, eller gjør det i Discord." };
    }
    console.log("Nettside:", session.uid, action);
    const back = safeBack(result?.back ?? req.form.get("back"));
    return redirect(back, [flashCookie(result?.err ? "err" : "ok", result?.err ?? result?.ok ?? "Lagret.")]);
  }

  const page = matchPage(req.path);
  if (!page) return respond(404, layout({ title: "Fant ikke siden", ctx }, `<div class="card"><h1>Fant ikke siden</h1><p><a href="/admin">Til forsiden</a></p></div>`));
  const html = await page.render(ctx, ...page.params);
  return respond(200, html, { cookies: ctx.flash ? [cookie(FLASH_COOKIE, "", 0)] : [] });
}

function matchPage(path) {
  const routes = [
    [/^\/admin$/, pageDashboard],
    [/^\/admin\/innstillinger$/, pageSettings],
    [/^\/admin\/tilstede$/, pagePresence],
    [/^\/admin\/oppgaver$/, pageTasks],
    [/^\/admin\/oppgaver\/([0-9a-f]{4,16})$/, pageTaskEdit],
    [/^\/admin\/moter$/, pageMeetings],
    [/^\/admin\/maler\/([0-9a-f]{4,16})$/, pageTemplateEdit],
    [/^\/admin\/motemaler\/([0-9a-f]{4,16})$/, pageMeetingTemplateEdit],
    [/^\/admin\/frivillige$/, pageVolunteers],
    [/^\/admin\/frivillige\/(\d{5,25})$/, pageVolunteer],
    [/^\/admin\/godkjenninger$/, pageApprovals],
  ];
  for (const [re, render] of routes) {
    const m = path.match(re);
    if (m) return { render, params: m.slice(1) };
  }
  return null;
}

/* ---------- Flash-melding etter en handling ---------- */

function flashCookie(kind, text) {
  return cookie(FLASH_COOKIE, b64url(JSON.stringify({ k: kind, t: String(text).slice(0, 700) })), 60);
}
function readFlash(req) {
  const raw = req.cookies.get(FLASH_COOKIE);
  if (!raw) return null;
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/* ============================================================
 * Visning
 * ============================================================ */

// Discord-tekst (fra botens svar) til trygg HTML: navn i stedet for <@id>, fet skrift osv.
function discordText(text, names, meta) {
  let s = esc(text);
  s = s.replace(/&lt;@!?(\d{5,25})&gt;/g, (_, id) => `<b>@${esc(names?.get(id) || id)}</b>`);
  s = s.replace(/&lt;@&amp;(\d{5,25})&gt;/g, (_, id) => `@${esc(meta?.roleById?.get(id)?.name ?? id)}`);
  s = s.replace(/&lt;#(\d{5,25})&gt;/g, (_, id) => `#${esc(meta?.channels?.find((c) => c.id === id)?.name ?? id)}`);
  s = s.replace(/&lt;t:(\d+)(?::\w)?&gt;/g, (_, t) => esc(fmtDateTime(new Date(Number(t) * 1000).toISOString())));
  s = s.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/(^|\s)_(.+?)_(?=\s|$|[.,!?])/g, "$1<i>$2</i>");
  return s.replace(/\n/g, "<br>");
}

const idsIn = (text) => [...String(text ?? "").matchAll(/<@!?(\d{5,25})>/g)].map((m) => m[1]);

const NAV = [
  ["/admin", "Oversikt"],
  ["/admin/godkjenninger", "Godkjenninger"],
  ["/admin/oppgaver", "Oppgaver"],
  ["/admin/moter", "Møter"],
  ["/admin/frivillige", "Frivillige"],
  ["/admin/tilstede", "Tilstede"],
  ["/admin/innstillinger", "Innstillinger"],
];

const CSS = `
:root{--bg:#f4f5f7;--card:#fff;--ink:#1d2129;--muted:#5f6673;--line:#e2e5ea;--accent:#4752c4;--accent-ink:#fff;--ok:#1f7a45;--ok-bg:#e7f6ed;--err:#a32727;--err-bg:#fdecec;--warn-bg:#fff6e0}
*{box-sizing:border-box}
body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--ink)}
header{background:#1d2129;color:#fff}
.top{max-width:1100px;margin:0 auto;padding:12px 16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap}
.brand{font-weight:700;margin-right:auto}
.brand span{opacity:.6;font-weight:400}
.who{font-size:13px;opacity:.85}
nav{background:#2a2f3a}
nav .in{max-width:1100px;margin:0 auto;padding:0 8px;display:flex;flex-wrap:wrap}
nav a{color:#d9dce3;text-decoration:none;padding:10px 12px;font-size:14px;border-bottom:3px solid transparent}
nav a:hover{color:#fff}
nav a.on{color:#fff;border-bottom-color:#8b93ff}
main{max-width:1100px;margin:0 auto;padding:20px 16px 60px}
h1{font-size:22px;margin:0 0 14px}
h2{font-size:17px;margin:0 0 10px}
h3{font-size:15px;margin:14px 0 6px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin-bottom:16px}
.grid{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(240px,1fr))}
.stat{font-size:28px;font-weight:700;line-height:1.1}
.muted{color:var(--muted)}
.small{font-size:13px}
a{color:var(--accent)}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:8px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;text-transform:uppercase;letter-spacing:.03em;color:var(--muted);font-weight:600}
.scroll{overflow-x:auto}
.flash{padding:10px 14px;border-radius:8px;margin-bottom:16px}
.flash.ok{background:var(--ok-bg);color:var(--ok)}
.flash.err{background:var(--err-bg);color:var(--err)}
.tag{display:inline-block;font-size:12px;padding:1px 8px;border-radius:99px;background:#eef0f4;color:#384050;margin:1px 2px 1px 0}
.tag.warn{background:var(--warn-bg);color:#7a5200}
.tag.ok{background:var(--ok-bg);color:var(--ok)}
form.inline{display:inline}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end}
.row>label{flex:1 1 160px}
label{display:block;font-size:13px;color:var(--muted);margin-bottom:10px}
label.check{display:flex;gap:6px;align-items:center;color:var(--ink)}
input[type=text],input[type=number],input[type=date],input[type=time],select,textarea{display:block;width:100%;margin-top:3px;padding:7px 9px;font:inherit;color:var(--ink);background:#fff;border:1px solid #c9ced6;border-radius:7px}
textarea{min-height:70px}
button{font:inherit;font-size:14px;padding:7px 14px;border-radius:7px;border:1px solid transparent;background:var(--accent);color:var(--accent-ink);cursor:pointer}
button.sec{background:#fff;color:var(--ink);border-color:#c9ced6}
button.danger{background:#b42323}
button:hover{filter:brightness(1.08)}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
details{margin-top:8px}
summary{cursor:pointer;color:var(--accent);font-size:14px}
fieldset{border:1px solid var(--line);border-radius:10px;padding:12px 16px 6px;margin:0 0 16px;background:#fff}
legend{font-weight:600;padding:0 6px}
.set{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:0 18px}
.hint{font-size:12px;color:var(--muted)}
.photo{max-width:260px;max-height:260px;border-radius:8px;border:1px solid var(--line);display:block;margin-top:6px}
.sticky{position:sticky;bottom:0;background:var(--bg);padding:10px 0}
.login{max-width:420px;margin:12vh auto;text-align:center}
.login .card{padding:28px}
.btn-discord{display:inline-block;background:#5865f2;color:#fff;text-decoration:none;padding:11px 20px;border-radius:8px;font-weight:600}
code{background:#eef0f4;padding:1px 5px;border-radius:4px;font-size:13px}
form:has(select[name=intervall] option[value=weekly]:checked) .md,
form:has(select[name=intervall] option[value=biweekly]:checked) .md,
form:has(select[name=intervall] option[value=monthly]:checked) .wd,
form:has(select[name=intervall] option[value=quarterly]:checked) .wd{display:none}
form:has(select[name=fristdager] option[value=""]:checked) .duetime{display:none}
.pair{display:flex;gap:8px}
.pair>*{flex:1}
`;

function layout({ title, ctx, active }, body) {
  const nav = ctx
    ? `<nav><div class="in">${NAV.map(
        ([href, label]) => `<a href="${href}"${href === active ? ' class="on"' : ""}>${label}</a>`,
      ).join("")}</div></nav>`
    : "";
  const who = ctx
    ? `<span class="who">Innlogget som <b>${esc(ctx.user.name)}</b></span>
       <form class="inline" method="post" action="/admin/logout"><input type="hidden" name="csrf" value="${esc(ctx.csrf)}"><button class="sec" style="padding:4px 10px">Logg ut</button></form>`
    : "";
  return `<!DOCTYPE html><html lang="nb"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} · Frivillig-admin</title><style>${CSS}</style></head>
<body><header><div class="top"><div class="brand">Stikkontakten <span>· Frivillig-admin</span></div>${who}</div></header>${nav}<main>${body}</main></body></html>`;
}

function flashHtml(ctx, names, meta) {
  if (!ctx.flash) return "";
  return `<div class="flash ${ctx.flash.k === "err" ? "err" : "ok"}">${discordText(ctx.flash.t, names, meta)}</div>`;
}

// Samler navn for alle ID-ene en side trenger (inkludert flash-meldingen)
async function namesFor(ctx, ids) {
  return ctx.api.webNames([...new Set([...ids, ...idsIn(ctx.flash?.t)])]);
}

const hidden = (ctx, back) =>
  `<input type="hidden" name="csrf" value="${esc(ctx.csrf)}"><input type="hidden" name="back" value="${esc(back)}">`;
const nameOf = (names, id) => esc(names.get(id) || id);
const sizeOptions = (sizes, current) =>
  Object.entries(sizes)
    .map(([v, l]) => `<option value="${v}"${v === current ? " selected" : ""}>${esc(l)}</option>`)
    .join("");

function channelSelect(name, current, meta, { types = [0, 5], allowEmpty = true, emptyLabel = "(ikke satt)" } = {}) {
  const chans = (meta?.channels ?? []).filter((c) => types.includes(c.type));
  const cats = new Map((meta?.channels ?? []).filter((c) => c.type === 4).map((c) => [c.id, c.name]));
  const opts = chans.map(
    (c) =>
      `<option value="${esc(c.id)}"${c.id === current ? " selected" : ""}>${c.type === 4 ? "" : "#"}${esc(c.name)}${c.parent_id && cats.get(c.parent_id) ? ` (${esc(cats.get(c.parent_id))})` : ""}</option>`,
  );
  if (current && !chans.some((c) => c.id === current))
    opts.unshift(`<option value="${esc(current)}" selected>(ukjent kanal ${esc(current)})</option>`);
  if (allowEmpty) opts.unshift(`<option value="">${esc(emptyLabel)}</option>`);
  return `<select name="${esc(name)}">${opts.join("")}</select>`;
}

function roleSelect(name, current, meta) {
  const roles = meta?.roles ?? [];
  const opts = roles.map(
    (r) => `<option value="${esc(r.id)}"${r.id === current ? " selected" : ""}>@${esc(r.name)}</option>`,
  );
  if (current && !roles.some((r) => r.id === current))
    opts.unshift(`<option value="${esc(current)}" selected>(ukjent rolle ${esc(current)})</option>`);
  opts.unshift(`<option value="">(ikke satt)</option>`);
  return `<select name="${esc(name)}">${opts.join("")}</select>`;
}

/* ============================================================
 * Sider uten innlogging
 * ============================================================ */

function loginPage(message = "", cookies = []) {
  return respond(
    200,
    layout(
      { title: "Logg inn" },
      `<div class="login"><div class="card"><h1>Frivillig-admin</h1>
       <p class="muted">For admin og voksne ledere på Stikkontakten. Du logger inn med Discord-kontoen din.</p>
       ${message ? `<div class="flash err">${esc(message)}</div>` : ""}
       <p><a class="btn-discord" href="/admin/login">Logg inn med Discord</a></p>
       <p class="small muted">Husk å logge ut hvis du bruker en delt PC.</p></div></div>`,
    ),
    { cookies },
  );
}

function noAccessPage(reason, cookies = []) {
  const text =
    reason === "noGuild"
      ? "Boten er ikke satt opp i en server ennå. Kjør <code>/oppsett</code> i Discord først."
      : reason === "notMember"
        ? "Du er ikke medlem av serveren."
        : "Nettsiden er bare for admin og voksne ledere. Har du nettopp fått rollen, vent et par minutter og prøv igjen.";
  return respond(
    403,
    layout({ title: "Ingen tilgang" }, `<div class="login"><div class="card"><h1>Ingen tilgang</h1><p>${text}</p><p><a href="/admin/login">Prøv igjen</a></p></div></div>`),
    { cookies },
  );
}

function setupPage(cfg) {
  const missing = [
    !cfg.clientId && "<code>DISCORD_CLIENT_ID</code> (Application ID fra Discord Developer Portal)",
    !cfg.clientSecret && "<code>DISCORD_CLIENT_SECRET</code> (OAuth2 → Client Secret)",
    (!cfg.secret || cfg.secret.length < 32) && "<code>WEB_SESSION_SECRET</code> (minst 32 tilfeldige tegn)",
  ].filter(Boolean);
  return respond(
    503,
    layout(
      { title: "Ikke satt opp" },
      `<div class="login"><div class="card" style="text-align:left"><h1>Nettsiden er ikke satt opp ennå</h1>
       <p>Disse miljøvariablene mangler på Lambdaen:</p><ul>${missing.map((m) => `<li>${m}</li>`).join("")}</ul>
       <p class="muted">Se «Fase 27» i SETUP.md.</p></div></div>`,
    ),
  );
}

/* ============================================================
 * Oversikt
 * ============================================================ */

async function pageDashboard(ctx) {
  const { api } = ctx;
  const [present, pending, tasks, meetings, meta] = await Promise.all([
    api.presentNow(),
    api.webPending(),
    api.webOpenTasks(),
    api.webMeetings(),
    api.guildMeta().catch(() => null),
  ]);
  const upcoming = meetings.filter((m) => m.startsAt >= new Date().toISOString()).slice(0, 4);
  const names = await namesFor(ctx, present.map((p) => p.userId));
  const waiting =
    pending.completions.length + pending.suggestions.length + pending.ideas.length + pending.guests.length;
  const body = `
  ${flashHtml(ctx, names, meta)}
  <h1>Oversikt</h1>
  <div class="grid">
    <div class="card"><div class="muted small">Venter på godkjenning</div><div class="stat">${waiting}</div>
      <div class="small">${pending.completions.length} ferdigmeldinger · ${pending.suggestions.length} forslag · ${pending.ideas.length} ideer · ${pending.guests.length} gjester</div>
      <div class="actions"><a href="/admin/godkjenninger">Gå til godkjenninger →</a></div></div>
    <div class="card"><div class="muted small">På huset nå</div><div class="stat">${present.length}</div>
      <div class="small">${present.map((p) => `${nameOf(names, p.userId)} (siden ${esc(fmtClock(p.checkedInAt))})`).join(", ") || "Ingen er sjekket inn."}</div>
      <div class="actions"><a href="/admin/tilstede">Se tilstede →</a></div></div>
    <div class="card"><div class="muted small">Åpne oppgaver</div><div class="stat">${tasks.length}</div>
      <div class="small">${tasks.filter((t) => !t.signed.length).length} uten påmeldte</div>
      <div class="actions"><a href="/admin/oppgaver">Gå til oppgaver →</a></div></div>
  </div>
  <div class="card"><h2>Neste møter</h2>
    ${
      upcoming.length
        ? `<table><tr><th>Når</th><th>Møte</th><th>Påmeldt</th></tr>${upcoming
            .map(
              (m) =>
                `<tr><td>${esc(fmtDateTime(m.startsAt))}</td><td>${esc(m.title)}${m.required ? ' <span class="tag warn">obligatorisk</span>' : ""}</td><td>${m.attendees.length}${m.slots ? ` / ${m.slots}` : ""}</td></tr>`,
            )
            .join("")}</table>`
        : `<p class="muted">Ingen møter er lagt ut.</p>`
    }
    <div class="actions"><a href="/admin/moter">Gå til møter →</a></div></div>`;
  return layout({ title: "Oversikt", ctx, active: "/admin" }, body);
}

/* ============================================================
 * 1. Innstillinger
 * ============================================================ */

const SETTING_GROUPS = [
  ["Oppgaver og poeng", ["expireAtDeadline", "pointsSmall", "pointsMedium", "pointsLarge", "maxActiveTasks", "taskTrustMode", "checkinDays", "skipPointsPct", "untakenAlertDays", "taskPingRole"]],
  ["Møter", ["meetingPoints", "meetingCheckinBeforeMin", "meetingCheckinAfterMin", "meetingReminderMin", "meetingReminderPing", "meetingPingRole", "meetingLeadDays"]],
  ["Nivå, streak og bonuser", ["levelVeteranPoints", "levelLegendPoints", "streakStep", "streakMax", "multiplierCap", "streakFreeSkips", "thanksPoints", "thanksMaxPerWeek", "ideaPoints", "guestPoints", "guestMaxPerWeek", "leaderboardEnabled"]],
  ["Pause ved uteblivelser", ["noShowLimit", "noShowPauseDays", "noShowWindowDays"]],
  ["Stille timer og innsjekk på huset", ["quietStart", "quietEnd", "presenceAutoOutHour"]],
  ["Bilder", ["photoMaxMb"]],
  ["Kanaler", ["adminChannelId", "taskChannelId", "archiveChannelId", "hubChannelId", "meetingChannelId", "presenceChannelId", "summaryChannelId", "fallbackChannelId", "photoChannelId", "shoutoutChannelId", "volunteerChannelId", "categoryId"]],
  ["Roller", ["adminRoleId", "leaderRoleId", "volunteerRoleId", "roleRecruitId", "roleVeteranId", "roleLegendId"]],
];

function settingInput(key, def, value, defaults, meta) {
  const name = `s_${key}`;
  if (def.type === "id") {
    if (def.kind === "plain") return `<input type="text" value="${esc(value ?? "")}" disabled>`;
    if (def.kind === "role") return roleSelect(name, value, meta);
    return channelSelect(name, value, meta, { types: key === "categoryId" ? [4] : [0, 5] });
  }
  if (def.type === "int" && def.min === 0 && def.max === 1)
    return `<select name="${name}"><option value="0"${value === 0 ? " selected" : ""}>Av</option><option value="1"${value === 1 ? " selected" : ""}>På</option></select>`;
  const shown = def.type === "float" ? String(value ?? "").replace(".", ",") : (value ?? "");
  const dflt = defaults[key];
  return `<input type="text" inputmode="${def.type === "float" ? "decimal" : "numeric"}" name="${name}" value="${esc(shown)}">
    <span class="hint">${esc(def.min)}–${esc(def.max)}${dflt != null ? ` · standard ${esc(String(dflt).replace(".", ","))}` : ""}</span>`;
}

async function pageSettings(ctx) {
  const { api, settings } = ctx;
  const meta = await api.guildMeta().catch(() => null);
  const names = await namesFor(ctx, []);
  const defs = api.SETTING_DEFS;
  const grouped = new Set(SETTING_GROUPS.flatMap(([, keys]) => keys));
  const groups = [...SETTING_GROUPS, ["Annet", Object.keys(defs).filter((k) => !grouped.has(k))]];
  const fieldsets = groups
    .map(([title, keys]) => {
      const items = keys
        .filter((k) => defs[k])
        .map(
          (k) =>
            `<label>${esc(defs[k].label)}${settingInput(k, defs[k], settings[k], api.DEFAULT_SETTINGS, meta)}</label>`,
        )
        .join("");
      return items ? `<fieldset><legend>${esc(title)}</legend><div class="set">${items}</div></fieldset>` : "";
    })
    .join("");
  const body = `${flashHtml(ctx, names, meta)}
  <h1>Innstillinger</h1>
  <p class="muted">Endringer gjelder med en gang, også i Discord. ${meta ? "" : "<b>Fikk ikke hentet kanaler og roller fra Discord, så de vises som ID-er.</b>"}</p>
  <form method="post" action="/admin/do/settings-save">${hidden(ctx, "/admin/innstillinger")}
    ${fieldsets}
    <div class="sticky"><button>Lagre endringer</button></div>
  </form>`;
  return layout({ title: "Innstillinger", ctx, active: "/admin/innstillinger" }, body);
}

async function actSettingsSave(ctx, form) {
  const { api, settings } = ctx;
  const changes = {};
  const errors = [];
  for (const [key, def] of Object.entries(api.SETTING_DEFS)) {
    if (!form.has(`s_${key}`) || (def.type === "id" && def.kind === "plain")) continue;
    const raw = form.get(`s_${key}`).trim();
    const current = settings[key] ?? null;
    if (def.type === "id") {
      const next = raw || null;
      if (next !== current) changes[key] = next;
      continue;
    }
    if (raw === String(current ?? "").replace(".", def.type === "float" ? "," : ".") || raw === String(current ?? "")) continue;
    const parsed = api.parseSettingValue(key, raw);
    if (parsed.error) errors.push(parsed.error);
    else if (parsed.value !== current) changes[key] = parsed.value;
  }
  if (errors.length) return { err: `Ingenting ble lagret:\n${errors.join("\n")}` };
  if (!Object.keys(changes).length) return { ok: "Ingen endringer å lagre." };
  await api.applySettings(changes);
  const labels = Object.keys(changes).map((k) => api.SETTING_DEFS[k].label);
  return { ok: `✅ Lagret: ${labels.join(", ")}` };
}

/* ============================================================
 * 2. Tilstede på huset
 * ============================================================ */

async function pagePresence(ctx) {
  const { api, req } = ctx;
  const days = [7, 30, 90].includes(Number(req.query.get("dager"))) ? Number(req.query.get("dager")) : 30;
  const [present, visits] = await Promise.all([api.presentNow(), api.webVisits(days)]);
  const names = await namesFor(ctx, [...present.map((p) => p.userId), ...visits.flatMap((v) => [v.userId, v.editedBy])]);
  const totals = new Map();
  for (const v of visits) {
    const t = totals.get(v.userId) ?? { min: 0, n: 0 };
    t.min += v.minutes ?? 0;
    t.n++;
    totals.set(v.userId, t);
  }
  const hour = String(ctx.settings.presenceAutoOutHour ?? 23).padStart(2, "0");
  const body = `${flashHtml(ctx, names)}
  <h1>Tilstede på huset</h1>
  <div class="card"><h2>Inne nå (${present.length})</h2>
    ${
      present.length
        ? `<table><tr><th>Hvem</th><th>Sjekket inn</th><th>Hvor lenge</th><th></th></tr>${present
            .map(
              (p) => `<tr><td>${nameOf(names, p.userId)}</td><td>${esc(fmtDateTime(p.checkedInAt))}</td>
              <td>${esc(fmtMinutes((Date.now() - Date.parse(p.checkedInAt)) / 60000))}</td>
              <td><form class="inline" method="post" action="/admin/do/presence-out">${hidden(ctx, "/admin/tilstede")}<input type="hidden" name="uid" value="${esc(p.userId)}"><button class="sec">Sjekk ut</button></form>
                <details style="display:inline-block;margin-left:8px"><summary>Fjern</summary>
                  <form method="post" action="/admin/do/presence-remove">${hidden(ctx, "/admin/tilstede")}<input type="hidden" name="uid" value="${esc(p.userId)}">
                    <p class="small">Fjerner innsjekken uten å lagre et besøk (f.eks. sjekket inn ved en feil).</p>
                    <button class="danger">Fjern innsjekken</button></form></details></td></tr>`,
            )
            .join("")}</table>`
        : `<p class="muted">Ingen er sjekket inn.</p>`
    }
    <p class="small muted">Alle som fortsatt er inne, sjekkes ut automatisk kl. ${esc(hour)}.</p></div>
  <div class="card"><h2>Timer per person</h2>
    <p class="small">Vis siste: ${[7, 30, 90].map((d) => (d === days ? `<b>${d} dager</b>` : `<a href="/admin/tilstede?dager=${d}">${d} dager</a>`)).join(" · ")}</p>
    ${
      totals.size
        ? `<table><tr><th>Hvem</th><th>Besøk</th><th>Tid totalt</th></tr>${[...totals.entries()]
            .sort((a, b) => b[1].min - a[1].min)
            .map(([u, t]) => `<tr><td>${nameOf(names, u)}</td><td>${t.n}</td><td>${esc(fmtMinutes(t.min))}</td></tr>`)
            .join("")}</table>`
        : `<p class="muted">Ingen besøk i perioden.</p>`
    }</div>
  <div class="card"><h2>Alle besøk</h2>
    ${
      visits.length
        ? `<div class="scroll"><table><tr><th>Dag</th><th>Hvem</th><th>Inn</th><th>Ut</th><th>Tid</th><th></th></tr>${visits
            .slice(0, 300)
            .map((v) => {
              const back = `/admin/tilstede${days !== 30 ? `?dager=${days}` : ""}`;
              const ids = `<input type="hidden" name="uid" value="${esc(v.userId)}"><input type="hidden" name="at" value="${esc(v.checkedInAt)}">`;
              return `<tr><td>${esc(fmtDay(v.checkedInAt))}</td><td>${nameOf(names, v.userId)}</td><td>${esc(fmtClock(v.checkedInAt))}</td>
              <td>${esc(fmtClock(v.checkedOutAt))}${v.auto ? ' <span class="tag warn">automatisk</span>' : ""}${v.editedBy ? ` <span class="tag" title="Rettet ${esc(fmtDateTime(v.editedAt))}">rettet av ${nameOf(names, v.editedBy)}</span>` : ""}</td>
              <td>${esc(fmtMinutes(v.minutes ?? 0))}</td>
              <td><details><summary>Rediger</summary>
                <form method="post" action="/admin/do/visit-edit">${hidden(ctx, back)}${ids}
                  <div class="row"><label>Dato<input type="date" name="dato" required value="${esc(osloDate(v.checkedInAt))}"></label>
                    <label>Inn<input type="time" name="inn" required value="${esc(fmtClock(v.checkedInAt))}"></label>
                    <label>Ut<input type="time" name="ut" required value="${esc(fmtClock(v.checkedOutAt))}"></label></div>
                  <p class="hint">Er ut-tiden før inn-tiden, regnes den som etter midnatt.</p>
                  <button>Lagre</button></form>
                <form method="post" action="/admin/do/visit-delete" style="margin-top:10px">${hidden(ctx, back)}${ids}
                  <label class="check small"><input type="checkbox" name="confirm" value="1" required> Ja, slett besøket</label>
                  <button class="danger">Slett</button></form></details></td></tr>`;
            })
            .join("")}</table></div>`
        : `<p class="muted">Ingen besøk i perioden.</p>`
    }</div>`;
  return layout({ title: "Tilstede", ctx, active: "/admin/tilstede" }, body);
}

const validIso = (v) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(v ?? "");

async function actVisitEdit(ctx, form) {
  const uid = form.get("uid");
  const at = form.get("at");
  if (!/^\d{5,25}$/.test(uid ?? "") || !validIso(at)) return { err: "Ugyldig besøk." };
  return ctx.api.webEditVisit(ctx.user, uid, at, {
    date: form.get("dato"),
    inTime: form.get("inn"),
    outTime: form.get("ut"),
  });
}

async function actVisitDelete(ctx, form) {
  const uid = form.get("uid");
  const at = form.get("at");
  if (!/^\d{5,25}$/.test(uid ?? "") || !validIso(at)) return { err: "Ugyldig besøk." };
  if (form.get("confirm") !== "1") return { err: "Kryss av for å bekrefte." };
  return ctx.api.webDeleteVisit(ctx.user, uid, at);
}

async function actPresenceRemove(ctx, form) {
  const uid = form.get("uid");
  if (!/^\d{5,25}$/.test(uid ?? "")) return { err: "Ugyldig bruker." };
  return ctx.api.webRemovePresence(ctx.user, uid);
}

async function actPresenceOut(ctx, form) {
  const uid = form.get("uid");
  if (!/^\d{5,25}$/.test(uid ?? "")) return { err: "Ugyldig bruker." };
  const done = await ctx.api.webCheckOut(uid);
  return done ? { ok: `👋 <@${uid}> er sjekket ut.` } : { err: "Personen var ikke sjekket inn." };
}

/* ============================================================
 * 3. Oppgaver og maler
 * ============================================================ */

const yes = (form, key) => form.get(key) === "1";
const intOrNull = (v) => (v != null && /^-?\d+$/.test(v.trim()) ? Number(v.trim()) : null);

function taskFlags(t) {
  return [
    t.photoRequired && '<span class="tag">📸 krever bilde</span>',
    t.noteRequired && '<span class="tag">💬 krever kommentar</span>',
    t.canSkip && '<span class="tag">kan være unødvendig</span>',
    t.claimedBy && '<span class="tag warn">venter på godkjenning</span>',
  ]
    .filter(Boolean)
    .join(" ");
}

function taskFormFields(api, t = {}) {
  return `<div class="row">
    <label>Tittel<input type="text" name="tittel" maxlength="80" required value="${esc(t.title ?? "")}"></label>
    <label>Størrelse<select name="størrelse">${sizeOptions(api.SIZES, t.size ?? "small")}</select></label>
    <label>Poeng <span class="hint">(tom = standard for størrelsen)</span><input type="number" name="poeng" min="0" max="10000" value="${esc(t.points ?? "")}"></label>
    <label>Frist <span class="hint">(tom = ingen. Uten klokkeslett gjelder den ut dagen)</span><span class="pair"><input type="date" name="frist" value="${esc(t.deadline ?? "")}"><input type="time" name="fristkl" value="${esc(t.deadlineTime ?? "")}" aria-label="Klokkeslett for frist"></span></label>
  </div>
  <label>Beskrivelse<textarea name="beskrivelse" maxlength="300">${esc(t.description ?? "")}</textarea></label>
  <div class="row">
    <label class="check"><input type="checkbox" name="bilde_påkrevd" value="1"${t.photoRequired ? " checked" : ""}> Krever bilde</label>
    <label class="check"><input type="checkbox" name="kommentar_påkrevd" value="1"${t.noteRequired ? " checked" : ""}> Krever kommentar</label>
    <label class="check"><input type="checkbox" name="kan_være_unødvendig" value="1"${t.canSkip ? " checked" : ""}> Kan være unødvendig</label>
  </div>`;
}

const WEEKDAY_NAMES = ["mandag", "tirsdag", "onsdag", "torsdag", "fredag", "lørdag", "søndag"];

// Ukedag (for ukentlig/annenhver uke) og dag i måneden (for månedlig/kvartalsvis).
// Begge sendes, og serveren bruker den som passer. CSS skjuler den som ikke gjelder.
function dayPickers(interval, anchorDay) {
  const weekly = interval === "weekly" || interval === "biweekly";
  const wd = weekly ? anchorDay : null;
  const md = !weekly ? anchorDay : null;
  return `<label class="wd">Ukedag<select name="ukedag">${WEEKDAY_NAMES.map((n, k) => opt(k + 1, n[0].toUpperCase() + n.slice(1), wd ?? 1)).join("")}</select></label>
    <label class="md">Dag i måneden<select name="maanedsdag">${Array.from({ length: 28 }, (_, k) => opt(k + 1, `den ${k + 1}.`, md ?? 1)).join("")}</select>
      <span class="hint">Maks 28, så det finnes i alle måneder</span></label>`;
}
const pickedDay = (form) =>
  ["weekly", "biweekly"].includes(form.get("intervall")) ? intOrNull(form.get("ukedag")) : intOrNull(form.get("maanedsdag"));

// Frist på gjentakende oppgaver: ingen, samme dag, 1–14 dager etter, pluss valgfritt klokkeslett
function dueFields(t = {}) {
  const cur = t.dueDays == null ? "" : String(t.dueDays);
  const choices = [["", "Ingen frist"], ["0", "Samme dag"], ...Array.from({ length: 14 }, (_, k) => [String(k + 1), `${k + 1} dag${k ? "er" : ""} etter`])];
  if (cur && !choices.some(([v]) => v === cur)) choices.push([cur, `${cur} dager etter`]);
  return `<label>Frist<select name="fristdager">${choices.map(([v, l]) => opt(v, l, cur)).join("")}</select>
      <span class="hint">Regnet fra dagen oppgaven legges ut</span></label>
    <label class="duetime">Klokkeslett for frist <span class="hint">(tom = ut dagen)</span><input type="time" name="fristkl" value="${esc(t.dueTime ?? "")}"></label>`;
}

const opt = (v, label, cur) => `<option value="${esc(v)}"${String(v) === String(cur) ? " selected" : ""}>${esc(label)}</option>`;

// Felt for gjentakende oppgaver (brukes av «Ny mal» og redigering)
function templateFields(api, t = {}) {
  return `${taskFormFields(api, t).replace(/<label>Frist[\s\S]*?<\/span><\/label>/, "")}
  <div class="row">
    <label>Hvor ofte<select name="intervall">${opt("weekly", "Hver uke", t.interval)}${opt("monthly", "Hver måned", t.interval)}${opt("quarterly", "Hvert kvartal (første måned)", t.interval)}</select></label>
    ${dayPickers(t.interval ?? "weekly", t.anchorDay)}
  </div>
  <div class="row">${dueFields(t)}</div>`;
}

// Felt for møtemaler (brukes av «Ny møtemal» og redigering)
function meetingTemplateFields(ctx, meta, t = {}) {
  const fixed = ctx.settings.meetingChannelId;
  const channelField = fixed
    ? `<p class="small muted">Møtene legges ut i #${esc(meta?.channels?.find((c) => c.id === fixed)?.name ?? fixed)} (møtekanalen).</p>`
    : `<label>Kanal${channelSelect("kanal", t.channelId ?? ctx.settings.hubChannelId, meta, { allowEmpty: false })}</label>`;
  return `<div class="row"><label>Tittel<input type="text" name="tittel" maxlength="80" required value="${esc(t.title ?? "")}"></label>
      <label>Klokkeslett<input type="time" name="klokkeslett" required value="${esc(t.time ?? "")}"></label>
      <label>Hvor ofte<select name="intervall">${opt("weekly", "Hver uke", t.interval)}${opt("biweekly", "Annenhver uke", t.interval)}${opt("monthly", "Hver måned", t.interval)}</select></label>
      ${dayPickers(t.interval ?? "weekly", t.anchorDay)}</div>
    <div class="row"><label>Plasser <span class="hint">(tom = ubegrenset)</span><input type="number" name="plasser" min="1" max="200" value="${esc(t.slots ?? "")}"></label>
      <label>Legg ut dager før<input type="number" name="dagerfor" min="0" max="14" value="${esc(t.leadDays ?? ctx.settings.meetingLeadDays ?? 0)}"></label></div>
    ${channelField}
    <label class="check"><input type="checkbox" name="påkrevd" value="1"${t.required ? " checked" : ""}> Obligatorisk</label>`;
}

async function pageTasks(ctx) {
  const { api } = ctx;
  const [tasks, templates, meta, expired] = await Promise.all([
    api.webOpenTasks(),
    api.listTemplates(),
    api.guildMeta().catch(() => null),
    api.webExpiredTasks ? api.webExpiredTasks() : [],
  ]);
  const dueKey = (t) => (t.deadline ? `${t.deadline} ${t.deadlineTime ?? "23:59"}` : "9");
  tasks.sort((a, b) => dueKey(a).localeCompare(dueKey(b)) || (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  const names = await namesFor(ctx, [...tasks.flatMap((t) => [...t.signed, t.claimedBy]), ...expired.flatMap((t) => [...(t.expiredSignups ?? []), t.deletedBy])]);
  const expiredRows = expired
    .map(
      (t) => `<tr><td><b>${esc(t.title)}</b>${t.templateId ? ' <span class="tag">gjentakende</span>' : ""}</td>
      <td>${t.status === "deleted" ? `<span class="tag warn">slettet${/^\d+$/.test(t.deletedBy ?? "") ? ` av ${nameOf(names, t.deletedBy)}` : ""}</span>` : '<span class="tag">frist ute</span>'}<div class="small muted">${esc(fmtDateTime(t.closedAt))}</div></td>
      <td>${t.deadline ? esc(api.fmtDeadline(t)) : "–"}</td>
      <td class="small">${(t.expiredSignups ?? []).length ? t.expiredSignups.map((u) => nameOf(names, u)).join(", ") : '<span class="muted">ingen</span>'}</td>
      <td><details><summary>Legg ut igjen</summary>
        <form method="post" action="/admin/do/task-reopen">${hidden(ctx, "/admin/oppgaver")}<input type="hidden" name="id" value="${esc(t.id)}">
          <label>Ny frist <span class="hint">(tom = ingen frist)</span><span class="pair"><input type="date" name="frist"><input type="time" name="fristkl" aria-label="Klokkeslett"></span></label>
          <button>🔁 Legg ut igjen</button></form></details></td></tr>`,
    )
    .join("");
  const rows = tasks
    .map(
      (t) => `<tr><td><b>${esc(t.title)}</b>${t.description ? `<div class="small muted">${esc(t.description)}</div>` : ""}<div>${taskFlags(t)}</div></td>
      <td>${esc(api.SIZES[t.size] ?? t.size)}</td><td>${esc(t.points)}</td><td>${t.deadline ? esc(api.fmtDeadline(t)) : "–"}</td>
      <td class="small">${t.signed.length ? t.signed.map((u) => nameOf(names, u)).join(", ") : '<span class="muted">ingen</span>'}</td>
      <td><a href="/admin/oppgaver/${esc(t.id)}">Rediger</a></td></tr>`,
    )
    .join("");
  const tplRows = templates
    .map(
      (t) => `<tr><td><b>${esc(t.title)}</b>${t.description ? `<div class="small muted">${esc(t.description)}</div>` : ""}<div>${taskFlags(t)}</div></td><td>${esc(api.INTERVALS[t.interval] ?? t.interval)}, ${esc(api.describeSchedule(t))}</td>
      <td>${esc(api.SIZES[t.size] ?? t.size)} · ${esc(t.points)} p${t.dueDays != null ? ` · frist ${t.dueDays === 0 ? "samme dag" : `${esc(t.dueDays)} d etter`}${t.dueTime ? ` kl. ${esc(t.dueTime)}` : ""}` : ""}</td>
      <td><a href="/admin/maler/${esc(t.id)}">Rediger</a> <form class="inline" method="post" action="/admin/do/tpl-delete">${hidden(ctx, "/admin/oppgaver")}<input type="hidden" name="id" value="${esc(t.id)}">
        <label class="check small"><input type="checkbox" name="confirm" value="1" required> sikker</label><button class="danger">Slett</button></form></td></tr>`,
    )
    .join("");
  const body = `${flashHtml(ctx, names, meta)}
  <h1>Oppgaver</h1>
  <div class="card"><h2>Åpne oppgaver (${tasks.length})</h2>
    ${tasks.length ? `<div class="scroll"><table><tr><th>Oppgave</th><th>Størrelse</th><th>Poeng</th><th>Frist</th><th>Påmeldt</th><th></th></tr>${rows}</table></div>` : '<p class="muted">Ingen åpne oppgaver.</p>'}</div>
  ${
    expired.length
      ? `<div class="card"><h2>🗄️ Arkiv: lukket og slettet (siste 60 dager)</h2>
    <div class="scroll"><table><tr><th>Oppgave</th><th>Hva skjedde</th><th>Frist</th><th>Var påmeldt</th><th></th></tr>${expiredRows}</table></div>
    <p class="small muted">Oppgaver lukkes når fristen går ut, eller når de slettes. Kopiene ligger i ${ctx.settings.archiveChannelId ? "arkivkanalen" : "admin-kanalen"} i Discord, der de også kan legges ut igjen.</p></div>`
      : ""
  }
  <div class="card"><h2>Ny oppgave</h2>
    <form method="post" action="/admin/do/task-new">${hidden(ctx, "/admin/oppgaver")}${taskFormFields(api)}
    <button>Lag oppgave</button>${api.taskChannelOf(ctx.settings) ? "" : ' <span class="hint">Tips: sett «Oppgavekanal» i innstillingene, så legges nye oppgaver ut der.</span>'}</form></div>
  <div class="card"><h2>Gjentakende oppgaver (maler)</h2>
    ${templates.length ? `<div class="scroll"><table><tr><th>Mal</th><th>Når</th><th>Detaljer</th><th></th></tr>${tplRows}</table></div>` : '<p class="muted">Ingen maler.</p>'}
    <details><summary>Ny mal</summary>
    <form method="post" action="/admin/do/tpl-new">${hidden(ctx, "/admin/oppgaver")}
      ${templateFields(api)}
      <button>Lag mal</button></form></details></div>`;
  return layout({ title: "Oppgaver", ctx, active: "/admin/oppgaver" }, body);
}

async function pageTaskEdit(ctx, id) {
  const { api } = ctx;
  const task = (await api.webOpenTasks()).find((t) => t.id === id);
  if (!task)
    return layout({ title: "Oppgave", ctx, active: "/admin/oppgaver" }, `<div class="card"><h1>Fant ikke oppgaven</h1><p>Den er kanskje fullført eller slettet. <a href="/admin/oppgaver">Tilbake</a></p></div>`);
  const names = await namesFor(ctx, [...task.signed, task.claimedBy]);
  const back = `/admin/oppgaver/${id}`;
  const body = `${flashHtml(ctx, names)}
  <p><a href="/admin/oppgaver">← Alle oppgaver</a></p>
  <h1>${esc(task.title)}</h1>
  <div class="card"><p class="small">Påmeldt: ${task.signed.length ? task.signed.map((u) => nameOf(names, u)).join(", ") : "ingen"}${task.claimedBy ? ` · ferdigmeldt av ${nameOf(names, task.claimedBy)}, venter på godkjenning` : ""}</p>
    <form method="post" action="/admin/do/task-edit">${hidden(ctx, back)}<input type="hidden" name="id" value="${esc(id)}">
      ${taskFormFields(api, task)}<button>Lagre endringer</button>
      <span class="hint">Påmeldte får beskjed på DM hvis tittel, beskrivelse, frist eller bildekrav endres.</span></form></div>
  <div class="card"><h2>Slett oppgaven</h2>
    <form method="post" action="/admin/do/task-delete">${hidden(ctx, "/admin/oppgaver")}<input type="hidden" name="id" value="${esc(id)}">
      <label class="check"><input type="checkbox" name="confirm" value="1" required> Ja, slett oppgaven. Påmeldte får beskjed, og den flyttes til arkivet (kan legges ut igjen).</label>
      <button class="danger">Slett</button></form></div>`;
  return layout({ title: task.title, ctx, active: "/admin/oppgaver" }, body);
}

function taskOptions(form, { forEdit = false } = {}) {
  const opts = [];
  const add = (name, value) => opts.push({ name, value });
  const tittel = form.get("tittel")?.trim();
  if (!tittel) return { err: "Tittel må fylles ut." };
  if (tittel.length > 80) return { err: "Tittelen kan være maks 80 tegn." };
  const beskrivelse = (form.get("beskrivelse") ?? "").trim();
  if (beskrivelse.length > 300) return { err: "Beskrivelsen kan være maks 300 tegn." };
  const size = form.get("størrelse");
  if (!["small", "medium", "large"].includes(size)) return { err: "Velg størrelse." };
  add("tittel", tittel);
  add("størrelse", size);
  if (beskrivelse || forEdit) add("beskrivelse", beskrivelse);
  const poeng = (form.get("poeng") ?? "").trim();
  if (poeng) {
    const n = intOrNull(poeng);
    if (n == null || n < 0 || n > 10000) return { err: "Poeng må være et helt tall mellom 0 og 10000." };
    add("poeng", n);
  }
  const frist = (form.get("frist") ?? "").trim();
  const fristkl = (form.get("fristkl") ?? "").trim();
  if (!frist && fristkl) return { err: "Velg en dato for fristen (eller fjern klokkeslettet)." };
  if (frist) add("frist", fristkl ? `${frist} ${fristkl}` : frist);
  else if (forEdit) add("frist", "ingen");
  add("kan_være_unødvendig", yes(form, "kan_være_unødvendig"));
  add("bilde_påkrevd", yes(form, "bilde_påkrevd"));
  add("kommentar_påkrevd", yes(form, "kommentar_påkrevd"));
  return { opts };
}

const cmd = (ctx, name, options, extra = {}) => ctx.api.webAct(ctx.user, "command", { name, options, ...extra });
const fromResult = (r) => ({ ok: r.text || "Ferdig." });

async function actTaskNew(ctx, form) {
  const t = taskOptions(form);
  if (t.err) return t;
  const r = await cmd(ctx, "oppgave-ny", t.opts);
  // Uten kanal for frivillige legges oppgaven ikke ut i Discord (den finnes i /oppgaver)
  if (!ctx.api.taskChannelOf(ctx.settings))
    return { ok: "✅ Oppgaven er laget og ligger i `/oppgaver`. Den er ikke lagt ut i en kanal, fordi «Oppgavekanal» ikke er satt i innstillingene." };
  return fromResult(r);
}

async function actTaskEdit(ctx, form) {
  const id = form.get("id");
  const t = taskOptions(form, { forEdit: true });
  if (t.err) return t;
  // Sammenlign med oppgaven, så tomme felt som ikke er endret, ikke teller som endring
  const task = (await ctx.api.webOpenTasks()).find((x) => x.id === id);
  if (!task) return { err: "Oppgaven er ikke åpen lenger." };
  const opts = t.opts.filter((o) => {
    if (o.name === "beskrivelse") return o.value !== (task.description ?? "");
    if (o.name === "frist")
      return o.value === "ingen"
        ? Boolean(task.deadline)
        : o.value !== (task.deadlineTime ? `${task.deadline} ${task.deadlineTime}` : task.deadline);
    if (o.name === "kan_være_unødvendig") return o.value !== (task.canSkip === true);
    if (o.name === "bilde_påkrevd") return o.value !== (task.photoRequired === true);
    if (o.name === "kommentar_påkrevd") return o.value !== (task.noteRequired === true);
    return true;
  });
  return fromResult(await cmd(ctx, "oppgave-rediger", [{ name: "oppgave", value: id }, ...opts]));
}

async function actTaskReopen(ctx, form) {
  const id = form.get("id");
  if (!/^[0-9a-f]{4,16}$/.test(id ?? "")) return { err: "Ugyldig oppgave." };
  const frist = (form.get("frist") ?? "").trim();
  const kl = (form.get("fristkl") ?? "").trim();
  if (!frist && kl) return { err: "Velg en dato for fristen (eller fjern klokkeslettet)." };
  const r = await ctx.api.webReopenTask(ctx.user, id, frist ? `${frist}${kl ? ` ${kl}` : ""}` : "");
  return r.err ? r : { ok: r.ok };
}

async function actTaskDelete(ctx, form) {
  if (!yes(form, "confirm")) return { err: "Kryss av for å bekrefte." };
  return { ...fromResult(await cmd(ctx, "oppgave-slett", [{ name: "oppgave", value: form.get("id") }])), back: "/admin/oppgaver" };
}

// Felles for ny og redigert gjentakende oppgave
const templateForm = (form) => ({
  title: form.get("tittel"),
  description: form.get("beskrivelse"),
  size: form.get("størrelse"),
  points: (form.get("poeng") ?? "").trim(),
  interval: form.get("intervall"),
  anchorDay: pickedDay(form),
  dueDays: (form.get("fristdager") ?? "").trim(),
  dueTime: (form.get("fristkl") ?? "").trim(),
  canSkip: yes(form, "kan_være_unødvendig"),
  photoRequired: yes(form, "bilde_påkrevd"),
  noteRequired: yes(form, "kommentar_påkrevd"),
});

async function actTplNew(ctx, form) {
  const r = await ctx.api.webCreateTemplate(ctx.user, templateForm(form));
  return r.err ? r : { ok: r.ok };
}

async function actTplDelete(ctx, form) {
  if (!yes(form, "confirm")) return { err: "Kryss av for å bekrefte." };
  return fromResult(await cmd(ctx, "mal-slett", [{ name: "mal", value: form.get("id") }]));
}

/* ============================================================
 * 4. Møter og møtemaler
 * ============================================================ */

async function pageMeetings(ctx) {
  const { api, settings } = ctx;
  const [meetings, templates, meta] = await Promise.all([api.webMeetings(), api.listMeetingTemplates(), api.guildMeta().catch(() => null)]);
  const names = await namesFor(ctx, meetings.flatMap((m) => [...m.attendees.map((a) => a.userId), ...m.absences.map((a) => a.userId)]));
  const fixed = settings.meetingChannelId;
  const meetingRows = meetings
    .map((m) => {
      const att = [...m.attendees].sort((a, b) => (a.joinedAt ?? "").localeCompare(b.joinedAt ?? ""));
      return `<tr><td>${esc(fmtDateTime(m.startsAt))}</td>
      <td><b>${esc(m.title)}</b>${m.required ? ' <span class="tag warn">obligatorisk</span>' : ""}${m.channelId ? `<div class="small muted">#${esc(meta?.channels?.find((c) => c.id === m.channelId)?.name ?? m.channelId)}</div>` : ""}</td>
      <td class="small">${att.length ? att.map((a) => `${a.attended ? "✅" : "🙋"} ${nameOf(names, a.userId)}`).join("<br>") : '<span class="muted">ingen</span>'}${m.slots ? `<div class="muted">${att.length} / ${esc(m.slots)} plasser</div>` : ""}</td>
      <td class="small">${m.absences.length ? m.absences.map((a) => `🚫 ${nameOf(names, a.userId)}: ${esc(a.reason)}`).join("<br>") : ""}</td></tr>`;
    })
    .join("");
  const tplRows = templates
    .map(
      (t) => `<tr><td><b>${esc(t.title)}</b>${t.required ? ' <span class="tag warn">obligatorisk</span>' : ""}</td><td>${esc(api.describeMeetingSchedule(t))}</td>
      <td class="small">${t.slots ? `${esc(t.slots)} plasser · ` : ""}${t.leadDays ? `legges ut ${esc(t.leadDays)} d før` : "legges ut samme dag"}</td>
      <td><a href="/admin/motemaler/${esc(t.id)}">Rediger</a> <form class="inline" method="post" action="/admin/do/mtpl-required">${hidden(ctx, "/admin/moter")}<input type="hidden" name="id" value="${esc(t.id)}"><input type="hidden" name="required" value="${t.required ? "0" : "1"}"><button class="sec">${t.required ? "Gjør frivillig" : "Gjør obligatorisk"}</button></form>
        <form class="inline" method="post" action="/admin/do/mtpl-delete">${hidden(ctx, "/admin/moter")}<input type="hidden" name="id" value="${esc(t.id)}"><label class="check small"><input type="checkbox" name="confirm" value="1" required> sikker</label><button class="danger">Slett</button></form></td></tr>`,
    )
    .join("");
  const channelField = fixed
    ? `<p class="small muted">Legges ut i #${esc(meta?.channels?.find((c) => c.id === fixed)?.name ?? fixed)} (møtekanalen).</p>`
    : `<label>Kanal${channelSelect("kanal", settings.hubChannelId, meta, { allowEmpty: false })}</label>`;
  const body = `${flashHtml(ctx, names, meta)}
  <h1>Møter</h1>
  <div class="card"><h2>Kommende møter</h2>
    ${meetings.length ? `<div class="scroll"><table><tr><th>Når</th><th>Møte</th><th>Påmeldt (✅ = møtt)</th><th>Forfall</th></tr>${meetingRows}</table></div>` : '<p class="muted">Ingen møter er lagt ut.</p>'}</div>
  <div class="card"><h2>Nytt møte</h2>
    <form method="post" action="/admin/do/meeting-new">${hidden(ctx, "/admin/moter")}
      <div class="row"><label>Tittel<input type="text" name="tittel" maxlength="80" required></label>
        <label>Dato<input type="date" name="dato" required value="${esc(api.todayOslo())}"></label>
        <label>Klokkeslett<input type="time" name="klokkeslett" required></label>
        <label>Plasser <span class="hint">(tom = ubegrenset)</span><input type="number" name="plasser" min="1" max="200"></label></div>
      ${channelField}
      <label class="check"><input type="checkbox" name="påkrevd" value="1"> Obligatorisk</label>
      <button>Legg ut møtet</button></form></div>
  <div class="card"><h2>Faste møter (møtemaler)</h2>
    ${templates.length ? `<div class="scroll"><table><tr><th>Mal</th><th>Når</th><th>Detaljer</th><th></th></tr>${tplRows}</table></div>` : '<p class="muted">Ingen møtemaler.</p>'}
    <details><summary>Ny møtemal</summary>
    <form method="post" action="/admin/do/mtpl-new">${hidden(ctx, "/admin/moter")}
      ${meetingTemplateFields(ctx, meta)}
      <button>Lag møtemal</button></form></details></div>`;
  return layout({ title: "Møter", ctx, active: "/admin/moter" }, body);
}

async function actMeetingNew(ctx, form) {
  const tittel = form.get("tittel")?.trim();
  if (!tittel) return { err: "Tittel må fylles ut." };
  const opts = [
    { name: "tittel", value: tittel.slice(0, 80) },
    { name: "klokkeslett", value: form.get("klokkeslett") },
    { name: "dato", value: form.get("dato") },
    { name: "påkrevd", value: yes(form, "påkrevd") },
  ];
  const plasser = intOrNull(form.get("plasser"));
  if (plasser != null) opts.push({ name: "plasser", value: plasser });
  const channel = ctx.settings.meetingChannelId || form.get("kanal");
  if (!channel) return { err: "Velg en kanal." };
  return fromResult(await cmd(ctx, "møte", opts, { channel_id: channel }));
}

async function actMtplNew(ctx, form) {
  const tittel = form.get("tittel")?.trim();
  if (!tittel) return { err: "Tittel må fylles ut." };
  const intervall = form.get("intervall");
  if (!["weekly", "biweekly", "monthly"].includes(intervall)) return { err: "Velg hvor ofte." };
  const dag = pickedDay(form);
  if (dag == null || dag < 1 || dag > (intervall === "monthly" ? 28 : 7))
    return { err: intervall === "monthly" ? "Dag må være 1–28." : "Dag må være 1–7 (1 = mandag)." };
  const opts = [
    { name: "tittel", value: tittel.slice(0, 80) },
    { name: "klokkeslett", value: form.get("klokkeslett") },
    { name: "intervall", value: intervall },
    { name: "dag", value: dag },
    { name: "påkrevd", value: yes(form, "påkrevd") },
  ];
  const plasser = intOrNull(form.get("plasser"));
  if (plasser != null) opts.push({ name: "plasser", value: plasser });
  const df = intOrNull(form.get("dagerfor"));
  if (df != null) opts.push({ name: "dagerfor", value: df });
  const channel = ctx.settings.meetingChannelId || form.get("kanal");
  if (!channel) return { err: "Velg en kanal." };
  if (!ctx.settings.meetingChannelId) opts.push({ name: "kanal", value: channel });
  return fromResult(await cmd(ctx, "møtemal-ny", opts, { channel_id: channel }));
}

async function actMtplRequired(ctx, form) {
  return fromResult(
    await cmd(ctx, "møtemal-rediger", [
      { name: "mal", value: form.get("id") },
      { name: "påkrevd", value: form.get("required") === "1" },
    ]),
  );
}

async function actMtplDelete(ctx, form) {
  if (!yes(form, "confirm")) return { err: "Kryss av for å bekrefte." };
  return fromResult(await cmd(ctx, "møtemal-slett", [{ name: "mal", value: form.get("id") }]));
}

/* ---------- Redigere maler ---------- */

async function pageTemplateEdit(ctx, id) {
  const { api } = ctx;
  const t = (await api.listTemplates()).find((x) => x.id === id);
  if (!t)
    return layout({ title: "Mal", ctx, active: "/admin/oppgaver" }, `<div class="card"><h1>Fant ikke malen</h1><p><a href="/admin/oppgaver">Tilbake</a></p></div>`);
  const names = await namesFor(ctx, []);
  const body = `${flashHtml(ctx, names)}
  <p><a href="/admin/oppgaver">← Oppgaver</a></p>
  <h1>Gjentakende oppgave: ${esc(t.title)}</h1>
  <div class="card">
    <p class="small muted">Legges ut ${esc(api.INTERVALS[t.interval] ?? t.interval)}, ${esc(api.describeSchedule(t))}. Endringer gjelder fra neste gang oppgaven legges ut. Oppgaver som allerede er lagt ut, endres ikke (rediger dem under Oppgaver).</p>
    <form method="post" action="/admin/do/tpl-edit">${hidden(ctx, `/admin/maler/${id}`)}<input type="hidden" name="id" value="${esc(id)}">
      ${templateFields(api, t)}
      <button>Lagre endringer</button></form></div>`;
  return layout({ title: t.title, ctx, active: "/admin/oppgaver" }, body);
}

async function pageMeetingTemplateEdit(ctx, id) {
  const { api } = ctx;
  const [templates, meta] = await Promise.all([api.listMeetingTemplates(), api.guildMeta().catch(() => null)]);
  const t = templates.find((x) => x.id === id);
  if (!t)
    return layout({ title: "Møtemal", ctx, active: "/admin/moter" }, `<div class="card"><h1>Fant ikke møtemalen</h1><p><a href="/admin/moter">Tilbake</a></p></div>`);
  const names = await namesFor(ctx, []);
  const body = `${flashHtml(ctx, names, meta)}
  <p><a href="/admin/moter">← Møter</a></p>
  <h1>Fast møte: ${esc(t.title)}</h1>
  <div class="card">
    <p class="small muted">Nå: ${esc(api.describeMeetingSchedule(t))}. Endringer gjelder fra neste møte som legges ut. Møter som allerede er lagt ut, endres ikke.</p>
    <form method="post" action="/admin/do/mtpl-edit">${hidden(ctx, `/admin/motemaler/${id}`)}<input type="hidden" name="id" value="${esc(id)}">
      ${meetingTemplateFields(ctx, meta, t)}
      <button>Lagre endringer</button></form></div>`;
  return layout({ title: t.title, ctx, active: "/admin/moter" }, body);
}

async function actTplEdit(ctx, form) {
  const id = form.get("id");
  if (!/^[0-9a-f]{4,16}$/.test(id ?? "")) return { err: "Ugyldig mal." };
  const r = await ctx.api.webEditTemplate(ctx.user, id, templateForm(form));
  return r.err ? r : { ok: r.ok };
}

async function actMtplEdit(ctx, form) {
  const id = form.get("id");
  if (!/^[0-9a-f]{4,16}$/.test(id ?? "")) return { err: "Ugyldig møtemal." };
  const r = await ctx.api.webEditMeetingTemplate(ctx.user, id, {
    title: form.get("tittel"),
    time: form.get("klokkeslett"),
    interval: form.get("intervall"),
    anchorDay: pickedDay(form),
    slots: (form.get("plasser") ?? "").trim(),
    leadDays: intOrNull(form.get("dagerfor")) ?? 0,
    required: yes(form, "påkrevd"),
    channelId: ctx.settings.meetingChannelId ? null : form.get("kanal"),
  });
  return r.err ? r : { ok: r.ok };
}

/* ============================================================
 * 5. Frivillige
 * ============================================================ */

async function pageVolunteers(ctx) {
  const { api, req } = ctx;
  const all = await api.webVolunteers();
  const names = await namesFor(ctx, all.map((v) => v.id));
  const q = (req.query.get("q") ?? "").trim().toLowerCase();
  const show = req.query.get("vis") ?? "aktive";
  let list = all;
  if (show === "aktive") list = list.filter((v) => !v.formerVolunteer);
  if (show === "tidligere") list = list.filter((v) => v.formerVolunteer);
  if (q) list = list.filter((v) => (names.get(v.id) ?? "").toLowerCase().includes(q) || v.id.includes(q));
  const former = all.filter((v) => v.formerVolunteer).length;
  const noPoints = list.filter((v) => !v.totalEarned).length;
  list = [...list].sort(
    (a, b) => b.totalEarned - a.totalEarned || (names.get(a.id) ?? a.id).localeCompare(names.get(b.id) ?? b.id, "nb"),
  );
  const rows = list
    .map(
      (v) => `<tr><td><a href="/admin/frivillige/${esc(v.id)}">${nameOf(names, v.id)}</a>${v.formerVolunteer ? ' <span class="tag warn">har ikke Frivillig-rollen</span>' : ""}</td>
      <td>${esc(v.points)}</td><td>${esc(v.totalEarned)}</td>
      <td>${esc(v.level)}</td><td>${v.streak ? `${esc(v.streak)} uke${v.streak === 1 ? "" : "r"} (×${esc(api.fmtMult(v.multiplier))})` : "–"}</td>
      <td>${v.pausedUntil ? `<span class="tag warn">pause til ${esc(api.fmtDate(v.pausedUntil))}</span>` : !v.totalEarned ? '<span class="tag">ingen poeng ennå</span>' : ""}</td></tr>`,
    )
    .join("");
  const tab = (key, label) =>
    key === show ? `<b>${label}</b>` : `<a href="/admin/frivillige?vis=${key}${q ? `&q=${encodeURIComponent(q)}` : ""}">${label}</a>`;
  const notice =
    all.membersError === "intent"
      ? `<div class="flash err">Viser bare frivillige som har fått poeng. For å se <b>alle</b> med Frivillig-rollen: slå på <b>Server Members Intent</b> for boten i Discord Developer Portal (Bot → Privileged Gateway Intents). Se «Fase 33» i SETUP.md.</div>`
      : all.membersError === "noRole"
        ? `<div class="flash err">Frivillig-rollen er ikke satt i innstillingene, så bare de med poeng vises.</div>`
        : "";
  const body = `${flashHtml(ctx, names)}
  <h1>Frivillige</h1>
  ${notice}
  <div class="card">
    <form method="get" action="/admin/frivillige" class="row" style="margin-bottom:6px">
      <input type="hidden" name="vis" value="${esc(show)}">
      <label style="flex:3 1 220px">Søk etter navn<input type="text" name="q" value="${esc(req.query.get("q") ?? "")}" placeholder="F.eks. Ola"></label>
      <div style="margin-bottom:10px"><button class="sec">Søk</button></div>
    </form>
    <p class="small">Vis: ${tab("aktive", `Med Frivillig-rollen${all.membersError || all.roleCount == null ? "" : ` (${all.roleCount})`}`)} · ${tab("tidligere", `Har ikke rollen lenger (${former})`)} · ${tab("alle", "Alle")}</p>
    ${list.length ? `<div class="scroll"><table><tr><th>Navn</th><th>Poeng</th><th>Totalt opptjent</th><th>Nivå</th><th>Streak</th><th></th></tr>${rows}</table></div>` : `<p class="muted">${q ? "Ingen treff." : "Ingen her."}</p>`}
    <p class="small muted">${list.length} vist${noPoints ? `, ${noPoints} uten poeng ennå` : ""}. Klikk på et navn for logg, justering og pause.</p></div>`;
  return layout({ title: "Frivillige", ctx, active: "/admin/frivillige" }, body);
}

async function pageVolunteer(ctx, uid) {
  const { api } = ctx;
  const [list, log] = await Promise.all([api.webVolunteers(), api.webUserLog(uid)]);
  const v = list.find((x) => x.id === uid) ?? { id: uid, points: 0, totalEarned: 0, level: "Rekrutt", streak: 0, multiplier: 1 };
  const names = await namesFor(ctx, [uid, ...log.map((l) => l.givenBy).filter((g) => /^\d+$/.test(g ?? "")), ...log.flatMap((l) => idsIn(l.reason))]);
  const back = `/admin/frivillige/${uid}`;
  const logRows = log
    .map(
      (l) => `<tr><td class="small">${esc(fmtDateTime(l.createdAt))}</td><td><b>${l.delta > 0 ? "+" : ""}${esc(l.delta)}</b>${l.multiplier > 1 ? ` <span class="small muted">(${esc(l.basePoints)} × ${esc(api.fmtMult(l.multiplier))})</span>` : ""}</td>
      <td>${discordText(l.reason ?? "", names)}</td><td class="small">${/^\d+$/.test(l.givenBy ?? "") ? nameOf(names, l.givenBy) : esc(l.givenBy ?? "")}</td></tr>`,
    )
    .join("");
  const body = `${flashHtml(ctx, names)}
  <p><a href="/admin/frivillige">← Alle frivillige</a></p>
  <h1>${nameOf(names, uid)}</h1>
  <div class="grid">
    <div class="card"><div class="muted small">Poeng</div><div class="stat">${esc(v.points)}</div><div class="small">${esc(v.totalEarned)} totalt opptjent · ${esc(v.level)}</div></div>
    <div class="card"><div class="muted small">Streak</div><div class="stat">${esc(v.streak)}</div><div class="small">multiplikator ×${esc(api.fmtMult(v.multiplier))}</div></div>
    <div class="card"><div class="muted small">Pause</div><div class="stat" style="font-size:20px">${v.pausedUntil ? `til ${esc(api.fmtDate(v.pausedUntil))}` : "Ingen"}</div></div>
  </div>
  <div class="card"><h2>Juster poeng</h2>
    <form method="post" action="/admin/do/points-adjust">${hidden(ctx, back)}<input type="hidden" name="uid" value="${esc(uid)}">
      <div class="row"><label>Antall <span class="hint">(negativt for å trekke)</span><input type="number" name="antall" min="-10000" max="10000" required></label>
      <label style="flex:3 1 260px">Begrunnelse<input type="text" name="begrunnelse" maxlength="200" required></label></div>
      <button>Juster</button></form></div>
  <div class="card"><h2>Pause fra påmelding</h2>
    <form method="post" action="/admin/do/pause">${hidden(ctx, back)}<input type="hidden" name="uid" value="${esc(uid)}">
      <div class="row"><label>Dager <span class="hint">(0 = opphev pausen)</span><input type="number" name="dager" min="0" max="90" required value="${v.pausedUntil ? 0 : ""}"></label></div>
      <button class="sec">Lagre pause</button></form></div>
  <div class="card"><h2>Poenglogg (siste 50)</h2>
    ${log.length ? `<div class="scroll"><table><tr><th>Når</th><th>Endring</th><th>Hvorfor</th><th>Av</th></tr>${logRows}</table></div>` : '<p class="muted">Ingen poengendringer.</p>'}</div>
  <div class="card"><h2>Slett alle data (personvern)</h2>
    <p class="small">Sletter alt boten har lagret om personen: poeng, logg, påmeldinger, ferdigmeldinger, møter, besøk, ideer, gjester og forslag. Der personen er nevnt hos andre, byttes ID-en ut med «slettet». Kan ikke angres. Meldinger i Discord slettes ikke.</p>
    <form method="post" action="/admin/do/user-delete">${hidden(ctx, back)}<input type="hidden" name="uid" value="${esc(uid)}">
      <label>Skriv <b>SLETT</b> for å bekrefte<input type="text" name="confirm" autocomplete="off" required></label>
      <button class="danger">Slett alle data</button></form></div>`;
  return layout({ title: "Frivillig", ctx, active: "/admin/frivillige" }, body);
}

const validUid = (uid) => /^\d{5,25}$/.test(uid ?? "");

async function actPointsAdjust(ctx, form) {
  const uid = form.get("uid");
  const antall = intOrNull(form.get("antall"));
  const begrunnelse = form.get("begrunnelse")?.trim();
  if (!validUid(uid)) return { err: "Ugyldig bruker." };
  if (!antall || antall < -10000 || antall > 10000) return { err: "Antall må være et helt tall (ikke 0)." };
  if (!begrunnelse) return { err: "Skriv en begrunnelse." };
  return fromResult(
    await cmd(ctx, "poeng-juster", [
      { name: "bruker", value: uid },
      { name: "antall", value: antall },
      { name: "begrunnelse", value: begrunnelse.slice(0, 200) },
    ]),
  );
}

async function actPause(ctx, form) {
  const uid = form.get("uid");
  const dager = intOrNull(form.get("dager"));
  if (!validUid(uid)) return { err: "Ugyldig bruker." };
  if (dager == null || dager < 0 || dager > 90) return { err: "Dager må være 0–90." };
  return fromResult(await cmd(ctx, "pause", [{ name: "bruker", value: uid }, { name: "dager", value: dager }]));
}

async function actUserDelete(ctx, form) {
  const uid = form.get("uid");
  if (!validUid(uid)) return { err: "Ugyldig bruker." };
  if (form.get("confirm")?.trim() !== "SLETT") return { err: "Skriv SLETT (store bokstaver) for å bekrefte." };
  const r = await ctx.api.webDeleteUser(ctx.user, uid);
  if (r.blocked) return { err: "Personen har ferdigmeldinger som venter på godkjenning. Behandle dem først." };
  if (r.error) return { err: "Slettingen stoppet underveis. Prøv igjen (det er trygt)." };
  return { ok: `🗑️ Slettet ${r.deleted} element(er) og anonymiserte ${r.scrubbed}.`, back: "/admin/frivillige" };
}

/* ============================================================
 * 6. Godkjenninger
 * ============================================================ */

async function pageApprovals(ctx) {
  const { api, settings } = ctx;
  const [p, meta] = await Promise.all([api.webPending(), api.guildMeta().catch(() => null)]);
  const names = await namesFor(ctx, [
    ...p.completions.flatMap((c) => [c.completion.userId, ...(c.completion.helpers ?? [])]),
    ...p.suggestions.map((s) => s.userId),
    ...p.guests.map((g) => g.userId),
  ]);
  const back = "/admin/godkjenninger";
  const sizeName = { small: "lite", medium: "middels", large: "stort" };

  const completions = p.completions
    .map(({ task, completion: c, photo }) => {
      const people = [c.userId, ...(c.helpers ?? [])];
      return `<div class="card"><h2>${c.kind === "skip" ? "✔️ Ikke nødvendig: " : ""}${esc(task.title)}</h2>
      <p class="small">Ferdigmeldt av <b>${nameOf(names, c.userId)}</b>${c.helpers?.length ? ` sammen med ${c.helpers.map((h) => nameOf(names, h)).join(", ")}` : ""} · ${esc(fmtDateTime(c.submittedAt))}<br>
      ${esc(task.points)} poeng${people.length > 1 && c.kind !== "skip" ? ` delt på ${people.length}` : ""}${c.kind === "skip" ? ` · ${esc(settings.skipPointsPct)} % til hver` : ""}${task.photoRequired ? ' · <span class="tag">📸 krever bilde</span>' : ""}</p>
      ${c.note ? `<p style="background:#f6f7f9;border-left:3px solid #c9ced6;padding:8px 12px;margin:8px 0">💬 ${esc(c.note)}</p>` : task.noteRequired ? '<p class="small muted">Ingen kommentar.</p>' : ""}
      ${photo ? `<a href="${esc(photo)}" rel="noreferrer" target="_blank"><img class="photo" src="${esc(photo)}" alt="Bilde av oppgaven" referrerpolicy="no-referrer"></a>` : c.photoUrl ? '<p class="small muted">Bildet er ikke tilgjengelig lenger.</p>' : ""}
      <div class="actions">
        <form class="inline" method="post" action="/admin/do/completion-approve">${hidden(ctx, back)}<input type="hidden" name="task" value="${esc(task.id)}"><input type="hidden" name="uid" value="${esc(c.userId)}"><button>✅ Godkjenn</button></form>
      </div>
      <details><summary>Avslå</summary><form method="post" action="/admin/do/completion-reject">${hidden(ctx, back)}<input type="hidden" name="task" value="${esc(task.id)}"><input type="hidden" name="uid" value="${esc(c.userId)}">
        <label>Kommentar til den frivillige (valgfri)<textarea name="comment" maxlength="500"></textarea></label><button class="danger">❌ Avslå</button></form></details></div>`;
    })
    .join("");

  const suggestions = p.suggestions
    .map(
      (s) => `<div class="card"><h2>💡 ${esc(s.title)}</h2><p>${esc(s.description)}</p>
      <p class="small">Fra <b>${nameOf(names, s.userId)}</b> · ${esc(fmtDateTime(s.createdAt))}
      ${s.suggestedPoints ? ` · foreslår ${esc(s.suggestedPoints)} poeng` : ""}${s.suggestedDeadline ? ` · frist ${esc(api.fmtDeadline({ deadline: s.suggestedDeadline, deadlineTime: s.suggestedDeadlineTime }))}` : ""}${s.suggestedSize ? ` · ${esc(api.SIZES[s.suggestedSize])}` : ""}</p>
      <form method="post" action="/admin/do/sg-approve">${hidden(ctx, back)}<input type="hidden" name="id" value="${esc(s.id)}">
        <div class="row"><label>Størrelse<select name="size">${Object.entries(sizeName).map(([v, l]) => `<option value="${l}"${v === (s.suggestedSize ?? "small") ? " selected" : ""}>${esc(api.SIZES[v])}</option>`).join("")}</select></label>
          <label>Poeng <span class="hint">(tom = standard)</span><input type="number" name="points" min="0" max="99999" value="${esc(s.suggestedPoints ?? "")}"></label>
          <label>Frist<span class="pair"><input type="date" name="deadline" value="${esc(s.suggestedDeadline ?? "")}"><input type="time" name="deadlinekl" value="${esc(s.suggestedDeadlineTime ?? "")}" aria-label="Klokkeslett for frist"></span></label></div>
        <div class="row"><label class="check"><input type="checkbox" name="photo" value="1"${s.photoRequired ? " checked" : ""}> Krever bilde</label>
          <label class="check"><input type="checkbox" name="skip" value="1"${s.canSkip ? " checked" : ""}> Kan være unødvendig</label></div>
        <button>✅ Godkjenn og publiser</button></form>
      <details><summary>Avslå</summary><form method="post" action="/admin/do/sg-reject">${hidden(ctx, back)}<input type="hidden" name="id" value="${esc(s.id)}">
        <label>Kommentar (valgfri)<textarea name="comment" maxlength="500"></textarea></label><button class="danger">❌ Avslå</button></form></details></div>`,
    )
    .join("");

  const ideas = p.ideas
    .map(
      (x) => `<div class="card"><h2>💡 Anonym idé</h2><p>${esc(x.text)}</p><p class="small muted">${esc(fmtDateTime(x.createdAt))} · Avsenderen vises aldri, men får poengene hvis ideen tas i bruk.</p>
      <div class="row"><form class="row" method="post" action="/admin/do/idea-use">${hidden(ctx, back)}<input type="hidden" name="id" value="${esc(x.id)}">
        <label>Poeng<input type="number" name="points" min="0" max="99999" required value="${esc(settings.ideaPoints)}"></label><button>✅ Tatt i bruk</button></form>
      <form method="post" action="/admin/do/idea-archive">${hidden(ctx, back)}<input type="hidden" name="id" value="${esc(x.id)}"><button class="sec">📁 Arkiver</button></form></div></div>`,
    )
    .join("");

  const guests = p.guests
    .map(
      (g) => `<div class="card"><h2>🎮 Ny besøkende</h2><p class="small"><b>${nameOf(names, g.userId)}</b> melder at de tok med en ny besøkende · ${esc(fmtDateTime(g.createdAt))}${g.note ? `<br>Merknad: ${esc(g.note)}` : ""}</p>
      <div class="actions"><form class="inline" method="post" action="/admin/do/guest-ok">${hidden(ctx, back)}<input type="hidden" name="id" value="${esc(g.id)}"><button>✅ Bekreft at gjesten møtte opp</button></form>
      <form class="inline" method="post" action="/admin/do/guest-no">${hidden(ctx, back)}<input type="hidden" name="id" value="${esc(g.id)}"><button class="sec">❌ Avslå</button></form></div></div>`,
    )
    .join("");

  const section = (title, html, empty) => `<h2 style="margin-top:22px">${title}</h2>${html || `<p class="muted">${empty}</p>`}`;
  const body = `${flashHtml(ctx, names, meta)}
  <h1>Godkjenninger</h1>
  <p class="muted small">Det du gjør her, oppdateres også i admin-kanalen i Discord, og den frivillige får beskjed som vanlig.</p>
  ${section(`Ferdigmeldinger (${p.completions.length})`, completions, "Ingen ferdigmeldinger venter.")}
  ${section(`Forslag til oppgaver (${p.suggestions.length})`, suggestions, "Ingen forslag venter.")}
  ${section(`Ideer (${p.ideas.length})`, ideas, "Ingen nye ideer.")}
  ${section(`Nye besøkende (${p.guests.length})`, guests, "Ingen venter på bekreftelse.")}`;
  return layout({ title: "Godkjenninger", ctx, active: "/admin/godkjenninger" }, body);
}

const validId = (id) => /^[0-9a-f]{4,16}$/.test(id ?? "");
const modalRows = (pairs) =>
  pairs.map(([custom_id, value]) => ({ type: 1, components: [{ type: 4, custom_id, value: value ?? "" }] }));

async function actCompletionApprove(ctx, form) {
  const taskId = form.get("task");
  const uid = form.get("uid");
  if (!validId(taskId) || !validUid(uid)) return { err: "Ugyldig ferdigmelding." };
  const r = await ctx.api.webApproveCompletion(ctx.user, taskId, uid);
  return r.changed ? { ok: r.text } : { err: r.text || "Kunne ikke godkjenne." };
}

async function actCompletionReject(ctx, form) {
  const taskId = form.get("task");
  const uid = form.get("uid");
  if (!validId(taskId) || !validUid(uid)) return { err: "Ugyldig ferdigmelding." };
  const ref = await ctx.api.webAdminRef("completion", taskId, uid);
  const r = await ctx.api.webAct(
    ctx.user,
    "modal",
    { custom_id: `reject_modal:${taskId}:${uid}`, components: modalRows([["comment", (form.get("comment") ?? "").slice(0, 500)]]) },
    ref,
  );
  return r.changed ? { ok: r.text } : { err: r.text };
}

async function actSgApprove(ctx, form) {
  const id = form.get("id");
  if (!validId(id)) return { err: "Ugyldig forslag." };
  const ref = await ctx.api.webAdminRef("suggestion", id);
  const r = await ctx.api.webAct(
    ctx.user,
    "modal",
    {
      custom_id: `sg_ok_modal:${id}`,
      components: modalRows([
        ["size", form.get("size")],
        ["points", (form.get("points") ?? "").trim()],
        ["photo", yes(form, "photo") ? "ja" : "nei"],
        ["skip", yes(form, "skip") ? "ja" : "nei"],
        ["deadline", [form.get("deadline"), form.get("deadlinekl")].map((x) => (x ?? "").trim()).filter(Boolean).join(" ")],
      ]),
    },
    ref,
  );
  return r.changed ? { ok: r.text } : { err: r.text };
}

async function actSgReject(ctx, form) {
  const id = form.get("id");
  if (!validId(id)) return { err: "Ugyldig forslag." };
  const ref = await ctx.api.webAdminRef("suggestion", id);
  const r = await ctx.api.webAct(
    ctx.user,
    "modal",
    { custom_id: `sg_no_modal:${id}`, components: modalRows([["comment", (form.get("comment") ?? "").slice(0, 500)]]) },
    ref,
  );
  return r.changed ? { ok: r.text } : { err: r.text };
}

async function actIdeaUse(ctx, form) {
  const id = form.get("id");
  if (!validId(id)) return { err: "Ugyldig idé." };
  const ref = await ctx.api.webAdminRef("idea", id);
  const r = await ctx.api.webAct(
    ctx.user,
    "modal",
    { custom_id: `idea_use_modal:${id}`, components: modalRows([["points", (form.get("points") ?? "").trim()]]) },
    ref,
  );
  return r.changed ? { ok: r.text } : { err: r.text };
}

const componentAction = (kind, prefix) => async (ctx, form) => {
  const id = form.get("id");
  if (!validId(id)) return { err: "Ugyldig valg." };
  const ref = await ctx.api.webAdminRef(kind, id);
  const r = await ctx.api.webAct(ctx.user, "component", { custom_id: `${prefix}:${id}` }, ref);
  return r.changed ? { ok: r.text } : { err: r.text };
};

/* ============================================================
 * Handlinger
 * ============================================================ */

const ACTIONS = {
  "settings-save": actSettingsSave,
  "presence-out": actPresenceOut,
  "presence-remove": actPresenceRemove,
  "visit-edit": actVisitEdit,
  "visit-delete": actVisitDelete,
  "task-new": actTaskNew,
  "task-edit": actTaskEdit,
  "task-delete": actTaskDelete,
  "task-reopen": actTaskReopen,
  "tpl-new": actTplNew,
  "tpl-delete": actTplDelete,
  "tpl-edit": actTplEdit,
  "mtpl-edit": actMtplEdit,
  "meeting-new": actMeetingNew,
  "mtpl-new": actMtplNew,
  "mtpl-required": actMtplRequired,
  "mtpl-delete": actMtplDelete,
  "points-adjust": actPointsAdjust,
  pause: actPause,
  "user-delete": actUserDelete,
  "completion-approve": actCompletionApprove,
  "completion-reject": actCompletionReject,
  "sg-approve": actSgApprove,
  "sg-reject": actSgReject,
  "idea-use": actIdeaUse,
  "idea-archive": componentAction("idea", "idea_arch"),
  "guest-ok": componentAction("guest", "guest_ok"),
  "guest-no": componentAction("guest", "guest_no"),
};

// Eksportert for testene
export const _webTest = { esc, discordText, safeBack, readSession, sessionCookie, csrfFor, parseRequest };
