// Frivillig-bot for gamingsenter – Lambda-handler (fase 1–6)
// Discord kaller denne via Lambda Function URL. EventBridge kaller den for planlagte jobber.

import { verifyKey } from "discord-interactions";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
  ScanCommand,
  BatchGetCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { randomBytes, randomUUID } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { handleWeb } from "./web.mjs";

/* ============================================================
 * Oppsett
 * ============================================================ */

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const TABLE = process.env.TABLE_NAME;
const DISCORD_API = "https://discord.com/api/v10";

const SIZES = { small: "Lite", medium: "Middels", large: "Stort" };
const SIZE_SETTING = {
  small: "pointsSmall",
  medium: "pointsMedium",
  large: "pointsLarge",
};

// Standardverdier. Alt kan overstyres i DynamoDB (CONFIG/SETTINGS) via /innstillinger,
// uten ny deploy. Poengverdiene under er plassholdere – sett dine egne.
const DEFAULT_SETTINGS = {
  checkinDays: 2,
  maxActiveTasks: 3, // 0 = ingen grense
  taskTrustMode: 0, // 1 = tillitsbasert: /ferdig gir poeng med en gang. 0 = admin/leder må godkjenne
  pointsSmall: 10,
  pointsMedium: 25,
  pointsLarge: 50,
  adminChannelId: process.env.ADMIN_CHANNEL_ID ?? null,
  fallbackChannelId: process.env.FALLBACK_CHANNEL_ID ?? null,
  summaryChannelId: process.env.SUMMARY_CHANNEL_ID ?? null,
  meetingPoints: 10, // poeng for oppmøte (plassholder)
  meetingCheckinBeforeMin: 15, // innsjekk åpner så mange minutter før start
  meetingCheckinAfterMin: 180, // og stenger så mange minutter etter start
  meetingReminderMin: 120, // påminnelse sendes inntil så mange minutter før start (0 = av)
  meetingReminderPing: 1, // obligatoriske møter: nevn Frivillig-rollen i påminnelsen (1 = på)
  taskPingRole: 1, // nye oppgaver i #frivillig: nevn Frivillig-rollen (1 = på)
  skipPointsPct: 15, // «Ikke nødvendig»: hver som sjekket får så mange prosent av oppgavens poeng
  quietStart: 21, // stille timer (norsk tid): ingen DM eller @Frivillig fra kl. 21 ...
  quietEnd: 10, // ... til kl. 10. Lik verdi = av
  meetingPingRole: 1, // nye møter: nevn Frivillig-rollen (1 = på)
  untakenAlertDays: 3, // admin-varsel hvis ingen har tatt en oppgave (0 = av)
  // Nivåer (nivå beregnes av totalEarned). Plassholdere – sett dine egne.
  levelVeteranPoints: 100,
  levelLegendPoints: 500,
  roleRecruitId: null,
  roleVeteranId: null,
  roleLegendId: null,
  // Streak og multiplikator: bonuser summeres og kappes på multiplierCap
  streakStep: 0.1, // +0,1 per streak-uke
  streakMax: 0.5, // maks streak-bonus (×1,5 etter 5 uker)
  multiplierCap: 1.5,
  streakFreeSkips: 0, // «frie hopp» per kvartal: tapte uker som ikke tar ned streaken (0 = av)
  // Pause ved uteblivelser (0 = av). Teller oppgaver med passert frist og møter man ikke kom på,
  // uten å ha sluppet/meldt seg av.
  noShowLimit: 0,
  noShowPauseDays: 14,
  // Innsjekk på Stikkontakten utenom åpningstid
  presenceChannelId: null, // kanalen med Sjekk inn/ut-knappen (settes av /oppsett eller /innsjekk-knapp)
  presenceAutoOutHour: 23, // alle som fortsatt er sjekket inn, sjekkes ut kl. 23 (norsk tid)
  noShowWindowDays: 90,
  // Takk, idé, ny gjest
  thanksPoints: 2,
  thanksMaxPerWeek: 3,
  ideaPoints: 20,
  guestPoints: 15,
  guestMaxPerWeek: 3,
  // Toppliste og kanaler
  leaderboardEnabled: 0, // 1 = på
  photoChannelId: process.env.PHOTO_CHANNEL_ID ?? null,
  volunteerRoleId: process.env.VOLUNTEER_ROLE_ID ?? null, // satt = man må ha rollen for å samle poeng
  volunteerChannelId: null, // settes automatisk av /frivillig-knapp
  meetingLeadDays: 0, // standard for møtemaler: antall dager før møtet det legges ut (0 = samme dag)
  photoMaxMb: 9.5, // største bilde boten laster opp på nytt (Discord: ca. 10 uten serverboost)
  shoutoutChannelId: process.env.SHOUTOUT_CHANNEL_ID ?? null,
  // Satt av /oppsett (kan også endres for hånd). Miljøvariablene brukes hvis de ikke er satt her.
  adminRoleId: process.env.ADMIN_ROLE_ID ?? null,
  leaderRoleId: process.env.LEADER_ROLE_ID ?? null,
  hubChannelId: null,
  archiveChannelId: null, // utgåtte oppgaver legges her (bare admin/ledere). Ellers admin-kanalen
  expireAtDeadline: 1, // lukk oppgaver når fristen går ut
  taskChannelId: null, // egen kanal for oppgaver (bare boten og ledere kan skrive). Ellers brukes hubChannelId
  meetingChannelId: null, // satt = alle møter legges ut her (også fra møtemaler)
  categoryId: null,
  guildId: null,
};

const SETTING_DEFS = {
  checkinDays: { type: "int", min: 1, max: 30, label: "Dager før innsjekk" },
  maxActiveTasks: {
    type: "int",
    min: 0,
    max: 50,
    label: "Maks aktive oppgaver per person (0 = ingen grense)",
  },
  taskTrustMode: {
    type: "int",
    min: 0,
    max: 1,
    label:
      "Oppgaver: tillitsbasert (1 = poeng med en gang ved /ferdig, 0 = må godkjennes)",
  },
  pointsSmall: { type: "int", min: 0, max: 10000, label: "Poeng: lite" },
  pointsMedium: { type: "int", min: 0, max: 10000, label: "Poeng: middels" },
  pointsLarge: { type: "int", min: 0, max: 10000, label: "Poeng: stort" },
  adminChannelId: { type: "id", label: "Admin-kanal (godkjenning)" },
  fallbackChannelId: {
    type: "id",
    label: "Reservekanal hvis DM er stengt (innsjekk)",
  },
  summaryChannelId: { type: "id", label: "Kanal for ukesoppsummering" },
  meetingReminderMin: {
    type: "int",
    min: 0,
    max: 1440,
    label:
      "Møtepåminnelse: send inntil så mange minutter før start (0 = av)",
  },
  meetingReminderPing: {
    type: "int",
    min: 0,
    max: 1,
    label:
      "Påminnelse for obligatoriske møter: nevn Frivillig-rollen (1 = på)",
  },
  skipPointsPct: {
    type: "int",
    min: 0,
    max: 100,
    label: "«Ikke nødvendig»: prosent av poengene til hver som sjekket",
  },
  quietStart: {
    type: "int",
    min: 0,
    max: 23,
    label: "Stille timer: fra kl. (ingen DM eller @Frivillig, norsk tid)",
  },
  quietEnd: {
    type: "int",
    min: 0,
    max: 23,
    label: "Stille timer: til kl. (lik «fra» = av)",
  },
  taskPingRole: {
    type: "int",
    min: 0,
    max: 1,
    label: "Nye oppgaver: nevn Frivillig-rollen (1 = på)",
  },
  meetingPingRole: {
    type: "int",
    min: 0,
    max: 1,
    label: "Nye møter: nevn Frivillig-rollen (1 = på)",
  },
  meetingPoints: {
    type: "int",
    min: 0,
    max: 10000,
    label: "Poeng for møteoppmøte",
  },
  meetingCheckinBeforeMin: {
    type: "int",
    min: 0,
    max: 240,
    label: "Innsjekk åpner (min før møtestart)",
  },
  meetingCheckinAfterMin: {
    type: "int",
    min: 15,
    max: 1440,
    label: "Innsjekk stenger (min etter møtestart)",
  },
  untakenAlertDays: {
    type: "int",
    min: 0,
    max: 60,
    label: "Dager før admin-varsel om utatt oppgave (0 = av)",
  },
  levelVeteranPoints: {
    type: "int",
    min: 1,
    max: 100000,
    label: "Nivå Veteran: poeng som kreves",
  },
  levelLegendPoints: {
    type: "int",
    min: 1,
    max: 100000,
    label: "Nivå Legende: poeng som kreves",
  },
  roleRecruitId: { type: "id", label: "Discord-rolle: Rekrutt" },
  roleVeteranId: { type: "id", label: "Discord-rolle: Veteran" },
  roleLegendId: { type: "id", label: "Discord-rolle: Legende" },
  streakStep: {
    type: "float",
    min: 0,
    max: 1,
    label: "Streak: bonus per uke (f.eks. 0,1)",
  },
  streakMax: {
    type: "float",
    min: 0,
    max: 4,
    label: "Streak: maks bonus (f.eks. 0,5)",
  },
  multiplierCap: {
    type: "float",
    min: 1,
    max: 5,
    label: "Multiplikator: maks totalt (f.eks. 1,5)",
  },
  presenceChannelId: { type: "id", label: "Innsjekk: kanal med Sjekk inn/ut-knappen" },
  presenceAutoOutHour: {
    type: "int",
    min: 0,
    max: 23,
    label: "Innsjekk: alle sjekkes ut automatisk kl. (norsk tid)",
  },
  streakFreeSkips: {
    type: "int",
    min: 0,
    max: 13,
    label: "Streak: frie hopp per kvartal (uker uten oppmøte som ikke teller, 0 = av)",
  },
  noShowLimit: {
    type: "int",
    min: 0,
    max: 20,
    label: "Pause: antall uteblivelser som gir pause fra påmelding (0 = av)",
  },
  noShowPauseDays: {
    type: "int",
    min: 1,
    max: 90,
    label: "Pause: antall dager",
  },
  noShowWindowDays: {
    type: "int",
    min: 7,
    max: 365,
    label: "Pause: uteblivelser telles innenfor så mange dager",
  },
  thanksPoints: { type: "int", min: 0, max: 1000, label: "Poeng per takk" },
  thanksMaxPerWeek: {
    type: "int",
    min: 1,
    max: 50,
    label: "Maks takk man kan gi per uke",
  },
  ideaPoints: {
    type: "int",
    min: 0,
    max: 10000,
    label: "Standardpoeng for idé tatt i bruk",
  },
  guestPoints: {
    type: "int",
    min: 0,
    max: 10000,
    label: "Poeng for ny ordinær besøkende",
  },
  guestMaxPerWeek: {
    type: "int",
    min: 1,
    max: 50,
    label: "Maks gjester man kan melde per uke",
  },
  leaderboardEnabled: {
    type: "int",
    min: 0,
    max: 1,
    label: "Toppliste for frivillige, privat visning (1 = på, 0 = av). Ledere kan alltid se og dele den",
  },
  photoChannelId: { type: "id", label: "Bildekanal (#før-og-etter)" },
  volunteerRoleId: {
    type: "id",
    label: "Discord-rolle: Frivillig (påkrevd for å samle poeng)",
  },
  volunteerChannelId: {
    type: "id",
    label: "Kanal med «Bli frivillig»-knappen (settes automatisk)",
  },
  meetingLeadDays: {
    type: "int",
    min: 0,
    max: 14,
    label: "Møtemaler: dager før møtet de legges ut (0 = samme dag)",
  },
  photoMaxMb: {
    type: "float",
    min: 1,
    max: 100,
    label: "Bilde: maks størrelse i MB (ca. 10 uten serverboost)",
  },
  shoutoutChannelId: { type: "id", label: "Kanal for månedens frivillige" },
  adminRoleId: { type: "id", kind: "role", label: "Discord-rolle: Admin" },
  leaderRoleId: {
    type: "id",
    kind: "role",
    label: "Discord-rolle: Voksen leder",
  },
  expireAtDeadline: {
    type: "int",
    min: 0,
    max: 1,
    label: "Lukk oppgaver når fristen går ut, og flytt dem til arkivet (1 = på)",
  },
  archiveChannelId: {
    type: "id",
    label: "Arkivkanal for utgåtte oppgaver (bare admin/ledere). Tom = admin-kanalen",
  },
  taskChannelId: {
    type: "id",
    label: "Oppgavekanal (nye oppgaver legges ut her, frivillige kan ikke skrive)",
  },
  hubChannelId: {
    type: "id",
    label: "Kanal for frivillige (oppgaver og møter)",
  },
  meetingChannelId: {
    type: "id",
    label: "Møtekanal (alle møter legges ut her, også fra møtemaler)",
  },
  categoryId: { type: "id", label: "Kategori for frivillig-kanalene" },
  guildId: { type: "id", kind: "plain", label: "Server-ID (settes av /oppsett)" },
};
// Rolle-innstillinger vises som @rolle i /innstillinger
for (const k of [
  "roleRecruitId",
  "roleVeteranId",
  "roleLegendId",
  "volunteerRoleId",
])
  SETTING_DEFS[k].kind = "role";

const NO_ACCESS = "Dette er forbeholdt admin/leder 🙂";
const MAX_LIST = 15; // maks oppgaver/knapper i én melding (Discord tillater 25 knapper)
const INDEXED_STATUSES = new Set(["active", "waitlist", "submitted"]);

/* ============================================================
 * Små hjelpere
 * ============================================================ */

const now = () => new Date().toISOString();
const todayOslo = () =>
  new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Oslo" }); // YYYY-MM-DD
const fmtDate = (s) => {
  const [y, m, d] = s.split("-");
  return `${d}.${m}.${y}`;
};
const discordTime = (iso) => `<t:${Math.floor(Date.parse(iso) / 1000)}:d>`;
// Frist med valgfritt klokkeslett: «12.12.2026» eller «12.12.2026 kl. 18:00»
const fmtDeadline = (t) =>
  t?.deadline ? `${fmtDate(t.deadline)}${t.deadlineTime ? ` kl. ${t.deadlineTime}` : ""}` : "";
// Sorteringsnøkkel i GSI1: uten klokkeslett gjelder fristen ut dagen
const deadlineSortKey = (date, time) => `${date}T${time ? `${time}:00` : "23:59:59"}`;

// Tolker en frist: «2026-12-20», «2026-12-20 18:00», «20.12.2026» eller «20.12.2026 18:00».
// Gir { date, time } (time kan være null) eller { error }.
function parseDeadline(raw, { allowPast = false } = {}) {
  const text = String(raw ?? "").trim();
  const m =
    /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2})[:.](\d{2}))?$/.exec(text) ??
    (() => {
      const n = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s+(?:kl\.?\s*)?(\d{1,2})[:.](\d{2}))?$/i.exec(text);
      return n ? [n[0], n[3], n[2].padStart(2, "0"), n[1].padStart(2, "0"), n[4], n[5]] : null;
    })();
  const usage = "Skriv fristen som ÅÅÅÅ-MM-DD, eventuelt med klokkeslett: 2026-12-20 18:00.";
  if (!m) return { error: usage };
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) return { error: usage };
  let time = null;
  if (m[4] != null) {
    const hh = Number(m[4]);
    const mm = Number(m[5]);
    if (hh > 23 || mm > 59) return { error: "Klokkeslettet må være mellom 00:00 og 23:59." };
    time = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }
  if (!allowPast && Date.parse(osloLocalToIso(date, time ?? "23:59")) < Date.now())
    return { error: "Fristen kan ikke være i fortiden." };
  return { date, time };
}
const chunk = (arr, n) =>
  Array.from({ length: Math.ceil(arr.length / n) }, (_, k) =>
    arr.slice(k * n, k * n + n),
  );
const userOf = (i) => i.member?.user ?? i.user;

const json = (body) => ({
  statusCode: 200,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
// type 4: ny melding. type 7: oppdater meldingen knappen satt på. type 9: modal.
const message = (data) =>
  json({ type: 4, data: { allowed_mentions: { parse: [] }, ...data } });
const ephemeral = (content, extra = {}) =>
  message({ content, flags: 64, ...extra });
const updateMessage = (data) =>
  json({ type: 7, data: { allowed_mentions: { parse: [] }, ...data } });

const button = (style, label, custom_id) => ({
  type: 2,
  style, // 1 primær, 2 sekundær, 3 grønn, 4 rød
  label: label.slice(0, 80),
  custom_id,
});
const actionRows = (buttons) =>
  chunk(buttons, 5).map((components) => ({ type: 1, components }));

/* ============================================================
 * Roller
 * ============================================================ */

const memberRoles = (i) => i.member?.roles ?? [];
// Rolle-IDene leses fra innstillingene (lastes i handleren før hver forespørsel), ellers miljøvariablene
let cachedSettings = null;
const adminRoleId = () =>
  cachedSettings?.adminRoleId ?? process.env.ADMIN_ROLE_ID;
const leaderRoleId = () =>
  cachedSettings?.leaderRoleId ?? process.env.LEADER_ROLE_ID;
// Har medlemmet en av rollene? Både rollen i innstillingene og miljøvariabelen teller,
// så ADMIN_ROLE_ID i Lambda alltid kan brukes til å komme inn igjen.
const hasAnyRole = (i, ...ids) =>
  ids.some((id) => id && memberRoles(i).includes(id));
// Admin = admin-rollen ELLER Discord-tillatelsen «Administrator» (praktisk under oppsett)
const isLeader = (i) =>
  hasAnyRole(i, leaderRoleId(), process.env.LEADER_ROLE_ID);
// Voksen leder har samme tilgang som admin (alt: slette, innstillinger, poeng, oppsett osv.)
const isAdmin = (i) =>
  (BigInt(i.member?.permissions ?? 0) & 0x8n) !== 0n ||
  hasAnyRole(i, adminRoleId(), process.env.ADMIN_ROLE_ID) ||
  isLeader(i);
const canManage = (i) => isAdmin(i);
// Discord-tillatelsen «Administrator» (servereier o.l.). Brukes som eneste unntak fra
// regelen om at man ikke kan godkjenne sitt eget arbeid, så små oppsett med én voksen ikke låser seg.
const isServerAdmin = (i) =>
  (BigInt(i.member?.permissions ?? 0) & 0x8n) !== 0n;
const SELF_REVIEW =
  "Du kan ikke godkjenne eller avslå noe du selv har sendt inn eller var med på 🙂 Be en annen admin eller leder.";

/* ============================================================
 * Discord REST
 * ============================================================ */

async function discord(
  path,
  { method = "GET", body, form, retry = true, timeout = 5000 } = {},
) {
  const res = await fetch(`${DISCORD_API}${path}`, {
    method,
    headers: {
      Authorization: `Bot ${process.env.DISCORD_TOKEN}`,
      ...(form ? {} : { "Content-Type": "application/json" }),
    },
    body: form ?? (body ? JSON.stringify(body) : undefined),
    signal: AbortSignal.timeout(timeout),
  });
  if (res.status === 429 && retry) {
    const { retry_after = 1 } = await res.json().catch(() => ({}));
    await new Promise((r) => setTimeout(r, Math.min(retry_after, 5) * 1000));
    return discord(path, { method, body, form, retry: false, timeout });
  }
  if (!res.ok) {
    const text = await res.text();
    const err = new Error(
      `Discord ${method} ${path} -> ${res.status}: ${text}`,
    );
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

const postToChannel = (channelId, payload) =>
  discord(`/channels/${channelId}/messages`, { method: "POST", body: payload });

async function sendDM(userId, payload) {
  const ch = await discord("/users/@me/channels", {
    method: "POST",
    body: { recipient_id: userId },
  });
  return postToChannel(ch.id, payload);
}

// DM som ikke skal ødelegge noe hvis den feiler (f.eks. stengt DM)
/* ---------- Stille timer: ingen DM eller @Frivillig om kvelden og natta ---------- */

function osloHour(d = new Date()) {
  return Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Oslo",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(d),
  );
}

// Stille nå? Fra quietStart til quietEnd (over midnatt), norsk tid. Lik verdi = av.
function isQuiet(settings, d = new Date()) {
  const a = settings?.quietStart ?? 21;
  const b = settings?.quietEnd ?? 10;
  if (a === b) return false;
  const h = osloHour(d);
  return a < b ? h >= a && h < b : h >= a || h < b;
}

const QUIET_PK = "QUIET";

// Legges i kø og sendes når de stille timene er over (av timesjobben)
async function queueQuiet(kind, item) {
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: QUIET_PK,
        SK: `${kind}#${now()}#${Math.random().toString(36).slice(2, 8)}`,
        entity: "QUIET",
        kind,
        ...item,
        createdAt: now(),
      },
    }),
  );
}

// Ny oppgave/møte lagt ut i stille timer: husk det, så Frivillig-rollen nevnes samlet om morgenen
async function queueMorningPing(settings, key, channelId, title) {
  if (!isQuiet(settings) || !settings.volunteerRoleId || settings[key] !== 1) return;
  await queueQuiet("PING", { channelId, title }).catch((e) =>
    console.warn("Kunne ikke legge varsel i kø", e.message),
  );
}

// Sender alt som ventet: DM-er, og én samlet @Frivillig per kanal
async function flushQuiet() {
  const settings = await loadSettings();
  if (isQuiet(settings)) return { quiet: true };
  const items = await queryAll({
    KeyConditionExpression: "PK = :p",
    ExpressionAttributeValues: { ":p": QUIET_PK },
  });
  let dms = 0;
  const pings = new Map();
  for (const it of items) {
    if (it.kind === "DM") {
      try {
        await sendDM(it.userId, { allowed_mentions: { parse: [] }, ...it.payload });
        dms++;
      } catch (err) {
        console.warn("Utsatt DM feilet for", it.userId, err.message);
      }
    } else if (it.kind === "PING") {
      if (!pings.has(it.channelId)) pings.set(it.channelId, []);
      pings.get(it.channelId).push(it.title);
    }
    await db
      .send(new DeleteCommand({ TableName: TABLE, Key: { PK: it.PK, SK: it.SK } }))
      .catch(() => {});
  }
  const role = settings.volunteerRoleId;
  if (role)
    for (const [channelId, titles] of pings) {
      const list = [...new Set(titles)].slice(0, 15).map((t) => `**${t}**`).join(", ");
      await postToChannel(channelId, {
        content: `<@&${role}> 🌅 Nytt siden i går kveld: ${list}`,
        allowed_mentions: { roles: [role] },
      }).catch((e) => console.warn("Kunne ikke sende morgenvarsel", e.message));
    }
  return { dms, pings: pings.size };
}

async function tryDM(userId, payload) {
  // Stille timer: legg i kø i stedet for å sende nå (regnes som sendt)
  const settings = cachedSettings ?? (await loadSettings().catch(() => null));
  if (isQuiet(settings)) {
    try {
      await queueQuiet("DM", { userId, payload });
      return true;
    } catch (err) {
      console.warn("Kunne ikke legge DM i kø for", userId, err.message);
      return false;
    }
  }
  try {
    await sendDM(userId, { allowed_mentions: { parse: [] }, ...payload });
    return true;
  } catch (err) {
    console.warn("DM feilet for", userId, err.message);
    return false;
  }
}

/* ============================================================
 * DynamoDB-hjelpere
 * ============================================================ */

const taskKey = (id) => ({ PK: `TASK#${id}`, SK: "META" });
const signupKey = (id, uid) => ({ PK: `TASK#${id}`, SK: `SIGNUP#${uid}` });
const completionKey = (id, uid) => ({
  PK: `TASK#${id}`,
  SK: `COMPLETION#${uid}`,
});
const userKey = (uid) => ({ PK: `USER#${uid}`, SK: "PROFILE" });

async function getItem(Key) {
  const { Item } = await db.send(new GetCommand({ TableName: TABLE, Key }));
  return Item ?? null;
}
const getTask = (id) => getItem(taskKey(id));
const getSignup = (id, uid) => getItem(signupKey(id, uid));

async function queryAll(params) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const r = await db.send(
      new QueryCommand({ TableName: TABLE, ...params, ExclusiveStartKey }),
    );
    for (const item of r.Items ?? []) items.push(item);
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

async function getTasks(ids) {
  const unique = [...new Set(ids)];
  const out = [];
  for (const part of chunk(unique, 100)) {
    const r = await db.send(
      new BatchGetCommand({
        RequestItems: { [TABLE]: { Keys: part.map(taskKey) } },
      }),
    );
    out.push(...(r.Responses?.[TABLE] ?? []));
  }
  return out;
}

// Innstillingene hentes én gang per forespørsel/jobb og gjenbrukes (resetSettingsCache kalles
// i starten av handleren og etter hver lagring). Sparer mange DynamoDB-kall per klikk.
let settingsPromise = null;
function resetSettingsCache() {
  settingsPromise = null;
}
function loadSettings() {
  settingsPromise ??= getItem({ PK: "CONFIG", SK: "SETTINGS" }).then(
    (item) => {
      const { PK, SK, updatedAt, ...stored } = item ?? {};
      cachedSettings = { ...DEFAULT_SETTINGS, ...stored };
      return cachedSettings;
    },
    (err) => {
      settingsPromise = null; // prøv igjen neste gang
      throw err;
    },
  );
  return settingsPromise;
}

// Lagrer flere innstillinger i én operasjon
async function saveSettings(values) {
  resetSettingsCache();
  const entries = Object.entries(values);
  if (!entries.length) return;
  const names = {};
  const vals = { ":ts": now() };
  const sets = entries.map(([k, v], n) => {
    names[`#k${n}`] = k;
    vals[`:v${n}`] = v;
    return `#k${n} = :v${n}`;
  });
  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: "CONFIG", SK: "SETTINGS" },
      UpdateExpression: `SET ${sets.join(", ")}, updatedAt = :ts`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: vals,
    }),
  );
}

// Server-ID: miljøvariabelen GUILD_ID, ellers den /oppsett lagret
const guildIdOf = (settings) =>
  process.env.GUILD_ID || settings?.guildId || null;

// Alle påmeldinger for en bruker (via GSI2), nyeste først
function userSignups(userId, statuses) {
  const values = { ":p": `USER#${userId}`, ":s": "SIGNUP#" };
  const placeholders = statuses.map((s, n) => {
    values[`:s${n}`] = s;
    return `:s${n}`;
  });
  return queryAll({
    IndexName: "GSI2",
    KeyConditionExpression: "GSI2PK = :p AND begins_with(GSI2SK, :s)",
    FilterExpression: `#st IN (${placeholders.join(", ")})`,
    ExpressionAttributeNames: { "#st": "status" },
    ExpressionAttributeValues: values,
    ScanIndexForward: false,
  });
}

async function activeCount(userId) {
  return (await userSignups(userId, ["active"])).length;
}

async function transact(items) {
  try {
    await db.send(new TransactWriteCommand({ TransactItems: items }));
    return { ok: true };
  } catch (err) {
    if (err.name === "TransactionCanceledException") {
      return { ok: false, reasons: err.CancellationReasons ?? [] };
    }
    throw err;
  }
}
const failedAt = (r, idx) =>
  r.reasons?.[idx]?.Code === "ConditionalCheckFailed";

const signupItem = (taskId, userId, status, ts) => ({
  ...signupKey(taskId, userId),
  entity: "SIGNUP",
  taskId,
  userId,
  status,
  signedUpAt: ts,
  GSI1PK: `SIGNUPSTATUS#${status}`,
  GSI1SK: ts,
  GSI2PK: `USER#${userId}`,
  GSI2SK: `SIGNUP#${ts}`,
});

// Bytter status på en påmelding og holder GSI1 i synk.
// Gir et objekt som kan brukes både i en transaksjon og (via .Update) i UpdateCommand.
function signupUpdate(taskId, userId, from, to, set = {}) {
  const names = { "#st": "status" };
  const values = { ":to": to };
  const sets = ["#st = :to"];
  const removes = [];
  if (INDEXED_STATUSES.has(to)) {
    sets.push("GSI1PK = :g1");
    values[":g1"] = `SIGNUPSTATUS#${to}`;
  } else {
    removes.push("GSI1PK", "GSI1SK");
  }
  Object.entries(set).forEach(([k, v], n) => {
    sets.push(`#k${n} = :v${n}`);
    names[`#k${n}`] = k;
    values[`:v${n}`] = v;
  });
  const fromList = from.map((f, n) => {
    values[`:f${n}`] = f;
    return `:f${n}`;
  });
  return {
    Update: {
      TableName: TABLE,
      Key: signupKey(taskId, userId),
      UpdateExpression:
        `SET ${sets.join(", ")}` +
        (removes.length ? ` REMOVE ${removes.join(", ")}` : ""),
      ConditionExpression: `#st IN (${fromList.join(", ")})`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    },
  };
}

const taskSlotUpdate = (taskId, delta) => ({
  Update: {
    TableName: TABLE,
    Key: taskKey(taskId),
    UpdateExpression: "ADD #fs :d",
    ConditionExpression: delta < 0 ? "#fs > :zero" : undefined,
    ExpressionAttributeNames: { "#fs": "filledSlots" },
    ExpressionAttributeValues:
      delta < 0 ? { ":d": delta, ":zero": 0 } : { ":d": delta },
  },
});

// Poeng: atomisk saldo + loggrad + månedsteller (til månedens frivillige/topplisten).
// `streak` (valgfri) oppdaterer streak-feltene på brukeren i samme operasjon.
function pointsOps({
  userId,
  delta,
  basePoints = delta,
  multiplier = 1,
  reason,
  givenBy,
  taskId,
  streak,
}) {
  const ts = now();
  const sets = ["createdAt = if_not_exists(createdAt, :ts)"];
  const values = { ":ts": ts, ":d": delta };
  if (streak) {
    sets.push(
      "attendanceStreak = :sv",
      "lastStreakWeek = :sw",
      "lastStreakMonday = :sm",
    );
    values[":sv"] = streak.value;
    values[":sw"] = streak.week;
    values[":sm"] = streak.monday;
    if (streak.freeSkipQuarter) {
      sets.push("freeSkipQuarter = :fq", "freeSkipsUsed = :fu");
      values[":fq"] = streak.freeSkipQuarter;
      values[":fu"] = streak.freeSkipsUsed;
    }
  }
  const update = {
    Update: {
      TableName: TABLE,
      Key: userKey(userId),
      UpdateExpression: `SET ${sets.join(", ")} ADD #pts :d, totalEarned :d`,
      ExpressionAttributeNames: { "#pts": "points" },
      ExpressionAttributeValues: values,
    },
  };
  if (delta < 0) {
    update.Update.ConditionExpression = "#pts >= :min";
    update.Update.ExpressionAttributeValues[":min"] = -delta;
  }
  const ops = [update];
  if (delta !== 0) {
    ops.push({
      Put: {
        TableName: TABLE,
        Item: {
          PK: `USER#${userId}`,
          SK: `LOG#${ts}#${randomUUID()}`,
          entity: "LOG",
          delta,
          basePoints,
          multiplier,
          reason,
          givenBy,
          taskId,
          createdAt: ts,
        },
      },
    });
    ops.push({
      Update: {
        TableName: TABLE,
        Key: { PK: `MONTH#${todayOslo().slice(0, 7)}`, SK: `USER#${userId}` },
        UpdateExpression: "SET userId = :u ADD earned :d",
        ExpressionAttributeValues: { ":u": userId, ":d": delta },
      },
    });
  }
  return ops;
}

/* ============================================================
 * Visning: oppgaveliste og «mine oppgaver»
 * ============================================================ */

const MY_STATUS_TEXT = {
  active: "✅ Du er påmeldt",
  waitlist: "🕒 Du står på venteliste",
  submitted: "📤 Venter på godkjenning",
  done: "🏅 Fullført av deg",
};

// Alle kan melde seg på en oppgave. Den som først ferdigmelder (og blir godkjent), får poengene.
function taskLine(t, myStatus) {
  const n = t.filledSlots ?? 0;
  const parts = [
    `**${t.title}**`,
    SIZES[t.size] ?? t.size,
    `${t.points} poeng`,
    t.claimedBy ? "📤 ferdigmeldt, venter på godkjenning" : `${n} påmeldt`,
  ];
  if (t.deadline) parts.push(`frist ${fmtDeadline(t)}`);
  if (t.photoRequired) parts.push("📸 krever bilde");
  if (t.noteRequired) parts.push("💬 krever kommentar");
  let line = parts.join(" · ");
  if (t.description) line += `\n> ${t.description.slice(0, 80)}`;
  if (myStatus && MY_STATUS_TEXT[myStatus])
    line += `\n${MY_STATUS_TEXT[myStatus]}`;
  return line;
}

async function renderTaskList(userId, notice = "") {
  const r = await db.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :p",
      ExpressionAttributeValues: { ":p": "TASKSTATUS#open" },
      Limit: MAX_LIST + 1,
    }),
  );
  const all = r.Items ?? [];
  const tasks = all.slice(0, MAX_LIST);
  const more = all.length > MAX_LIST;

  if (!tasks.length) {
    return {
      content: notice,
      embeds: [
        {
          title: "Ledige oppgaver",
          description:
            "Ingen ledige oppgaver akkurat nå 🎉 Sjekk igjen litt senere!",
          color: 0x5865f2,
        },
      ],
      components: [],
    };
  }

  const mine = new Map(
    (
      await userSignups(userId, ["active", "waitlist", "submitted", "done"])
    ).map((s) => [s.taskId, s.status]),
  );

  const buttons = tasks
    .filter((t) => !mine.has(t.id) && !t.claimedBy)
    .map((t) => button(1, `🙋 Meld meg på: ${t.title}`, `signup:${t.id}`));

  let description = tasks.map((t) => taskLine(t, mine.get(t.id))).join("\n\n");
  if (more)
    description += "\n\n…og flere. De dukker opp når noen blir ferdige.";

  return {
    content: notice,
    embeds: [
      {
        title: "Ledige oppgaver",
        description: description.slice(0, 4000),
        color: 0x5865f2,
        footer: {
          text: "Alle kan melde seg på. Den som først ferdigmelder med /ferdig, får poengene.",
        },
      },
    ],
    components: actionRows(buttons),
  };
}

async function renderMine(userId, notice = "") {
  const [signups, settings] = await Promise.all([
    userSignups(userId, ["active", "waitlist", "submitted"]),
    loadSettings(),
  ]);
  const tasks = await getTasks(signups.map((s) => s.taskId));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const shown = signups.filter((s) => byId.has(s.taskId)).slice(0, MAX_LIST);

  if (!shown.length) {
    return {
      content: notice,
      embeds: [
        {
          title: "Mine oppgaver",
          description:
            "Du har ingen aktive oppgaver. Se hva som er ledig med `/oppgaver` 🙂",
          color: 0x57f287,
        },
      ],
      components: [],
    };
  }

  const lines = shown.map((s) => {
    const t = byId.get(s.taskId);
    const when =
      (t.deadline ? ` · frist ${fmtDeadline(t)}` : "") +
      (t.photoRequired ? " · 📸 krever bilde" : "") +
      (t.noteRequired ? " · 💬 krever kommentar" : "");
    const taken =
      s.status === "active" && t.claimedBy && t.claimedBy !== userId
        ? "\n⏳ Noen andre har ferdigmeldt denne. Blir den ikke godkjent, kan du fortsatt ta den."
        : "";
    return `**${t.title}** · ${t.points} poeng${when}\n${MY_STATUS_TEXT[s.status]}${taken}`;
  });

  const buttons = shown
    .filter((s) => s.status !== "submitted")
    .map((s) => {
      const t = byId.get(s.taskId);
      return button(
        2,
        s.status === "waitlist"
          ? `Forlat ventelisten: ${t.title}`
          : `Slipp: ${t.title}`,
        `drop:${t.id}`,
      );
    });

  const activeN = shown.filter((s) => s.status === "active").length;
  const limit =
    settings.maxActiveTasks > 0
      ? `${activeN}/${settings.maxActiveTasks}`
      : `${activeN}`;

  return {
    content: notice,
    embeds: [
      {
        title: "Mine oppgaver",
        description: lines.join("\n\n").slice(0, 4000),
        color: 0x57f287,
        footer: { text: `Aktive oppgaver: ${limit}. Ferdig? Bruk /ferdig.` },
      },
    ],
    components: actionRows(buttons),
  };
}

/* ============================================================
 * Påmelding, venteliste og slipp
 * ============================================================ */

async function signUp(taskId, userId) {
  const paused = await pauseOf(userId);
  if (paused) return pauseText(paused);
  const task = await getTask(taskId);
  if (!task || task.status !== "open")
    return "Den oppgaven finnes ikke lenger eller er ikke åpen.";
  if (task.claimedBy && task.claimedBy !== userId)
    return "Noen har allerede ferdigmeldt den oppgaven og venter på godkjenning. Blir den ikke godkjent, åpner den seg igjen.";

  const existing = await getSignup(taskId, userId);
  if (existing && !["dropped", "cancelled"].includes(existing.status)) {
    if (existing.status === "waitlist")
      return "Du står allerede på ventelisten for den.";
    if (existing.status === "done")
      return "Du har allerede fullført den oppgaven 🏅";
    return "Du er allerede påmeldt den oppgaven 🙂";
  }

  const ts = now();
  const putCondition = {
    ConditionExpression: "attribute_not_exists(PK) OR #st IN (:d, :c)",
    ExpressionAttributeNames: { "#st": "status" },
    ExpressionAttributeValues: { ":d": "dropped", ":c": "cancelled" },
  };

  {
    const settings = await loadSettings();
    if (settings.maxActiveTasks > 0) {
      const n = await activeCount(userId);
      if (n >= settings.maxActiveTasks) {
        return `Du har allerede ${n} aktive oppgaver (maks ${settings.maxActiveTasks}). Ferdigmeld eller slipp en først, så er det plass til en ny 🙂`;
      }
    }

    const r = await transact([
      {
        Update: {
          TableName: TABLE,
          Key: taskKey(taskId),
          UpdateExpression: "ADD #fs :one", // antall påmeldte (ingen øvre grense)
          ConditionExpression: "#st = :open",
          ExpressionAttributeNames: { "#fs": "filledSlots", "#st": "status" },
          ExpressionAttributeValues: { ":one": 1, ":open": "open" },
        },
      },
      {
        Put: {
          TableName: TABLE,
          Item: signupItem(taskId, userId, "active", ts),
          ...putCondition,
        },
      },
    ]);
    if (r.ok) {
      const dl = task.deadline ? ` Fristen er ${fmtDeadline(task)}.` : "";
      const others = task.filledSlots ?? 0;
      const race = others
        ? ` ${others} ${others === 1 ? "annen" : "andre"} er også påmeldt, og den som først ferdigmelder, får poengene.`
        : "";
      await withTimeout(refreshTaskAnnouncement(taskId), 1200);
      return `🙌 Du er påmeldt **${task.title}**!${dl}${race} Når du er ferdig, bruker du \`/ferdig\`.`;
    }
    if (failedAt(r, 1)) return "Du er allerede påmeldt den oppgaven 🙂";
    return "Den oppgaven er ikke åpen lenger.";
  }
}

// Finn eldste på venteliste som har plass til flere aktive oppgaver
async function nextWaitlisted(taskId, settings) {
  const waiting = await queryAll({
    KeyConditionExpression: "PK = :p AND begins_with(SK, :s)",
    FilterExpression: "#st = :w",
    ExpressionAttributeNames: { "#st": "status" },
    ExpressionAttributeValues: {
      ":p": `TASK#${taskId}`,
      ":s": "SIGNUP#",
      ":w": "waitlist",
    },
  });
  waiting.sort((a, b) => a.signedUpAt.localeCompare(b.signedUpAt));
  for (const w of waiting) {
    if (
      settings.maxActiveTasks > 0 &&
      (await activeCount(w.userId)) >= settings.maxActiveTasks
    )
      continue;
    return w;
  }
  return null;
}

async function dropSignup(taskId, userId, { via } = {}) {
  const signup = await getSignup(taskId, userId);
  if (!signup || !["active", "waitlist"].includes(signup.status))
    return { ok: false, notice: "Du er ikke påmeldt den oppgaven (lenger)." };

  const task = await getTask(taskId);
  const title = task?.title ?? "oppgaven";
  const ts = now();
  const extra = {
    droppedAt: ts,
    ...(via === "checkin" ? { checkinAnswer: "dropped" } : {}),
  };

  if (signup.status === "waitlist") {
    const r = await transact([
      signupUpdate(taskId, userId, ["waitlist"], "dropped", extra),
    ]);
    return r.ok
      ? {
          ok: true,
          title,
          notice: `👋 Du er tatt av ventelisten for **${title}**.`,
        }
      : { ok: false, notice: "Du er ikke på ventelisten (lenger)." };
  }

  const settings = await loadSettings();
  let promoted = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const cand = attempt < 2 ? await nextWaitlisted(taskId, settings) : null;
    const items = [signupUpdate(taskId, userId, ["active"], "dropped", extra)];
    if (cand) {
      // Plassen går direkte videre til neste på ventelisten (filledSlots uendret)
      items.push(
        signupUpdate(taskId, cand.userId, ["waitlist"], "active", {
          signedUpAt: ts,
          GSI1SK: ts,
          GSI2SK: `SIGNUP#${ts}`,
        }),
      );
    } else {
      items.push(taskSlotUpdate(taskId, -1));
    }
    const r = await transact(items);
    if (r.ok) {
      promoted = cand;
      break;
    }
    if (failedAt(r, 0))
      return { ok: false, notice: "Du er ikke påmeldt den oppgaven (lenger)." };
    // ellers endret ventelisten seg underveis → prøv igjen
    if (attempt === 2)
      return {
        ok: false,
        notice: "Noe skjedde samtidig. Prøv igjen om litt 🙂",
      };
  }

  await withTimeout(refreshTaskAnnouncement(taskId), 1200);
  if (promoted) {
    await tryDM(promoted.userId, {
      content: `🎉 Det ble ledig plass! Du har fått plassen på **${title}**. Bruk \`/mine-oppgaver\` for å se den, og \`/ferdig\` når du er ferdig.`,
    });
  }
  return {
    ok: true,
    title,
    notice: `👋 Du slapp **${title}**. Takk for at du ga beskjed!`,
  };
}

/* ============================================================
 * Ferdigmelding og godkjenning
 * ============================================================ */

/* ---------- Oppgaver legges ut i #frivillig ---------- */

// Nevner Frivillig-rollen i en ny melding hvis innstillingen er på. Redigeringer varsler aldri på nytt.
function rolePing(settings, key) {
  const role = settings?.volunteerRoleId;
  if (!role || settings[key] !== 1 || isQuiet(settings)) return {};
  return { content: `<@&${role}>`, allowed_mentions: { roles: [role] } };
}

// Meldingen for en oppgave i #frivillig. state: "open" | "done" | "deleted"
// signed: bruker-ID-er som er påmeldt (vises med navn, uten å varsle noen)
function taskAnnouncement(task, state = "open", by = null, signed = []) {
  const lines = [];
  if (task.description) lines.push(task.description.slice(0, 1000), "");
  lines.push(
    `${SIZES[task.size] ?? task.size} · ${task.points} poeng` +
      (task.deadline ? ` · frist ${fmtDeadline(task)}` : "") +
      (task.photoRequired ? " · 📸 krever bilde (bruk `/ferdig` med bilde)" : "") +
      (task.noteRequired ? " · 💬 krever kommentar" : ""),
  );
  if (state === "open") {
    const shown = signed.slice(0, 40).map((u) => `<@${u}>`).join(", ");
    const more = signed.length > 40 ? ` og ${signed.length - 40} til` : "";
    lines.push(
      "",
      signed.length
        ? `👥 **Påmeldt (${signed.length}):** ${shown}${more}`
        : "👥 Ingen påmeldt ennå. Bli den første!",
    );
    if (task.claimedBy)
      lines.push(
        task.claimKind === "skip"
          ? `🔍 <@${task.claimedBy}>${task.claimedWith?.length ? ` og ${mentionList(task.claimedWith)}` : ""} sjekket og melder at den ikke trengs, venter på godkjenning.`
          : `📤 <@${task.claimedBy}> har ferdigmeldt${task.claimedWith?.length ? ` sammen med ${mentionList(task.claimedWith)}` : ""}, venter på godkjenning.`,
      );
  }
  const doneBy = [].concat(by ?? []);
  if (state === "done")
    lines.push("", `✅ Fullført${doneBy.length ? ` av ${mentionList(doneBy)}` : ""}. Takk!`);
  if (state === "skipped")
    lines.push(
      "",
      `✔️ Sjekket${doneBy.length ? ` av ${mentionList(doneBy)}` : ""}: ikke nødvendig denne gangen. Takk for at dere sjekket!`,
    );
  if (state === "deleted") lines.push("", "🗑️ Oppgaven er fjernet.");
  if (state === "expired") lines.push("", "⏰ Fristen gikk ut, og oppgaven er lukket.");
  if (state === "moved")
    lines.push("", `➡️ Flyttet til <#${by}>. Meld deg på og ferdigmeld der.`);
  return {
    embeds: [
      {
        title:
          state === "done" || state === "skipped"
            ? `${state === "done" ? "✅" : "✔️"} ${task.title}`
            : state === "deleted" || state === "expired"
              ? `~~${task.title}~~`
              : state === "moved"
                ? `➡️ ${task.title}`
                : `📋 Ny oppgave: ${task.title}`,
        description: lines.join("\n"),
        color: state === "open" ? 0x5865f2 : state === "done" ? 0x57f287 : state === "skipped" ? 0x95a5a6 : 0x99aab5,
        footer:
          state === "open"
            ? { text: "Alle kan melde seg på. Den som først trykker Ferdig, får poengene (og kan dele dem med de som var med)." }
            : undefined,
      },
    ],
    components:
      state === "open"
        ? [
            {
              type: 1,
              components: [
                button(1, "🙋 Meld meg på", `signup_pub:${task.id}`),
                button(3, "✅ Ferdig", `done_pub:${task.id}`),
                ...(task.canSkip
                  ? [button(2, "✔️ Ikke nødvendig", `skip_pub:${task.id}`)]
                  : []),
              ],
            },
          ]
        : [],
    allowed_mentions: { parse: [] },
  };
}

// Legger ut en ny oppgave i #frivillig og husker meldingen, så den kan oppdateres senere.
// Returnerer kanal-ID-en, eller null hvis kanalen ikke er satt eller posting feilet.
// Kanalen nye oppgaver legges ut i: oppgavekanalen, ellers kanalen for frivillige
const taskChannelOf = (settings) => settings?.taskChannelId || settings?.hubChannelId || null;

async function announceTask(task, settings, { ping = true } = {}) {
  settings = settings ?? (await loadSettings());
  const channelId = taskChannelOf(settings);
  if (!channelId) return null;
  try {
    const msg = await postToChannel(channelId, {
      ...taskAnnouncement(task, "open", null, task.signedIds ?? []),
      ...(ping ? rolePing(settings, "taskPingRole") : {}),
    });
    if (ping) await queueMorningPing(settings, "taskPingRole", channelId, task.title);
    await db
      .send(
        new UpdateCommand({
          TableName: TABLE,
          Key: taskKey(task.id),
          UpdateExpression: "SET announceChannelId = :c, announceMessageId = :m",
          ExpressionAttributeValues: { ":c": msg.channel_id, ":m": msg.id },
        }),
      )
      .catch((e) => console.warn("Kunne ikke lagre oppgavemelding-ID", e.message));
    return channelId;
  } catch (err) {
    console.warn("Kunne ikke legge ut oppgaven i #frivillig", err.message);
    return null;
  }
}

/* ---------- Frist ute: lukk og arkiver ----------
 * Timesjobben lukker åpne oppgaver der fristen har gått ut (med klokkeslett, ellers ut dagen).
 * Posten i oppgavekanalen slettes, og en kopi med «Legg ut igjen» legges i arkivkanalen.
 * Oppgaver som er ferdigmeldt og venter på godkjenning, lukkes aldri.
 */

// Sletter oppgavens post i oppgavekanalen. Går ikke det, markeres den i stedet (state: "expired"/"deleted").
async function removeTaskPost(task, fallbackState) {
  if (!task?.announceChannelId || !task?.announceMessageId) return;
  try {
    await discord(`/channels/${task.announceChannelId}/messages/${task.announceMessageId}`, { method: "DELETE" });
  } catch (err) {
    if (err.status !== 404) await updateTaskAnnouncement(task, fallbackState).catch(() => {});
  }
}

// Legger en kopi i arkivkanalen (eller admin-kanalen) og husker hvor den ligger
async function archiveTask(task, signedIds, settings, state, by) {
  const archive = settings.archiveChannelId || settings.adminChannelId;
  if (!archive) return null;
  try {
    const msg = await postToChannel(archive, archivePayload(task, signedIds, state, by));
    await db
      .send(
        new UpdateCommand({
          TableName: TABLE,
          Key: taskKey(task.id),
          UpdateExpression: "SET archiveChannelId = :c, archiveMessageId = :m, expiredSignups = :s",
          ExpressionAttributeValues: { ":c": msg.channel_id, ":m": msg.id, ":s": signedIds },
        }),
      )
      .catch(() => {});
    return msg;
  } catch (err) {
    console.warn("Kunne ikke arkivere oppgaven", err.message);
    return null;
  }
}

const deadlineMs = (t) => Date.parse(osloLocalToIso(t.deadline, t.deadlineTime ?? "23:59")) + 60000;

async function runDeadlineExpiry() {
  const settings = await loadSettings();
  if (settings.expireAtDeadline === 0) return { off: true };
  const open = await queryAll({
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1PK = :p",
    ExpressionAttributeValues: { ":p": "TASKSTATUS#open" },
  });
  const due = open.filter((t) => t.deadline && !t.claimedBy && Date.now() > deadlineMs(t));
  let closed = 0;
  for (const t of due) if (await expireTask(t, settings)) closed++;
  return { closed };
}

function archivePayload(task, signedIds, state = "expired", by) {
  const fields = [
    { name: "Poeng", value: `${task.points} (${SIZES[task.size] ?? task.size})`, inline: true },
    { name: "Frist", value: fmtDeadline(task) || "–", inline: true },
    { name: "Lagt ut", value: fmtDate(String(task.createdAt).slice(0, 10)), inline: true },
    {
      name: signedIds.length ? `Var påmeldt (${signedIds.length})` : "Påmeldt",
      value: signedIds.length ? signedIds.map((u) => `<@${u}>`).join(", ").slice(0, 1000) : "Ingen meldte seg på.",
      inline: false,
    },
  ];
  return {
    content:
      state === "reopened"
        ? `🔁 Lagt ut igjen av <@${by}>.`
        : state === "deleted"
          ? `🗑️ **${task.title}** ble slettet av <@${by}>.`
          : `⏰ Fristen gikk ut for **${task.title}**, og oppgaven er lukket.`,
    embeds: [
      {
        title: task.title,
        description: task.description || undefined,
        color: state === "reopened" ? 0x57f287 : state === "deleted" ? 0xed4245 : 0x99aab5,
        fields,
        footer: { text: task.templateId ? "Gjentakende oppgave" : "Enkeltoppgave" },
      },
    ],
    components:
      state === "reopened"
        ? []
        : [{ type: 1, components: [button(1, "🔁 Legg ut igjen", `arch_reopen:${task.id}`)] }],
    allowed_mentions: { parse: [] },
  };
}

async function expireTask(task, settings) {
  let closed;
  try {
    const r = await db.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: taskKey(task.id),
        UpdateExpression: "SET #st = :ex, expiredAt = :ts REMOVE GSI1PK, GSI1SK",
        ConditionExpression: "#st = :open AND attribute_not_exists(claimedBy)",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: { ":ex": "expired", ":open": "open", ":ts": now() },
        ReturnValues: "ALL_NEW",
      }),
    );
    closed = r.Attributes;
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return false;
    throw err;
  }

  // Avslutt påmeldinger. Uteblivelse teller (hvis slått på), og de påmeldte får en vennlig DM.
  const signups = (
    await queryAll({
      KeyConditionExpression: "PK = :p AND begins_with(SK, :s)",
      ExpressionAttributeValues: { ":p": `TASK#${task.id}`, ":s": "SIGNUP#" },
    })
  ).filter((x) => ["active", "waitlist"].includes(x.status));
  const signedIds = signups
    .sort((a, b) => (a.signedUpAt ?? "").localeCompare(b.signedUpAt ?? ""))
    .map((x) => x.userId);
  const countNoShows =
    settings.noShowLimit > 0 &&
    settings.noShowEnabledAt &&
    task.deadline >=
      new Date(settings.noShowEnabledAt).toLocaleDateString("sv-SE", { timeZone: "Europe/Oslo" });
  for (const su of signups) {
    const r = await transact([
      signupUpdate(task.id, su.userId, [su.status], "cancelled", { cancelledReason: "deadline" }),
    ]).catch(() => ({ ok: false }));
    if (!r.ok) continue;
    if (countNoShows && su.status === "active" && !su.noShowAt)
      await recordNoShow(su.userId, `TASK${task.id}`, `oppgaven «${task.title}»`, settings).catch((e) =>
        console.warn("Uteblivelse feilet", e.message),
      );
    await tryDM(su.userId, {
      content:
        `⏰ Fristen for **${task.title}** gikk ut (${fmtDeadline(task)}), så oppgaven er lukket og påmeldingen din avsluttet.\n` +
        "Ingen fare! Rekker du ikke en oppgave neste gang, trykk «Slipp» i `/mine-oppgaver` 💙",
    });
  }

  // Fjern posten fra oppgavekanalen, og legg en kopi med «Legg ut igjen» i arkivet
  await removeTaskPost(closed ?? task, "expired");
  await archiveTask(task, signedIds, settings, "expired");
  console.log("Oppgave lukket (frist ute):", task.id, task.title);
  return true;
}

// Legg en utgått oppgave ut igjen, med ny frist (eller uten). Brukes av knappen i arkivet og nettsiden.
async function reopenTask(taskId, due, userId) {
  const task = await getTask(taskId);
  if (!task || !["expired", "deleted"].includes(task.status))
    return { err: "Oppgaven er ikke lukket lenger (kanskje lagt ut igjen allerede)." };
  const names = { "#st": "status" };
  const values = {
    ":open": "open",
    ":ex": "expired",
    ":del": "deleted",
    ":g": "TASKSTATUS#open",
    ":sk": due?.date ? deadlineSortKey(due.date, due.time) : now(),
    ":z": 0,
    ":by": userId,
    ":ts": now(),
  };
  const sets = ["#st = :open", "GSI1PK = :g", "GSI1SK = :sk", "filledSlots = :z", "reopenedBy = :by", "reopenedAt = :ts"];
  const removes = ["expiredAt", "deletedAt", "deletedBy", "alertedAt", "announceChannelId", "announceMessageId", "claimedBy", "claimedWith"];
  if (due?.date) {
    sets.push("deadline = :d");
    values[":d"] = due.date;
    if (due.time) {
      sets.push("deadlineTime = :dt");
      values[":dt"] = due.time;
    } else removes.push("deadlineTime");
  } else removes.push("deadline", "deadlineTime");
  try {
    await db.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: taskKey(taskId),
        UpdateExpression: `SET ${sets.join(", ")} REMOVE ${removes.join(", ")}`,
        ConditionExpression: "#st IN (:ex, :del)",
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return { err: "Oppgaven er allerede lagt ut igjen." };
    throw err;
  }
  const fresh = await getTask(taskId);
  const posted = await announceTask(fresh);
  if (task.archiveChannelId && task.archiveMessageId)
    await discord(`/channels/${task.archiveChannelId}/messages/${task.archiveMessageId}`, {
      method: "PATCH",
      body: archivePayload({ ...task, ...fresh }, task.expiredSignups ?? [], "reopened", userId),
    }).catch(() => {});
  return {
    ok:
      `🔁 **${task.title}** er lagt ut igjen${fresh.deadline ? ` med frist ${fmtDeadline(fresh)}` : " uten frist"}.` +
      (posted ? ` Se <#${posted}>.` : ""),
  };
}

// Flytter åpne oppgaver til oppgavekanalen: legger dem ut der (uten å nevne Frivillig-rollen)
// og bytter den gamle meldingen ut med «Flyttet til #oppgaver» uten knapper.
async function relocateOpenTasks(settings) {
  const target = taskChannelOf(settings);
  if (!target) return 0;
  const open = await queryAll({
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1PK = :p",
    ExpressionAttributeValues: { ":p": "TASKSTATUS#open" },
  });
  let moved = 0;
  for (const task of open) {
    if (task.announceChannelId === target) continue;
    const signups = await queryAll({
      KeyConditionExpression: "PK = :p AND begins_with(SK, :s)",
      ExpressionAttributeValues: { ":p": `TASK#${task.id}`, ":s": "SIGNUP#" },
    });
    const signedIds = signups
      .filter((x) => ["active", "submitted"].includes(x.status))
      .sort((a, b) => (a.signedUpAt ?? "").localeCompare(b.signedUpAt ?? ""))
      .map((x) => x.userId);
    const posted = await announceTask({ ...task, signedIds }, settings, { ping: false });
    if (!posted) continue;
    if (task.announceChannelId && task.announceMessageId)
      await updateTaskAnnouncement(task, "moved", target);
    moved++;
  }
  return moved;
}

// Oppdaterer påmeldt-listen i meldingen i #frivillig (best effort, kalles etter påmelding/slipp osv.)
async function refreshTaskAnnouncement(taskId) {
  try {
    const task = await getTask(taskId);
    if (!task?.announceMessageId || task.status !== "open") return;
    const signups = await queryAll({
      KeyConditionExpression: "PK = :p AND begins_with(SK, :s)",
      ExpressionAttributeValues: { ":p": `TASK#${taskId}`, ":s": "SIGNUP#" },
    });
    const signed = signups
      .filter((x) => ["active", "submitted"].includes(x.status))
      .sort((a, b) => (a.signedUpAt ?? "").localeCompare(b.signedUpAt ?? ""))
      .map((x) => x.userId);
    await discord(`/channels/${task.announceChannelId}/messages/${task.announceMessageId}`, {
      method: "PATCH",
      body: taskAnnouncement(task, "open", null, signed),
    });
  } catch (e) {
    console.warn("Kunne ikke oppdatere påmeldt-listen", e.message);
  }
}

// Oppdaterer meldingen i #frivillig når oppgaven er fullført eller fjernet (best effort)
async function updateTaskAnnouncement(task, state, by) {
  if (!task?.announceChannelId || !task?.announceMessageId) return;
  await discord(`/channels/${task.announceChannelId}/messages/${task.announceMessageId}`, {
    method: "PATCH",
    body: taskAnnouncement(task, state, by),
  }).catch((e) => console.warn("Kunne ikke oppdatere oppgavemelding", e.message));
}

// Deler poengene likt. Resten fordeles én og én fra den som ferdigmeldte (25 på 3 = 9, 8, 8).
function sharePoints(total, n) {
  const base = Math.floor(total / n);
  const rest = total - base * n;
  return Array.from({ length: n }, (_, k) => base + (k < rest ? 1 : 0));
}

// «@a», «@a og @b», «@a, @b og @c»
function mentionList(ids) {
  const m = ids.map((u) => `<@${u}>`);
  return m.length <= 1 ? (m[0] ?? "") : `${m.slice(0, -1).join(", ")} og ${m.at(-1)}`;
}

const KEY_SKIP = "kan_være_unødvendig";
const KEY_PHOTO = "bilde_påkrevd";
const KEY_NOTE = "kommentar_påkrevd";
const NOTE_MAX = 300;
const NOTE_REQUIRED_TEXT = (title) =>
  `💬 **${title}** krever en kort kommentar. Skriv \`/ferdig\`, velg oppgaven og fyll inn \`kommentar\` (f.eks. hva du gjorde eller hvor mye det var).`;

// Skjema for kommentar (fra Ferdig-knappen, eller /ferdig uten bilde)
function noteModal(task, mode) {
  return json({
    type: 9,
    data: {
      custom_id: `fin_note:${task.id}:${mode}`,
      title: "Kommentar".slice(0, 45),
      components: [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "note",
              label: `${task.title}: hva gjorde du?`.slice(0, 45),
              style: 2,
              required: true,
              min_length: 2,
              max_length: NOTE_MAX,
              placeholder: "F.eks. hva du gjorde, hvor mye det var, eller noe lederne bør vite",
            },
          ],
        },
      ],
    },
  });
}
const PHOTO_REQUIRED_TEXT = (title, skip) =>
  `📸 **${title}** krever bilde. Skriv \`/ferdig\`, velg oppgaven${skip ? ", sett `ikke_nødvendig` til True" : ""} og legg ved et bilde i \`bilde\`. Bildet skal vise oppgaven, ikke personer.`;

// Poeng til hver som sjekket en oppgave som ikke trengtes (minst 1 hvis oppgaven gir poeng)
function skipPoints(points, pct) {
  if (!points || !pct) return 0;
  return Math.max(1, Math.round((points * pct) / 100));
}

const CLAIMED_TEXT =
  "Noen andre har allerede ferdigmeldt denne oppgaven og venter på godkjenning. Blir den ikke godkjent, kan du ferdigmelde den.";

// Åpner oppgaven for andre igjen (etter avslag eller hvis ferdigmeldingen ikke gikk gjennom)
async function releaseClaim(taskId, userId) {
  await db
    .send(
      new UpdateCommand({
        TableName: TABLE,
        Key: taskKey(taskId),
        UpdateExpression: "REMOVE claimedBy, claimedAt, claimedWith, claimKind",
        ConditionExpression: "claimedBy = :u",
        ExpressionAttributeValues: { ":u": userId },
      }),
    )
    .catch((e) => {
      if (e.name !== "ConditionalCheckFailedException")
        console.warn("Kunne ikke åpne oppgaven igjen", e.message);
    });
}

async function cmdFerdig(i, opts, userId) {
  const attachment = opts.bilde
    ? i.data.resolved?.attachments?.[opts.bilde]
    : null;
  return startFinish(
    i,
    opts.oppgave,
    userId,
    attachment,
    opts["ikke_nødvendig"] === true ? "skip" : "done",
    opts.kommentar,
  );
}

// Felles sjekk før ferdigmelding (/ferdig, Ferdig-knappen og listen over hvem som var med)
async function finishCheck(taskId, userId) {
  const signup = taskId ? await getSignup(taskId, userId) : null;
  if (!signup)
    return {
      error:
        "Du er ikke påmeldt den oppgaven. Trykk «Meld meg på» først, eller velg en av oppgavene dine fra listen i `/ferdig` 🙂",
    };
  if (signup.status === "waitlist")
    return { error: "Du står på venteliste for den, så den kan ikke ferdigmeldes ennå." };
  if (signup.status === "submitted")
    return { error: "Den er allerede ferdigmeldt og venter på godkjenning 👍" };
  if (signup.status === "done") return { error: "Den er allerede godkjent 🏅" };
  if (signup.status !== "active") return { error: "Du er ikke påmeldt den oppgaven." };

  const [task, settings] = await Promise.all([getTask(taskId), loadSettings()]);
  if (!task) return { error: "Fant ikke oppgaven." };
  if (task.status !== "open")
    return { error: "Den oppgaven er allerede fullført av noen andre." };
  if (task.claimedBy && task.claimedBy !== userId) return { error: CLAIMED_TEXT };
  const trust = settings.taskTrustMode === 1;
  if (!trust && !settings.adminChannelId)
    return {
      error: "Admin-kanalen er ikke satt opp ennå. Be en admin bruke `/innstillinger`.",
    };
  return { task, settings, trust };
}

// Visningsnavn for en liste med brukere (til nedtrekkslisten). Feiler oppslaget, brukes en reserve.
async function memberNames(guildId, ids) {
  const names = await Promise.all(
    ids.map((u) =>
      withTimeout(
        guildId
          ? discord(`/guilds/${guildId}/members/${u}`)
              .then((m) => m.nick || m.user?.global_name || m.user?.username)
              .catch(() => null)
          : Promise.resolve(null),
        1500,
      ),
    ),
  );
  return ids.map((u, k) => (names[k] || `Påmeldt ${k + 1}`).slice(0, 100));
}

const draftKey = (taskId, userId) => ({ PK: `TASK#${taskId}`, SK: `DRAFT#${userId}` });

// Steg 1: er andre påmeldt, spør hvem som var med (nedtrekksliste med bare de påmeldte). Ellers send inn.
async function startFinish(i, taskId, userId, attachment, mode = "done", note) {
  const gate = await loadSettings();
  if (!isVolunteer(i, gate)) return notVolunteerReply(gate);
  const c = await finishCheck(taskId, userId);
  if (c.error) return ephemeral(c.error);
  if (mode === "skip" && !c.task.canSkip)
    return ephemeral("Denne oppgaven kan ikke meldes som «Ikke nødvendig». Den må gjøres 🙂");
  if (attachment?.content_type && !attachment.content_type.startsWith("image/"))
    return ephemeral("Vedlegget må være et bilde.");
  if (c.task.photoRequired && !attachment?.url)
    return ephemeral(
      PHOTO_REQUIRED_TEXT(c.task.title, mode === "skip") +
        (c.task.noteRequired ? "\nDen krever også en kommentar: fyll inn `kommentar` samtidig." : ""),
    );
  note = String(note ?? "").trim().slice(0, NOTE_MAX) || undefined;
  if (c.task.noteRequired && !note) {
    // Uten bilde kan kommentaren spørres om i et skjema. Med bilde (fra /ferdig) må den skrives i kommandoen.
    if (!attachment?.url) return noteModal(c.task, mode);
    return ephemeral(NOTE_REQUIRED_TEXT(c.task.title));
  }

  const others = (
    await queryAll({
      KeyConditionExpression: "PK = :p AND begins_with(SK, :s)",
      ExpressionAttributeValues: { ":p": `TASK#${taskId}`, ":s": "SIGNUP#" },
    })
  )
    .filter((x) => x.status === "active" && x.userId !== userId)
    .sort((a, b) => (a.signedUpAt ?? "").localeCompare(b.signedUpAt ?? ""))
    .slice(0, 25)
    .map((x) => x.userId);
  if (!others.length) return submitFinish(taskId, userId, [], attachment, mode, note);

  // Husk bildet til personen har valgt hvem som var med
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...draftKey(taskId, userId),
        entity: "FINISHDRAFT",
        photoUrl: attachment?.url,
        photoWidth: attachment?.width,
        photoHeight: attachment?.height,
        photoSize: attachment?.size,
        contentType: attachment?.content_type,
        note,
        createdAt: now(),
      },
    }),
  );
  const names = await memberNames(i.guild_id, others);
  const each = skipPoints(c.task.points, c.settings.skipPointsPct);
  return ephemeral(
    mode === "skip"
      ? `**${c.task.title}**: sjekket du alene, eller sammen med noen?\n` +
          `Alle som var med, får ${each} poeng hver for at dere sjekket. Var du alene, trykk «Bare meg».`
      : `**${c.task.title}**: gjorde du den alene, eller sammen med noen?\n` +
          `Velg alle som var med, så deles de ${c.task.points} poengene likt. Gjorde du den alene, trykk «Bare meg».`,
    {
      components: [
        {
          type: 1,
          components: [
            {
              type: 3,
              custom_id: `fin_pick:${taskId}:${mode}`,
              placeholder: "Velg hvem som var med deg",
              min_values: 1,
              max_values: others.length,
              options: others.map((u, k) => ({ label: names[k], value: u })),
            },
          ],
        },
        { type: 1, components: [button(2, "Bare meg", `fin_solo:${taskId}:${mode}`)] },
      ],
    },
  );
}

// Steg 2 fra nedtrekkslisten / «Bare meg»: send inn og bytt ut spørsmålet med svaret
async function finishFromPicker(i, taskId, userId, helpers, mode = "done") {
  const gate = await loadSettings();
  if (!isVolunteer(i, gate)) return notVolunteerReply(gate);
  const draft = await getItem(draftKey(taskId, userId));
  const attachment = draft?.photoUrl
    ? {
        url: draft.photoUrl,
        width: draft.photoWidth,
        height: draft.photoHeight,
        size: draft.photoSize,
        content_type: draft.contentType,
      }
    : null;
  const resp = await submitFinish(taskId, userId, helpers, attachment, mode, draft?.note);
  await db
    .send(new DeleteCommand({ TableName: TABLE, Key: draftKey(taskId, userId) }))
    .catch(() => {});
  const data = JSON.parse(resp.body).data ?? {};
  return updateMessage({ content: data.content, embeds: data.embeds ?? [], components: [] });
}

// Selve ferdigmeldingen (med eventuelle medhjelpere som deler poengene)
async function submitFinish(taskId, userId, chosen, attachment, mode = "done", note) {
  const c = await finishCheck(taskId, userId);
  if (c.error) return ephemeral(c.error);
  const { task, settings, trust } = c;
  const skip = mode === "skip";
  if (skip && !task.canSkip)
    return ephemeral("Denne oppgaven kan ikke meldes som «Ikke nødvendig».");
  if (task.photoRequired && !attachment?.url)
    return ephemeral(PHOTO_REQUIRED_TEXT(task.title, skip));
  note = String(note ?? "").trim().slice(0, NOTE_MAX) || undefined;
  if (task.noteRequired && !note) return ephemeral(NOTE_REQUIRED_TEXT(task.title));

  const helpers = [...new Set(chosen)].filter((h) => h && h !== userId);
  if (helpers.length) {
    const hs = await Promise.all(helpers.map((h) => getSignup(taskId, h)));
    const notIn = helpers.filter((h, k) => hs[k]?.status !== "active");
    if (notIn.length)
      return ephemeral(
        `${mentionList(notIn)} er ikke påmeldt **${task.title}** lenger (eller har allerede ferdigmeldt). Prøv igjen.`,
      );
  }

  const photoUrl = attachment?.url;

  const ts = now();
  const r = await transact([
    signupUpdate(taskId, userId, ["active"], "submitted", { submittedAt: ts }),
    {
      Put: {
        TableName: TABLE,
        Item: {
          ...completionKey(taskId, userId),
          entity: "COMPLETION",
          taskId,
          userId,
          photoUrl,
          photoWidth: attachment?.width,
          photoHeight: attachment?.height,
          photoSize: attachment?.size,
          ...(helpers.length ? { helpers } : {}),
          ...(note ? { note } : {}), // kommentar fra den frivillige
          ...(skip ? { kind: "skip" } : {}), // sjekket, men ikke nødvendig
          status: "pending",
          submittedAt: ts,
        },
      },
    },
    // Den første som ferdigmelder, «låser» oppgaven til den er godkjent eller avslått
    {
      Update: {
        TableName: TABLE,
        Key: taskKey(taskId),
        UpdateExpression:
          "SET claimedBy = :u, claimedAt = :ts, claimedWith = :w, claimKind = :k",
        ConditionExpression: "#st = :open AND attribute_not_exists(claimedBy)",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":u": userId,
          ":ts": ts,
          ":open": "open",
          ":w": helpers,
          ":k": skip ? "skip" : "done",
        },
      },
    },
    // De som var med, låses også (kan ikke slippe eller ferdigmelde selv mens den venter)
    ...helpers.map((h) =>
      signupUpdate(taskId, h, ["active"], "submitted", { submittedAt: ts, sharedWith: userId }),
    ),
  ]);
  if (!r.ok)
    return ephemeral(
      failedAt(r, 2)
        ? CLAIMED_TEXT
        : helpers.some((_, k) => failedAt(r, 3 + k))
          ? "En av dem du valgte, er ikke påmeldt lenger. Prøv igjen."
          : "Noe skjedde samtidig. Prøv igjen om litt 🙂",
    );

  if (trust) return finishTrusted(task, userId, settings, photoUrl, attachment, note);
  await withTimeout(refreshTaskAnnouncement(taskId), 1000);

  try {
    const each = skipPoints(task.points, settings.skipPointsPct);
    const msg = await postToChannel(settings.adminChannelId, {
      content: skip
        ? `🔍 <@${userId}> sjekket og melder at oppgaven **ikke var nødvendig**`
        : `📥 Ny ferdigmelding fra <@${userId}>`,
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: skip ? `✔️ Ikke nødvendig: ${task.title}` : task.title,
          description: task.description?.slice(0, 300),
          color: skip ? 0x95a5a6 : 0xfee75c,
          fields: [
            {
              name: "Poeng",
              value: skip
                ? `${each} til hver (${settings.skipPointsPct} % av ${task.points})${helpers.length ? `, ${helpers.length + 1} personer` : ""}`
                : helpers.length
                  ? `${task.points} delt på ${helpers.length + 1} (${sharePoints(task.points, helpers.length + 1).join(" + ")})`
                  : String(task.points),
              inline: true,
            },
            {
              name: "Størrelse",
              value: SIZES[task.size] ?? task.size,
              inline: true,
            },
            ...(helpers.length
              ? [{ name: "Sammen med", value: mentionList(helpers), inline: false }]
              : []),
            ...(note ? [{ name: "💬 Kommentar", value: note, inline: false }] : []),
          ],
          image: photoUrl ? { url: photoUrl } : undefined,
        },
      ],
      components: [
        {
          type: 1,
          components: [
            button(3, "✅ Godkjenn", `approve:${taskId}:${userId}`),
            button(4, "❌ Avslå", `reject:${taskId}:${userId}`),
          ],
        },
      ],
    });
    await db
      .send(
        new UpdateCommand({
          TableName: TABLE,
          Key: completionKey(taskId, userId),
          UpdateExpression: "SET adminChannelId = :c, adminMessageId = :m",
          ExpressionAttributeValues: { ":c": msg.channel_id, ":m": msg.id },
        }),
      )
      .catch((e) =>
        console.warn("Kunne ikke lagre admin-melding-ID", e.message),
      );
    await keepPhoto(msg, photoUrl, attachment, settings, { taskId, userId });
  } catch (err) {
    console.error("Kunne ikke poste til admin-kanalen", err);
    // Rull tilbake slik at den frivillige kan prøve igjen
    await transact([
      signupUpdate(taskId, userId, ["submitted"], "active"),
      ...helpers.map((h) => signupUpdate(taskId, h, ["submitted"], "active")),
    ]).catch(() => {});
    await releaseClaim(taskId, userId);
    await db
      .send(
        new DeleteCommand({
          TableName: TABLE,
          Key: completionKey(taskId, userId),
        }),
      )
      .catch(() => {});
    await withTimeout(refreshTaskAnnouncement(taskId), 800);
    return ephemeral(
      "Jeg klarte ikke å varsle admin akkurat nå. Prøv igjen om litt 🙏",
    );
  }

  const photoNote = photoUrl
    ? "\n_Husk: bilder skal vise oppgaven, ikke personer._"
    : "";
  return ephemeral(
    skip
      ? `🔍 Takk for at du sjekket **${task.title}**${helpers.length ? ` sammen med ${mentionList(helpers)}` : ""}! Den er meldt som ikke nødvendig, og ${helpers.length ? "dere får" : "du får"} ${skipPoints(task.points, settings.skipPointsPct)} poeng${helpers.length ? " hver" : ""} når en admin eller leder har godkjent.${photoNote}`
      : `📤 Takk! **${task.title}** er ferdigmeldt${helpers.length ? ` sammen med ${mentionList(helpers)}, og poengene deles når den er godkjent` : ""}. En admin eller leder ser på den snart.${photoNote}`,
  );
}

// Tillitsbasert modus: ferdigmeldingen godkjennes med en gang, og admin-kanalen får bare en logglinje.
// Bildet publiseres ikke automatisk i bildekanalen, siden ingen voksen har sett det (personvern).
async function finishTrusted(task, userId, settings, photoUrl, attachment, note) {
  const r = await approveCompletion(task.id, userId, "tillit");
  if (!r.ok) return ephemeral("Noe skjedde samtidig. Prøv igjen om litt 🙂");

  await afterApproval(r, userId, { dm: false, photo: false });

  if (settings.adminChannelId) {
    await withTimeout(
      (async () => {
        const msg = await postToChannel(settings.adminChannelId, {
        content:
          (r.kind === "skip"
            ? `🔍 <@${userId}> sjekket **${task.title}**: ikke nødvendig. Fikk ${r.award.delta} poeng${awardNote(r.award)}${helperText(r)} (tillitsbasert, ingen godkjenning).\n`
            : `🤝 <@${userId}> fullførte **${task.title}** og fikk ${r.award.delta} poeng${awardNote(r.award)}${helperText(r)} (tillitsbasert, ingen godkjenning).\n`) +
          `_Noe som ikke stemmer? Rett det med \`/poeng-juster\`._`,
        allowed_mentions: { parse: [] },
        embeds:
          photoUrl || note
            ? [
                {
                  title: task.title,
                  color: 0x57f287,
                  ...(note ? { description: `💬 ${note}` } : {}),
                  ...(photoUrl ? { image: { url: photoUrl } } : {}),
                },
              ]
            : [],
        });
        await db
          .send(
            new UpdateCommand({
              TableName: TABLE,
              Key: completionKey(task.id, userId),
              UpdateExpression: "SET adminChannelId = :c, adminMessageId = :m",
              ExpressionAttributeValues: { ":c": msg.channel_id, ":m": msg.id },
            }),
          )
          .catch(() => {});
        await keepPhoto(msg, photoUrl, attachment, settings, { taskId: task.id, userId });
      })().catch((e) => console.warn("Kunne ikke logge i admin-kanalen", e.message)),
      2000,
    );
  }

  const photoNote = photoUrl
    ? "\n_Husk: bilder skal vise oppgaven, ikke personer._"
    : "";
  return ephemeral(
    r.kind === "skip"
      ? `🔍 Takk for at du sjekket **${task.title}**! Den er registrert som ikke nødvendig, og du fikk ${r.award.delta} poeng${awardNote(r.award)}${helperText(r)}.${photoNote}`
      : `🎉 Takk! **${task.title}** er registrert som ferdig, og du fikk ${r.award.delta} poeng${awardNote(r.award)}${helperText(r)}. Godt jobba!${photoNote}`,
  );
}

// « · @b fikk 8 og @c fikk 8» når poengene er delt
function helperText(r) {
  if (!r.helperAwards?.length) return "";
  return ` · ${r.helperAwards.map((h) => `<@${h.userId}> fikk ${h.award.delta}`).join(" og ")}`;
}

async function approveCompletion(taskId, userId, reviewerId) {
  const [task, completion] = await Promise.all([
    getTask(taskId),
    getItem(completionKey(taskId, userId)),
  ]);
  if (!task || !completion)
    return { ok: false, text: "Fant ikke ferdigmeldingen." };

  // Delt oppgave: poengene deles likt mellom den som ferdigmeldte og de som var med
  const helpers = completion.helpers ?? [];
  const people = [userId, ...helpers];
  const skip = completion.kind === "skip";
  // Ikke nødvendig: hver som sjekket, får sin prosent. Ellers deles poengene likt.
  const pct = skip ? (await loadSettings()).skipPointsPct : 0;
  const shares = skip
    ? people.map(() => skipPoints(task.points ?? 0, pct))
    : sharePoints(task.points ?? 0, people.length);
  const awards = await Promise.all(
    people.map((u, k) => computeAward(u, shares[k], { attendance: true })),
  );
  const award = awards[0];
  const ts = now();
  const items = [
    {
      Update: {
        TableName: TABLE,
        Key: completionKey(taskId, userId),
        UpdateExpression:
          "SET #st = :a, reviewedBy = :r, reviewedAt = :ts, GSI1PK = :wk, GSI1SK = :ts, pointsAwarded = :pts",
        ConditionExpression: "#st = :p",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":a": "approved",
          ":wk": `APPROVED#${isoWeekKey(todayOslo())}`,
          ":pts": award.delta,
          ":p": "pending",
          ":r": reviewerId,
          ":ts": ts,
        },
      },
    },
    signupUpdate(taskId, userId, ["submitted"], "done", { doneAt: ts }),
    ...helpers.map((h) => signupUpdate(taskId, h, ["submitted"], "done", { doneAt: ts })),
    {
      Update: {
        TableName: TABLE,
        Key: taskKey(taskId),
        UpdateExpression: "ADD doneCount :one",
        ExpressionAttributeValues: { ":one": 1 },
      },
    },
  ];
  people.forEach((u, k) =>
    items.push(
      ...pointsOps({
        userId: u,
        delta: awards[k].delta,
        basePoints: awards[k].basePoints,
        multiplier: awards[k].multiplier,
        streak: awards[k].streakUpdate,
        reason: skip
          ? `Sjekket, ikke nødvendig: ${task.title}`
          : `Fullført oppgave: ${task.title}${helpers.length ? ` (delt på ${people.length})` : ""}`,
        givenBy: reviewerId,
        taskId,
      }),
    ),
  );

  const r = await transact(items);
  if (!r.ok)
    return { ok: false, handled: true, text: "Denne er allerede behandlet." };

  // Den første som blir godkjent, fullfører oppgaven: lukk den og avslutt de andres påmelding
  await db
    .send(
      new UpdateCommand({
        TableName: TABLE,
        Key: taskKey(taskId),
        UpdateExpression:
          "SET #st = :done, completedBy = :u, completedWith = :w, completedAt = :ts, skipped = :sk REMOVE GSI1PK, GSI1SK",
        ConditionExpression: "#st = :open",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":done": "done",
          ":open": "open",
          ":u": userId,
          ":w": helpers,
          ":ts": ts,
          ":sk": skip,
        },
      }),
    )
    .catch((e) => {
      if (e.name !== "ConditionalCheckFailedException") throw e;
    });
  const others = await endOtherSignups(taskId, userId);

  return {
    ok: true,
    task,
    award,
    kind: skip ? "skip" : "done",
    people,
    helperAwards: helpers.map((h, k) => ({ userId: h, award: awards[k + 1] })),
    others,
    photoUrl: completion.photoUrl,
    photoMessage: completion.adminMessageId
      ? { channelId: completion.adminChannelId, messageId: completion.adminMessageId }
      : undefined,
    photoMeta: {
      width: completion.photoWidth,
      height: completion.photoHeight,
      size: completion.photoSize,
    },
  };
}

// Avslutter påmeldingen for alle andre når oppgaven er fullført. Returnerer hvem som skal få beskjed.
async function endOtherSignups(taskId, winnerId) {
  const signups = await queryAll({
    KeyConditionExpression: "PK = :p AND begins_with(SK, :s)",
    ExpressionAttributeValues: { ":p": `TASK#${taskId}`, ":s": "SIGNUP#" },
  }).catch(() => []);
  const ended = [];
  for (const s of signups) {
    if (s.userId === winnerId || !["active", "waitlist"].includes(s.status))
      continue;
    const r = await transact([
      signupUpdate(taskId, s.userId, [s.status], "cancelled", {
        cancelledReason: "completed_by_other",
      }),
    ]).catch(() => ({ ok: false }));
    if (r.ok) ended.push(s.userId);
  }
  return ended;
}

async function rejectCompletion(taskId, userId, reviewerId, comment) {
  const [task, completion] = await Promise.all([
    getTask(taskId),
    getItem(completionKey(taskId, userId)),
  ]);
  if (!task) return { ok: false, text: "Fant ikke oppgaven." };
  const helpers = completion?.helpers ?? [];
  const ts = now();
  const r = await transact([
    {
      Update: {
        TableName: TABLE,
        Key: completionKey(taskId, userId),
        UpdateExpression:
          "SET #st = :r, reviewedBy = :by, reviewedAt = :ts, #cm = :cm",
        ConditionExpression: "#st = :p",
        ExpressionAttributeNames: { "#st": "status", "#cm": "comment" },
        ExpressionAttributeValues: {
          ":r": "rejected",
          ":p": "pending",
          ":by": reviewerId,
          ":ts": ts,
          ":cm": comment || "",
        },
      },
    },
    signupUpdate(taskId, userId, ["submitted"], "active", { rejectedAt: ts }),
    ...helpers.map((h) => signupUpdate(taskId, h, ["submitted"], "active", { rejectedAt: ts })),
  ]);
  if (!r.ok)
    return { ok: false, handled: true, text: "Denne er allerede behandlet." };
  await releaseClaim(taskId, userId); // andre kan ferdigmelde den nå
  await Promise.all(
    helpers.map((h) =>
      withTimeout(
        tryDM(h, {
          content: `↩️ Ferdigmeldingen av **${task.title}** som <@${userId}> sendte inn sammen med deg, ble ikke godkjent. Du er fortsatt påmeldt.`,
        }),
        1000,
      ),
    ),
  );
  await withTimeout(refreshTaskAnnouncement(taskId), 1000);
  return { ok: true, task };
}

// Er admin/leder selv den som ferdigmeldte, eller en av dem som var med? Da kan hen ikke vurdere den.
async function isOwnCompletion(i, taskId, targetId) {
  if (isServerAdmin(i)) return false;
  const me = userOf(i).id;
  if (targetId === me) return true;
  const completion = await getItem(completionKey(taskId, targetId)).catch(() => null);
  return (completion?.helpers ?? []).includes(me);
}

// Godkjenner og lager den nye teksten til meldingen i admin-kanalen.
// Gir { payload } ved suksess, { handled: true, payload } hvis allerede behandlet, ellers { text }.
async function approveAndRender(taskId, targetId, reviewerId, embeds) {
  const r = await approveCompletion(taskId, targetId, reviewerId);
  if (!r.ok) {
    if (r.handled)
      return {
        handled: true,
        payload: {
          content: "✔️ Denne ferdigmeldingen er allerede behandlet.",
          embeds,
          components: [],
        },
      };
    return { text: r.text };
  }
  const after = await afterApproval(r, targetId);
  const photoNote = after.wantsPhoto
    ? after.queued
      ? " · 📸 bilde sendes til bildekanalen"
      : " · ⚠️ bildet ble ikke publisert (bakgrunnsjobb mangler, se oppsett)"
    : after.noChannel
      ? " · ℹ️ bildet ble ikke publisert fordi bildekanalen ikke er satt (/innstillinger)"
      : "";
  return {
    payload: {
      content: `✅ Godkjent av <@${reviewerId}> · <@${targetId}> fikk ${r.award.delta} poeng for **${r.task.title}**${r.kind === "skip" ? " (sjekket, ikke nødvendig)" : ""}${awardNote(r.award)}${helperText(r)}${photoNote}`,
      embeds,
      components: [],
      allowed_mentions: { parse: [] },
    },
  };
}

// Bakgrunnsjobb for Godkjenn-knappen: godkjenner og oppdaterer meldingen via interaction-webhooken
async function runApproveJob(p) {
  const edit = (body) =>
    discord(`/webhooks/${p.appId}/${p.token}/messages/@original`, {
      method: "PATCH",
      body: { allowed_mentions: { parse: [] }, ...body },
    }).catch((e) => console.warn("Kunne ikke oppdatere godkjenningsmeldingen", e.message));
  try {
    const res = await approveAndRender(p.taskId, p.targetId, p.reviewerId, p.embeds);
    // Allerede behandlet (dobbeltklikk, eller nytt forsøk etter en feil): vis det som står i databasen.
    // Vent litt først, så jobben som faktisk godkjente, rekker å skrive sin (mer detaljerte) tekst.
    if (res.handled) {
      await new Promise((r) => setTimeout(r, 2000));
      const c = await getItem(completionKey(p.taskId, p.targetId)).catch(() => null);
      const content =
        c?.status === "approved"
          ? `✅ Godkjent av <@${c.reviewedBy}> · <@${p.targetId}> fikk ${c.pointsAwarded ?? "?"} poeng`
          : c?.status === "rejected"
            ? `❌ Avslått av <@${c.reviewedBy}>`
            : "✔️ Denne ferdigmeldingen er allerede behandlet.";
      await edit({ content, embeds: p.embeds, components: [] });
      return { handled: true };
    }
    if (res.payload) {
      await edit(res.payload);
      return { approved: true };
    }
    await edit({
      content: `⚠️ ${res.text} Prøv igjen.`,
      embeds: p.embeds,
      components: p.components,
    });
    return { error: res.text };
  } catch (err) {
    console.error("Godkjenning feilet", err);
    await edit({
      content: "⚠️ Noe gikk galt under godkjenningen. Trykk Godkjenn igjen (det gir aldri dobbelt poeng).",
      embeds: p.embeds,
      components: p.components,
    });
    return { error: err.message };
  }
}

/* ============================================================
 * Innsjekk (EventBridge, hver time)
 * ============================================================ */

function checkinPayload(task, userId, days) {
  return {
    content:
      `Hei! 👋 Du meldte deg på **${task.title}** for ${days} dager siden. Hvordan går det?\n` +
      `Ingen stress. Du kan beholde oppgaven eller slippe den uten at det får noen konsekvenser.`,
    components: [
      {
        type: 1,
        components: [
          button(3, "Jeg beholder den", `checkin_keep:${task.id}:${userId}`),
          button(2, "Slipp oppgaven", `checkin_drop:${task.id}:${userId}`),
        ],
      },
    ],
  };
}

async function runCheckins() {
  const settings = await loadSettings();
  // Stille timer: vent med innsjekkene til første kjøring etterpå. (Før ble de lagt i DM-kø,
  // og hadde personen stengt DM, gikk innsjekken tapt i stedet for å havne i reservekanalen.)
  if (isQuiet(settings)) return { quiet: true };
  const cutoff = new Date(
    Date.now() - settings.checkinDays * 24 * 3600 * 1000,
  ).toISOString();

  const due = await queryAll({
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1PK = :p AND GSI1SK < :c",
    FilterExpression: "attribute_not_exists(checkinSentAt)",
    ExpressionAttributeValues: { ":p": "SIGNUPSTATUS#active", ":c": cutoff },
  });

  let sent = 0;
  for (const s of due) {
    // «Claim» først, så ingen får to innsjekker selv om jobben kjører parallelt
    try {
      await db.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: signupKey(s.taskId, s.userId),
          UpdateExpression: "SET checkinSentAt = :ts",
          ConditionExpression:
            "#st = :a AND attribute_not_exists(checkinSentAt)",
          ExpressionAttributeNames: { "#st": "status" },
          ExpressionAttributeValues: { ":ts": now(), ":a": "active" },
        }),
      );
    } catch (err) {
      if (err.name === "ConditionalCheckFailedException") continue;
      throw err;
    }

    const task = await getTask(s.taskId);
    if (!task) continue;
    const payload = checkinPayload(task, s.userId, settings.checkinDays);

    if (await tryDM(s.userId, payload)) {
      sent++;
      continue;
    }
    // DM stengt → reservekanal (eller admin-kanalen)
    const channel = settings.fallbackChannelId || settings.adminChannelId;
    if (!channel) {
      console.warn("Ingen reservekanal satt; innsjekk uteble for", s.userId);
      continue;
    }
    try {
      await postToChannel(channel, {
        ...payload,
        content: `<@${s.userId}> (DM er stengt, så jeg spør her)\n${payload.content}`,
        allowed_mentions: { users: [s.userId] },
      });
      sent++;
    } catch (err) {
      console.error("Reservekanal feilet", err.message);
    }
  }
  return { due: due.length, sent };
}

/* ---------- Møtepåminnelser (kjøres av timesjobben) ---------- */

// Sendes første gang timesjobben kjører innenfor vinduet, altså mellom
// meetingReminderMin og (meetingReminderMin − 60) minutter før start.
async function runMeetingReminders() {
  const settings = await loadSettings();
  const windowMin = settings.meetingReminderMin;
  if (!windowMin) return { off: true };
  if (isQuiet(settings)) return { quiet: true }; // tas av første kjøring etter stille timer, hvis møtet ikke har startet

  const nowIso = new Date().toISOString();
  const until = new Date(Date.now() + windowMin * 60000).toISOString();
  const upcoming = await queryAll({
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1PK = :p AND GSI1SK BETWEEN :a AND :b",
    FilterExpression: "attribute_not_exists(reminderSentAt)",
    ExpressionAttributeValues: { ":p": "MEETINGS", ":a": nowIso, ":b": until },
  });

  const guild = guildIdOf(settings);
  let dms = 0;
  let pings = 0;
  for (const m of upcoming) {
    // «Claim» først, så påminnelsen bare sendes én gang selv om jobben kjører parallelt
    try {
      await db.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: meetingKey(m.id),
          UpdateExpression: "SET reminderSentAt = :ts",
          ConditionExpression: "attribute_not_exists(reminderSentAt)",
          ExpressionAttributeValues: { ":ts": now() },
        }),
      );
    } catch (err) {
      if (err.name === "ConditionalCheckFailedException") continue;
      throw err;
    }

    const ts = Math.floor(Date.parse(m.startsAt) / 1000);
    const link =
      guild && m.channelId && m.messageId
        ? `https://discord.com/channels/${guild}/${m.channelId}/${m.messageId}`
        : null;
    const where = link
      ? ` i [møtemeldingen](${link})`
      : m.channelId
        ? ` i møtemeldingen i <#${m.channelId}>`
        : " i møtemeldingen";

    // DM til alle påmeldte som ikke har sjekket inn
    const { attendees } = await meetingPeople(m.id);
    const content =
      `⏰ **Påminnelse:** ${m.required ? "det obligatoriske møtet " : ""}**${m.title}** starter <t:${ts}:R> (kl. <t:${ts}:t>).\n` +
      `Husk å trykke «Jeg er her» når du kommer.\n` +
      (m.required
        ? `Kan du ikke likevel? Trykk «Kan ikke komme»${where} og skriv en kort grunn.`
        : `Kan du ikke likevel? Trykk «Meld meg av»${where}.`);
    for (const a of attendees) {
      if (a.attended) continue;
      if (await tryDM(a.userId, { content })) dms++;
    }

    // Obligatorisk: svar på møtemeldingen og nevn Frivillig-rollen, så de som ikke har svart, får beskjed
    if (
      m.required &&
      settings.meetingReminderPing === 1 &&
      settings.volunteerRoleId &&
      m.channelId
    ) {
      try {
        await postToChannel(m.channelId, {
          content:
            `⏰ <@&${settings.volunteerRoleId}> Obligatorisk møte: **${m.title}** starter <t:${ts}:R> (kl. <t:${ts}:t>).\n` +
            `Har du ikke svart ennå? Trykk «Jeg kommer» eller «Kan ikke komme» i meldingen over.`,
          allowed_mentions: { roles: [settings.volunteerRoleId] },
          ...(m.messageId
            ? { message_reference: { message_id: m.messageId, fail_if_not_exists: false } }
            : {}),
        });
        pings++;
      } catch (err) {
        console.warn("Kunne ikke poste påminnelse i kanalen", m.channelId, err.message);
      }
    }
  }
  return { meetings: upcoming.length, dms, pings };
}

async function runJob(job, event = {}) {
  switch (job) {
    case "checkin": {
      // Timesjobben: innsjekk på oppgaver og møtepåminnelser. Den ene stopper ikke den andre.
      const flushed = await flushQuiet().catch((e) => {
        console.error("Kunne ikke sende utsatte meldinger:", e);
        return { error: e.message };
      });
      const [checkins, reminders, presence, expiry] = await Promise.allSettled([
        runCheckins(),
        runMeetingReminders(),
        runPresenceAutoOut(),
        runDeadlineExpiry(),
      ]);
      for (const r of [checkins, reminders, presence, expiry])
        if (r.status === "rejected") console.error("Timesjobb feilet:", r.reason);
      return {
        flushed,
        checkins: checkins.value ?? String(checkins.reason),
        reminders: reminders.value ?? String(reminders.reason),
        presence: presence.value ?? String(presence.reason),
        expiry: expiry.value ?? String(expiry.reason),
      };
    }
    case "nightly":
      return runNightly();
    case "weekly":
      return runWeekly();
    case "monthly":
      return runMonthly();
    case "approve":
      return runApproveJob(event);
    case "keepPhoto":
      return runKeepPhoto(event).catch((err) => {
        console.error("Kunne ikke ta vare på bildet:", err);
        return { error: err.message };
      });
    case "deleteUser":
      return runDeleteUser(event);
    case "afterApproval":
      return runAfterApproval(event);
    case "taskEdited":
      return runTaskEdited(event);
    case "export":
      return runExport(event);
    case "grantRole":
      return runGrantRole(event);
    case "setup":
      return runSetup(event);
    default:
      console.log("Ukjent eller ikke-implementert jobb:", job);
      return { skipped: job };
  }
}

/* ============================================================
 * Slash-kommandoer
 * ============================================================ */

async function cmdOppgaver(i, opts, userId) {
  return message({ ...(await renderTaskList(userId)), flags: 64 });
}

async function cmdMine(i, opts, userId) {
  return message({ ...(await renderMine(userId)), flags: 64 });
}

async function cmdPoeng(i, opts, userId) {
  const [profile, settings] = await Promise.all([
    getItem(userKey(userId)),
    loadSettings(),
  ]);
  if (!profile)
    return ephemeral(
      "Du har ikke fått poeng ennå. Ta en oppgave med `/oppgaver` 💪",
    );
  const total = profile.totalEarned ?? 0;
  const level = levelFor(total, settings);
  const next = LEVELS[levelRank(level.key) + 1];
  const streak = effectiveStreak(profile, todayOslo(), settings);
  const mult = multiplierFor(streak, settings);

  const { Items: logs = [] } = await db.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :p AND begins_with(SK, :l)",
      ExpressionAttributeValues: { ":p": `USER#${userId}`, ":l": "LOG#" },
      ScanIndexForward: false,
      Limit: 5,
    }),
  );
  const recent = logs
    .map((l) => {
      const how =
        l.multiplier > 1 ? ` (${l.basePoints} × ${fmtMult(l.multiplier)})` : "";
      return `${l.delta > 0 ? "+" : ""}${l.delta}${how} · ${l.reason} · ${discordTime(l.createdAt)}`;
    })
    .join("\n");

  const lines = [
    `⭐ Du har **${profile.points ?? 0} poeng**.`,
    `🏅 Nivå: **${level.name}**${next ? ` (${Math.max(0, settings[next.min] - total)} poeng til ${next.name})` : ""}`,
    `🔥 Streak: **${streak} uke${streak === 1 ? "" : "r"}**, multiplikator **×${fmtMult(mult)}**`,
  ];
  if (profile.pausedUntil && todayOslo() < profile.pausedUntil)
    lines.push(`⏸️ Pause fra påmelding til **${fmtDate(profile.pausedUntil)}**.`);
  if (settings.noShowLimit > 0)
    lines.push(
      `_Kan du ikke likevel? Slipp oppgaven eller meld deg av møtet. ${settings.noShowLimit} uteblivelser uten beskjed gir ${settings.noShowPauseDays} dagers pause fra påmelding._`,
    );
  return ephemeral(
    lines.join("\n") + (recent ? `\n\n**Siste endringer**\n${recent}` : ""),
  );
}

async function cmdOppgaveNy(i, opts, userId) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  const size = opts["størrelse"];
  let due = null;
  if (opts.frist) {
    due = parseDeadline(opts.frist);
    if (due.error) return ephemeral(due.error);
  }
  const settings = await loadSettings();
  const points = opts.poeng ?? settings[SIZE_SETTING[size]];
  const task = buildTaskItem({
    title: opts.tittel,
    description: opts.beskrivelse,
    size,
    points,
    deadline: due?.date,
    deadlineTime: due?.time,
    createdBy: userId,
    canSkip: opts[KEY_SKIP] === true,
    photoRequired: opts[KEY_PHOTO] === true,
    noteRequired: opts[KEY_NOTE] === true,
  });
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: task,
      ConditionExpression: "attribute_not_exists(PK)",
    }),
  );

  // Legges ut i #frivillig når den er satt (uansett hvor kommandoen kjøres)
  const posted = await announceTask(task, settings);
  if (posted)
    return ephemeral(`✅ Oppgaven **${task.title}** er lagt ut i <#${posted}>.`);

  return message({
    content:
      `📋 **Ny oppgave:** ${opts.tittel}\n` +
      (opts.beskrivelse ? `> ${opts.beskrivelse.slice(0, 200)}\n` : "") +
      `${SIZES[size]} · ${points} poeng` +
      (task.deadline ? ` · frist ${fmtDeadline(task)}` : "") +
      (task.photoRequired ? " · 📸 krever bilde" : "") +
      (task.noteRequired ? " · 💬 krever kommentar" : "") +
      `\nMeld deg på med \`/oppgaver\`! Den som først ferdigmelder, får poengene.`,
  });
}

async function cmdOppgaveSlett(i, opts, userId) {
  if (!isAdmin(i)) return ephemeral(NO_ACCESS);
  const taskId = opts.oppgave;
  const task = taskId ? await getTask(taskId) : null;
  if (!task || task.status !== "open")
    return ephemeral("Velg en åpen oppgave fra listen som dukker opp.");

  try {
    await db.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: taskKey(taskId),
        UpdateExpression:
          "SET #st = :del, deletedBy = :by, deletedAt = :ts REMOVE GSI1PK, GSI1SK",
        ConditionExpression: "#st = :open",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":del": "deleted",
          ":open": "open",
          ":by": userId,
          ":ts": now(),
        },
      }),
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException")
      return ephemeral("Oppgaven er allerede fjernet eller lukket.");
    throw err;
  }

  // Avslutt påmeldinger og gi beskjed (best effort)
  const signups = await queryAll({
    KeyConditionExpression: "PK = :p AND begins_with(SK, :s)",
    ExpressionAttributeValues: { ":p": `TASK#${taskId}`, ":s": "SIGNUP#" },
  });
  const signedIds = signups
    .filter((x) => INDEXED_STATUSES.has(x.status))
    .sort((a, b) => (a.signedUpAt ?? "").localeCompare(b.signedUpAt ?? ""))
    .map((x) => x.userId);

  // Fjern posten fra oppgavekanalen, og legg en kopi med «Legg ut igjen» i arkivet
  await removeTaskPost(task, "deleted");
  const archived = await archiveTask(task, signedIds, await loadSettings(), "deleted", userId);
  let notified = 0;
  for (const s of signups.filter((x) => INDEXED_STATUSES.has(x.status))) {
    await db
      .send(
        new UpdateCommand(
          signupUpdate(taskId, s.userId, [s.status], "cancelled").Update,
        ),
      )
      .catch(() => {});
    if (
      await tryDM(s.userId, {
        content: `Oppgaven **${task.title}** er fjernet av en admin, så påmeldingen din er avsluttet. Takk likevel! 💙`,
      })
    )
      notified++;
  }
  return ephemeral(
    `🗑️ Fjernet **${task.title}**.` +
      (archived ? ` Den ligger i <#${archived.channel_id}>, der du kan legge den ut igjen.` : "") +
      (signedIds.length ? ` ${notified} påmeldte fikk beskjed på DM.` : ""),
  );
}

async function cmdPoengJuster(i, opts, userId) {
  if (!isAdmin(i)) return ephemeral(NO_ACCESS);
  const delta = opts.antall;
  if (!delta) return ephemeral("Antall kan ikke være 0.");
  const r = await transact(
    pointsOps({
      userId: opts.bruker,
      delta,
      reason: `Justering: ${opts.begrunnelse}`,
      givenBy: userId,
    }),
  );
  if (!r.ok)
    return ephemeral("Brukeren har ikke nok poeng til å trekke så mange.");
  await withTimeout(syncLevel(opts.bruker), 1500);
  const profile = await getItem(userKey(opts.bruker));
  return ephemeral(
    `✅ Justerte <@${opts.bruker}> med ${delta > 0 ? "+" : ""}${delta} poeng. Ny saldo: **${profile?.points ?? 0}**.`,
  );
}

async function cmdLogg(i, opts) {
  if (!isAdmin(i)) return ephemeral(NO_ACCESS);
  const { Items: logs = [] } = await db.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :p AND begins_with(SK, :l)",
      ExpressionAttributeValues: { ":p": `USER#${opts.bruker}`, ":l": "LOG#" },
      ScanIndexForward: false,
      Limit: 15,
    }),
  );
  if (!logs.length) return ephemeral(`Ingen poenglogg for <@${opts.bruker}>.`);
  const lines = logs.map(
    (l) =>
      `${l.delta > 0 ? "+" : ""}${l.delta} (grunnlag ${l.basePoints}, ×${l.multiplier}) · ${l.reason} · av <@${l.givenBy}> · ${discordTime(l.createdAt)}`,
  );
  return ephemeral(
    `**Siste 15 poengendringer for <@${opts.bruker}>**\n${lines.join("\n")}`.slice(
      0,
      1990,
    ),
  );
}

// Tolker og sjekker en verdi for en innstilling. Gir { value } (null = fjern) eller { error }.
// Brukes av /innstillinger og av nettsiden.
function parseSettingValue(key, raw) {
  const def = SETTING_DEFS[key];
  if (!def) return { error: "Ukjent innstilling." };
  const text = String(raw ?? "").trim();
  if (def.type === "float") {
    const normalized = text.replace(",", ".");
    if (!/^\d+(\.\d+)?$/.test(normalized))
      return { error: `${def.label}: verdien må være et tall, f.eks. 0,1.` };
    const value = Number(normalized);
    if (value < def.min || value > def.max)
      return { error: `${def.label}: verdien må være mellom ${fmtMult(def.min)} og ${fmtMult(def.max)}.` };
    return { value };
  }
  if (def.type === "int") {
    if (!/^\d+$/.test(text)) return { error: `${def.label}: verdien må være et heltall.` };
    const value = Number(text);
    if (value < def.min || value > def.max)
      return { error: `${def.label}: verdien må være mellom ${def.min} og ${def.max}.` };
    return { value };
  }
  // fjerner innstillingen (standardverdi/miljøvariabel brukes igjen)
  if (["", "ingen", "-", "av", "fjern"].includes(text.toLowerCase())) return { value: null };
  const m = text.match(/^(?:<[#@&]*)?(\d{5,25})>?$/); // ID, #kanal eller @rolle
  if (!m)
    return {
      error: `${def.label}: oppgi en ID (eller lim inn #kanal / @rolle). Skriv \`ingen\` for å fjerne innstillingen.`,
    };
  return { value: m[1] };
}

// Lagrer flere innstillinger. null fjerner innstillingen.
async function applySettings(changes) {
  const entries = Object.entries(changes);
  if (!entries.length) return;
  const names = {};
  const vals = { ":ts": now() };
  const sets = ["updatedAt = :ts"];
  const removes = [];
  entries.forEach(([k, v], n) => {
    names[`#k${n}`] = k;
    if (v === null) removes.push(`#k${n}`);
    else {
      vals[`:v${n}`] = v;
      sets.push(`#k${n} = :v${n}`);
    }
  });
  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: "CONFIG", SK: "SETTINGS" },
      UpdateExpression: `SET ${sets.join(", ")}` + (removes.length ? ` REMOVE ${removes.join(", ")}` : ""),
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: vals,
    }),
  );
  resetSettingsCache();
}

async function cmdInnstillinger(i, opts) {
  if (!isAdmin(i)) return ephemeral(NO_ACCESS);
  const settings = await loadSettings();
  const show = (key, v) => {
    const def = SETTING_DEFS[key];
    if (def.type !== "id" || !v) return v ?? "_ikke satt_";
    if (def.kind === "role") return `<@&${v}>`;
    if (def.kind === "plain") return v;
    return `<#${v}>`;
  };

  if (!opts.innstilling) {
    const lines = Object.entries(SETTING_DEFS).map(
      ([key, def]) => `• ${def.label}: **${show(key, settings[key])}**`,
    );
    return message({
      flags: 64,
      embeds: [
        {
          title: "Innstillinger",
          description:
            `${lines.join("\n")}\n\nEndre med \`/innstillinger innstilling:… verdi:…\``.slice(
              0,
              4000,
            ),
          color: 0x5865f2,
        },
      ],
    });
  }

  const def = SETTING_DEFS[opts.innstilling];
  if (!def) return ephemeral("Ukjent innstilling.");
  if (opts.verdi == null || opts.verdi === "")
    return ephemeral("Oppgi også en verdi.");

  const parsed = parseSettingValue(opts.innstilling, opts.verdi);
  if (parsed.error) return ephemeral(parsed.error);
  const value = parsed.value;

  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: { PK: "CONFIG", SK: "SETTINGS" },
      UpdateExpression:
        value === null
          ? "REMOVE #k SET updatedAt = :ts"
          : "SET #k = :v, updatedAt = :ts",
      ExpressionAttributeNames: { "#k": opts.innstilling },
      ExpressionAttributeValues:
        value === null ? { ":ts": now() } : { ":v": value, ":ts": now() },
    }),
  );
  resetSettingsCache();
  if (value === null) return ephemeral(`✅ ${def.label}: fjernet.`);
  return ephemeral(`✅ ${def.label}: **${show(opts.innstilling, value)}**`);
}

const COMMANDS = {
  oppgaver: cmdOppgaver,
  "mine-oppgaver": cmdMine,
  ferdig: cmdFerdig,
  poeng: cmdPoeng,
  "oppgave-ny": cmdOppgaveNy,
  "oppgave-slett": cmdOppgaveSlett,
  "poeng-juster": cmdPoengJuster,
  logg: cmdLogg,
  innstillinger: cmdInnstillinger,
  "mal-ny": cmdMalNy,
  "mal-liste": cmdMalListe,
  "mal-slett": cmdMalSlett,
  møte: cmdMote,
  foreslå: cmdForesla,
  "oppgave-rediger": cmdOppgaveRediger,
  eksport: cmdEksport,
  "frivillig-knapp": cmdFrivilligKnapp,
  "møtemal-ny": cmdMoteMalNy,
  "møtemal-liste": cmdMoteMalListe,
  "møtemal-slett": cmdMoteMalSlett,
  "møtemal-rediger": cmdMoteMalRediger,
  oppsett: cmdOppsett,
  "frivillig-synk": cmdFrivilligSynk,
  takk: cmdTakk,
  ide: cmdIde,
  "ny-gjest": cmdNyGjest,
  leaderboard: cmdLeaderboard,
  pause: cmdPause,
  hjelp: cmdHjelp,
  tilstede: cmdTilstede,
  "innsjekk-knapp": cmdInnsjekkKnapp,
  "slett-bruker": cmdSlettBruker,
};

async function handleCommand(i) {
  const fn = COMMANDS[i.data.name];
  if (!fn) return ephemeral("Den kommandoen kjenner jeg ikke ennå 🤔");
  const opts = Object.fromEntries(
    (i.data.options ?? []).map((o) => [o.name, o.value]),
  );
  return fn(i, opts, userOf(i).id);
}

/* ============================================================
 * Autocomplete
 * ============================================================ */

async function handleAutocomplete(i) {
  const focused = i.data.options?.find((o) => o.focused);
  const typed = String(focused?.value ?? "").toLowerCase();
  let tasks = [];

  if (i.data.name === "ferdig") {
    const signups = await userSignups(userOf(i).id, ["active"]);
    tasks = await getTasks(signups.map((s) => s.taskId));
  } else if (
    (i.data.name === "oppgave-slett" && isAdmin(i)) ||
    (i.data.name === "oppgave-rediger" && canManage(i))
  ) {
    const r = await db.send(
      new QueryCommand({
        TableName: TABLE,
        IndexName: "GSI1",
        KeyConditionExpression: "GSI1PK = :p",
        ExpressionAttributeValues: { ":p": "TASKSTATUS#open" },
        Limit: 100,
      }),
    );
    tasks = r.Items ?? [];
  }

  if (i.data.name === "mal-slett" && isAdmin(i)) {
    tasks = await listTemplates();
  }
  if (
    (i.data.name === "møtemal-slett" && isAdmin(i)) ||
    (i.data.name === "møtemal-rediger" && canManage(i))
  ) {
    tasks = await listMeetingTemplates();
  }
  if (i.data.name === "innstillinger") {
    const settingChoices = isAdmin(i)
      ? Object.entries(SETTING_DEFS)
          .filter(
            ([key, def]) =>
              def.label.toLowerCase().includes(typed) ||
              key.toLowerCase().includes(typed),
          )
          .slice(0, 25)
          .map(([key, def]) => ({ name: def.label.slice(0, 100), value: key }))
      : [];
    return json({ type: 8, data: { choices: settingChoices } });
  }

  const choices = tasks
    .filter((t) => t.title.toLowerCase().includes(typed))
    .slice(0, 25)
    .map((t) => ({ name: t.title.slice(0, 100), value: t.id }));
  return json({ type: 8, data: { choices } });
}

/* ============================================================
 * Knapper og modaler (all info ligger i custom_id)
 * ============================================================ */

async function handleComponent(i) {
  const [action, taskId, targetId] = i.data.custom_id.split(":");
  const user = userOf(i);

  switch (action) {
    case "signup": {
      const gate = await loadSettings();
      if (!isVolunteer(i, gate)) return notVolunteerReply(gate);
      const notice = await signUp(taskId, user.id);
      return updateMessage(await renderTaskList(user.id, notice));
    }

    case "done_pub": // Ferdig-knappen på oppgaven i #frivillig
      return startFinish(i, taskId, user.id, null);

    case "skip_pub": // «Ikke nødvendig» på oppgaven i #frivillig
      return startFinish(i, taskId, user.id, null, "skip");

    case "fin_pick": // valgt hvem som var med (targetId = "skip" for «Ikke nødvendig»)
      return finishFromPicker(i, taskId, user.id, i.data.values ?? [], targetId === "skip" ? "skip" : "done");

    case "fin_solo": // «Bare meg»
      return finishFromPicker(i, taskId, user.id, [], targetId === "skip" ? "skip" : "done");

    case "signup_pub": {
      // Knappen i #frivillig: svar bare til den som trykket, og la meldingen stå
      const gate = await loadSettings();
      if (!isVolunteer(i, gate)) return notVolunteerReply(gate);
      return ephemeral(await signUp(taskId, user.id));
    }

    case "drop": {
      const r = await dropSignup(taskId, user.id);
      return updateMessage(await renderMine(user.id, r.notice));
    }

    case "checkin_keep":
    case "checkin_drop": {
      if (targetId !== user.id)
        return ephemeral("Denne knappen er ikke til deg 🙂");
      const task = await getTask(taskId);
      const title = task?.title ?? "oppgaven";

      if (action === "checkin_keep") {
        try {
          await db.send(
            new UpdateCommand({
              TableName: TABLE,
              Key: signupKey(taskId, user.id),
              UpdateExpression: "SET checkinAnswer = :k",
              ConditionExpression: "#st = :a",
              ExpressionAttributeNames: { "#st": "status" },
              ExpressionAttributeValues: { ":k": "kept", ":a": "active" },
            }),
          );
        } catch (err) {
          if (err.name !== "ConditionalCheckFailedException") throw err;
          return updateMessage({
            content: `Den oppgaven er ikke aktiv lenger, så du trenger ikke gjøre noe 🙂`,
            components: [],
          });
        }
        return updateMessage({
          content: `👍 Supert, du beholder **${title}**. Si fra med \`/ferdig\` når den er gjort.`,
          components: [],
        });
      }

      const r = await dropSignup(taskId, user.id, { via: "checkin" });
      return updateMessage({
        content: r.ok
          ? `Du har sluppet **${title}**. Takk for at du ga beskjed! 💙`
          : r.notice,
        components: [],
      });
    }

    case "approve": {
      if (!canManage(i)) return ephemeral(NO_ACCESS);
      if (await isOwnCompletion(i, taskId, targetId)) return ephemeral(SELF_REVIEW);
      // Godkjenning gjør mange databasekall. Kjør den i bakgrunnen og svar Discord med en gang
      // (type 6), så knappen ikke feiler på 3-sekundersgrensen. Meldingen oppdateres når jobben er ferdig.
      const started = await dispatchAsync({
        job: "approve",
        taskId,
        targetId,
        reviewerId: user.id,
        appId: i.application_id,
        token: i.token,
        embeds: keptEmbeds(i.message),
        components: i.message?.components ?? [],
      });
      if (started) return json({ type: 6 });
      // Reserve: bakgrunnsjobb kunne ikke startes, gjør det her
      return updateMessage(
        await approveAndRender(taskId, targetId, user.id, keptEmbeds(i.message)),
      );
    }

    case "reject": {
      if (!canManage(i)) return ephemeral(NO_ACCESS);
      if (await isOwnCompletion(i, taskId, targetId)) return ephemeral(SELF_REVIEW);
      return json({
        type: 9,
        data: {
          custom_id: `reject_modal:${taskId}:${targetId}`,
          title: "Avslå ferdigmelding",
          components: [
            {
              type: 1,
              components: [
                {
                  type: 4,
                  custom_id: "comment",
                  label: "Kommentar til den frivillige (valgfri)",
                  style: 2,
                  required: false,
                  max_length: 500,
                },
              ],
            },
          ],
        },
      });
    }

    case "mt_absent": {
      const gate = await loadSettings();
      if (!isVolunteer(i, gate)) return notVolunteerReply(gate);
      return meetingAbsentModal(taskId, user.id); // taskId = møte-ID her
    }

    case "mt_join":
    case "mt_leave":
    case "mt_here": {
      if (action !== "mt_leave") {
        const gate = await loadSettings();
        if (!isVolunteer(i, gate)) return notVolunteerReply(gate);
      }
      const fn = {
        mt_join: meetingJoin,
        mt_leave: meetingLeave,
        mt_here: meetingHere,
      }[action];
      const notice = await fn(taskId, user.id); // taskId = møte-ID her
      const m = await getItem(meetingKey(taskId));
      if (m && i.message) {
        await discord(
          `/channels/${i.message.channel_id ?? i.channel_id}/messages/${i.message.id}`,
          {
            method: "PATCH",
            body: await renderMeetingFull(m),
          },
        ).catch((e) =>
          console.warn("Kunne ikke oppdatere møtemelding", e.message),
        );
      }
      return ephemeral(notice);
    }

    case "deluser": {
      if (!isAdmin(i)) return ephemeral(NO_ACCESS);
      const started = await dispatchAsync({
        job: "deleteUser",
        targetId: taskId, // bruker-ID her
        requestedBy: user.id,
        appId: i.application_id,
        token: i.token,
      });
      if (!started)
        return updateMessage({
          content:
            "Jeg klarte ikke å starte slettingen. Sjekk at Lambdaen har tillatelsen `lambda:InvokeFunction` (se SETUP.md).",
          components: [],
        });
      return updateMessage({ content: "⏳ Sletter … Denne meldingen oppdateres når jeg er ferdig.", components: [] });
    }

    case "help":
      return message(helpPayload(i, await loadSettings()));

    case "arch_reopen": {
      if (!canManage(i)) return ephemeral(NO_ACCESS);
      const t = await getTask(taskId);
      if (!t || !["expired", "deleted"].includes(t.status)) return ephemeral("Oppgaven er allerede lagt ut igjen.");
      return json({
        type: 9,
        data: {
          custom_id: `arch_reopen_modal:${taskId}`,
          title: "Legg ut igjen",
          components: [
            textInputRow("deadline", "Ny frist (ÅÅÅÅ-MM-DD TT:MM, tom = ingen)", { max_length: 20 }),
          ],
        },
      });
    }

    case "pres_in":
      return presenceCheckIn(i);

    case "pres_out":
      return presenceCheckOut(i);

    case "join_vol":
      return joinVolunteer(i);

    case "leave_vol":
      return leaveVolunteer(i);

    case "idea_use":
      if (!canManage(i)) return ephemeral(NO_ACCESS);
      return ideaOpenModal(taskId); // taskId = idé-ID her

    case "idea_arch":
      return ideaArchive(i, taskId);

    case "guest_ok":
      return guestConfirm(i, taskId); // taskId = gjest-ID her

    case "guest_no":
      return guestReject(i, taskId);

    case "sg_ok":
    case "sg_no":
      if (!canManage(i)) return ephemeral(NO_ACCESS);
      return suggestionOpenModal(action, taskId); // taskId = forslags-ID her

    default:
      return ephemeral("Jeg skjønte ikke den knappen 🤔");
  }
}

async function handleModal(i) {
  const [action, taskId, targetId] = i.data.custom_id.split(":");
  if (action === "idea_use_modal") return ideaUse(i, taskId);
  if (action === "sg_ok_modal") return suggestionApprove(i, taskId);
  if (action === "sg_no_modal") return suggestionReject(i, taskId);
  if (action === "arch_reopen_modal") {
    if (!canManage(i)) return ephemeral(NO_ACCESS);
    const raw = modalValue(i, "deadline");
    let due = null;
    if (raw) {
      due = parseDeadline(raw);
      if (due.error) return ephemeral(`${due.error} Trykk «Legg ut igjen» og prøv på nytt.`);
    }
    const r = await reopenTask(taskId, due, userOf(i).id);
    if (r.err) return ephemeral(r.err);
    const fresh = await getTask(taskId);
    return updateMessage(archivePayload(fresh, fresh.expiredSignups ?? [], "reopened", userOf(i).id));
  }
  if (action === "fin_note") {
    // Kommentar fra Ferdig-knappen (targetId = "skip" for «Ikke nødvendig»)
    const note = i.data.components?.[0]?.components?.[0]?.value ?? "";
    return startFinish(i, taskId, userOf(i).id, null, targetId === "skip" ? "skip" : "done", note);
  }
  if (action === "mt_absent_modal") {
    const meetingId = taskId;
    const reason = i.data.components?.[0]?.components?.[0]?.value?.trim() ?? "";
    const notice = await meetingAbsent(meetingId, userOf(i).id, reason);
    const m = await getItem(meetingKey(meetingId));
    if (m && i.message) {
      await discord(
        `/channels/${i.message.channel_id ?? i.channel_id}/messages/${i.message.id}`,
        { method: "PATCH", body: await renderMeetingFull(m) },
      ).catch((e) => console.warn("Kunne ikke oppdatere møtemelding", e.message));
    }
    return ephemeral(notice);
  }
  if (action !== "reject_modal") return ephemeral("Ukjent skjema.");
  const user = userOf(i);
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  if (await isOwnCompletion(i, taskId, targetId)) return ephemeral(SELF_REVIEW);

  const comment = i.data.components?.[0]?.components?.[0]?.value?.trim() ?? "";
  const r = await rejectCompletion(taskId, targetId, user.id, comment);
  if (!r.ok) {
    if (r.handled)
      return updateMessage({
        content: "✔️ Denne ferdigmeldingen er allerede behandlet.",
        embeds: keptEmbeds(i.message),
        components: [],
      });
    return ephemeral(r.text);
  }

  await tryDM(targetId, {
    content:
      `Hei! Ferdigmeldingen din for **${r.task.title}** ble ikke godkjent denne gangen.` +
      (comment ? `\n> ${comment}` : "") +
      `\nOppgaven er fortsatt din, så du kan fikse det og bruke \`/ferdig\` igjen 💙`,
  });
  return updateMessage({
    content: `❌ Avslått av <@${user.id}>${comment ? `: ${comment}` : ""}`,
    embeds: keptEmbeds(i.message),
    components: [],
  });
}

/* ============================================================
 * Fase 2: datoer (Europe/Oslo)
 * ============================================================ */

const pad = (n) => String(n).padStart(2, "0");
const INTERVALS = {
  weekly: "ukentlig",
  monthly: "månedlig",
  quarterly: "kvartalsvis",
};
const WEEKDAYS = [
  "mandag",
  "tirsdag",
  "onsdag",
  "torsdag",
  "fredag",
  "lørdag",
  "søndag",
];

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

function isoWeekday(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() || 7; // 1 = mandag … 7 = søndag
}

function isoWeekKey(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((dt - yearStart) / 86400000 + 1) / 7);
  return `${dt.getUTCFullYear()}-W${pad(week)}`;
}

function osloOffsetMinutes(utcMs) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Oslo",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const g = (t) => Number(parts.find((p) => p.type === t).value);
  const asUtc = Date.UTC(
    g("year"),
    g("month") - 1,
    g("day"),
    g("hour"),
    g("minute"),
    g("second"),
  );
  return Math.round((asUtc - utcMs) / 60000);
}

// «2026-11-20» + «18:30» (norsk tid) → ISO-streng i UTC
function osloLocalToIso(dateStr, timeStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const [hh, mm] = timeStr.split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let ms = guess - osloOffsetMinutes(guess) * 60000;
  ms = guess - osloOffsetMinutes(ms) * 60000;
  return new Date(ms).toISOString();
}

// Hvilken periode vi er i, og når oppgaven fra malen «åpner» i den perioden
function periodFor(interval, anchorDay, today) {
  const [y, m] = today.split("-").map(Number);
  if (interval === "weekly") {
    const monday = addDays(today, -(isoWeekday(today) - 1));
    return {
      key: isoWeekKey(today),
      anchorDate: addDays(monday, anchorDay - 1),
    };
  }
  if (interval === "monthly") {
    return {
      key: `${y}-${pad(m)}`,
      anchorDate: `${y}-${pad(m)}-${pad(anchorDay)}`,
    };
  }
  const q = Math.floor((m - 1) / 3);
  return {
    key: `${y}-Q${q + 1}`,
    anchorDate: `${y}-${pad(q * 3 + 1)}-${pad(anchorDay)}`,
  };
}

function describeSchedule(tpl) {
  if (tpl.interval === "weekly") return `hver ${WEEKDAYS[tpl.anchorDay - 1]}`;
  if (tpl.interval === "monthly") return `den ${tpl.anchorDay}. hver måned`;
  return `den ${tpl.anchorDay}. første måned i hvert kvartal`;
}

/* ============================================================
 * Fase 2: felles oppgavebygger, maler og automatikk
 * ============================================================ */

function buildTaskItem({
  title,
  description,
  size,
  points,
  deadline,
  deadlineTime,
  createdBy,
  templateId,
  canSkip,
  photoRequired,
  noteRequired,
}) {
  const id = randomBytes(4).toString("hex");
  const createdAt = now();
  return {
    ...taskKey(id),
    entity: "TASK",
    id,
    title,
    description,
    size,
    points,
    filledSlots: 0, // antall påmeldte
    doneCount: 0,
    deadline,
    ...(deadline && deadlineTime ? { deadlineTime } : {}),
    templateId,
    ...(canSkip ? { canSkip: true } : {}), // kan meldes «Ikke nødvendig»
    ...(photoRequired ? { photoRequired: true } : {}), // ferdigmelding må ha bilde
    ...(noteRequired ? { noteRequired: true } : {}), // ferdigmelding må ha kommentar
    status: "open",
    createdBy,
    createdAt,
    GSI1PK: "TASKSTATUS#open",
    GSI1SK: deadline ? deadlineSortKey(deadline, deadlineTime) : createdAt,
  };
}

const templateKey = (id) => ({ PK: `TEMPLATE#${id}`, SK: "META" });
const listTemplates = () =>
  queryAll({
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1PK = :p",
    ExpressionAttributeValues: { ":p": "TEMPLATES" },
  });

// Gamle, urørte oppgaver fra forrige periode fjernes når en ny åpnes
async function expireIfUntouched(taskId) {
  try {
    const r = await db.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: taskKey(taskId),
        UpdateExpression: "SET #st = :ex REMOVE GSI1PK, GSI1SK",
        ConditionExpression: "#st = :open AND #fs = :zero",
        ExpressionAttributeNames: { "#st": "status", "#fs": "filledSlots" },
        ExpressionAttributeValues: {
          ":ex": "expired",
          ":open": "open",
          ":zero": 0,
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    // Erstattes av neste periodes oppgave: fjern den gamle posten (ingen grunn til å arkivere)
    await removeTaskPost(r.Attributes, "deleted");
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") throw err;
  }
}

// Oppretter oppgave fra mal hvis perioden har startet og den ikke allerede er laget (idempotent)
async function spawnFromTemplate(tpl, today) {
  const { key, anchorDate } = periodFor(tpl.interval, tpl.anchorDay, today);
  if (today < anchorDate || tpl.lastPeriod === key) return null;

  const task = buildTaskItem({
    title: tpl.title,
    description: tpl.description,
    size: tpl.size,
    points: tpl.points,
    deadline: tpl.dueDays != null ? addDays(anchorDate, tpl.dueDays) : undefined,
    deadlineTime: tpl.dueDays != null ? tpl.dueTime : undefined,
    createdBy: "system",
    templateId: tpl.id,
    canSkip: tpl.canSkip === true,
    photoRequired: tpl.photoRequired === true,
    noteRequired: tpl.noteRequired === true,
  });
  const r = await transact([
    {
      Update: {
        TableName: TABLE,
        Key: templateKey(tpl.id),
        UpdateExpression: "SET lastPeriod = :k, lastTaskId = :t",
        ConditionExpression:
          "attribute_not_exists(lastPeriod) OR lastPeriod <> :k",
        ExpressionAttributeValues: { ":k": key, ":t": task.id },
      },
    },
    {
      Put: {
        TableName: TABLE,
        Item: task,
        ConditionExpression: "attribute_not_exists(PK)",
      },
    },
  ]);
  if (!r.ok) return null;
  if (tpl.lastTaskId) await expireIfUntouched(tpl.lastTaskId);
  await announceTask(task);
  return task;
}

async function claimJob(name, key) {
  try {
    await db.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: `JOB#${name}`, SK: "STATE" },
        UpdateExpression: "SET lastKey = :k, ranAt = :ts",
        ConditionExpression: "attribute_not_exists(lastKey) OR lastKey <> :k",
        ExpressionAttributeValues: { ":k": key, ":ts": now() },
      }),
    );
    return true;
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return false;
    throw err;
  }
}
const releaseJob = (name) =>
  db
    .send(
      new DeleteCommand({
        TableName: TABLE,
        Key: { PK: `JOB#${name}`, SK: "STATE" },
      }),
    )
    .catch(() => {});

// Varsel til admin om oppgaver ingen har tatt (én gang per oppgave)
async function untakenAlerts(settings) {
  if (!settings.untakenAlertDays || !settings.adminChannelId) return 0;
  const cutoff = new Date(
    Date.now() - settings.untakenAlertDays * 86400000,
  ).toISOString();
  const open = await queryAll({
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1PK = :p",
    ExpressionAttributeValues: { ":p": "TASKSTATUS#open" },
  });
  const stale = open.filter(
    (t) => t.filledSlots === 0 && t.createdAt < cutoff && !t.alertedAt,
  );
  const claimed = [];
  for (const t of stale) {
    try {
      await db.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: taskKey(t.id),
          UpdateExpression: "SET alertedAt = :ts",
          ConditionExpression: "attribute_not_exists(alertedAt)",
          ExpressionAttributeValues: { ":ts": now() },
        }),
      );
      claimed.push(t);
    } catch (err) {
      if (err.name !== "ConditionalCheckFailedException") throw err;
    }
  }
  if (!claimed.length) return 0;
  const lines = claimed
    .slice(0, 15)
    .map((t) => `• **${t.title}** (${t.points} poeng)`);
  await postToChannel(settings.adminChannelId, {
    content: `⏰ Ingen har tatt disse oppgavene på ${settings.untakenAlertDays} dager:\n${lines.join("\n")}\nKanskje de trenger mer poeng, en påminnelse eller en omformulering?`,
    allowed_mentions: { parse: [] },
  });
  return claimed.length;
}

async function runNightly() {
  const today = todayOslo();
  const settings = await loadSettings();
  let created = 0;
  for (const tpl of await listTemplates()) {
    if (await spawnFromTemplate(tpl, today)) created++;
  }
  let meetings = 0;
  const failed = [];
  for (const tpl of await listMeetingTemplates()) {
    const r = await spawnMeetingFromTemplate(tpl);
    if (r?.meeting) meetings++;
    else if (r?.error)
      failed.push(
        `• **${tpl.title}** i <#${meetingChannelFor(settings, tpl.channelId)}>: ${channelErrorHint(r.error)}`,
      );
  }
  if (failed.length && settings.adminChannelId) {
    await postToChannel(settings.adminChannelId, {
      content:
        `⚠️ Jeg fikk ikke lagt ut møter fra mal i natt. Jeg prøver igjen i morgen.\n${failed.join("\n")}`.slice(
          0,
          1990,
        ),
      allowed_mentions: { parse: [] },
    }).catch(() => {});
  }
  const alerts = await untakenAlerts(settings);
  const noShows = await processNoShows(settings).catch((e) => {
    console.error("Uteblivelser feilet:", e);
    return { error: e.message };
  });
  return { created, meetings, alerts, noShows };
}

async function runWeekly() {
  const today = todayOslo();
  const settings = await loadSettings();
  const channel = settings.summaryChannelId || settings.adminChannelId;
  if (!channel) return { skipped: "ingen kanal satt" };
  if (!(await claimJob("weekly", isoWeekKey(today))))
    return { skipped: "kjørte allerede" };

  try {
    const lastWeek = isoWeekKey(addDays(today, -7));
    const [done, open] = await Promise.all([
      queryAll({
        IndexName: "GSI1",
        KeyConditionExpression: "GSI1PK = :p",
        ExpressionAttributeValues: { ":p": `APPROVED#${lastWeek}` },
      }),
      queryAll({
        IndexName: "GSI1",
        KeyConditionExpression: "GSI1PK = :p",
        ExpressionAttributeValues: { ":p": "TASKSTATUS#open" },
      }),
    ]);

    const parts = [];
    const checked = done.filter((c) => c.kind === "skip"); // sjekket, men ikke nødvendig
    if (done.length) {
      const points = done.reduce((sum, c) => sum + (c.pointsAwarded ?? 0), 0);
      const finished = done.length - checked.length;
      parts.push(
        (finished
          ? `✅ **${finished}** oppgave${finished === 1 ? "" : "r"} ble fullført forrige uke`
          : "✅ Ingen oppgaver måtte gjøres forrige uke") +
          (checked.length
            ? `, og ${checked.length} ble sjekket uten at det trengtes`
            : "") +
          `, til sammen ${points} poeng. Så bra!`,
      );
      const byUser = new Map();
      for (const c of done)
        for (const u of [c.userId, ...(c.helpers ?? [])])
          byUser.set(u, (byUser.get(u) ?? 0) + 1);
      const top = [...byUser.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
      parts.push(
        `🌟 **Takk til**\n${top.map(([u, n]) => `• <@${u}> (${n} oppgave${n === 1 ? "" : "r"})`).join("\n")}`,
      );
    } else {
      parts.push(
        "Det var en rolig uke uten godkjente oppgaver. Ny uke, nye muligheter! 🙂",
      );
    }

    const remaining = open.filter((t) => !t.claimedBy);
    if (remaining.length) {
      const lines = remaining.slice(0, 10).map((t) => {
        const n = t.filledSlots ?? 0;
        return `• **${t.title}** – ${n ? `${n} påmeldt` : "ingen påmeldt ennå"}${t.deadline ? ` (frist ${fmtDeadline(t)})` : ""}`;
      });
      if (remaining.length > 10) lines.push(`…og ${remaining.length - 10} til`);
      parts.push(
        `📋 **Dette gjenstår**\n${lines.join("\n")}\nTa en med \`/oppgaver\`!`,
      );
    } else {
      parts.push("📋 Ingen åpne oppgaver igjen. Flott jobba! 🎉");
    }

    await postToChannel(channel, {
      embeds: [
        {
          title: `Ukesoppsummering (${lastWeek})`,
          description: parts.join("\n\n").slice(0, 4000),
          color: 0x5865f2,
        },
      ],
      allowed_mentions: { parse: [] },
    });
    return { done: done.length, remaining: remaining.length };
  } catch (err) {
    await releaseJob("weekly"); // la en ny kjøring prøve igjen
    throw err;
  }
}

/* ---------- Maler ---------- */

async function cmdMalNy(i, opts, userId) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  const { intervall, dag } = opts;
  if (intervall === "weekly" && (dag < 1 || dag > 7))
    return ephemeral(
      "For ukentlige maler må `dag` være 1–7 (1 = mandag, 7 = søndag).",
    );
  if (intervall !== "weekly" && (dag < 1 || dag > 28))
    return ephemeral("For månedlige og kvartalsvise maler må `dag` være 1–28.");

  const settings = await loadSettings();
  const size = opts["størrelse"];
  const id = randomBytes(4).toString("hex");
  const tpl = {
    ...templateKey(id),
    entity: "TEMPLATE",
    id,
    title: opts.tittel,
    description: opts.beskrivelse,
    size,
    points: opts.poeng ?? settings[SIZE_SETTING[size]],
    interval: intervall,
    anchorDay: dag,
    dueDays: opts.fristdager,
    ...(opts[KEY_SKIP] === true ? { canSkip: true } : {}),
    ...(opts[KEY_PHOTO] === true ? { photoRequired: true } : {}),
    ...(opts[KEY_NOTE] === true ? { noteRequired: true } : {}),
    rotation: "none", // rotasjon er ikke innført ennå
    createdBy: userId,
    createdAt: now(),
    GSI1PK: "TEMPLATES",
    GSI1SK: id,
  };
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: tpl,
      ConditionExpression: "attribute_not_exists(PK)",
    }),
  );
  const spawned = await spawnFromTemplate(tpl, todayOslo());
  return ephemeral(
    `✅ Mal **${tpl.title}** opprettet (${INTERVALS[intervall]}, ${describeSchedule(tpl)}). ` +
      (spawned
        ? "Oppgaven for denne perioden er allerede lagt ut."
        : "Første oppgave legges ut automatisk når perioden starter."),
  );
}

async function cmdMalListe(i) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  const templates = await listTemplates();
  if (!templates.length)
    return ephemeral("Ingen maler ennå. Lag en med `/mal-ny`.");
  const lines = templates.map(
    (t) =>
      `• **${t.title}** · ${INTERVALS[t.interval]}, ${describeSchedule(t)} · ${SIZES[t.size]} · ${t.points} poeng${t.photoRequired ? " · 📸 krever bilde" : ""}${t.noteRequired ? " · 💬 krever kommentar" : ""}`,
  );
  return ephemeral(`**Maler**\n${lines.join("\n")}`.slice(0, 1990));
}

async function cmdMalSlett(i, opts) {
  if (!isAdmin(i)) return ephemeral(NO_ACCESS);
  try {
    await db.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: templateKey(opts.mal),
        ConditionExpression: "attribute_exists(PK)",
      }),
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException")
      return ephemeral("Fant ikke den malen. Velg en fra listen.");
    throw err;
  }
  return ephemeral(
    "🗑️ Malen er slettet. Oppgaver som allerede er lagt ut, blir liggende.",
  );
}

/* ---------- Møter og oppmøte ---------- */

const meetingKey = (id) => ({ PK: `MEETING#${id}`, SK: "META" });
// Hvor et møte legges ut: møtekanalen hvis den er satt, ellers malens egen kanal
const meetingChannelFor = (settings, fallback) =>
  settings?.meetingChannelId || fallback || null;

// Kommende møter slås opp på starttid (brukes av påminnelsene)
const meetingIndex = (startsAt) => ({
  GSI1PK: "MEETINGS",
  GSI1SK: startsAt,
});

// Husker hvor møtemeldingen ligger, så påminnelsen kan lenke og svare på den
async function saveMeetingMessage(meetingId, msg) {
  if (!msg?.id) return;
  await db
    .send(
      new UpdateCommand({
        TableName: TABLE,
        Key: meetingKey(meetingId),
        UpdateExpression: "SET channelId = :c, messageId = :m",
        ExpressionAttributeValues: { ":c": msg.channel_id, ":m": msg.id },
      }),
    )
    .catch((e) => console.warn("Kunne ikke lagre møtemelding-ID", e.message));
}
const attendeeKey = (id, uid) => ({
  PK: `MEETING#${id}`,
  SK: `ATTENDEE#${uid}`,
});

// Deltakerliste: ✅ = har sjekket inn, 🙋 = påmeldt. Nevnes uten å pinge (allowed_mentions er tom).
function attendeeLines(attendees) {
  if (!attendees?.length) return "";
  const sorted = [...attendees].sort((a, b) =>
    a.joinedAt.localeCompare(b.joinedAt),
  );
  const shown = [];
  let len = 0;
  for (const a of sorted) {
    const line = `${a.attended ? "✅" : "🙋"} <@${a.userId}>`;
    if (len + line.length + 1 > 3000) break;
    shown.push(line);
    len += line.length + 1;
  }
  const rest = sorted.length - shown.length;
  return `\n\n**Deltakere**\n${shown.join("\n")}${rest ? `\n…og ${rest} til` : ""}`;
}

// Forfall på obligatoriske møter: hvem som ikke kan komme, med grunn (vises bare i admin-kanalen)
const absenceKey = (id, uid) => ({
  PK: `MEETING#${id}`,
  SK: `ABSENCE#${uid}`,
});

// Påmeldte og meldte forfall i ett oppslag (alt ligger i samme partisjon som møtet)
async function meetingPeople(meetingId) {
  const items = await queryAll({
    KeyConditionExpression: "PK = :p",
    ExpressionAttributeValues: { ":p": `MEETING#${meetingId}` },
  });
  return {
    attendees: items.filter((x) => x.SK.startsWith("ATTENDEE#")),
    absences: items.filter((x) => x.SK.startsWith("ABSENCE#")),
  };
}

// Henter deltakerne og bygger meldingen. Feiler henting, vises møtet uten liste.
async function renderMeetingFull(m) {
  const { attendees, absences } = await meetingPeople(m.id).catch((err) => {
    console.warn("Kunne ikke hente deltakere:", err.message);
    return { attendees: [], absences: [] };
  });
  return renderMeeting(m, attendees, absences);
}

function renderMeeting(m, attendees = [], absences = []) {
  const ts = Math.floor(Date.parse(m.startsAt) / 1000);
  const required = m.required === true;
  return {
    embeds: [
      {
        title: `📅 ${m.title}${required ? " · obligatorisk" : ""}`,
        description:
          (required
            ? "❗ **Dette møtet er obligatorisk.** Kan du ikke komme, trykk «Kan ikke komme» og skriv en kort grunn.\n\n"
            : "") +
          `🕒 <t:${ts}:F> (<t:${ts}:R>)\n` +
          `👥 ${m.slots == null ? `${m.filledSlots} påmeldt` : `${m.filledSlots} av ${m.slots} plasser er tatt`}\n` +
          `📍 ${m.attendedCount ?? 0} har sjekket inn` +
          (required ? `\n🚫 ${absences.length} har meldt forfall` : "") +
          attendeeLines(attendees),
        color: required ? 0xed4245 : 0x5865f2,
        footer: {
          text: required
            ? "Meld deg på, og sjekk inn når møtet er i gang. Grunnen for forfall ser bare lederne."
            : "Meld deg på på forhånd, og sjekk inn med knappen når møtet er i gang.",
        },
      },
    ],
    components: [
      {
        type: 1,
        components: required
          ? [
              button(1, "🙋 Jeg kommer", `mt_join:${m.id}`),
              button(2, "🚫 Kan ikke komme", `mt_absent:${m.id}`),
              button(3, "📍 Jeg er her", `mt_here:${m.id}`),
            ]
          : [
              button(1, "🙋 Meld meg på", `mt_join:${m.id}`),
              button(2, "Meld meg av", `mt_leave:${m.id}`),
              button(3, "📍 Jeg er her", `mt_here:${m.id}`),
            ],
      },
    ],
    allowed_mentions: { parse: [] },
  };
}

async function cmdMote(i, opts, userId) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  // Dato er valgfri og settes til i dag (norsk tid) hvis den utelates
  const dato = opts.dato ?? todayOslo();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dato) || Number.isNaN(Date.parse(dato)))
    return ephemeral("Bruk datoformatet ÅÅÅÅ-MM-DD, f.eks. 2026-11-20.");
  // Tillat «18:30», «9:30» og «18.30»
  const time = /^([01]?\d|2[0-3])[:.]([0-5]\d)$/.exec(opts.klokkeslett.trim());
  if (!time)
    return ephemeral("Bruk klokkeslett som TT:MM, f.eks. 18:30 (norsk tid).");
  const startsAt = osloLocalToIso(dato, `${pad(Number(time[1]))}:${time[2]}`);
  if (Date.parse(startsAt) < Date.now())
    return ephemeral(
      opts.dato
        ? "Tidspunktet er i fortiden."
        : "Det klokkeslettet har allerede vært i dag. Legg til `dato` hvis møtet er en annen dag (ÅÅÅÅ-MM-DD).",
    );

  const id = randomBytes(4).toString("hex");
  const meeting = {
    ...meetingKey(id),
    entity: "MEETING",
    id,
    title: opts.tittel,
    slots: opts.plasser ?? null, // null = ubegrenset
    required: opts.påkrevd === true,
    filledSlots: 0,
    attendedCount: 0,
    startsAt,
    createdBy: userId,
    createdAt: now(),
    ...meetingIndex(startsAt),
  };
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: meeting,
      ConditionExpression: "attribute_not_exists(PK)",
    }),
  );
  // Postes som vanlig bot-melding (ikke interaksjonssvar), så den kan redigeres senere.
  // Møtekanalen brukes hvis den er satt, ellers kanalen kommandoen ble kjørt i.
  const settings = await loadSettings();
  const channelId = meetingChannelFor(settings, i.channel_id);
  try {
    const msg = await postToChannel(channelId, {
      ...(await renderMeetingFull(meeting)),
      ...rolePing(settings, "meetingPingRole"),
    });
    await saveMeetingMessage(id, msg);
    await queueMorningPing(settings, "meetingPingRole", channelId, meeting.title);
  } catch (err) {
    console.error("Kunne ikke poste møtemelding", err.message);
    await db
      .send(new DeleteCommand({ TableName: TABLE, Key: meetingKey(id) }))
      .catch(() => {});
    return ephemeral(
      `Jeg fikk ikke postet møtet i <#${channelId}>: ${channelErrorHint(err)}`,
    );
  }
  return ephemeral(
    channelId === i.channel_id
      ? "✅ Møtet er opprettet og lagt ut i kanalen."
      : `✅ Møtet er opprettet og lagt ut i <#${channelId}>.`,
  );
}

async function meetingJoin(meetingId, userId) {
  const m = await getItem(meetingKey(meetingId));
  if (!m) return "Fant ikke møtet.";
  // Obligatoriske møter er alltid åpne, også under pause
  if (!m.required) {
    const paused = await pauseOf(userId);
    if (paused) return pauseText(paused);
  }
  const settings = await loadSettings();
  if (
    Date.now() >
    Date.parse(m.startsAt) + settings.meetingCheckinAfterMin * 60000
  )
    return "Det møtet er over 🙂";
  // Har personen meldt forfall tidligere, fjernes forfallet når hen melder seg på likevel
  const absence = m.required
    ? await getItem(absenceKey(meetingId, userId))
    : null;
  const r = await transact([
    {
      Update: {
        TableName: TABLE,
        Key: meetingKey(meetingId),
        UpdateExpression: "ADD #fs :one",
        ConditionExpression:
          "attribute_not_exists(#sl) OR #sl = :nul OR #fs < #sl",
        ExpressionAttributeNames: { "#fs": "filledSlots", "#sl": "slots" },
        ExpressionAttributeValues: { ":one": 1, ":nul": null },
      },
    },
    {
      Put: {
        TableName: TABLE,
        Item: {
          ...attendeeKey(meetingId, userId),
          entity: "ATTENDEE",
          meetingId,
          userId,
          attended: false,
          joinedAt: now(),
        },
        ConditionExpression: "attribute_not_exists(PK)",
      },
    },
    ...(absence
      ? [{ Delete: { TableName: TABLE, Key: absenceKey(meetingId, userId) } }]
      : []),
  ]);
  if (r.ok && absence) {
    const { adminChannelId } = settings;
    if (adminChannelId)
      await withTimeout(
        postToChannel(adminChannelId, {
          content: `↩️ <@${userId}> kommer likevel på **${m.title}** (<t:${Math.floor(Date.parse(m.startsAt) / 1000)}:F>). Forfallet er fjernet.`,
          allowed_mentions: { parse: [] },
        }).catch((e) => console.warn("Admin-varsel feilet", e.message)),
        1000,
      );
  }
  if (r.ok)
    return `🙌 Du er påmeldt **${m.title}**. Husk å trykke «Jeg er her» når du møter opp!`;
  if (failedAt(r, 1)) return "Du er allerede påmeldt 🙂";
  return "Møtet er fullt, beklager!";
}

async function meetingLeave(meetingId, userId) {
  const att = await getItem(attendeeKey(meetingId, userId));
  if (!att) return "Du er ikke påmeldt det møtet.";
  if (att.attended)
    return "Du har allerede sjekket inn, så du kan ikke melde deg av.";
  const r = await transact([
    {
      Delete: {
        TableName: TABLE,
        Key: attendeeKey(meetingId, userId),
        ConditionExpression:
          "attribute_exists(PK) AND (attribute_not_exists(#at) OR #at = :f)",
        ExpressionAttributeNames: { "#at": "attended" },
        ExpressionAttributeValues: { ":f": false },
      },
    },
    {
      Update: {
        TableName: TABLE,
        Key: meetingKey(meetingId),
        UpdateExpression: "ADD #fs :m",
        ConditionExpression: "#fs > :zero",
        ExpressionAttributeNames: { "#fs": "filledSlots" },
        ExpressionAttributeValues: { ":m": -1, ":zero": 0 },
      },
    },
  ]);
  return r.ok
    ? "👋 Du er meldt av. Takk for beskjed!"
    : "Noe skjedde samtidig. Prøv igjen 🙂";
}

async function meetingHere(meetingId, userId) {
  const [m, attFound, settings] = await Promise.all([
    getItem(meetingKey(meetingId)),
    getItem(attendeeKey(meetingId, userId)),
    loadSettings(),
  ]);
  let att = attFound;
  if (!m) return "Fant ikke møtet.";
  const start = Date.parse(m.startsAt);
  const opens = start - settings.meetingCheckinBeforeMin * 60000;
  if (Date.now() < opens)
    return `Det er litt tidlig 🙂 Innsjekk åpner <t:${Math.floor(opens / 1000)}:R>.`;
  if (Date.now() > start + settings.meetingCheckinAfterMin * 60000)
    return "Innsjekken for det møtet er stengt.";
  // Obligatorisk møte: alle er ventet, så den som møter opp uten å ha meldt seg på, meldes på automatisk
  if (!att && m.required) {
    const joined = await meetingJoin(meetingId, userId);
    att = await getItem(attendeeKey(meetingId, userId));
    if (!att) return joined;
  }
  if (!att) return "Du må melde deg på først (knappen «Meld meg på»).";
  if (att.attended) return "Du er allerede sjekket inn ✅";

  const items = [
    {
      Update: {
        TableName: TABLE,
        Key: attendeeKey(meetingId, userId),
        UpdateExpression: "SET #at = :t, attendedAt = :ts",
        ConditionExpression:
          "attribute_exists(PK) AND (attribute_not_exists(#at) OR #at = :f)",
        ExpressionAttributeNames: { "#at": "attended" },
        ExpressionAttributeValues: { ":t": true, ":f": false, ":ts": now() },
      },
    },
    {
      Update: {
        TableName: TABLE,
        Key: meetingKey(meetingId),
        UpdateExpression: "ADD attendedCount :one",
        ExpressionAttributeValues: { ":one": 1 },
      },
    },
  ];
  const award = await computeAward(userId, settings.meetingPoints, {
    attendance: true,
  });
  items.push(
    ...pointsOps({
      userId,
      delta: award.delta,
      basePoints: award.basePoints,
      multiplier: award.multiplier,
      streak: award.streakUpdate,
      reason: `Oppmøte: ${m.title}`,
      givenBy: "system",
    }),
  );
  const r = await transact(items);
  if (!r.ok) return "Du er allerede sjekket inn ✅";
  await withTimeout(syncLevel(userId), 1500);
  return `✅ Du er sjekket inn på **${m.title}**${award.delta > 0 ? ` og fikk ${award.delta} poeng${awardNote(award)}` : ""}. Fint at du kom! 💙`;
}

/* ---------- Forfall på obligatoriske møter ---------- */

// Knappen «Kan ikke komme»: åpner et skjema der grunn er påkrevd
async function meetingAbsentModal(meetingId, userId) {
  const [m, att, absence, settings] = await Promise.all([
    getItem(meetingKey(meetingId)),
    getItem(attendeeKey(meetingId, userId)),
    getItem(absenceKey(meetingId, userId)),
    loadSettings(),
  ]);
  if (!m) return ephemeral("Fant ikke møtet.");
  if (
    Date.now() >
    Date.parse(m.startsAt) + settings.meetingCheckinAfterMin * 60000
  )
    return ephemeral("Det møtet er over 🙂");
  if (att?.attended)
    return ephemeral("Du har allerede sjekket inn, så du er jo her ✅");
  return json({
    type: 9,
    data: {
      custom_id: `mt_absent_modal:${meetingId}`,
      title: "Kan ikke komme",
      components: [
        {
          type: 1,
          components: [
            {
              type: 4,
              custom_id: "reason",
              label: "Hvorfor kan du ikke komme?",
              style: 2,
              required: true,
              min_length: 3,
              max_length: 300,
              placeholder: "F.eks. syk, skole, jobb, reise. Bare lederne ser dette.",
              ...(absence?.reason ? { value: absence.reason } : {}),
            },
          ],
        },
      ],
    },
  });
}

// Skjemaet er sendt: lagre forfallet, meld av hvis påmeldt, og gi lederne beskjed
async function meetingAbsent(meetingId, userId, reason) {
  const [m, att, previous, settings] = await Promise.all([
    getItem(meetingKey(meetingId)),
    getItem(attendeeKey(meetingId, userId)),
    getItem(absenceKey(meetingId, userId)),
    loadSettings(),
  ]);
  if (!m) return "Fant ikke møtet.";
  if (!reason || reason.length < 3)
    return "Du må skrive en kort grunn for å melde forfall.";
  if (att?.attended)
    return "Du har allerede sjekket inn, så du kan ikke melde forfall.";

  const ts = now();
  const items = [
    {
      Put: {
        TableName: TABLE,
        Item: {
          ...absenceKey(meetingId, userId),
          entity: "ABSENCE",
          meetingId,
          userId,
          reason,
          reportedAt: previous?.reportedAt ?? ts,
          updatedAt: ts,
        },
      },
    },
  ];
  if (att) {
    items.push(
      {
        Delete: {
          TableName: TABLE,
          Key: attendeeKey(meetingId, userId),
          ConditionExpression:
            "attribute_exists(PK) AND (attribute_not_exists(#at) OR #at = :f)",
          ExpressionAttributeNames: { "#at": "attended" },
          ExpressionAttributeValues: { ":f": false },
        },
      },
      {
        Update: {
          TableName: TABLE,
          Key: meetingKey(meetingId),
          UpdateExpression: "ADD #fs :m",
          ConditionExpression: "#fs > :zero",
          ExpressionAttributeNames: { "#fs": "filledSlots" },
          ExpressionAttributeValues: { ":m": -1, ":zero": 0 },
        },
      },
    );
  }
  const r = await transact(items);
  if (!r.ok) return "Noe skjedde samtidig. Prøv igjen 🙂";

  let adminNote = "";
  if (settings.adminChannelId) {
    const when = `<t:${Math.floor(Date.parse(m.startsAt) / 1000)}:F>`;
    const posted = await withTimeout(
      postToChannel(settings.adminChannelId, {
        content:
          `${previous ? "📝 Oppdatert forfall" : "🚫 Forfall"}: <@${userId}> kan ikke komme på **${m.title}** (${when}).\n` +
          `> ${reason.replace(/\n+/g, " ")}`,
        allowed_mentions: { parse: [] },
      })
        .then(() => true)
        .catch((e) => {
          console.warn("Kunne ikke poste forfall i admin-kanalen", e.message);
          return false;
        }),
      1200,
      false,
    );
    if (!posted)
      adminNote =
        "\n_(Jeg fikk ikke sendt det til lederne akkurat nå, men forfallet er lagret.)_";
  }

  return (
    `📝 Takk for beskjed! Forfallet ditt for **${m.title}** er registrert, og lederne har fått grunnen.` +
    `\nOmbestemmer du deg, trykker du bare «Jeg kommer».${adminNote}`
  );
}

/* ---------- Forslag til oppgaver ---------- */

const suggestionKey = (id) => ({ PK: `SUGGESTION#${id}`, SK: "META" });
const SIZE_ALIASES = {
  lite: "small",
  liten: "small",
  small: "small",
  middels: "medium",
  medium: "medium",
  stort: "large",
  stor: "large",
  large: "large",
};

const textInputRow = (
  custom_id,
  label,
  { style = 1, required = false, max_length, placeholder, value } = {},
) => ({
  type: 1,
  components: [
    {
      type: 4,
      custom_id,
      label,
      style,
      required,
      max_length,
      placeholder,
      value,
    },
  ],
});
const modalValue = (i, id) =>
  i.data.components
    ?.flatMap((r) => r.components)
    .find((c) => c.custom_id === id)
    ?.value?.trim() ?? "";

// «ja»/«nei» fra skjemaet. Tom = nei. Ukjent = null.
function parseYesNo(raw) {
  const v = (raw ?? "").trim().toLowerCase();
  if (["", "nei", "n", "no", "false", "0"].includes(v)) return false;
  if (["ja", "j", "yes", "y", "true", "1"].includes(v)) return true;
  return null;
}
const yesNo = (b) => (b ? "ja" : "nei");

// Feltene i et forslag som vises for admin (og i DM-en til forslagsstilleren)
function suggestionFields(sug) {
  const f = [];
  if (sug.suggestedSize) f.push({ name: "Størrelse", value: SIZES[sug.suggestedSize], inline: true });
  if (sug.suggestedPoints) f.push({ name: "Foreslåtte poeng", value: String(sug.suggestedPoints), inline: true });
  if (sug.suggestedDeadline)
    f.push({
      name: "Frist",
      value: fmtDeadline({ deadline: sug.suggestedDeadline, deadlineTime: sug.suggestedDeadlineTime }),
      inline: true,
    });
  f.push({ name: "Bilde påkrevd", value: yesNo(sug.photoRequired), inline: true });
  f.push({ name: "Kan være unødvendig", value: yesNo(sug.canSkip), inline: true });
  return f;
}

async function cmdForesla(i, opts, userId) {
  const settings = await loadSettings();
  if (!settings.adminChannelId)
    return ephemeral(
      "Admin-kanalen er ikke satt opp ennå. Be en admin bruke `/innstillinger`.",
    );
  let due = null;
  if (opts.frist?.trim()) {
    due = parseDeadline(opts.frist);
    if (due.error) return ephemeral(`${due.error} Eller la den stå tom.`);
  }
  const frist = due?.date;
  const id = randomBytes(4).toString("hex");
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        ...suggestionKey(id),
        entity: "SUGGESTION",
        id,
        title: opts.tittel,
        description: opts.beskrivelse,
        suggestedPoints: opts.poeng,
        suggestedSize: opts["størrelse"],
        suggestedDeadline: frist || undefined,
        suggestedDeadlineTime: due?.time ?? undefined,
        photoRequired: opts[KEY_PHOTO] === true,
        canSkip: opts[KEY_SKIP] === true,
        userId,
        status: "pending",
        createdAt: now(),
      },
      ConditionExpression: "attribute_not_exists(PK)",
    }),
  );
  const sugView = {
    suggestedPoints: opts.poeng,
    suggestedSize: opts["størrelse"],
    suggestedDeadline: frist || undefined,
    suggestedDeadlineTime: due?.time ?? undefined,
    photoRequired: opts[KEY_PHOTO] === true,
    canSkip: opts[KEY_SKIP] === true,
  };
  try {
    const adminMsg = await postToChannel(settings.adminChannelId, {
      content: `💡 Nytt oppgaveforslag fra <@${userId}>`,
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title: opts.tittel,
          description: opts.beskrivelse,
          color: 0xfee75c,
          fields: suggestionFields(sugView),
          footer: { text: "Du kan endre alt når du godkjenner." },
        },
      ],
      components: [
        {
          type: 1,
          components: [
            button(3, "✅ Godkjenn og publiser", `sg_ok:${id}`),
            button(4, "❌ Avslå", `sg_no:${id}`),
          ],
        },
      ],
    });
    await rememberAdminMessage(suggestionKey(id), adminMsg);
  } catch (err) {
    console.error("Kunne ikke poste forslag", err);
    await db
      .send(new DeleteCommand({ TableName: TABLE, Key: suggestionKey(id) }))
      .catch(() => {});
    return ephemeral(
      "Jeg klarte ikke å sende forslaget akkurat nå. Prøv igjen om litt 🙏",
    );
  }
  return ephemeral(
    "💡 Takk for forslaget! En admin eller leder ser på det snart.",
  );
}

async function suggestionOpenModal(action, sugId) {
  if (action === "sg_ok") {
    // Skjemaet fylles ut med det den frivillige foreslo, så admin bare trenger å justere
    const sug = await getItem(suggestionKey(sugId)).catch(() => null);
    const sizeName = { small: "lite", medium: "middels", large: "stort" }[sug?.suggestedSize];
    return json({
      type: 9,
      data: {
        custom_id: `sg_ok_modal:${sugId}`,
        title: "Godkjenn forslag",
        components: [
          textInputRow("size", "Størrelse (lite, middels eller stort)", {
            required: true,
            max_length: 10,
            value: sizeName,
          }),
          textInputRow("points", "Poeng (tom = standard for størrelsen)", {
            max_length: 5,
            value: sug?.suggestedPoints ? String(sug.suggestedPoints) : undefined,
          }),
          textInputRow("photo", "Bilde påkrevd? (ja/nei)", {
            max_length: 3,
            value: yesNo(sug?.photoRequired),
          }),
          textInputRow("skip", "Kan meldes «Ikke nødvendig»? (ja/nei)", {
            max_length: 3,
            value: yesNo(sug?.canSkip),
          }),
          textInputRow("deadline", "Frist (ÅÅÅÅ-MM-DD TT:MM, tom = ingen)", {
            max_length: 10,
            value: sug?.suggestedDeadline
              ? `${sug.suggestedDeadline}${sug.suggestedDeadlineTime ? ` ${sug.suggestedDeadlineTime}` : ""}`
              : undefined,
          }),
        ],
      },
    });
  }
  return json({
    type: 9,
    data: {
      custom_id: `sg_no_modal:${sugId}`,
      title: "Avslå forslag",
      components: [
        textInputRow("comment", "Kommentar til forslagsstiller (valgfri)", {
          style: 2,
          max_length: 500,
        }),
      ],
    },
  });
}

async function suggestionApprove(i, sugId) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  const size = SIZE_ALIASES[modalValue(i, "size").toLowerCase()];
  if (!size)
    return ephemeral(
      "Skriv lite, middels eller stort. Forslaget er ikke behandlet ennå, så trykk Godkjenn og prøv igjen.",
    );
  const settings = await loadSettings();
  const pointsRaw = modalValue(i, "points");
  if (pointsRaw && !/^\d{1,5}$/.test(pointsRaw))
    return ephemeral("Poeng må være et helt tall. Trykk Godkjenn og prøv igjen.");
  const points = pointsRaw ? Number(pointsRaw) : settings[SIZE_SETTING[size]];
  const photoRequired = parseYesNo(modalValue(i, "photo"));
  const canSkip = parseYesNo(modalValue(i, "skip"));
  if (photoRequired === null || canSkip === null)
    return ephemeral("Svar ja eller nei på «Bilde påkrevd» og «Ikke nødvendig». Trykk Godkjenn og prøv igjen.");
  const deadlineRaw = modalValue(i, "deadline");
  let deadline;
  let deadlineTime;
  if (deadlineRaw) {
    const due = parseDeadline(deadlineRaw);
    if (due.error) return ephemeral(`${due.error} Trykk Godkjenn og prøv igjen.`);
    deadline = due.date;
    deadlineTime = due.time ?? undefined;
  }

  const sug = await getItem(suggestionKey(sugId));
  if (!sug) return ephemeral("Fant ikke forslaget.");
  const reviewer = userOf(i).id;
  const task = buildTaskItem({
    title: sug.title,
    description: sug.description,
    size,
    points,
    deadline,
    deadlineTime,
    createdBy: reviewer,
    canSkip,
    photoRequired,
  });
  const r = await transact([
    {
      Update: {
        TableName: TABLE,
        Key: suggestionKey(sugId),
        UpdateExpression:
          "SET #st = :a, reviewedBy = :by, reviewedAt = :ts, taskId = :t",
        ConditionExpression: "#st = :p",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":a": "approved",
          ":p": "pending",
          ":by": reviewer,
          ":ts": now(),
          ":t": task.id,
        },
      },
    },
    {
      Put: {
        TableName: TABLE,
        Item: task,
        ConditionExpression: "attribute_not_exists(PK)",
      },
    },
  ]);
  if (!r.ok) return ephemeral("Dette forslaget er allerede behandlet.");
  await announceTask(task, settings);

  const changedPoints =
    sug.suggestedPoints && sug.suggestedPoints !== points
      ? ` Du foreslo ${sug.suggestedPoints}, og en voksen satte den til ${points}.`
      : "";
  await tryDM(sug.userId, {
    content: `🎉 Forslaget ditt **${sug.title}** ble godkjent og er lagt ut som oppgave (${points} poeng${photoRequired ? ", krever bilde" : ""}).${changedPoints} Takk for ideen!`,
  });
  const extras = [
    photoRequired && "krever bilde",
    canSkip && "kan være unødvendig",
    deadline && `frist ${fmtDeadline({ deadline, deadlineTime })}`,
  ].filter(Boolean);
  return updateMessage({
    content: `✅ Godkjent av <@${reviewer}> og publisert som oppgave (${SIZES[size]}, ${points} poeng${extras.length ? `, ${extras.join(", ")}` : ""})`,
    embeds: keptEmbeds(i.message),
    components: [],
  });
}

async function suggestionReject(i, sugId) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  const sug = await getItem(suggestionKey(sugId));
  if (!sug) return ephemeral("Fant ikke forslaget.");
  const reviewer = userOf(i).id;
  const comment = modalValue(i, "comment");
  const r = await transact([
    {
      Update: {
        TableName: TABLE,
        Key: suggestionKey(sugId),
        UpdateExpression:
          "SET #st = :r, reviewedBy = :by, reviewedAt = :ts, #cm = :cm",
        ConditionExpression: "#st = :p",
        ExpressionAttributeNames: { "#st": "status", "#cm": "comment" },
        ExpressionAttributeValues: {
          ":r": "rejected",
          ":p": "pending",
          ":by": reviewer,
          ":ts": now(),
          ":cm": comment,
        },
      },
    },
  ]);
  if (!r.ok) return ephemeral("Dette forslaget er allerede behandlet.");
  await tryDM(sug.userId, {
    content:
      `Takk for at du foreslo **${sug.title}**! Vi tar den ikke inn akkurat nå.` +
      (comment ? `\n> ${comment}` : "") +
      `\nKom gjerne med flere ideer 💙`,
  });
  return updateMessage({
    content: `❌ Avslått av <@${reviewer}>${comment ? `: ${comment}` : ""}`,
    embeds: keptEmbeds(i.message),
    components: [],
  });
}

/* ============================================================
 * Fase 3: nivåer, streak og multiplikator
 * ============================================================ */

const MONTHS = [
  "januar",
  "februar",
  "mars",
  "april",
  "mai",
  "juni",
  "juli",
  "august",
  "september",
  "oktober",
  "november",
  "desember",
];

const LEVELS = [
  { key: "recruit", name: "Rekrutt", role: "roleRecruitId" },
  {
    key: "veteran",
    name: "Veteran",
    min: "levelVeteranPoints",
    role: "roleVeteranId",
  },
  {
    key: "legend",
    name: "Legende",
    min: "levelLegendPoints",
    role: "roleLegendId",
  },
];
const levelRank = (key) => LEVELS.findIndex((l) => l.key === key);
function levelFor(total, s) {
  let current = LEVELS[0];
  for (const l of LEVELS) if (l.min && total >= s[l.min]) current = l;
  return current;
}
const fmtMult = (m) => String(m).replace(".", ",");

// Kjør noe «best effort» innen en tidsramme, så vi holder oss under Discords 3 sekunder
const withTimeout = (promise, ms, fallback = null) =>
  Promise.race([
    Promise.resolve(promise).catch((err) => {
      console.warn("withTimeout:", err.message);
      return fallback;
    }),
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);

const mondayOf = (dateStr) => addDays(dateStr, -(isoWeekday(dateStr) - 1));
const weeksBetween = (mondayA, mondayB) =>
  Math.round((Date.parse(mondayB) - Date.parse(mondayA)) / (7 * 86400000));
const maxStreakWeeks = (s) =>
  s.streakStep > 0 ? Math.ceil(s.streakMax / s.streakStep - 1e-9) : 0;

// Kvartal for en dato, f.eks. "2026-Q4"
const quarterOf = (dateStr) =>
  `${dateStr.slice(0, 4)}-Q${Math.floor((Number(dateStr.slice(5, 7)) - 1) / 3) + 1}`;

// Streaken slik den står i dag. Hver hele uke uten oppmøte tar den ned ett trinn, men de første
// tapte ukene i kvartalet kan være «frie hopp» (skole, ferie, sykdom) som ikke teller.
// skipsUsed = hvor mange frie hopp denne pausen bruker (lagres når streaken oppdateres).
function streakState(profile, today, s) {
  const quarter = quarterOf(today);
  if (!profile?.lastStreakMonday) return { streak: 0, skipsUsed: 0, quarter };
  const base = Math.min(profile.attendanceStreak ?? 0, maxStreakWeeks(s));
  const missed = Math.max(0, weeksBetween(profile.lastStreakMonday, mondayOf(today)) - 1);
  const usedBefore = profile.freeSkipQuarter === quarter ? (profile.freeSkipsUsed ?? 0) : 0;
  const available = Math.max(0, (s.streakFreeSkips ?? 0) - usedBefore);
  const skipsUsed = base > 0 ? Math.min(missed, available) : 0;
  return {
    streak: Math.max(0, base - (missed - skipsUsed)),
    skipsUsed,
    quarter,
    totalUsed: usedBefore + skipsUsed,
  };
}
const effectiveStreak = (profile, today, s) => streakState(profile, today, s).streak;

function multiplierFor(streak, s, extra = 0) {
  const m = 1 + Math.min(streak * s.streakStep, s.streakMax) + extra; // bonuser summeres
  return Math.min(s.multiplierCap, Math.round(m * 100) / 100);
}

// Regner ut multiplikator og endelige poeng, og evt. ny streak. Låses i det poengene deles ut.
async function computeAward(userId, base, { attendance }) {
  const [profile, settings] = await Promise.all([
    getItem(userKey(userId)),
    loadSettings(),
  ]);
  const today = todayOslo();
  const state = streakState(profile, today, settings);
  let streak = state.streak;
  let streakUpdate;
  if (attendance) {
    const thisMonday = mondayOf(today);
    if (profile?.lastStreakMonday !== thisMonday) {
      streak = Math.min(maxStreakWeeks(settings), streak + 1);
      streakUpdate = {
        value: streak,
        week: isoWeekKey(today),
        monday: thisMonday,
        ...(state.skipsUsed
          ? { freeSkipQuarter: state.quarter, freeSkipsUsed: state.totalUsed }
          : {}),
      };
    }
  }
  const multiplier = multiplierFor(streak, settings);
  return {
    basePoints: base,
    multiplier,
    delta: Math.round(base * multiplier),
    streakUpdate,
    streak,
  };
}

const awardNote = (a) =>
  a.multiplier > 1
    ? ` (${a.basePoints} × ${fmtMult(a.multiplier)}, streak ${a.streak} uke${a.streak === 1 ? "" : "r"})`
    : "";

// Oppdaterer nivå og Discord-roller etter poengendring. Kalles best effort.
async function syncLevel(userId) {
  const [profile, settings] = await Promise.all([
    getItem(userKey(userId)),
    loadSettings(),
  ]);
  if (!profile) return null;
  const level = levelFor(profile.totalEarned ?? 0, settings);
  if (profile.level === level.key) return null;

  try {
    await db.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: userKey(userId),
        UpdateExpression: "SET #lv = :l",
        ConditionExpression: "attribute_not_exists(#lv) OR #lv <> :l",
        ExpressionAttributeNames: { "#lv": "level" },
        ExpressionAttributeValues: { ":l": level.key },
      }),
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return null;
    throw err;
  }

  const guild = guildIdOf(settings);
  if (guild) {
    const newRole = settings[level.role];
    const oldLevel = LEVELS[levelRank(profile.level)];
    const oldRole = oldLevel ? settings[oldLevel.role] : null;
    if (newRole)
      await discord(`/guilds/${guild}/members/${userId}/roles/${newRole}`, {
        method: "PUT",
      }).catch((e) => console.warn("Kunne ikke gi rolle:", e.message));
    if (oldRole && oldRole !== newRole)
      await discord(`/guilds/${guild}/members/${userId}/roles/${oldRole}`, {
        method: "DELETE",
      }).catch((e) => console.warn("Kunne ikke fjerne rolle:", e.message));
  }

  const rose = levelRank(level.key) > levelRank(profile.level ?? "recruit");
  if (rose && (profile.level || level.key !== "recruit")) {
    await tryDM(userId, {
      content: `🎉 Du har nådd nivået **${level.name}**! Takk for alt du bidrar med 💙`,
    });
  }
  return level;
}

/* ============================================================
 * Fase 3: bilder til bildekanal
 * ============================================================ */

// Laster ned et bilde fra Discord, skalert ned hvis det er større enn grensen.
// Gir { buf, type, filename }.
async function fetchPhoto(photoUrl, meta = {}, maxMb = 9.5) {
  const maxBytes = (maxMb ?? 9.5) * 1024 * 1024;

  let url = photoUrl;
  try {
    // Discord-lenker utløper, så be om en fersk
    const r = await discord("/attachments/refresh-urls", {
      method: "POST",
      body: { attachment_urls: [photoUrl] },
    });
    url = r.refreshed_urls?.[0]?.refreshed ?? photoUrl;
  } catch (err) {
    console.warn("refresh-urls feilet, bruker original-URL:", err.message);
  }

  // Samme (signerte) lenke via Discords media-proxy, skalert ned til maks 2560 px på lengste side
  const resizedUrl = (u) => {
    const x = new URL(u);
    if (x.hostname === "cdn.discordapp.com")
      x.hostname = "media.discordapp.net";
    const { width: w, height: h } = meta;
    const scale = w && h ? Math.min(1, 2560 / Math.max(w, h)) : null;
    x.searchParams.set("width", String(scale ? Math.round(w * scale) : 2560));
    x.searchParams.set("height", String(scale ? Math.round(h * scale) : 2560));
    x.searchParams.set("format", "webp");
    return x.toString();
  };
  const download = async (u) => {
    const res = await fetch(u, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`Kunne ikke hente bildet (${res.status})`);
    return {
      type: (res.headers.get("content-type") ?? "image/jpeg").split(";")[0],
      buf: Buffer.from(await res.arrayBuffer()),
    };
  };

  // Vet vi at originalen er for stor, hopper vi rett til den nedskalerte versjonen
  let usedResized = Boolean(meta.size && meta.size > maxBytes);
  let img = await download(usedResized ? resizedUrl(url) : url);
  if (img.buf.length > maxBytes && !usedResized) {
    usedResized = true;
    img = await download(resizedUrl(url));
  }
  if (img.buf.length > maxBytes)
    throw new Error(
      `Bildet er for stort, også etter nedskalering (over ${maxMb ?? 9.5} MB)`,
    );
  if (usedResized)
    console.log(
      `Bildet ble skalert ned til ${Math.round(img.buf.length / 1024)} KB`,
    );
  return { ...img, filename: `oppgave.${img.type.split("/")[1] ?? "jpg"}` };
}

async function publishPhoto(photoUrl, task, settings, meta = {}) {
  const img = await fetchPhoto(photoUrl, meta, settings.photoMaxMb);
  const filename = img.filename;
  const form = new FormData();
  form.append(
    "payload_json",
    JSON.stringify({
      content: `✨ **${task.title}** er gjort! Takk for hjelpen 💙`,
      attachments: [{ id: 0, filename }],
      allowed_mentions: { parse: [] },
    }),
  );
  form.append("files[0]", new Blob([img.buf], { type: img.type }), filename);
  await discord(`/channels/${settings.photoChannelId}/messages`, {
    method: "POST",
    form,
    timeout: 30000,
  });
  return true;
}

// Embedene fra en melding, klare til å sendes på nytt. Peker bildet på et vedlegg på meldingen,
// brukes attachment://filnavn i stedet for den signerte lenken, som ellers ville sluttet å virke.
function keptEmbeds(message) {
  const embeds = message?.embeds ?? [];
  const files = message?.attachments ?? [];
  if (!files.length) return embeds;
  const bare = (u) => String(u ?? "").split("?")[0];
  return embeds.map((e) => {
    const f =
      e.image?.url &&
      files.find((a) => bare(a.url) === bare(e.image.url) || bare(e.image.url).includes(`/${a.id}/`));
    return f ? { ...e, image: { url: `attachment://${f.filename}` } } : e;
  });
}

/* ---------- Bilder blir liggende ----------
 * Bildet fra /ferdig er et midlertidig vedlegg, og lenken slutter å virke etter omtrent et døgn.
 * Derfor lastes det opp på nytt som et ekte vedlegg på meldingen i admin-kanalen. Da kan admin
 * se det så lenge meldingen finnes, og boten henter en fersk lenke derfra når bildet skal brukes.
 */

// Bakgrunnsjobb: last opp bildet på nytt i admin-meldingen og bytt bildet i embeden
async function runKeepPhoto(p) {
  const img = await fetchPhoto(p.photoUrl, p.photoMeta, p.photoMaxMb);
  const path = `/channels/${p.channelId}/messages/${p.messageId}`;
  const msg = await discord(path); // les meldingen rett før, så vi ikke overskriver en godkjenning
  const embeds = (msg.embeds ?? []).map((e, k) =>
    k === 0 ? { ...e, image: { url: `attachment://${img.filename}` } } : e,
  );
  const form = new FormData();
  form.append(
    "payload_json",
    JSON.stringify({
      embeds,
      attachments: [{ id: 0, filename: img.filename }],
      allowed_mentions: { parse: [] },
    }),
  );
  form.append("files[0]", new Blob([img.buf], { type: img.type }), img.filename);
  await discord(path, { method: "PATCH", form, timeout: 30000 });
  if (p.taskId && p.userId)
    await db
      .send(
        new UpdateCommand({
          TableName: TABLE,
          Key: completionKey(p.taskId, p.userId),
          UpdateExpression: "SET photoKept = :t",
          ExpressionAttributeValues: { ":t": true },
        }),
      )
      .catch(() => {});
  return { kept: true, bytes: img.buf.length };
}

// Starter jobben over. Feiler den, vises bildet fortsatt via den opprinnelige lenken (som før).
async function keepPhoto(msg, photoUrl, attachment, settings, ids = {}) {
  if (!photoUrl || !msg?.id) return false;
  return dispatchAsync({
    job: "keepPhoto",
    channelId: msg.channel_id,
    messageId: msg.id,
    photoUrl,
    photoMeta: {
      width: attachment?.width,
      height: attachment?.height,
      size: attachment?.size,
    },
    photoMaxMb: settings.photoMaxMb,
    ...ids,
  });
}

// Fersk lenke til bildet som ligger på admin-meldingen (null hvis det ikke finnes)
async function keptPhotoFrom(channelId, messageId) {
  if (!channelId || !messageId) return null;
  try {
    const msg = await discord(`/channels/${channelId}/messages/${messageId}`);
    const a = (msg.attachments ?? []).find((x) => x.content_type?.startsWith("image/")) ??
      msg.attachments?.[0];
    return a ? { url: a.url, meta: { width: a.width, height: a.height, size: a.size } } : null;
  } catch (err) {
    console.warn("Fant ikke admin-meldingen med bildet:", err.message);
    return null;
  }
}

// Husker hvilken melding i admin-kanalen et element hører til, så nettsiden kan oppdatere den
async function rememberAdminMessage(Key, msg) {
  if (!msg?.id) return;
  await db
    .send(
      new UpdateCommand({
        TableName: TABLE,
        Key,
        UpdateExpression: "SET adminChannelId = :c, adminMessageId = :m",
        ExpressionAttributeValues: { ":c": msg.channel_id, ":m": msg.id },
      }),
    )
    .catch((e) => console.warn("Kunne ikke lagre admin-melding-ID", e.message));
}

// Starter en bakgrunnsjobb ved å kalle Lambdaen asynkront (svarer med en gang, jobben kjører for seg selv)
let lambdaClient;
async function dispatchAsync(payload) {
  try {
    lambdaClient ??= new LambdaClient({});
    await lambdaClient.send(
      new InvokeCommand({
        FunctionName: process.env.AWS_LAMBDA_FUNCTION_NAME,
        InvocationType: "Event",
        Payload: JSON.stringify(payload),
      }),
    );
    return true;
  } catch (err) {
    console.warn("Kunne ikke starte bakgrunnsjobb:", err.message);
    return false;
  }
}

// Alt som skjer etter at en ferdigmelding er godkjent. Tungt arbeid (bilde, DM, nivå) kjøres
// i bakgrunnen, slik at knappen svarer innen Discords 3 sekunder.
async function afterApproval(r, targetId, { dm = true, photo = true } = {}) {
  const settings = await loadSettings();
  const wantsPhoto = Boolean(photo && r.photoUrl && settings.photoChannelId);
  const payload = {
    job: "afterApproval",
    targetId,
    title: r.task.title,
    announce: r.task.announceMessageId
      ? { task: r.task, by: r.people ?? [targetId], state: r.kind === "skip" ? "skipped" : "done" }
      : undefined,
    othersDm:
      r.kind === "skip"
        ? `✔️ **${r.task.title}** ble sjekket, og det var ikke nødvendig denne gangen. Påmeldingen din er avsluttet. Takk for at du meldte deg!`
        : undefined,
    helpers: (r.helperAwards ?? []).map((h) => ({
      userId: h.userId,
      dm:
        r.kind === "skip"
          ? `✔️ Takk for at du sjekket **${r.task.title}** sammen med <@${targetId}>! Den var ikke nødvendig denne gangen, og du fikk ${h.award.delta} poeng${awardNote(h.award)}.`
          : `🎉 **${r.task.title}** er godkjent! <@${targetId}> ferdigmeldte den sammen med deg, og du fikk ${h.award.delta} poeng${awardNote(h.award)}. Takk for innsatsen!`,
    })),
    others: r.others ?? [], // påmeldte som ikke rakk det: får beskjed om at oppgaven er gjort
    dm: dm
      ? r.kind === "skip"
        ? `✔️ Takk for at du sjekket **${r.task.title}**! Den var ikke nødvendig denne gangen, og du fikk ${r.award.delta} poeng${awardNote(r.award)}.`
        : `🎉 **${r.task.title}** er godkjent! Du fikk ${r.award.delta} poeng${awardNote(r.award)}. Takk for innsatsen!`
      : undefined,
    photoUrl: wantsPhoto ? r.photoUrl : undefined,
    photoMessage: wantsPhoto ? r.photoMessage : undefined,
    photoMeta: r.photoMeta,
    photoMaxMb: settings.photoMaxMb,
    photoChannelId: settings.photoChannelId,
    adminChannelId: settings.adminChannelId,
  };
  const noChannel = Boolean(photo && r.photoUrl && !settings.photoChannelId);
  if (await dispatchAsync(payload))
    return { wantsPhoto, noChannel, queued: true };

  // Reserve hvis bakgrunnsjobb ikke kunne startes: gjør det raske her, hopp over bildet
  await Promise.all([
    payload.announce &&
      withTimeout(updateTaskAnnouncement(payload.announce.task, payload.announce.state ?? "done", payload.announce.by), 1000),
    ...payload.helpers.map((h) => withTimeout(tryDM(h.userId, { content: h.dm }), 1000)),
    payload.dm && withTimeout(tryDM(targetId, { content: payload.dm }), 1200),
    withTimeout(syncLevel(targetId), 1200),
  ]);
  return { wantsPhoto, noChannel, queued: false };
}

function photoErrorHint(err) {
  const m = String(err.message);
  if (/\b(403|50013|50001)\b/.test(m))
    return "boten mangler tilgang i bildekanalen. Den trenger *Se kanal*, *Send meldinger* og *Legg ved filer* der.";
  if (/\b404\b|\b410\b/.test(m) && /hente bildet/.test(m))
    return "bildelenken fra Discord har utløpt eller er fjernet.";
  if (/\b10003\b/.test(m) || /Unknown Channel/i.test(m))
    return "bildekanalen finnes ikke. Sjekk kanal-ID-en i `/innstillinger`.";
  if (/for stort/.test(m))
    return "bildet er for stort til å poste på nytt, selv etter nedskalering. Be om et mindre bilde, eller øk `Bilde: maks størrelse` i `/innstillinger` hvis serveren har boost.";
  return `${m.slice(0, 200)} (se CloudWatch-loggen for detaljer)`;
}

async function runAfterApproval(p) {
  if (p.announce)
    await updateTaskAnnouncement(p.announce.task, p.announce.state ?? "done", p.announce.by);
  for (const h of p.helpers ?? []) {
    await tryDM(h.userId, { content: h.dm });
    await syncLevel(h.userId).catch(() => {});
  }
  for (const u of (p.others ?? []).slice(0, 50))
    await tryDM(u, {
      content:
        p.othersDm ??
        `✅ **${p.title}** er fullført av noen andre, så påmeldingen din er avsluttet. Takk for at du meldte deg! Se flere oppgaver med \`/oppgaver\`.`,
    });
  await Promise.all([
    p.dm && tryDM(p.targetId, { content: p.dm }),
    syncLevel(p.targetId).catch((err) =>
      console.warn("syncLevel feilet:", err.message),
    ),
  ]);
  if (p.photoUrl && p.photoChannelId) {
    try {
      // Bruk bildet som ligger på admin-meldingen (lenken der fornyes), ellers den opprinnelige
      const kept = await keptPhotoFrom(p.photoMessage?.channelId, p.photoMessage?.messageId);
      await publishPhoto(
        kept?.url ?? p.photoUrl,
        { title: p.title },
        { photoChannelId: p.photoChannelId, photoMaxMb: p.photoMaxMb },
        kept?.meta ?? p.photoMeta,
      );
    } catch (err) {
      console.error("Kunne ikke publisere bilde:", err);
      if (p.adminChannelId) {
        await postToChannel(p.adminChannelId, {
          content:
            `⚠️ Bildet til **${p.title}** kunne ikke publiseres i bildekanalen <#${p.photoChannelId}>. Poengene er delt ut som vanlig.\n` +
            `Årsak: ${photoErrorHint(err)}`,
          allowed_mentions: { parse: [] },
        }).catch(() => {});
      }
    }
  }
  return { done: true };
}

/* ============================================================
 * Fase 3: /takk
 * ============================================================ */

async function cmdTakk(i, opts, userId) {
  const target = opts.bruker;
  if (target === userId)
    return ephemeral(
      "Takk til deg selv også 😄 men her deler vi ut til andre. Prøv en annen!",
    );
  if (i.data.resolved?.users?.[target]?.bot)
    return ephemeral("Boter trenger ingen poeng 🤖");

  const settings = await loadSettings();
  if (!isVolunteer(i, settings)) return notVolunteerReply(settings);
  if (
    settings.volunteerRoleId &&
    !(i.data.resolved?.members?.[target]?.roles ?? []).includes(
      settings.volunteerRoleId,
    )
  )
    return ephemeral(
      `<@${target}> er ikke frivillig ennå, så hen kan ikke få poeng. Hen kan trykke på «Bli frivillig» 🙂`,
    );
  const week = isoWeekKey(todayOslo());
  const award = await computeAward(target, settings.thanksPoints, {
    attendance: false,
  });
  const r = await transact([
    {
      Update: {
        TableName: TABLE,
        Key: { PK: `USER#${userId}`, SK: `THANKS#${week}` },
        UpdateExpression: "ADD #n :one",
        ConditionExpression: "attribute_not_exists(#n) OR #n < :max",
        ExpressionAttributeNames: { "#n": "count" },
        ExpressionAttributeValues: {
          ":one": 1,
          ":max": settings.thanksMaxPerWeek,
        },
      },
    },
    {
      Put: {
        TableName: TABLE,
        Item: {
          PK: `USER#${userId}`,
          SK: `THANKED#${week}#${target}`,
          entity: "THANKED",
          createdAt: now(),
        },
        ConditionExpression: "attribute_not_exists(PK)",
      },
    },
    ...pointsOps({
      userId: target,
      delta: award.delta,
      basePoints: award.basePoints,
      multiplier: award.multiplier,
      reason: `Takk fra <@${userId}>`,
      givenBy: userId,
    }),
  ]);
  if (!r.ok) {
    if (failedAt(r, 0))
      return ephemeral(
        `Du har brukt opp ukens takk (maks ${settings.thanksMaxPerWeek} per uke). Neste uke er det nye 💙`,
      );
    if (failedAt(r, 1))
      return ephemeral("Du har allerede takket den personen denne uken 🙂");
    return ephemeral("Noe skjedde samtidig. Prøv igjen om litt 🙂");
  }
  await withTimeout(syncLevel(target), 1500);
  const melding = opts.melding ? `\n> ${opts.melding}` : "";
  return message({
    content: `💙 <@${userId}> sier takk til <@${target}>!${melding}`,
    allowed_mentions: { users: [target] },
  });
}

/* ============================================================
 * Fase 3: ideboks (anonym)
 * ============================================================ */

async function cmdIde(i, opts, userId) {
  const settings = await loadSettings();
  if (!isVolunteer(i, settings)) return notVolunteerReply(settings);
  if (!settings.adminChannelId)
    return ephemeral(
      "Admin-kanalen er ikke satt opp ennå. Be en admin bruke `/innstillinger`.",
    );
  const id = randomBytes(4).toString("hex");
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: `IDEA#${id}`,
        SK: "META",
        entity: "IDEA",
        id,
        userId, // lagres internt, vises aldri i meldingen til admin
        text: opts.tekst,
        status: "new",
        createdAt: now(),
      },
      ConditionExpression: "attribute_not_exists(PK)",
    }),
  );
  try {
    const adminMsg = await postToChannel(settings.adminChannelId, {
      content: "💡 Ny anonym idé",
      allowed_mentions: { parse: [] },
      embeds: [{ description: opts.tekst, color: 0xfee75c }],
      components: [
        {
          type: 1,
          components: [
            button(3, "✅ Tatt i bruk", `idea_use:${id}`),
            button(2, "📁 Arkiver", `idea_arch:${id}`),
          ],
        },
      ],
    });
    await rememberAdminMessage({ PK: `IDEA#${id}`, SK: "META" }, adminMsg);
  } catch (err) {
    console.error("Kunne ikke poste idé", err);
    await db
      .send(
        new DeleteCommand({
          TableName: TABLE,
          Key: { PK: `IDEA#${id}`, SK: "META" },
        }),
      )
      .catch(() => {});
    return ephemeral(
      "Jeg klarte ikke å sende ideen akkurat nå. Prøv igjen om litt 🙏",
    );
  }
  return ephemeral(
    "💡 Takk for ideen! Den er sendt anonymt. Admin ser ikke at den er fra deg, men hvis den tas i bruk, får du poengene automatisk.",
  );
}

async function ideaOpenModal(ideaId) {
  const settings = await loadSettings();
  return json({
    type: 9,
    data: {
      custom_id: `idea_use_modal:${ideaId}`,
      title: "Idé tatt i bruk",
      components: [
        textInputRow("points", "Poeng til avsender", {
          required: true,
          max_length: 5,
          value: String(settings.ideaPoints),
        }),
      ],
    },
  });
}

async function ideaUse(i, ideaId) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  const raw = modalValue(i, "points");
  if (!/^\d{1,5}$/.test(raw))
    return ephemeral(
      "Poeng må være et helt tall. Trykk «Tatt i bruk» og prøv igjen.",
    );
  const idea = await getItem({ PK: `IDEA#${ideaId}`, SK: "META" });
  if (!idea) return ephemeral("Fant ikke ideen.");
  const reviewer = userOf(i).id;
  const award = await computeAward(idea.userId, Number(raw), {
    attendance: false,
  });
  const r = await transact([
    {
      Update: {
        TableName: TABLE,
        Key: { PK: `IDEA#${ideaId}`, SK: "META" },
        UpdateExpression: "SET #st = :u, reviewedBy = :by, reviewedAt = :ts",
        ConditionExpression: "#st = :n",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":u": "used",
          ":n": "new",
          ":by": reviewer,
          ":ts": now(),
        },
      },
    },
    ...pointsOps({
      userId: idea.userId,
      delta: award.delta,
      basePoints: award.basePoints,
      multiplier: award.multiplier,
      reason: "Idé tatt i bruk",
      givenBy: reviewer,
    }),
  ]);
  if (!r.ok) return ephemeral("Denne ideen er allerede behandlet.");
  await Promise.all([
    withTimeout(
      tryDM(idea.userId, {
        content: `💡 Ideen din ble tatt i bruk! Du fikk ${award.delta} poeng${awardNote(award)}. Tusen takk!\n> ${idea.text.slice(0, 200)}`,
      }),
      1800,
    ),
    withTimeout(syncLevel(idea.userId), 1800),
  ]);
  return updateMessage({
    content: `✅ Tatt i bruk (godkjent av <@${reviewer}>). Avsender er belønnet.`,
    embeds: keptEmbeds(i.message),
    components: [],
  });
}

async function ideaArchive(i, ideaId) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  try {
    await db.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: `IDEA#${ideaId}`, SK: "META" },
        UpdateExpression: "SET #st = :a, reviewedBy = :by, reviewedAt = :ts",
        ConditionExpression: "#st = :n",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":a": "archived",
          ":n": "new",
          ":by": userOf(i).id,
          ":ts": now(),
        },
      }),
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException")
      return ephemeral("Denne ideen er allerede behandlet.");
    throw err;
  }
  return updateMessage({
    content: `📁 Arkivert av <@${userOf(i).id}>`,
    embeds: keptEmbeds(i.message),
    components: [],
  });
}

/* ============================================================
 * Fase 3: ny ordinær besøkende (/ny-gjest)
 * ============================================================ */

async function cmdNyGjest(i, opts, userId) {
  const settings = await loadSettings();
  if (!isVolunteer(i, settings)) return notVolunteerReply(settings);
  if (!settings.adminChannelId)
    return ephemeral(
      "Admin-kanalen er ikke satt opp ennå. Be en admin bruke `/innstillinger`.",
    );
  const week = isoWeekKey(todayOslo());
  const id = randomBytes(4).toString("hex");
  const r = await transact([
    {
      Update: {
        TableName: TABLE,
        Key: { PK: `USER#${userId}`, SK: `GUESTREQ#${week}` },
        UpdateExpression: "ADD #n :one",
        ConditionExpression: "attribute_not_exists(#n) OR #n < :max",
        ExpressionAttributeNames: { "#n": "count" },
        ExpressionAttributeValues: {
          ":one": 1,
          ":max": settings.guestMaxPerWeek,
        },
      },
    },
    {
      Put: {
        TableName: TABLE,
        Item: {
          PK: `GUEST#${id}`,
          SK: "META",
          entity: "GUEST",
          id,
          userId,
          note: opts.merknad, // slettes når admin har tatt stilling
          status: "pending",
          createdAt: now(),
        },
        ConditionExpression: "attribute_not_exists(PK)",
      },
    },
  ]);
  if (!r.ok)
    return ephemeral(
      `Du har allerede meldt ${settings.guestMaxPerWeek} gjester denne uka. Prøv igjen neste uke 🙂`,
    );

  try {
    const adminMsg = await postToChannel(settings.adminChannelId, {
      content:
        `🎮 <@${userId}> melder at de har tatt med en ny besøkende.` +
        (opts.merknad ? `\nMerknad: ${opts.merknad}` : "") +
        `\nBekreft bare hvis personen faktisk møtte opp.`,
      allowed_mentions: { parse: [] },
      components: [
        {
          type: 1,
          components: [
            button(3, "✅ Bekreft at gjesten møtte opp", `guest_ok:${id}`),
            button(4, "❌ Avslå", `guest_no:${id}`),
          ],
        },
      ],
    });
    await rememberAdminMessage({ PK: `GUEST#${id}`, SK: "META" }, adminMsg);
  } catch (err) {
    console.error("Kunne ikke poste ny-gjest", err);
    await db
      .send(
        new DeleteCommand({
          TableName: TABLE,
          Key: { PK: `GUEST#${id}`, SK: "META" },
        }),
      )
      .catch(() => {});
    await db
      .send(
        new UpdateCommand({
          TableName: TABLE,
          Key: { PK: `USER#${userId}`, SK: `GUESTREQ#${week}` },
          UpdateExpression: "ADD #n :m",
          ExpressionAttributeNames: { "#n": "count" },
          ExpressionAttributeValues: { ":m": -1 },
        }),
      )
      .catch(() => {});
    return ephemeral(
      "Jeg klarte ikke å sende meldingen akkurat nå. Prøv igjen om litt 🙏",
    );
  }
  return ephemeral(
    "🎮 Takk! En admin eller leder bekrefter at gjesten var her, og så får du poengene.",
  );
}

async function guestConfirm(i, guestId) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  const guest = await getItem({ PK: `GUEST#${guestId}`, SK: "META" });
  if (!guest) return ephemeral("Fant ikke meldingen.");
  const reviewer = userOf(i).id;
  if (guest.userId === reviewer && !isServerAdmin(i))
    return ephemeral("Du kan ikke bekrefte din egen gjest 🙂");
  const settings = await loadSettings();
  const award = await computeAward(guest.userId, settings.guestPoints, {
    attendance: false,
  });
  const r = await transact([
    {
      Update: {
        TableName: TABLE,
        Key: { PK: `GUEST#${guestId}`, SK: "META" },
        UpdateExpression:
          "SET #st = :c, reviewedBy = :by, reviewedAt = :ts REMOVE #nt",
        ConditionExpression: "#st = :p",
        ExpressionAttributeNames: { "#st": "status", "#nt": "note" },
        ExpressionAttributeValues: {
          ":c": "confirmed",
          ":p": "pending",
          ":by": reviewer,
          ":ts": now(),
        },
      },
    },
    ...pointsOps({
      userId: guest.userId,
      delta: award.delta,
      basePoints: award.basePoints,
      multiplier: award.multiplier,
      reason: "Tok med ny besøkende",
      givenBy: reviewer,
    }),
  ]);
  if (!r.ok) return ephemeral("Dette er allerede behandlet.");
  await Promise.all([
    withTimeout(
      tryDM(guest.userId, {
        content: `🎮 Gjesten din er bekreftet! Du fikk ${award.delta} poeng${awardNote(award)}. Takk for at du tar med nye folk 💙`,
      }),
      1800,
    ),
    withTimeout(syncLevel(guest.userId), 1800),
  ]);
  return updateMessage({
    content: `✅ Bekreftet av <@${reviewer}> · <@${guest.userId}> fikk ${award.delta} poeng`,
    components: [],
  });
}

async function guestReject(i, guestId) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  const guest = await getItem({ PK: `GUEST#${guestId}`, SK: "META" });
  if (!guest) return ephemeral("Fant ikke meldingen.");
  const reviewer = userOf(i).id;
  const r = await transact([
    {
      Update: {
        TableName: TABLE,
        Key: { PK: `GUEST#${guestId}`, SK: "META" },
        UpdateExpression:
          "SET #st = :r, reviewedBy = :by, reviewedAt = :ts REMOVE #nt",
        ConditionExpression: "#st = :p",
        ExpressionAttributeNames: { "#st": "status", "#nt": "note" },
        ExpressionAttributeValues: {
          ":r": "rejected",
          ":p": "pending",
          ":by": reviewer,
          ":ts": now(),
        },
      },
    },
  ]);
  if (!r.ok) return ephemeral("Dette er allerede behandlet.");
  await withTimeout(
    tryDM(guest.userId, {
      content:
        "Vi fikk ikke bekreftet gjesten denne gangen. Si fra til en leder hvis du mener det er en feil 🙂",
    }),
    1800,
  );
  return updateMessage({
    content: `❌ Avslått av <@${reviewer}>`,
    components: [],
  });
}

/* ============================================================
 * Fase 3: /leaderboard og månedens frivillige
 * ============================================================ */

// /leaderboard: frivillige ser listen privat (når den er slått på). Admin/ledere kan alltid se den,
// og kan dele den med alle i kanalen med del_med_alle:True.
async function cmdLeaderboard(i, opts = {}, userId) {
  const settings = await loadSettings();
  const staff = canManage(i);
  const share = opts.del_med_alle === true;
  if (share && !staff)
    return ephemeral("Bare admin og ledere kan dele topplisten med alle. Du kan se den selv med `/leaderboard` 🙂");
  if (!settings.leaderboardEnabled && !staff)
    return ephemeral("Topplisten er ikke slått på akkurat nå 🙂");
  const key = todayOslo().slice(0, 7);
  const all = (
    await queryAll({
      KeyConditionExpression: "PK = :p",
      ExpressionAttributeValues: { ":p": `MONTH#${key}` },
    })
  )
    .filter((r) => (r.earned ?? 0) > 0)
    .sort((a, b) => b.earned - a.earned);
  const rows = all.slice(0, 5);
  const [, m] = key.split("-");
  const month = MONTHS[Number(m) - 1];
  if (!rows.length)
    return ephemeral(`Ingen poeng er delt ut i ${month} ennå. Det er god plass! 🙂`);

  const embed = {
    title: `Aktive i ${month}`,
    description: rows.map((r) => `🌟 <@${r.userId}> · ${r.earned} poeng`).join("\n"),
    color: 0x5865f2,
    footer: { text: "Alle bidrag teller, store som små 💙" },
  };
  if (share) return message({ embeds: [embed] }); // synlig for alle, uten å varsle noen

  // Privat: vis også hvordan det går med deg selv
  const mine = all.find((r) => r.userId === userId);
  const extra = [];
  if (mine && !rows.includes(mine))
    extra.push(`Du har **${mine.earned} poeng** denne måneden. Fortsett sånn! 💪`);
  else if (!mine && !staff) extra.push("Du har ikke fått poeng denne måneden ennå. Ta en oppgave med `/oppgaver`!");
  if (staff)
    extra.push(
      settings.leaderboardEnabled
        ? "_Bare du ser dette. Del med alle i kanalen med `/leaderboard del_med_alle:True`._"
        : "_Bare du ser dette. Topplisten er av for frivillige, men du kan dele den med `/leaderboard del_med_alle:True`._",
    );
  if (extra.length) embed.description += `\n\n${extra.join("\n")}`;
  return message({ flags: 64, embeds: [embed] });
}

async function runMonthly() {
  const today = todayOslo();
  const [y, m] = today.split("-").map(Number);
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const key = `${py}-${pad(pm)}`;

  const settings = await loadSettings();
  const channel =
    settings.shoutoutChannelId ||
    settings.summaryChannelId ||
    settings.adminChannelId;
  if (!channel) return { skipped: "ingen kanal satt" };
  if (!(await claimJob("monthly", key))) return { skipped: "kjørte allerede" };

  try {
    const rows = (
      await queryAll({
        KeyConditionExpression: "PK = :p",
        ExpressionAttributeValues: { ":p": `MONTH#${key}` },
      })
    ).filter((r) => (r.earned ?? 0) > 0);
    if (!rows.length) return { winners: 0 };

    const max = Math.max(...rows.map((r) => r.earned));
    const winners = rows.filter((r) => r.earned === max).slice(0, 3);
    const names = winners.map((w) => `<@${w.userId}>`).join(" og ");
    await postToChannel(channel, {
      embeds: [
        {
          title: `🏆 Månedens frivillige: ${MONTHS[pm - 1]}`,
          description:
            `Denne måneden bidro ${names} ekstra mye, med ${max} poeng. Tusen takk for innsatsen! 💙\n\n` +
            `Og takk til dere andre også. Hver minste ting teller.`,
          color: 0xfee75c,
        },
      ],
      allowed_mentions: { parse: [] },
    });
    return { winners: winners.length };
  } catch (err) {
    await releaseJob("monthly");
    throw err;
  }
}

/* ============================================================
 * Fase 4: /oppgave-rediger
 * ============================================================ */

async function cmdOppgaveRediger(i, opts, userId) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  const task = opts.oppgave ? await getTask(opts.oppgave) : null;
  if (!task || task.status !== "open")
    return ephemeral(
      "Velg en åpen oppgave fra listen som dukker opp når du skriver `/oppgave-rediger`.",
    );

  const names = { "#st": "status" };
  const values = { ":open": "open" };
  const sets = [];
  const removes = [];
  const labels = [];
  let condition = "#st = :open";
  const setField = (field, value) => {
    const n = sets.length;
    names[`#f${n}`] = field;
    values[`:v${n}`] = value;
    sets.push(`#f${n} = :v${n}`);
  };

  const newTitle = opts.tittel ?? task.title;
  const notifyParts = [];
  let slotsIncreased = false;

  if (opts.tittel !== undefined && opts.tittel !== task.title) {
    setField("title", opts.tittel);
    labels.push("tittel");
    notifyParts.push(`tittelen er endret (nå «${newTitle}»)`);
  }
  if (opts.beskrivelse !== undefined && opts.beskrivelse !== task.description) {
    setField("description", opts.beskrivelse);
    labels.push("beskrivelse");
    notifyParts.push("beskrivelsen er endret");
  }
  const size = opts["størrelse"];
  if (size !== undefined && size !== task.size) {
    setField("size", size);
    labels.push(`størrelse → ${SIZES[size]}`);
  }
  if (opts.poeng !== undefined && opts.poeng !== task.points) {
    setField("points", opts.poeng);
    labels.push(`poeng → ${opts.poeng}`);
  }
  if (opts[KEY_SKIP] !== undefined && opts[KEY_SKIP] !== (task.canSkip === true)) {
    setField("canSkip", opts[KEY_SKIP]);
    labels.push(opts[KEY_SKIP] ? "kan meldes «Ikke nødvendig»" : "«Ikke nødvendig» slått av");
  }
  if (opts[KEY_NOTE] !== undefined && opts[KEY_NOTE] !== (task.noteRequired === true)) {
    setField("noteRequired", opts[KEY_NOTE]);
    labels.push(opts[KEY_NOTE] ? "krever kommentar" : "kommentar ikke påkrevd");
    notifyParts.push(opts[KEY_NOTE] ? "den krever nå en kort kommentar når du ferdigmelder" : "kommentar er ikke lenger påkrevd");
  }
  if (opts[KEY_PHOTO] !== undefined && opts[KEY_PHOTO] !== (task.photoRequired === true)) {
    setField("photoRequired", opts[KEY_PHOTO]);
    labels.push(opts[KEY_PHOTO] ? "krever bilde" : "bilde ikke påkrevd");
    notifyParts.push(opts[KEY_PHOTO] ? "den krever nå bilde når du ferdigmelder" : "bilde er ikke lenger påkrevd");
  }
  if (opts.frist !== undefined) {
    const raw = opts.frist.trim().toLowerCase();
    if (["ingen", "-", "fjern"].includes(raw)) {
      if (task.deadline) {
        names["#dl"] = "deadline";
        names["#dlt"] = "deadlineTime";
        removes.push("#dl", "#dlt");
        setField("GSI1SK", task.createdAt);
        labels.push("frist fjernet");
        notifyParts.push("fristen er fjernet");
      }
    } else {
      const due = parseDeadline(raw);
      if (due.error)
        return ephemeral(`${due.error} Skriv \`ingen\` for å fjerne fristen.`);
      if (due.date !== task.deadline || (due.time ?? null) !== (task.deadlineTime ?? null)) {
        setField("deadline", due.date);
        setField("GSI1SK", deadlineSortKey(due.date, due.time));
        if (due.time) setField("deadlineTime", due.time);
        else if (task.deadlineTime) {
          names["#dlt"] = "deadlineTime";
          removes.push("#dlt");
        }
        const shown = fmtDeadline({ deadline: due.date, deadlineTime: due.time });
        labels.push(`frist → ${shown}`);
        notifyParts.push(`ny frist ${shown}`);
      }
    }
  }
  if (!labels.length)
    return ephemeral(
      "Ingen endringer å lagre. Fyll inn minst ett felt du vil endre.",
    );

  try {
    await db.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: taskKey(task.id),
        UpdateExpression:
          `SET ${sets.join(", ")}` +
          (removes.length ? ` REMOVE ${removes.join(", ")}` : ""),
        ConditionExpression: condition,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException")
      return ephemeral(
        "Oppgaven endret seg mens du redigerte (eller ble lukket). Prøv igjen.",
      );
    throw err;
  }

  // Beskjed til påmeldte og opprykk fra venteliste skjer i bakgrunnen (kan ta tid)
  const notify = notifyParts.length
    ? `✏️ Oppgaven du er påmeldt på er endret: ${notifyParts.join(", ")}. Se detaljer med \`/oppgaver\` eller \`/mine-oppgaver\`.`
    : null;
  let warning = "";
  if (notify || slotsIncreased) {
    const started = await dispatchAsync({
      job: "taskEdited",
      taskId: task.id,
      promote: slotsIncreased,
      notify,
    });
    if (!started)
      warning =
        "\n⚠️ Påmeldte og venteliste ble ikke oppdatert automatisk (bakgrunnsjobb mangler, se oppsett).";
  }
  await withTimeout(refreshTaskAnnouncement(task.id), 1200); // meldingen i #frivillig viser de nye verdiene
  const extra = [];
  if (notify) extra.push("påmeldte får beskjed på DM");
  if (slotsIncreased) extra.push("venteliste rykker opp automatisk");
  if (
    opts["størrelse"] !== undefined &&
    opts.poeng === undefined &&
    size !== task.size
  )
    extra.push(
      `poengene er uendret (${task.points}), bruk \`poeng\` for å endre dem`,
    );
  return ephemeral(
    `✅ Oppdaterte **${newTitle}**: ${labels.join(", ")}.` +
      (extra.length ? `\n${extra.join(" · ")}` : "") +
      warning,
  );
}

async function runTaskEdited(p) {
  const task = await getTask(p.taskId);
  if (!task || task.status !== "open")
    return { skipped: "oppgaven er ikke åpen" };
  let promoted = 0;
  let notified = 0;

  if (p.promote) {
    const settings = await loadSettings();
    for (let n = 0; n < 50; n++) {
      const fresh = await getTask(p.taskId);
      if (!fresh || fresh.filledSlots >= fresh.slots) break;
      const cand = await nextWaitlisted(p.taskId, settings);
      if (!cand) break;
      const ts = now();
      const r = await transact([
        signupUpdate(p.taskId, cand.userId, ["waitlist"], "active", {
          signedUpAt: ts,
          GSI1SK: ts,
          GSI2SK: `SIGNUP#${ts}`,
        }),
        {
          Update: {
            TableName: TABLE,
            Key: taskKey(p.taskId),
            UpdateExpression: "ADD #fs :one",
            ConditionExpression: "#st = :open AND #fs < #sl",
            ExpressionAttributeNames: {
              "#fs": "filledSlots",
              "#sl": "slots",
              "#st": "status",
            },
            ExpressionAttributeValues: { ":one": 1, ":open": "open" },
          },
        },
      ]);
      if (r.ok) {
        promoted++;
        await tryDM(cand.userId, {
          content: `🎉 Det ble ledig plass! Du har fått plassen på **${fresh.title}**. Bruk \`/mine-oppgaver\` for å se den, og \`/ferdig\` når du er ferdig.`,
        });
      } else if (failedAt(r, 1)) {
        break; // oppgaven ble full
      }
    }
  }

  if (p.notify) {
    const signups = await queryAll({
      KeyConditionExpression: "PK = :p AND begins_with(SK, :s)",
      FilterExpression: "#st IN (:a, :w)",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":p": `TASK#${p.taskId}`,
        ":s": "SIGNUP#",
        ":a": "active",
        ":w": "waitlist",
      },
    });
    for (const s of signups.slice(0, 50)) {
      if (await tryDM(s.userId, { content: p.notify })) notified++;
    }
  }
  return { promoted, notified };
}

/* ============================================================
 * Fase 4: /eksport (CSV)
 * ============================================================ */

const EXPORT_LABELS = {
  alt: "Alt",
  frivillige: "Frivillige",
  oppgaver: "Oppgaver",
  poenglogg: "Poenglogg",
  moter: "Møter",
};

// Én gjenbrukt formatter: å opprette en ny per rad er ca. 30 ganger tregere (merkbart ved store eksporter)
const OSLO_STAMP = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Oslo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const osloStamp = (iso) => (iso ? OSLO_STAMP.format(new Date(iso)) : "");

// Norsk Excel: semikolon som skilletegn, komma som desimaltegn, UTF-8 med BOM.
// Tekst som starter med = + - @ prefikses, så regneark ikke tolker den som formel.
function csvCell(v, forceText = false) {
  if (v === null || v === undefined) return "";
  // IDer som ligner tall (f.eks. 12e45678 eller 18-sifrede Discord-IDer) tvinges til tekst, så Excel/Sheets ikke runder av
  if (forceText && typeof v === "string" && /^[\d.]+(e[+-]?\d+)?$/i.test(v))
    return `="${v}"`;
  if (typeof v === "boolean") return v ? "ja" : "nei";
  if (typeof v === "number") return String(v).replace(".", ",");
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function toCsv(header, rows, idCols = []) {
  const ids = new Set(idCols);
  const lines = [
    header.map((h) => csvCell(h)),
    ...rows.map((r) => r.map((v, c) => csvCell(v, ids.has(c)))),
  ];
  return "\uFEFF" + lines.map((l) => l.join(";")).join("\r\n") + "\r\n";
}

/* ---------- XLSX uten avhengigheter (zip + Office Open XML) ---------- */

const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const SHEET_NAMES = {
  frivillige: "Frivillige",
  oppgaver: "Oppgaver",
  poenglogg: "Poenglogg",
  moter: "Møter",
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let n = 0; n < buf.length; n++)
    c = CRC_TABLE[(c ^ buf[n]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Minimal zip-skriver (deflate). Nok for en xlsx-fil.
function zipFiles(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    const comp = deflateRawSync(raw);
    const crc = crc32(raw);

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4); // versjon som trengs
    lh.writeUInt16LE(0x0800, 6); // UTF-8-filnavn
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// Fjerner tegn som ikke er lov i XML (ellers blir filen «ødelagt» i Excel)
const xmlEscape = (s) =>
  String(s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function colLetter(n) {
  let s = "";
  for (let x = n + 1; x > 0; x = Math.floor((x - 1) / 26))
    s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

// «2026-11-02 10:00:00» eller «2026-11-02» → Excel-dato (serienummer, uten tidssone)
function excelSerial(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2}))?$/.exec(
    String(str),
  );
  if (!m) return null;
  const [y, mo, d, h = 0, mi = 0, se = 0] = m
    .slice(1)
    .map((x) => (x === undefined ? undefined : Number(x)));
  return Date.UTC(y, mo - 1, d, h, mi, se) / 86400000 + 25569;
}

function sheetXml(header, rows, { idCols = [], dateCols = [] } = {}) {
  const idSet = new Set(idCols);
  const dateSet = new Set(dateCols);
  const widths = header.map((h) => Math.min(60, String(h).length + 4));
  const out = [
    `<row r="1">${header
      .map(
        (h, c) =>
          `<c r="${colLetter(c)}1" s="1" t="inlineStr"><is><t>${xmlEscape(h)}</t></is></c>`,
      )
      .join("")}</row>`,
  ];
  rows.forEach((row, r) => {
    const cells = [];
    row.forEach((v, c) => {
      if (v === null || v === undefined || v === "") return;
      const ref = `${colLetter(c)}${r + 2}`;
      if (r < 300)
        widths[c] = Math.max(widths[c], Math.min(60, String(v).length + 2));
      if (!idSet.has(c) && typeof v === "number" && Number.isFinite(v)) {
        cells.push(`<c r="${ref}"><v>${v}</v></c>`);
      } else if (!idSet.has(c) && typeof v === "boolean") {
        cells.push(`<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`);
      } else if (dateSet.has(c) && excelSerial(v) !== null) {
        cells.push(
          `<c r="${ref}" s="${String(v).length === 10 ? 3 : 2}"><v>${excelSerial(v)}</v></c>`,
        );
      } else {
        // IDer og all annen tekst lagres som tekst, så Excel aldri runder av eller tolker dem
        cells.push(
          `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(v)}</t></is></c>`,
        );
      }
    });
    out.push(`<row r="${r + 2}">${cells.join("")}</row>`);
  });
  const cols = widths
    .map(
      (w, c) =>
        `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`,
    )
    .join("");
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>` +
    `<selection pane="bottomLeft"/></sheetView></sheetViews>` +
    `<cols>${cols}</cols><sheetData>${out.join("")}</sheetData>` +
    `<autoFilter ref="A1:${colLetter(header.length - 1)}${rows.length + 1}"/></worksheet>`
  );
}

const XLSX_STYLES =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
  `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
  `<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd\\ hh:mm"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd"/></numFmts>` +
  `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
  `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
  `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
  `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
  `<cellXfs count="4">` +
  `<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
  `<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
  `<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>` +
  `</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

// sheets: [{ name, header, rows, idCols, dateCols }]
function buildXlsx(sheets) {
  const n = sheets.length;
  const files = [
    {
      name: "[Content_Types].xml",
      data:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
        `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
        `<Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        sheets
          .map(
            (_, k) =>
              `<Override PartName="/xl/worksheets/sheet${k + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
          )
          .join("") +
        `</Types>`,
    },
    {
      name: "_rels/.rels",
      data:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: "xl/workbook.xml",
      data:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
        sheets
          .map(
            (s, k) =>
              `<sheet name="${xmlEscape(s.name)}" sheetId="${k + 1}" r:id="rId${k + 1}"/>`,
          )
          .join("") +
        `</sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        sheets
          .map(
            (_, k) =>
              `<Relationship Id="rId${k + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${k + 1}.xml"/>`,
          )
          .join("") +
        `<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    },
    { name: "xl/styles.xml", data: XLSX_STYLES },
    ...sheets.map((s, k) => ({
      name: `xl/worksheets/sheet${k + 1}.xml`,
      data: sheetXml(s.header, s.rows, s),
    })),
  ];
  return zipFiles(files);
}

async function scanAll(params) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const r = await db.send(
      new ScanCommand({ TableName: TABLE, ...params, ExclusiveStartKey }),
    );
    for (const item of r.Items ?? []) items.push(item);
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

// Henter alle elementer av én type, evt. avgrenset på et tidsfelt (ISO-strenger)
function scanEntity(entity, { field, fromIso, toIso } = {}) {
  const names = {};
  const values = { ":e": entity };
  let filter = "entity = :e";
  if (field && fromIso) {
    names["#t"] = field;
    values[":f"] = fromIso;
    filter += " AND #t >= :f";
  }
  if (field && toIso) {
    names["#t"] = field;
    values[":t"] = toIso;
    filter += " AND #t < :t";
  }
  return scanAll({
    FilterExpression: filter,
    ...(Object.keys(names).length ? { ExpressionAttributeNames: names } : {}),
    ExpressionAttributeValues: values,
  });
}

async function buildExport(type, { fraIso, toIso }) {
  const range = { fromIso: fraIso, toIso };
  if (type === "frivillige") {
    const [profiles, approved] = await Promise.all([
      scanAll({
        FilterExpression: "SK = :s",
        ExpressionAttributeValues: { ":s": "PROFILE" },
      }),
      scanAll({
        FilterExpression: "entity = :e AND #st = :a",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: { ":e": "COMPLETION", ":a": "approved" },
      }),
    ]);
    const done = new Map();
    for (const c of approved) done.set(c.userId, (done.get(c.userId) ?? 0) + 1);
    const rows = profiles
      .map((p) => ({ ...p, userId: p.PK.replace("USER#", "") }))
      .sort((a, b) => (b.totalEarned ?? 0) - (a.totalEarned ?? 0))
      .map((p) => [
        p.userId,
        p.points ?? 0,
        p.totalEarned ?? 0,
        LEVELS.find((l) => l.key === p.level)?.name ?? "",
        p.attendanceStreak ?? 0,
        p.lastStreakWeek ?? "",
        done.get(p.userId) ?? 0,
        osloStamp(p.createdAt),
      ]);
    return {
      header: [
        "discord_id",
        "poeng",
        "totalt_opptjent",
        "nivå",
        "streak_uker",
        "siste_streak_uke",
        "fullførte_oppgaver",
        "opprettet",
      ],
      rows,
      userCol: 0,
      idCols: [0],
      dateCols: [7],
    };
  }

  if (type === "oppgaver") {
    const tasks = (
      await scanEntity("TASK", { field: "createdAt", ...range })
    ).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return {
      header: [
        "id",
        "tittel",
        "størrelse",
        "poeng",
        "påmeldte",
        "fullført_av",
        "status",
        "frist",
        "opprettet",
        "mal_id",
        "opprettet_av",
      ],
      rows: tasks.map((t) => [
        t.id,
        t.title,
        SIZES[t.size] ?? t.size,
        t.points,
        t.filledSlots,
        t.completedBy ?? "",
        t.status,
        t.deadline ? `${t.deadline}${t.deadlineTime ? ` ${t.deadlineTime}` : ""}` : "",
        osloStamp(t.createdAt),
        t.templateId ?? "",
        t.createdBy ?? "",
      ]),
      userCol: null,
      idCols: [0, 5, 9, 10],
      dateCols: [7, 8],
    };
  }

  if (type === "poenglogg") {
    const logs = (
      await scanEntity("LOG", { field: "createdAt", ...range })
    ).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return {
      header: [
        "tidspunkt",
        "discord_id",
        "poeng",
        "grunnlag",
        "multiplikator",
        "begrunnelse",
        "gitt_av",
        "oppgave_id",
      ],
      rows: logs.map((l) => [
        osloStamp(l.createdAt),
        l.PK.replace("USER#", ""),
        l.delta,
        l.basePoints ?? l.delta,
        l.multiplier ?? 1,
        l.reason ?? "",
        l.givenBy ?? "",
        l.taskId ?? "",
      ]),
      userCol: 1,
      idCols: [1, 6, 7],
      dateCols: [0],
    };
  }

  // møter
  const meetings = (
    await scanEntity("MEETING", { field: "startsAt", ...range })
  ).sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const absentBy = new Map();
  for (const a of await scanEntity("ABSENCE"))
    absentBy.set(a.meetingId, (absentBy.get(a.meetingId) ?? 0) + 1);
  return {
    header: [
      "id",
      "tittel",
      "start",
      "plasser",
      "påmeldte",
      "møtte_opp",
      "obligatorisk",
      "meldt_forfall",
    ],
    rows: meetings.map((m) => [
      m.id,
      m.title,
      osloStamp(m.startsAt),
      m.slots,
      m.filledSlots,
      m.attendedCount ?? 0,
      m.required ? "ja" : "nei",
      absentBy.get(m.id) ?? 0,
    ]),
    userCol: null,
    idCols: [0],
    dateCols: [2],
  };
}

// Navn: først servernavn (kallenavn), ellers globalt visningsnavn/brukernavn.
// Faller tilbake til /users/{id}, som virker uten GUILD_ID og uten at personen er på serveren.
async function lookupNames(userIds, cache = new Map(), problems = {}) {
  const guild = guildIdOf(await loadSettings());
  if (!guild) problems.noGuild = true;
  const missing = [...new Set(userIds)]
    .filter((id) => !cache.has(id))
    .slice(0, 500);
  for (const part of chunk(missing, 5)) {
    await Promise.all(
      part.map(async (id) => {
        let name = null;
        let left = false;
        if (guild) {
          try {
            const m = await discord(`/guilds/${guild}/members/${id}`);
            name = m.nick ?? m.user?.global_name ?? m.user?.username ?? null;
          } catch (err) {
            if (err.status === 404) left = true;
            else {
              problems.guildError ??= `Discord svarte ${err.status ?? "feil"}`;
              console.warn("Servernavn feilet for", id, err.message);
            }
          }
        }
        if (!name) {
          try {
            const u = await discord(`/users/${id}`);
            name =
              (u.global_name ?? u.username ?? "") +
              (left && (u.global_name ?? u.username)
                ? " (forlatt serveren)"
                : "");
          } catch (err) {
            problems.userError ??= `Discord svarte ${err.status ?? "feil"}`;
            console.warn("Brukernavn feilet for", id, err.message);
            name = left ? "(forlatt serveren)" : "";
          }
        }
        cache.set(id, name ?? "");
      }),
    );
  }
  return cache;
}

const EXPORT_MAX_BYTES = 9.5 * 1024 * 1024; // Discord tar imot ca. 10 MB per melding uten serverboost
const EXPORT_ALL = ["frivillige", "oppgaver", "poenglogg", "moter"];

// Sender én melding med null eller flere filer på DM.
// Er DM stengt, havner den i admin-kanalen.
async function deliverToRequester(p, content, files = []) {
  const makeForm = (text) => {
    const form = new FormData();
    form.append(
      "payload_json",
      JSON.stringify({
        content: text,
        ...(files.length
          ? { attachments: files.map((f, n) => ({ id: n, filename: f.name })) }
          : {}),
        allowed_mentions: { users: [p.requesterId] },
      }),
    );
    files.forEach((f, n) =>
      form.append(`files[${n}]`, new Blob([f.data], { type: f.mime }), f.name),
    );
    return form;
  };
  try {
    const ch = await discord("/users/@me/channels", {
      method: "POST",
      body: { recipient_id: p.requesterId },
    });
    await discord(`/channels/${ch.id}/messages`, {
      method: "POST",
      form: makeForm(content),
      timeout: 30000,
    });
    return "dm";
  } catch (err) {
    console.warn("Kunne ikke sende eksport på DM:", err.message);
    if (!p.adminChannelId) throw err;
    await discord(`/channels/${p.adminChannelId}/messages`, {
      method: "POST",
      form: makeForm(
        `<@${p.requesterId}> DM var stengt, så eksporten ligger her:\n${content}`,
      ),
      timeout: 30000,
    });
    return "kanal";
  }
}

async function runExport(p) {
  try {
    const fraIso = p.fra ? osloLocalToIso(p.fra, "00:00") : undefined;
    const toIso = p.til
      ? osloLocalToIso(addDays(p.til, 1), "00:00")
      : undefined; // «til» er inklusiv
    const types = p.type === "alt" ? EXPORT_ALL : [p.type];
    const format = p.format === "csv" ? "csv" : "xlsx";
    const nameCache = new Map();
    const nameProblems = {};
    const datasets = [];
    const lines = [];

    for (const type of types) {
      let { header, rows, userCol, idCols, dateCols } = await buildExport(
        type,
        { fraIso, toIso },
      );
      if (p.names && userCol !== null && rows.length) {
        await lookupNames(
          rows.map((r) => r[userCol]),
          nameCache,
          nameProblems,
        );
        const shift = (cols) => cols.map((c) => (c > userCol ? c + 1 : c));
        header = [
          ...header.slice(0, userCol + 1),
          "brukernavn",
          ...header.slice(userCol + 1),
        ];
        rows = rows.map((r) => [
          ...r.slice(0, userCol + 1),
          nameCache.get(r[userCol]) ?? "",
          ...r.slice(userCol + 1),
        ]);
        idCols = shift(idCols);
        dateCols = shift(dateCols);
      }
      datasets.push({
        type,
        name: SHEET_NAMES[type],
        header,
        rows,
        idCols,
        dateCols,
      });
      lines.push(
        `• ${EXPORT_LABELS[type]}: ${rows.length ? `${rows.length} rader` : "ingen rader"}`,
      );
    }

    if (p.names && nameCache.size) {
      const unresolved = [...nameCache.values()].filter((v) => !v).length;
      if (unresolved)
        lines.push(
          `⚠️ Brukernavn: fikk ikke hentet ${unresolved} av ${nameCache.size}` +
            (nameProblems.userError || nameProblems.guildError
              ? ` (${nameProblems.userError ?? nameProblems.guildError})`
              : "") +
            ". Sjekk at `DISCORD_TOKEN` er riktig, og se CloudWatch-loggen.",
        );
      if (nameProblems.noGuild)
        lines.push(
          "ℹ️ `GUILD_ID` mangler på Lambdaen, så navnene er globale brukernavn og ikke kallenavn på serveren.",
        );
      else if (nameProblems.guildError && !unresolved)
        lines.push(
          `ℹ️ Fikk ikke hentet kallenavn på serveren (${nameProblems.guildError}), så navnene er globale brukernavn.`,
        );
    }

    const files = [];
    if (datasets.some((d) => d.rows.length)) {
      if (format === "xlsx") {
        // Én arbeidsbok med én fane per type (tomme typer får en fane med bare overskrifter)
        const data = buildXlsx(datasets);
        if (data.length > EXPORT_MAX_BYTES)
          lines.push(
            "⚠️ Excel-filen ble for stor for Discord. Avgrens perioden med `fra` og `til`, eller bruk `format:csv`.",
          );
        else
          files.push({
            name: `eksport-${p.type}-${todayOslo()}.xlsx`,
            data,
            mime: XLSX_MIME,
          });
      } else {
        for (const d of datasets.filter((x) => x.rows.length)) {
          const data = Buffer.from(toCsv(d.header, d.rows, d.idCols), "utf8");
          if (data.length > EXPORT_MAX_BYTES) {
            lines.push(
              `⚠️ ${EXPORT_LABELS[d.type]}: filen er for stor for Discord. Avgrens perioden med \`fra\` og \`til\``,
            );
            continue;
          }
          files.push({
            name: `eksport-${d.type}-${todayOslo()}.csv`,
            data,
            mime: "text/csv; charset=utf-8",
          });
        }
      }
    }

    const period =
      p.fra || p.til ? ` (${p.fra ?? "start"} til ${p.til ?? "nå"})` : "";
    const footer =
      format === "xlsx"
        ? "Excel-fil med én fane per type. Åpnes direkte i Excel og Google Sheets. Inneholder personopplysninger, så ikke del den videre."
        : "Semikolon-separert UTF-8, åpnes direkte i Excel. Inneholder personopplysninger, så ikke del dem videre.";
    const content =
      `📤 **Eksport: ${EXPORT_LABELS[p.type]}**${period}\n${lines.join("\n")}` +
      (files.length ? `\n${footer}` : "");

    // Alle filene i én melding hvis de får plass, ellers én melding per fil
    const total = files.reduce((n, f) => n + f.data.length, 0);
    const groups =
      files.length && total > EXPORT_MAX_BYTES
        ? files.map((f) => [f])
        : [files];
    let where;
    for (const [n, group] of groups.entries()) {
      where = await deliverToRequester(
        p,
        n === 0 ? content : `📎 ${group.map((f) => f.name).join(", ")}`,
        group,
      );
    }
    return { files: files.length, where, format };
  } catch (err) {
    console.error("Eksport feilet:", err);
    const hint = /AccessDenied|not authorized/i.test(String(err.message))
      ? " Lambdaen mangler trolig tillatelsen `dynamodb:Scan` (se SETUP.md)."
      : "";
    await deliverToRequester(
      p,
      `⚠️ Eksporten feilet: ${String(err.message).slice(0, 200)}.${hint}`,
    ).catch(() => {});
    return { error: String(err.message) };
  }
}

async function cmdEksport(i, opts, userId) {
  if (!isAdmin(i)) return ephemeral(NO_ACCESS);
  for (const key of ["fra", "til"]) {
    if (
      opts[key] &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(opts[key]) ||
        Number.isNaN(Date.parse(opts[key])))
    )
      return ephemeral(
        `\`${key}\` må skrives som ÅÅÅÅ-MM-DD, f.eks. 2026-11-01.`,
      );
  }
  if (opts.fra && opts.til && opts.fra > opts.til)
    return ephemeral("`fra` kan ikke være etter `til`.");

  const settings = await loadSettings();
  const started = await dispatchAsync({
    job: "export",
    type: opts.type,
    fra: opts.fra,
    til: opts.til,
    names: Boolean(opts.brukernavn),
    format: opts.format ?? "xlsx",
    requesterId: userId,
    adminChannelId: settings.adminChannelId,
  });
  if (!started)
    return ephemeral(
      "Jeg klarte ikke å starte eksporten. Sjekk at Lambdaen har tillatelsen `lambda:InvokeFunction` (se SETUP.md).",
    );
  const note =
    (opts.type === "frivillige" || opts.type === "alt") &&
    (opts.fra || opts.til)
      ? "\n_Merk: perioden brukes ikke for «Frivillige»._"
      : "";
  return ephemeral(
    `📤 Eksporten **${EXPORT_LABELS[opts.type]}** lages nå. ${(opts.format ?? "xlsx") === "xlsx" ? "Excel-filen kommer" : opts.type === "alt" ? "Filene kommer" : "Filen kommer"} på DM til deg om litt (eller i admin-kanalen hvis DM er stengt).${note}`,
  );
}

/* ============================================================
 * Fase 5: «Bli frivillig»-knapp og rollekrav for poeng
 * ============================================================ */

// Er rollekrav slått på (volunteerRoleId satt), må man ha rollen for å samle poeng
const isVolunteer = (i, settings) =>
  !settings.volunteerRoleId ||
  memberRoles(i).includes(settings.volunteerRoleId);

function notVolunteerReply(settings) {
  const where = settings.volunteerChannelId
    ? ` i <#${settings.volunteerChannelId}>`
    : "";
  return ephemeral(
    `🙋 For å samle poeng må du først bli frivillig. Trykk på «Bli frivillig»-knappen${where}, så får du rollen med en gang.`,
  );
}

function roleErrorHint(err) {
  if (err.status === 403)
    return "boten mangler tillatelsen *Manage Roles*, eller Frivillig-rollen ligger over botens rolle i rollelisten (Serverinnstillinger → Roller).";
  if (err.status === 404)
    return "rollen eller brukeren finnes ikke. Sjekk rolle-ID-en i `/innstillinger`.";
  return `Discord svarte ${err.status ?? "med en feil"}.`;
}

function volunteerButtonPayload(roleId, customText) {
  const text =
    customText ??
    `Vil du hjelpe til og samle poeng? Trykk på knappen under for å få rollen <@&${roleId}>.\n\n` +
      "Da kan du ta oppgaver med `/oppgaver`, delta på møter og få poeng.\n" +
      "Du kan når som helst gå ut igjen, og poengene dine blir liggende.";
  return {
    embeds: [{ title: "🙋 Bli frivillig", description: text, color: 0x57f287 }],
    components: [
      {
        type: 1,
        components: [
          button(3, "🙋 Bli frivillig", "join_vol"),
          button(2, "❓ Hvordan funker det?", "help"),
          button(2, "Slutt som frivillig", "leave_vol"),
        ],
      },
    ],
    allowed_mentions: { parse: [] },
  };
}

async function cmdFrivilligKnapp(i, opts, userId) {
  if (!isAdmin(i)) return ephemeral(NO_ACCESS);
  const settings = await loadSettings();
  if (!settings.volunteerRoleId)
    return ephemeral(
      "Sett først rollen: `/innstillinger innstilling:Discord-rolle: Frivillig verdi:<rolle-ID>`. Lag rollen i Serverinnstillinger → Roller hvis du ikke har den.",
    );

  try {
    await postToChannel(
      i.channel_id,
      volunteerButtonPayload(settings.volunteerRoleId, opts.tekst),
    );
  } catch (err) {
    console.error("Kunne ikke poste frivillig-knapp", err.message);
    return ephemeral(
      "Jeg fikk ikke postet i denne kanalen. Gi meg tillatelsene *Se kanal*, *Send meldinger* og *Bygg inn lenker* her.",
    );
  }
  // Husk kanalen, så beskjeden til de som mangler rollen kan peke hit
  await db
    .send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: "CONFIG", SK: "SETTINGS" },
        UpdateExpression: "SET volunteerChannelId = :c, updatedAt = :ts",
        ExpressionAttributeValues: { ":c": i.channel_id, ":ts": now() },
      }),
    )
    .catch((e) =>
      console.warn("Kunne ikke lagre volunteerChannelId", e.message),
    );
  return ephemeral(
    "✅ Knappen er lagt ut i kanalen. Fest meldingen (høyreklikk → Fest melding) så den blir stående.",
  );
}

async function joinVolunteer(i) {
  const settings = await loadSettings();
  const roleId = settings.volunteerRoleId;
  if (!roleId)
    return ephemeral(
      "Frivillig-rollen er ikke satt opp ennå. Si fra til en admin 🙂",
    );
  const user = userOf(i);
  if (memberRoles(i).includes(roleId))
    return ephemeral(
      "Du er allerede frivillig 🎉 Se hva som er ledig med `/oppgaver`.",
    );

  const guild = i.guild_id ?? process.env.GUILD_ID;
  try {
    await discord(`/guilds/${guild}/members/${user.id}/roles/${roleId}`, {
      method: "PUT",
    });
  } catch (err) {
    console.error("Kunne ikke gi frivillig-rolle:", err.message);
    if (settings.adminChannelId)
      await withTimeout(
        postToChannel(settings.adminChannelId, {
          content: `⚠️ Jeg kunne ikke gi Frivillig-rollen til <@${user.id}>: ${roleErrorHint(err)}`,
          allowed_mentions: { parse: [] },
        }),
        1500,
      );
    return ephemeral(
      "Beklager, jeg klarte ikke å gi deg rollen akkurat nå. Jeg har gitt admin beskjed 🙏",
    );
  }
  return ephemeral(
    "🙌 Velkommen som frivillig! Rollen er din. Slik kommer du i gang:\n" +
      "• `/oppgaver` – se og ta oppgaver\n" +
      "• `/mine-oppgaver` – dine oppgaver\n" +
      "• `/poeng` – se poengene dine\n" +
      "Husk å ha DM åpne fra serveren, så får du beskjeder fra meg 💙",
  );
}

async function leaveVolunteer(i) {
  const settings = await loadSettings();
  const roleId = settings.volunteerRoleId;
  if (!roleId) return ephemeral("Frivillig-rollen er ikke satt opp.");
  const user = userOf(i);
  if (!memberRoles(i).includes(roleId))
    return ephemeral("Du er ikke frivillig akkurat nå 🙂");

  const open = await userSignups(user.id, ["active", "waitlist", "submitted"]);
  if (open.length)
    return ephemeral(
      `Du har ${open.length} oppgave${open.length === 1 ? "" : "r"} (eller ventelisteplass) som ikke er avsluttet. Slipp eller ferdigmeld dem først med \`/mine-oppgaver\`, så kan du melde deg ut.`,
    );
  const guild = i.guild_id ?? process.env.GUILD_ID;
  try {
    await discord(`/guilds/${guild}/members/${user.id}/roles/${roleId}`, {
      method: "DELETE",
    });
  } catch (err) {
    console.error("Kunne ikke fjerne frivillig-rolle:", err.message);
    return ephemeral(
      "Beklager, jeg klarte ikke å ta bort rollen akkurat nå. Prøv igjen, eller si fra til en admin 🙏",
    );
  }
  return ephemeral(
    "👋 Du er ikke lenger frivillig. Poengene dine ligger trygt, og du kan trykke på «Bli frivillig» igjen når som helst. Takk for innsatsen! 💙",
  );
}

// Gir rollen til alle som allerede har en poengprofil, så ingen faller utenfor når rollekravet slås på
async function cmdFrivilligSynk(i, opts, userId) {
  if (!isAdmin(i)) return ephemeral(NO_ACCESS);
  const settings = await loadSettings();
  if (!settings.volunteerRoleId)
    return ephemeral(
      "Sett først rollen med `/innstillinger` (Discord-rolle: Frivillig).",
    );
  const started = await dispatchAsync({
    job: "grantRole",
    requesterId: userId,
    guildId: i.guild_id ?? process.env.GUILD_ID,
    roleId: settings.volunteerRoleId,
    adminChannelId: settings.adminChannelId,
  });
  if (!started)
    return ephemeral(
      "Jeg klarte ikke å starte jobben. Sjekk at Lambdaen har tillatelsen `lambda:InvokeFunction` (se SETUP.md).",
    );
  return ephemeral(
    "⏳ Gir rollen til alle som allerede har poeng. Du får en DM med resultatet når jeg er ferdig.",
  );
}

async function runGrantRole(p) {
  try {
    const profiles = await scanAll({
      FilterExpression: "SK = :s",
      ExpressionAttributeValues: { ":s": "PROFILE" },
    });
    const ids = profiles.map((x) => x.PK.replace("USER#", ""));
    let given = 0;
    let left = 0;
    let failed = 0;
    let firstError;
    for (const part of chunk(ids, 5)) {
      await Promise.all(
        part.map(async (id) => {
          try {
            await discord(
              `/guilds/${p.guildId}/members/${id}/roles/${p.roleId}`,
              { method: "PUT" },
            );
            given++;
          } catch (err) {
            if (err.status === 404) left++;
            else {
              failed++;
              firstError ??= err;
            }
          }
        }),
      );
    }
    const parts = [
      `✅ Frivillig-rollen er gitt til **${given}** av ${ids.length} med poengprofil.`,
    ];
    if (left) parts.push(`${left} er ikke lenger på serveren.`);
    if (failed) parts.push(`⚠️ ${failed} feilet: ${roleErrorHint(firstError)}`);
    await deliverToRequester(p, parts.join("\n"));
    return { given, left, failed };
  } catch (err) {
    console.error("grantRole feilet:", err);
    await deliverToRequester(
      p,
      `⚠️ Jobben feilet: ${String(err.message).slice(0, 200)}`,
    ).catch(() => {});
    return { error: String(err.message) };
  }
}

/* ============================================================
 * Fase 6: møtemaler (gjentakende møter som legges ut automatisk)
 * ============================================================ */

const meetingTemplateKey = (id) => ({
  PK: `MEETINGTEMPLATE#${id}`,
  SK: "META",
});
const listMeetingTemplates = () =>
  queryAll({
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1PK = :p",
    ExpressionAttributeValues: { ":p": "MEETINGTEMPLATES" },
  });

const daysBetween = (a, b) =>
  Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

// Første forekomst på eller etter datoen `from` (norsk dato, ÅÅÅÅ-MM-DD)
function nextOccurrence(tpl, from) {
  if (tpl.interval === "weekly")
    return addDays(from, (tpl.anchorDay - isoWeekday(from) + 7) % 7);
  if (tpl.interval === "biweekly") {
    const gap = daysBetween(tpl.startDate, from);
    return gap <= 0
      ? tpl.startDate
      : addDays(tpl.startDate, Math.ceil(gap / 14) * 14);
  }
  const [y, m] = from.split("-").map(Number);
  const thisMonth = `${y}-${pad(m)}-${pad(tpl.anchorDay)}`;
  if (thisMonth >= from) return thisMonth;
  return `${m === 12 ? y + 1 : y}-${pad(m === 12 ? 1 : m + 1)}-${pad(tpl.anchorDay)}`;
}

// Neste møte som ikke har startet ennå
function upcomingOccurrence(tpl) {
  const occ = nextOccurrence(tpl, todayOslo());
  return Date.parse(osloLocalToIso(occ, tpl.time)) <= Date.now()
    ? nextOccurrence(tpl, addDays(occ, 1))
    : occ;
}

function describeMeetingSchedule(t) {
  if (t.interval === "weekly")
    return `hver ${WEEKDAYS[t.anchorDay - 1]} kl. ${t.time}`;
  if (t.interval === "biweekly")
    return `annenhver ${WEEKDAYS[t.anchorDay - 1]} kl. ${t.time}`;
  return `den ${t.anchorDay}. hver måned kl. ${t.time}`;
}

function channelErrorHint(err) {
  if (err.status === 403)
    return "boten mangler tilgang i kanalen. Den trenger *Se kanal*, *Send meldinger* og *Bygg inn lenker* der.";
  if (err.status === 404)
    return "kanalen finnes ikke lenger. Slett malen og lag den på nytt.";
  return `Discord svarte ${err.status ?? "med en feil"}.`;
}

// Legger ut neste møte hvis det er innenfor «legg ut så mange dager før». Trygt å kjøre flere ganger.
// Gir null (ikke aktuelt), { meeting } (lagt ut) eller { error } (kunne ikke poste, rullet tilbake).
async function spawnMeetingFromTemplate(tpl) {
  const today = todayOslo();
  const occ = upcomingOccurrence(tpl);
  if (daysBetween(today, occ) > (tpl.leadDays ?? 3)) return null;
  if (tpl.lastOccurrence && tpl.lastOccurrence >= occ) return null;

  const id = randomBytes(4).toString("hex");
  const meeting = {
    ...meetingKey(id),
    entity: "MEETING",
    id,
    title: tpl.title,
    slots: tpl.slots,
    required: tpl.required === true,
    filledSlots: 0,
    attendedCount: 0,
    startsAt: osloLocalToIso(occ, tpl.time),
    createdBy: "system",
    createdAt: now(),
    templateId: tpl.id,
    ...meetingIndex(osloLocalToIso(occ, tpl.time)),
  };
  const r = await transact([
    {
      Update: {
        TableName: TABLE,
        Key: meetingTemplateKey(tpl.id),
        UpdateExpression: "SET lastOccurrence = :o",
        ConditionExpression:
          "attribute_not_exists(lastOccurrence) OR lastOccurrence < :o",
        ExpressionAttributeValues: { ":o": occ },
      },
    },
    {
      Put: {
        TableName: TABLE,
        Item: meeting,
        ConditionExpression: "attribute_not_exists(PK)",
      },
    },
  ]);
  if (!r.ok) return null; // noen andre rakk det først

  try {
    const settings = await loadSettings();
    const channelId = meetingChannelFor(settings, tpl.channelId);
    const msg = await postToChannel(channelId, {
      ...(await renderMeetingFull(meeting)),
      ...rolePing(settings, "meetingPingRole"),
    });
    await saveMeetingMessage(id, msg);
    await queueMorningPing(settings, "meetingPingRole", channelId, meeting.title);
    return { meeting, occ };
  } catch (err) {
    console.error("Kunne ikke poste møte fra mal", tpl.id, err.message);
    await db
      .send(new DeleteCommand({ TableName: TABLE, Key: meetingKey(id) }))
      .catch(() => {});
    await db
      .send(
        new UpdateCommand({
          TableName: TABLE,
          Key: meetingTemplateKey(tpl.id),
          UpdateExpression: "REMOVE lastOccurrence",
          ConditionExpression: "lastOccurrence = :o",
          ExpressionAttributeValues: { ":o": occ },
        }),
      )
      .catch(() => {});
    return { error: err, occ };
  }
}

async function cmdMoteMalNy(i, opts, userId) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  const interval = opts.intervall;
  const dag = opts.dag;
  if (interval !== "monthly" && dag > 7)
    return ephemeral(
      "For ukentlige og annenhver-uke-møter må `dag` være 1–7 (1 = mandag, 7 = søndag).",
    );
  const m = /^([01]?\d|2[0-3])[:.]([0-5]\d)$/.exec(opts.klokkeslett.trim());
  if (!m)
    return ephemeral("Bruk klokkeslett som TT:MM, f.eks. 18:30 (norsk tid).");
  const time = `${pad(Number(m[1]))}:${m[2]}`;

  let startDate;
  if (interval === "biweekly") {
    const today = todayOslo();
    startDate = addDays(today, (dag - isoWeekday(today) + 7) % 7);
    if (Date.parse(osloLocalToIso(startDate, time)) <= Date.now())
      startDate = addDays(startDate, 7);
  }

  const id = randomBytes(4).toString("hex");
  const tpl = {
    ...meetingTemplateKey(id),
    entity: "MEETINGTEMPLATE",
    id,
    title: opts.tittel,
    time,
    interval,
    anchorDay: dag,
    startDate,
    slots: opts.plasser ?? null, // null = ubegrenset
    required: opts.påkrevd === true, // obligatorisk: forfall må meldes med grunn
    leadDays: opts.dagerfor ?? (await loadSettings()).meetingLeadDays,
    channelId: opts.kanal ?? i.channel_id,
    createdBy: userId,
    createdAt: now(),
    GSI1PK: "MEETINGTEMPLATES",
    GSI1SK: id,
  };
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: tpl,
      ConditionExpression: "attribute_not_exists(PK)",
    }),
  );

  const spawned = await spawnMeetingFromTemplate(tpl);
  const settings = await loadSettings();
  const target = meetingChannelFor(settings, tpl.channelId);
  const head =
    `✅ Møtemal **${tpl.title}** opprettet (${describeMeetingSchedule(tpl)}, i <#${target}>${tpl.required ? ", obligatorisk" : ""}).` +
    (opts.kanal && settings.meetingChannelId && opts.kanal !== settings.meetingChannelId
      ? `\n_Merk: møtekanalen <#${settings.meetingChannelId}> er satt i /innstillinger, så møtene legges ut der og ikke i <#${opts.kanal}>._`
      : "");
  if (spawned?.meeting)
    return ephemeral(`${head}\nNeste møte er allerede lagt ut i kanalen.`);
  if (spawned?.error)
    return ephemeral(
      `${head}\n⚠️ Jeg fikk ikke lagt ut neste møte: ${channelErrorHint(spawned.error)} Jeg prøver igjen i natt.`,
    );
  const next = upcomingOccurrence(tpl);
  return ephemeral(
    `${head}\nNeste møte er ${fmtDate(next)}, og det legges ut automatisk ${tpl.leadDays === 0 ? "samme dag" : `${tpl.leadDays} dager før`}.`,
  );
}

async function cmdMoteMalListe(i) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  const [templates, settings] = await Promise.all([
    listMeetingTemplates(),
    loadSettings(),
  ]);
  if (!templates.length)
    return ephemeral("Ingen møtemaler ennå. Lag en med `/møtemal-ny`.");
  const lines = templates.map(
    (t) =>
      `• **${t.title}** · ${describeMeetingSchedule(t)} · <#${meetingChannelFor(settings, t.channelId)}> · ${t.required ? "❗ obligatorisk · " : ""}${t.slots == null ? "ubegrenset" : `${t.slots} plasser`} · legges ut ${t.leadDays === 0 ? "samme dag" : `${t.leadDays} dager før`} · neste: ${fmtDate(upcomingOccurrence(t))}`,
  );
  return ephemeral(`**Møtemaler**\n${lines.join("\n")}`.slice(0, 1990));
}

// Endre en eksisterende møtemal. Gjelder møter som legges ut etter endringen.
async function cmdMoteMalRediger(i, opts) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  if (opts.påkrevd == null) return ephemeral("Velg hva du vil endre.");
  let tpl;
  try {
    const r = await db.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: meetingTemplateKey(opts.mal),
        UpdateExpression: "SET #rq = :rq, updatedAt = :ts",
        ConditionExpression: "attribute_exists(PK)",
        ExpressionAttributeNames: { "#rq": "required" },
        ExpressionAttributeValues: { ":rq": opts.påkrevd === true, ":ts": now() },
        ReturnValues: "ALL_NEW",
      }),
    );
    tpl = r.Attributes;
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException")
      return ephemeral("Fant ikke den malen. Velg en fra listen.");
    throw err;
  }
  return ephemeral(
    `✅ **${tpl.title}** er nå ${tpl.required ? "**obligatorisk**. Den som ikke kan komme, må oppgi en grunn" : "**ikke obligatorisk** lenger"}.\n` +
      `Gjelder møter som legges ut fra nå av. Et møte som allerede er lagt ut, beholder det gamle oppsettet.`,
  );
}

async function cmdMoteMalSlett(i, opts) {
  if (!isAdmin(i)) return ephemeral(NO_ACCESS);
  try {
    await db.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: meetingTemplateKey(opts.mal),
        ConditionExpression: "attribute_exists(PK)",
      }),
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException")
      return ephemeral("Fant ikke den malen. Velg en fra listen.");
    throw err;
  }
  return ephemeral(
    "🗑️ Møtemalen er slettet. Møter som allerede er lagt ut, blir liggende.",
  );
}

/* ============================================================
 * /oppsett: lager rollene og kanalene boten trenger
 * Trygt å kjøre flere ganger: bruker det som finnes (lagret ID eller samme navn),
 * lager bare det som mangler, og sletter eller endrer aldri noe.
 * ============================================================ */

const PERM = {
  ADMIN: 1n << 3n,
  MANAGE_CHANNELS: 1n << 4n,
  VIEW: 1n << 10n,
  SEND: 1n << 11n,
  EMBED: 1n << 14n,
  ATTACH: 1n << 15n,
  HISTORY: 1n << 16n,
  MANAGE_ROLES: 1n << 28n,
  MANAGE_MESSAGES: 1n << 13n, // brukes til å vise admin-kommandoene (se register.mjs)
  CREATE_PUBLIC_THREADS: 1n << 35n,
  CREATE_PRIVATE_THREADS: 1n << 36n,
  SEND_IN_THREADS: 1n << 38n,
};
const permBits = (...p) => p.reduce((a, b) => a | b, 0n).toString();

// botAssigns: boten gir og fjerner rollen selv, så den må ligge under botens rolle
const SETUP_ROLES = [
  { key: "adminRoleId", name: "Frivillig-admin", color: 0xe67e22, staff: true },
  { key: "leaderRoleId", name: "Voksen leder", color: 0x3498db, staff: true },
  { key: "volunteerRoleId", name: "Frivillig", color: 0x57f287, botAssigns: true, mentionable: true },
  { key: "roleRecruitId", name: "Rekrutt", color: 0x95a5a6, botAssigns: true },
  { key: "roleVeteranId", name: "Veteran", color: 0x5865f2, botAssigns: true },
  { key: "roleLegendId", name: "Legende", color: 0xf1c40f, botAssigns: true },
];

// staff: bare admin/ledere. volunteers: frivillige og ledere. public: alle leser, bare boten og ledere skriver.
// Første nøkkel bestemmer kanalen. De andre fylles bare inn hvis de ikke peker på en kanal fra før.
const SETUP_CHANNELS = [
  {
    keys: ["adminChannelId"],
    name: "frivillig-admin",
    access: "staff",
    topic:
      "Godkjenninger, forslag, ideer, nye gjester og forfall. Bare admin og ledere ser denne kanalen.",
  },
  {
    keys: ["hubChannelId", "fallbackChannelId", "summaryChannelId"],
    name: "frivillig",
    access: "volunteers",
    topic:
      "For frivillige: /oppgaver, /mine-oppgaver og /poeng. Ukesoppsummeringen kommer også her.",
  },
  {
    keys: ["archiveChannelId"],
    name: "oppgave-arkiv",
    access: "staff",
    topic:
      "Oppgaver der fristen gikk ut. Trykk «Legg ut igjen» for å gi en ny frist. Bare admin og ledere ser denne kanalen.",
  },
  {
    keys: ["taskChannelId"],
    name: "oppgaver",
    access: "readonly",
    topic:
      "Alle oppgaver legges ut her. Trykk Meld meg på og Ferdig på oppgaven. Lurer du på noe? Spør i #frivillig.",
  },
  {
    keys: ["meetingChannelId"],
    name: "møter",
    access: "volunteers",
    topic:
      "Alle møter legges ut her. Meld deg på, meld forfall og sjekk inn med knappene.",
  },
  {
    keys: ["presenceChannelId"],
    name: "innsjekk",
    access: "volunteers",
    topic:
      "Er du på Stikkontakten utenom åpningstid? Trykk Sjekk inn når du kommer og Sjekk ut når du går.",
  },
  {
    keys: ["volunteerChannelId"],
    name: "bli-frivillig",
    access: "public",
    topic: "Trykk på knappen for å bli frivillig.",
  },
  {
    keys: ["photoChannelId"],
    name: "før-og-etter",
    access: "public",
    topic: "Bilder av fullførte oppgaver. Bilder viser oppgaven, ikke personer.",
  },
  {
    keys: ["shoutoutChannelId"],
    name: "månedens-frivillige",
    access: "public",
    topic: "Månedens frivillige kåres her den 1. hver måned.",
  },
];

// Kan ikke skrive: meldinger, tråder og meldinger i tråder
const NO_TYPING = permBits(PERM.SEND, PERM.CREATE_PUBLIC_THREADS, PERM.CREATE_PRIVATE_THREADS, PERM.SEND_IN_THREADS);

function setupOverwrites(access, ids) {
  const talk = permBits(PERM.VIEW, PERM.SEND, PERM.HISTORY);
  const list = new Map();
  const add = (id, type, allow, deny = "0") =>
    id && !list.has(id) && list.set(id, { id, type, allow, deny });
  add(
    ids.bot,
    1,
    permBits(PERM.VIEW, PERM.SEND, PERM.EMBED, PERM.ATTACH, PERM.HISTORY),
  );
  add(ids.adminRoleId, 0, talk);
  add(ids.leaderRoleId, 0, talk);
  if (access === "volunteers") add(ids.volunteerRoleId, 0, talk);
  // readonly: frivillige ser kanalen og kan trykke på knappene, men ikke skrive
  if (access === "readonly" && ids.volunteerRoleId)
    add(ids.volunteerRoleId, 0, permBits(PERM.VIEW, PERM.HISTORY), NO_TYPING);
  if (access === "public" || (access === "readonly" && !ids.volunteerRoleId))
    add(ids.everyone, 0, permBits(PERM.VIEW, PERM.HISTORY), access === "readonly" ? NO_TYPING : permBits(PERM.SEND));
  else add(ids.everyone, 0, "0", permBits(PERM.VIEW));
  return [...list.values()];
}

async function withRetry(fn, tries = 3) {
  for (let n = 1; ; n++) {
    try {
      return await fn();
    } catch (err) {
      if (err.status !== 429 || n >= tries) throw err;
      await new Promise((r) => setTimeout(r, 3000 * n));
    }
  }
}

const setupError = (err, perm) =>
  err.status === 403
    ? `boten mangler tillatelsen *${perm}*`
    : `Discord svarte ${err.status ?? err.message}`;

// Første oppsett i en server er åpent for alle (ellers kommer ingen inn hvis admin-rollen
// mangler Discord-tillatelsen «Administrator»). Den som kjører det, låser det og blir admin.
// Låst = server-ID-en er denne serveren OG en admin-rolle er lagret. Uten admin-rolle er ingen
// admin ennå, så da er det fortsatt åpent. I en ny server åpner låsen seg igjen.
async function claimFirstSetup(guildId, userId) {
  try {
    await db.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: "CONFIG", SK: "SETTINGS" },
        UpdateExpression: "SET guildId = :g, setupBy = :u, setupAt = :ts",
        ConditionExpression:
          "attribute_not_exists(guildId) OR guildId <> :g OR attribute_not_exists(adminRoleId) OR attribute_type(adminRoleId, :nul)",
        ExpressionAttributeValues: {
          ":g": guildId,
          ":u": userId,
          ":ts": now(),
          ":nul": "NULL",
        },
      }),
    );
    resetSettingsCache();
    return true;
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return false;
    throw err;
  }
}

// Åpner låsen igjen hvis første oppsett feilet, så man kan prøve på nytt
async function releaseFirstSetup(guildId, userId) {
  await db
    .send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { PK: "CONFIG", SK: "SETTINGS" },
        UpdateExpression: "REMOVE guildId, setupBy, setupAt",
        ConditionExpression: "guildId = :g AND setupBy = :u",
        ExpressionAttributeValues: { ":g": guildId, ":u": userId },
      }),
    )
    .catch(() => {});
}

async function cmdOppsett(i, opts, userId) {
  if (!i.guild_id) return ephemeral("Kjør `/oppsett` i serveren, ikke på DM.");
  let firstRun = false;
  if (!isAdmin(i)) {
    // Ellers kunne hvem som helst gi seg selv en rolle med ekte Discord-tillatelser
    if (opts.adminrolle && !memberRoles(i).includes(opts.adminrolle))
      return ephemeral(
        "Du kan bare velge en admin-rolle du har selv. Velg en av dine roller, eller la `adminrolle` stå tom så lager boten en.",
      );
    firstRun = await claimFirstSetup(i.guild_id, userId);
    if (!firstRun)
      return ephemeral(
        "Oppsettet er allerede gjort i denne serveren, så bare admin kan kjøre det igjen.",
      );
  }
  const started = await dispatchAsync({
    job: "setup",
    guildId: i.guild_id,
    appId: i.application_id,
    token: i.token,
    userId,
    firstRun, // kjørt av en uten admin-tilgang: gi hen admin-rollen og logg det
    postButton: opts.knapp === true,
    // Valgfritt: bruk roller som finnes fra før i stedet for å lage nye
    chosenRoles: {
      ...(opts.adminrolle ? { adminRoleId: opts.adminrolle } : {}),
      ...(opts.lederrolle ? { leaderRoleId: opts.lederrolle } : {}),
    },
  });
  if (!started) {
    if (firstRun) await releaseFirstSetup(i.guild_id, userId);
    return ephemeral(
      "Jeg klarte ikke å starte oppsettet. Sjekk at Lambdaen har tillatelsen `lambda:InvokeFunction` (se SETUP.md).",
    );
  }
  return json({ type: 5, data: { flags: 64 } }); // «Boten tenker …», svaret kommer når jobben er ferdig
}

async function runSetup(p) {
  const g = p.guildId;
  const roleLines = [];
  const channelLines = [];
  const warnings = [];
  const steps = [];
  const updates = { guildId: g };
  let fatal = null;

  try {
    const settings = await loadSettings();
    const me = await discord("/users/@me");
    const [roles, channels, member] = await Promise.all([
      discord(`/guilds/${g}/roles`),
      discord(`/guilds/${g}/channels`),
      discord(`/guilds/${g}/members/${me.id}`),
    ]);
    const mine = roles.filter((r) => member.roles.includes(r.id));
    const perms = [roles.find((r) => r.id === g), ...mine].reduce(
      (a, r) => a | BigInt(r?.permissions ?? 0),
      0n,
    );
    const has = (bit) => (perms & (PERM.ADMIN | bit)) !== 0n;
    const missingPerms = [
      !has(PERM.MANAGE_ROLES) && "Manage Roles",
      !has(PERM.MANAGE_CHANNELS) && "Manage Channels",
    ].filter(Boolean);
    if (missingPerms.length) {
      const botRoles = mine.length
        ? mine.map((r) => `<@&${r.id}>`).join(", ")
        : "ingen roller";
      steps.push(
        `**Boten mangler ${missingPerms.map((x) => `*${x}*`).join(" og ")}.** Boten har nå: ${botRoles}. ` +
          `Slå på tillatelsene for botens rolle i Serverinnstillinger → Roller, eller gi boten en rolle som har dem (f.eks. admin/mod-rollen). Kjør så \`/oppsett\` igjen.`,
      );
    }
    const botTop = Math.max(0, ...mine.map((r) => r.position));
    const roleById = new Map(roles.map((r) => [r.id, r]));
    const ids = { everyone: g, bot: me.id };

    // ---- Roller ----
    for (const spec of SETUP_ROLES) {
      let chosen = p.chosenRoles?.[spec.key];
      if (chosen === g) {
        warnings.push(`@everyone kan ikke brukes som ${spec.name}. Bruker standard i stedet.`);
        chosen = undefined;
      }
      let role = roleById.get(chosen ?? settings[spec.key]) ?? null;
      let how = chosen && role ? "valgt av deg" : "fantes fra før";
      if (chosen && !role)
        warnings.push(`Fant ikke rollen du valgte som ${spec.name}. Bruker standard i stedet.`);
      if (!role) {
        role =
          roles.find(
            (r) => r.name.toLowerCase() === spec.name.toLowerCase(),
          ) ?? null;
        if (role) how = "fantes fra før med samme navn, tatt i bruk";
      }
      if (!role) {
        if (!has(PERM.MANAGE_ROLES)) {
          roleLines.push(`• ${spec.name}: ❌ ikke laget (boten mangler *Manage Roles*)`);
          continue;
        }
        try {
          const create = (permissions) =>
            withRetry(() =>
              discord(`/guilds/${g}/roles`, {
                method: "POST",
                body: {
                  name: spec.name,
                  color: spec.color,
                  permissions,
                  hoist: false,
                  mentionable: spec.mentionable === true, // Frivillig: så møtepåminnelser kan nevne rollen
                },
              }),
            );
          // Admin/leder får «Administrer meldinger», så de ser admin-kommandoene i kommandolisten.
          // Boten kan bare gi tillatelser den har selv. Har den ikke denne, lages rollen uten.
          role =
            spec.staff && has(PERM.MANAGE_MESSAGES)
              ? await create(permBits(PERM.MANAGE_MESSAGES))
              : await create("0");
          how = "laget nå";
        } catch (err) {
          roleLines.push(`• ${spec.name}: ❌ ${setupError(err, "Manage Roles")}`);
          continue;
        }
      } else if (spec.botAssigns && role.position >= botTop) {
        warnings.push(
          `<@&${role.id}> ligger over botens rolle, så boten kan ikke gi den. Dra botens rolle over den i Serverinnstillinger → Roller.`,
        );
      }
      updates[spec.key] = role.id;
      ids[spec.key] = role.id;
      roleLines.push(`• <@&${role.id}>: ${how}`);
      const rolePerms = BigInt(role.permissions ?? 0);
      if (spec.staff && (rolePerms & (PERM.ADMIN | PERM.MANAGE_MESSAGES)) === 0n)
        warnings.push(
          `<@&${role.id}> ser ikke admin-kommandoene i kommandolisten. Slå på *Administrer meldinger* (Manage Messages) for rollen i Serverinnstillinger → Roller.`,
        );
    }

    // ---- Kategori ----
    const chanById = new Map(channels.map((c) => [c.id, c]));
    let category =
      (chanById.get(settings.categoryId)?.type === 4
        ? chanById.get(settings.categoryId)
        : null) ??
      channels.find((c) => c.type === 4 && c.name.toLowerCase() === "frivillig") ??
      null;
    if (!category && has(PERM.MANAGE_CHANNELS)) {
      try {
        category = await withRetry(() =>
          discord(`/guilds/${g}/channels`, {
            method: "POST",
            body: { name: "Frivillig", type: 4 },
          }),
        );
      } catch (err) {
        warnings.push(
          `Fikk ikke laget kategorien «Frivillig» (${setupError(err, "Manage Channels")}). Kanalene legges uten kategori.`,
        );
      }
    }
    if (category) updates.categoryId = category.id;

    // ---- Kanaler ----
    let newVolunteerChannel = false;
    let newPresenceChannel = false;
    let newTaskChannel = false;
    for (const spec of SETUP_CHANNELS) {
      const [primary, ...extra] = spec.keys;
      const stored = chanById.get(settings[primary]);
      let ch = stored && stored.type !== 4 ? stored : null;
      let how = "fantes fra før";
      if (!ch) {
        ch = channels.find((c) => c.type === 0 && c.name === spec.name) ?? null;
        if (ch) how = "fantes fra før med samme navn, tatt i bruk";
      }
      if (!ch) {
        if (!has(PERM.MANAGE_CHANNELS)) {
          channelLines.push(`• #${spec.name}: ❌ ikke laget (boten mangler *Manage Channels*)`);
          continue;
        }
        try {
          ch = await withRetry(() =>
            discord(`/guilds/${g}/channels`, {
              method: "POST",
              body: {
                name: spec.name,
                type: 0,
                topic: spec.topic,
                parent_id: category?.id,
                permission_overwrites: setupOverwrites(spec.access, ids),
              },
            }),
          );
          how = "laget nå";
          if (primary === "volunteerChannelId") newVolunteerChannel = true;
          if (primary === "presenceChannelId") newPresenceChannel = true;
          if (primary === "taskChannelId") newTaskChannel = true;
        } catch (err) {
          channelLines.push(`• #${spec.name}: ❌ ${setupError(err, "Manage Channels")}`);
          continue;
        }
      }
      updates[primary] = ch.id;
      for (const k of extra)
        if (!settings[k] || !chanById.has(settings[k])) updates[k] = ch.id;
      channelLines.push(`• <#${ch.id}>: ${how}`);
    }

    await saveSettings(updates);
    await loadSettings();

    // ---- Første oppsett: den som kjørte det, blir admin, og det logges ----
    if (p.firstRun) {
      let runnerIsAdmin = false;
      if (ids.adminRoleId) {
        const runner = await discord(`/guilds/${g}/members/${p.userId}`).catch(() => null);
        if (runner?.roles?.includes(ids.adminRoleId)) runnerIsAdmin = true;
        else if (runner) {
          try {
            await discord(`/guilds/${g}/members/${p.userId}/roles/${ids.adminRoleId}`, {
              method: "PUT",
            });
            runnerIsAdmin = true;
            steps.push(`Du har fått rollen <@&${ids.adminRoleId}> og er nå admin i boten.`);
          } catch (err) {
            warnings.push(
              `Fikk ikke gitt deg <@&${ids.adminRoleId}> (${roleErrorHint(err)}).`,
            );
          }
        }
      }
      if (!runnerIsAdmin) {
        // Ingen ble admin: la oppsettet stå åpent så det kan kjøres igjen når tillatelsene er på plass
        await db
          .send(
            new UpdateCommand({
              TableName: TABLE,
              Key: { PK: "CONFIG", SK: "SETTINGS" },
              UpdateExpression: "REMOVE adminRoleId",
            }),
          )
          .catch((e) => console.warn("Kunne ikke åpne oppsettet igjen", e.message));
        steps.push(
          "Oppsettet er **ikke** låst, siden ingen ble admin. Du kan kjøre `/oppsett` igjen.",
        );
      }
      if (runnerIsAdmin)
        steps.push("Oppsettet er nå låst: bare admin kan kjøre `/oppsett` igjen.");
      const adminChannel = updates.adminChannelId ?? settings.adminChannelId;
      if (runnerIsAdmin && adminChannel)
        await postToChannel(adminChannel, {
          content: `🛠️ <@${p.userId}> kjørte første oppsett av boten og ble admin. Var det ikke meningen? Fjern rollen fra hen og bytt admin-rolle med \`/oppsett adminrolle:\`.`,
          allowed_mentions: { parse: [] },
        }).catch((e) => console.warn("Kunne ikke logge oppsett", e.message));
    }

    // ---- «Bli frivillig»-knappen ----
    if (updates.volunteerRoleId && updates.volunteerChannelId && (newVolunteerChannel || p.postButton)) {
      try {
        await postToChannel(
          updates.volunteerChannelId,
          volunteerButtonPayload(updates.volunteerRoleId),
        );
        steps.push(`Fest «Bli frivillig»-meldingen i <#${updates.volunteerChannelId}> (høyreklikk → Fest melding).`);
      } catch (err) {
        warnings.push(`Fikk ikke lagt ut «Bli frivillig»-knappen: ${channelErrorHint(err)}`);
      }
    } else if (updates.volunteerChannelId && !newVolunteerChannel) {
      steps.push(
        `Knappen ble ikke lagt ut på nytt i <#${updates.volunteerChannelId}>. Kjør \`/oppsett knapp:True\` hvis den mangler.`,
      );
    }

    // ---- Åpne oppgaver flyttes til den nye oppgavekanalen ----
    if (newTaskChannel) {
      const moved = await relocateOpenTasks(await loadSettings()).catch((e) => {
        warnings.push(`Fikk ikke flyttet åpne oppgaver til oppgavekanalen: ${e.message}`);
        return 0;
      });
      if (moved)
        steps.push(`${moved} åpne oppgave${moved === 1 ? "" : "r"} ble lagt ut i <#${updates.taskChannelId}>. De gamle meldingene viser «Flyttet».`);
    }

    // ---- Sjekk inn/ut-knappen ----
    if (updates.presenceChannelId && (newPresenceChannel || p.postButton)) {
      try {
        await postToChannel(updates.presenceChannelId, presenceButtonPayload(await loadSettings()));
        steps.push(`Fest innsjekk-meldingen i <#${updates.presenceChannelId}> (høyreklikk → Fest melding).`);
      } catch (err) {
        warnings.push(`Fikk ikke lagt ut innsjekk-knappen: ${channelErrorHint(err)}`);
      }
    }

    // ---- Rollekravet slås på første gang Frivillig-rollen settes ----
    if (!settings.volunteerRoleId && updates.volunteerRoleId) {
      const queued = await dispatchAsync({
        job: "grantRole",
        requesterId: p.userId,
        guildId: g,
        roleId: updates.volunteerRoleId,
        adminChannelId: updates.adminChannelId ?? settings.adminChannelId,
      });
      steps.push(
        queued
          ? `Frivillig-rollen kreves nå for å samle poeng. Alle som allerede har poeng, får rollen nå, og du får en DM når det er gjort.`
          : `Frivillig-rollen kreves nå for å samle poeng. Kjør \`/frivillig-synk\` så de som allerede har poeng, får rollen.`,
      );
    }

    if (p.chosenRoles?.adminRoleId && ids.adminRoleId === p.chosenRoles.adminRoleId)
      steps.push(
        `Alle med <@&${ids.adminRoleId}> er nå admin i boten (kan bruke /oppsett, /innstillinger osv.).`,
      );
    if (ids.adminRoleId || ids.leaderRoleId)
      steps.push(
        `Gi de andre voksne rollene ${[ids.adminRoleId, ids.leaderRoleId].filter(Boolean).map((r) => `<@&${r}>`).join(" eller ")} (høyreklikk på personen → Roller). Discord-administratorer regnes som admin uansett.`,
      );
  } catch (err) {
    console.error("Oppsett feilet:", err);
    fatal = err;
    if (p.firstRun) await releaseFirstSetup(g, p.userId);
  }

  const description = fatal
    ? `❌ Oppsettet stoppet: ${fatal.status === 403 ? "boten mangler tilgang til serveren (sjekk at den er invitert med *Manage Roles* og *Manage Channels*)." : String(fatal.message).slice(0, 300)}`
    : [
        "**Roller**",
        ...roleLines,
        "",
        "**Kanaler**",
        ...channelLines,
        ...(warnings.length ? ["", "**⚠️ Sjekk dette**", ...warnings.map((w) => `• ${w}`)] : []),
        "",
        "**Neste steg**",
        ...steps.map((s) => `• ${s}`),
        "",
        "_Kjører du `/oppsett` igjen, lages bare det som mangler. Ingenting slettes eller endres._",
      ].join("\n");

  const incomplete = [...roleLines, ...channelLines].some((l) => l.includes("❌"));
  const payload = {
    embeds: [
      {
        title: fatal
          ? "Oppsett"
          : incomplete
            ? "⚠️ Oppsett ikke fullført"
            : "✅ Oppsett ferdig",
        description: description.slice(0, 4000),
        color: fatal ? 0xed4245 : incomplete ? 0xfee75c : 0x57f287,
      },
    ],
    allowed_mentions: { parse: [] },
  };
  try {
    await discord(`/webhooks/${p.appId}/${p.token}/messages/@original`, {
      method: "PATCH",
      body: payload,
    });
  } catch (err) {
    console.warn("Kunne ikke oppdatere oppsett-svaret, sender DM:", err.message);
    await tryDM(p.userId, payload);
  }
  return { done: !fatal, updates };
}

/* ============================================================
 * Innsjekk på Stikkontakten utenom åpningstid
 * Frivillige trykker Sjekk inn / Sjekk ut. Ingen poeng og ingen streak: det er bare en oversikt
 * over hvem som er der. Bare admin/ledere ser hvem som er inne: én melding i admin-kanalen som
 * redigeres (redigering varsler ingen), og /tilstede. Alle sjekkes ut automatisk om kvelden.
 * ============================================================ */

const PRESENCE_PK = "PRESENCE#active";
const presenceKey = (uid) => ({ PK: PRESENCE_PK, SK: `USER#${uid}` });
const osloClock = (iso) =>
  new Date(iso).toLocaleTimeString("nb-NO", { timeZone: "Europe/Oslo", hour: "2-digit", minute: "2-digit" });
const fmtDuration = (ms) => {
  const min = Math.max(1, Math.round(ms / 60000));
  const h = Math.floor(min / 60);
  return h ? `${h} t ${min % 60} min` : `${min} min`;
};

function presenceButtonPayload(settings) {
  const hour = String(settings.presenceAutoOutHour ?? 23).padStart(2, "0");
  return {
    embeds: [
      {
        title: "🏠 Er du på Stikkontakten?",
        description:
          "Er du her utenom åpningstid, trykk **Sjekk inn** når du kommer og **Sjekk ut** når du går.\n" +
          `Glemmer du å sjekke ut, gjør jeg det automatisk kl. ${hour}.\n\n` +
          "Bare de voksne lederne ser hvem som er her. Det gir ingen poeng, det er bare så de vet hvem som er på huset 💙",
        color: 0x57f287,
      },
    ],
    components: [
      {
        type: 1,
        components: [button(3, "✅ Sjekk inn", "pres_in"), button(2, "👋 Sjekk ut", "pres_out")],
      },
    ],
    allowed_mentions: { parse: [] },
  };
}

async function presentNow() {
  return (
    await queryAll({
      KeyConditionExpression: "PK = :p",
      ExpressionAttributeValues: { ":p": PRESENCE_PK },
    })
  ).sort((a, b) => a.checkedInAt.localeCompare(b.checkedInAt));
}

function presenceBoardPayload(people) {
  const lines = people.map((x) => `• <@${x.userId}> siden ${osloClock(x.checkedInAt)}`);
  return {
    content: "",
    embeds: [
      {
        title: `🏠 På Stikkontakten nå (${people.length})`,
        description: (lines.length ? lines.join("\n") : "Ingen er sjekket inn.").slice(0, 4000),
        color: people.length ? 0x57f287 : 0x99aab5,
        footer: { text: "Oppdateres av seg selv. Ingen får varsel. Se også /tilstede." },
        timestamp: now(),
      },
    ],
    allowed_mentions: { parse: [] },
  };
}

// Oppdaterer oversikten i admin-kanalen. Redigerer samme melding, så ingen får varsel.
// Finnes ikke meldingen (første gang eller slettet), lages en ny.
async function refreshPresenceBoard(settings) {
  settings = settings ?? (await loadSettings());
  if (!settings.adminChannelId) return;
  const body = presenceBoardPayload(await presentNow());
  if (settings.presenceBoardMessageId && settings.presenceBoardChannelId === settings.adminChannelId) {
    try {
      await discord(`/channels/${settings.adminChannelId}/messages/${settings.presenceBoardMessageId}`, {
        method: "PATCH",
        body,
      });
      return;
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  }
  const msg = await postToChannel(settings.adminChannelId, body);
  await saveSettings({ presenceBoardMessageId: msg.id, presenceBoardChannelId: settings.adminChannelId });
}

async function presenceCheckIn(i) {
  const settings = await loadSettings();
  if (!isVolunteer(i, settings) && !canManage(i)) return notVolunteerReply(settings);
  const uid = userOf(i).id;
  const ts = now();
  try {
    await db.send(
      new PutCommand({
        TableName: TABLE,
        Item: { ...presenceKey(uid), entity: "PRESENCE", userId: uid, checkedInAt: ts },
        ConditionExpression: "attribute_not_exists(PK)",
      }),
    );
  } catch (err) {
    if (err.name !== "ConditionalCheckFailedException") throw err;
    const cur = await getItem(presenceKey(uid));
    return ephemeral(
      `Du er allerede sjekket inn${cur ? ` (siden kl. ${osloClock(cur.checkedInAt)})` : ""}. Trykk **Sjekk ut** når du går 🙂`,
    );
  }
  // Ble du sjekket ut automatisk sist? Si fra nå, i stedet for å sende melding om natta.
  const [last] = (
    await db
      .send(
        new QueryCommand({
          TableName: TABLE,
          KeyConditionExpression: "PK = :p AND begins_with(SK, :v)",
          ExpressionAttributeValues: { ":p": `USER#${uid}`, ":v": "VISIT#" },
          ScanIndexForward: false,
          Limit: 1,
        }),
      )
      .catch(() => ({ Items: [] }))
  ).Items ?? [];
  await withTimeout(refreshPresenceBoard(settings), 1500);
  const hour = String(settings.presenceAutoOutHour).padStart(2, "0");
  return ephemeral(
    `✅ Du er sjekket inn kl. ${osloClock(ts)}. Husk å trykke **Sjekk ut** når du går! Glemmer du det, sjekker jeg deg ut kl. ${hour}.` +
      (last?.auto ? `\n_PS: Sist glemte du å sjekke ut, så jeg gjorde det kl. ${osloClock(last.checkedOutAt)}._` : ""),
  );
}

// Sjekker ut én person og lagrer besøket. auto = gjort av kveldsjobben.
async function checkOutUser(uid, { at = now(), auto = false } = {}) {
  const cur = await getItem(presenceKey(uid));
  if (!cur) return null;
  const r = await transact([
    {
      Delete: {
        TableName: TABLE,
        Key: presenceKey(uid),
        ConditionExpression: "checkedInAt = :c",
        ExpressionAttributeValues: { ":c": cur.checkedInAt },
      },
    },
    {
      Put: {
        TableName: TABLE,
        Item: {
          PK: `USER#${uid}`,
          SK: `VISIT#${cur.checkedInAt}`,
          entity: "VISIT",
          userId: uid,
          checkedInAt: cur.checkedInAt,
          checkedOutAt: at,
          minutes: Math.max(0, Math.round((Date.parse(at) - Date.parse(cur.checkedInAt)) / 60000)),
          ...(auto ? { auto: true } : {}),
        },
      },
    },
  ]);
  return r.ok ? { ...cur, checkedOutAt: at } : null;
}

async function presenceCheckOut(i) {
  const uid = userOf(i).id;
  const done = await checkOutUser(uid);
  if (!done) return ephemeral("Du er ikke sjekket inn akkurat nå 🙂");
  await withTimeout(refreshPresenceBoard(), 1500);
  return ephemeral(
    `👋 Du er sjekket ut kl. ${osloClock(done.checkedOutAt)} (${fmtDuration(Date.parse(done.checkedOutAt) - Date.parse(done.checkedInAt))}). Takk for i dag!`,
  );
}

// Timesjobben: sjekk ut alle som sjekket inn før siste «kl. 23». Tåler at en kjøring uteblir.
async function runPresenceAutoOut() {
  const settings = await loadSettings();
  const hour = String(settings.presenceAutoOutHour ?? 23).padStart(2, "0");
  const today = todayOslo();
  let cutoff = osloLocalToIso(today, `${hour}:00`);
  if (Date.now() < Date.parse(cutoff)) cutoff = osloLocalToIso(addDays(today, -1), `${hour}:00`);
  // Sikkerhetsgrense: sjekker noen inn etter kl. 23, sjekkes de ut etter 12 timer i stedet for neste kveld
  const MAX_MS = 12 * 3600000;
  let out = 0;
  for (const x of await presentNow()) {
    const maxAt = new Date(Date.parse(x.checkedInAt) + MAX_MS).toISOString();
    const at = x.checkedInAt < cutoff ? cutoff : Date.now() >= Date.parse(maxAt) ? maxAt : null;
    if (at && (await checkOutUser(x.userId, { at, auto: true }))) out++;
  }
  if (out) await refreshPresenceBoard(settings).catch((e) => console.warn("Oversikten feilet", e.message));
  return { autoOut: out };
}

// /tilstede (admin/ledere): hvem er her nå, privat
async function cmdTilstede(i) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  const people = await presentNow();
  return message({ flags: 64, ...presenceBoardPayload(people) });
}

// /innsjekk-knapp (admin/ledere): legg ut Sjekk inn/ut-knappen i denne kanalen
async function cmdInnsjekkKnapp(i) {
  if (!canManage(i)) return ephemeral(NO_ACCESS);
  const settings = await loadSettings();
  try {
    await postToChannel(i.channel_id, presenceButtonPayload(settings));
  } catch (err) {
    console.error("Kunne ikke poste innsjekk-knapp", err.message);
    return ephemeral(
      "Jeg fikk ikke postet i denne kanalen. Gi meg tillatelsene *Se kanal*, *Send meldinger* og *Bygg inn lenker* her.",
    );
  }
  await saveSettings({ presenceChannelId: i.channel_id });
  await withTimeout(refreshPresenceBoard(), 1200);
  return ephemeral("✅ Innsjekk-knappen er lagt ut. Fest meldingen (høyreklikk → Fest melding) så den blir stående.");
}

/* ============================================================
 * /hjelp: kort forklaring for frivillige (og admin-kommandoer for admin/ledere)
 * Teksten følger innstillingene, så den aldri forklarer regler som er slått av.
 * ============================================================ */

function helpPayload(i, settings) {
  const s = settings;
  const isVol = isVolunteer(i, s);
  const maxMult = fmtMult(Math.min(s.multiplierCap, 1 + s.streakMax));
  const lines = [];
  if (!isVol)
    lines.push(
      `🙋 **Først:** du må være frivillig for å ta oppgaver og få poeng. Trykk «Bli frivillig»${s.volunteerChannelId ? ` i <#${s.volunteerChannelId}>` : ""}.`,
      "",
    );
  lines.push(
    "📋 **Oppgaver**",
    `• Se ledige oppgaver${taskChannelOf(s) ? ` i <#${taskChannelOf(s)}>` : ""} eller med \`/oppgaver\``,
    "• Trykk «Meld meg på». Flere kan melde seg på samme oppgave",
    "• Ferdig? Trykk «✅ Ferdig» eller bruk `/ferdig`",
    "• Den som ferdigmelder først, får poengene. Gjorde dere den sammen? Velg hvem som var med, så deles poengene",
    "• 📸 Står det «krever bilde»? Bruk `/ferdig` og legg ved et bilde av oppgaven (aldri av personer)",
    "• 💬 Står det «krever kommentar»? Skriv kort hva du gjorde når du trykker Ferdig. Du kan alltid legge til en kommentar med `/ferdig kommentar:`",
    "• ✔️ Noen oppgaver har «Ikke nødvendig». Trengtes den ikke (f.eks. søpla var nesten tom)? Trykk den, så får du litt poeng for å sjekke",
    ...(s.expireAtDeadline !== 0 ? ["• ⏰ Når fristen går ut, lukkes oppgaven. Rekker du det ikke? Slipp den i `/mine-oppgaver`"] : []),
    `• Etter ${s.checkinDays} dager spør jeg hvordan det går. Kan du ikke likevel? Slipp den i \`/mine-oppgaver\`. Helt greit, ingen straff!`,
    "",
    "📅 **Møter**",
    "• Trykk «Meld meg på» på møtet, og «Jeg er her» når du kommer",
    "• Kan du ikke? Trykk «Meld meg av» eller «Kan ikke komme»",
    "",
    "⭐ **Poeng og nivå**",
    "• Se poengene dine med `/poeng`",
    `• Gjør du noe hver uke, får du streak og ekstra poeng (opptil ×${maxMult})` +
      (s.streakFreeSkips > 0
        ? `. ${s.streakFreeSkips === 1 ? "Én uke" : `${s.streakFreeSkips} uker`} borte per kvartal teller ikke`
        : ""),
    "• Nivåer: Rekrutt → Veteran → Legende",
  );
  if (s.leaderboardEnabled === 1) lines.push("• `/leaderboard` viser månedens aktive (bare du ser den)");
  if (s.presenceChannelId)
    lines.push(
      "",
      "🏠 **På huset utenom åpningstid?**",
      `• Trykk «Sjekk inn» i <#${s.presenceChannelId}> når du kommer, og «Sjekk ut» når du går`,
      `• Glemmer du det, sjekker jeg deg ut kl. ${String(s.presenceAutoOutHour).padStart(2, "0")}. Bare lederne ser hvem som er her`,
    );
  lines.push(
    "",
    "💙 **Mer du kan gjøre**",
    "• `/takk @person`: si takk til noen som hjalp deg (gir dem litt poeng)",
    "• `/foreslå`: foreslå en ny oppgave (du kan foreslå poeng og om den trenger bilde)",
    "• `/ide`: send en idé anonymt",
    "• `/ny-gjest`: tok du med en ny besøkende? Si fra!",
  );
  const rules = [];
  if (s.noShowLimit > 0)
    rules.push(
      `⏸️ Husk å melde deg av hvis du ikke kan. ${s.noShowLimit} ganger uten beskjed gir ${s.noShowPauseDays} dagers pause fra påmelding.`,
    );
  if (s.quietStart !== s.quietEnd)
    rules.push(`🔕 Jeg sender ikke meldinger mellom kl. ${s.quietStart} og ${s.quietEnd}.`);
  if (rules.length) lines.push("", ...rules);
  lines.push("", "Lurer du på noe? Spør en voksen leder 🙂");

  const embeds = [
    {
      title: "👋 Hei! Slik funker frivillig-boten",
      description: lines.join("\n").slice(0, 4000),
      color: 0x5865f2,
    },
  ];
  if (canManage(i))
    embeds.push({
      title: "🛠️ For admin og ledere",
      description: [
        "• Oppgaver: `/oppgave-ny`, `/oppgave-rediger`, `/oppgave-slett`",
        "• Gjentakende: `/mal-ny`, `/mal-liste`, `/mal-slett`",
        "• Møter: `/møte`, `/møtemal-ny`, `/møtemal-liste`, `/møtemal-rediger`, `/møtemal-slett`",
        "• Poeng: `/poeng-juster`, `/logg`, `/pause`, `/leaderboard del_med_alle:True`",
        "• Oppsett: `/oppsett`, `/innstillinger`, `/frivillig-knapp`, `/frivillig-synk`",
        "• Data: `/eksport`, `/slett-bruker`",
        "• Hvem er på huset: `/tilstede` (oversikten i admin-kanalen oppdateres av seg selv), `/innsjekk-knapp`",
        "Godkjenninger, forslag, ideer og gjester kommer i admin-kanalen med knapper. Mer i SETUP.md.",
      ].join("\n"),
      color: 0xe67e22,
    });
  return { flags: 64, embeds, allowed_mentions: { parse: [] } };
}

async function cmdHjelp(i) {
  return message(helpPayload(i, await loadSettings()));
}

/* ============================================================
 * Pause ved uteblivelser (av som standard: noShowLimit = 0)
 * En uteblivelse = påmeldt oppgave der fristen gikk ut uten at den ble ferdigmeldt eller sluppet,
 * eller påmeldt møte uten innsjekk (og uten «Meld meg av» / forfall).
 * ============================================================ */

// Har brukeren pause nå? Gir datoen pausen varer til (YYYY-MM-DD, første dag man kan melde seg på igjen).
async function pauseOf(userId) {
  const profile = await getItem(userKey(userId)).catch(() => null);
  const until = profile?.pausedUntil;
  return until && todayOslo() < until ? until : null;
}

const pauseText = (until) =>
  `⏸️ Du har en kort pause fra påmelding, fordi du har meldt deg på uten å møte opp eller si fra noen ganger. ` +
  `Du kan melde deg på igjen fra **${fmtDate(until)}**. Tror du dette er feil, snakk med en voksen leder 💙`;

// Lagrer én uteblivelse og gir pause hvis grensen er nådd
async function recordNoShow(userId, ref, what, settings) {
  const ts = now();
  await db.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        PK: `USER#${userId}`,
        SK: `NOSHOW#${ts}#${ref}`,
        entity: "NOSHOW",
        userId,
        what,
        createdAt: ts,
      },
    }),
  );
  const profile = await getItem(userKey(userId));
  const today = todayOslo();
  if (profile?.pausedUntil && today < profile.pausedUntil) return { paused: false };
  const windowStart = new Date(
    Date.now() - settings.noShowWindowDays * 86400000,
  ).toISOString();
  const since =
    profile?.pauseCountFrom && profile.pauseCountFrom > windowStart
      ? profile.pauseCountFrom
      : windowStart;
  const recent = await queryAll({
    KeyConditionExpression: "PK = :p AND SK BETWEEN :a AND :b",
    ExpressionAttributeValues: {
      ":p": `USER#${userId}`,
      ":a": `NOSHOW#${since}`,
      ":b": "NOSHOW#~",
    },
  });
  if (recent.length < settings.noShowLimit) return { paused: false };

  const until = addDays(today, settings.noShowPauseDays);
  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: userKey(userId),
      UpdateExpression:
        "SET pausedUntil = :u, pauseCountFrom = :ts, createdAt = if_not_exists(createdAt, :ts)",
      ExpressionAttributeValues: { ":u": until, ":ts": now() },
    }),
  );
  await tryDM(userId, {
    content:
      `Hei! Du har meldt deg på ${recent.length} ganger uten å møte opp eller si fra (siste: **${what}**).\n` +
      `Derfor har du en pause fra påmelding til **${fmtDate(until)}**, så andre også får sjansen. Det er ikke en straff, og poengene dine er de samme.\n` +
      `Neste gang du ikke kan: trykk «Slipp» i \`/mine-oppgaver\` eller «Meld meg av» på møtet, så teller det ikke 💙`,
  });
  if (settings.adminChannelId)
    await postToChannel(settings.adminChannelId, {
      content:
        `⏸️ <@${userId}> har fått pause fra påmelding til ${fmtDate(until)} (${recent.length} uteblivelser, siste: ${what}).\n` +
        `Opphev med \`/pause bruker:@… dager:0\`.`,
      allowed_mentions: { parse: [] },
    }).catch((e) => console.warn("Kunne ikke varsle om pause", e.message));
  return { paused: true };
}

// Nattjobben: finn nye uteblivelser. Ser bare litt bakover, og aldri før funksjonen ble slått på,
// så det ikke kommer en bølge av pauser i det man skrur den på.
async function processNoShows(settings) {
  if (!settings.noShowLimit) return { off: true };
  let enabledAt = settings.noShowEnabledAt;
  if (!enabledAt) {
    enabledAt = now();
    await saveSettings({ noShowEnabledAt: enabledAt });
    return { enabledNow: true };
  }
  const today = todayOslo();
  const enabledDay = new Date(enabledAt).toLocaleDateString("sv-SE", {
    timeZone: "Europe/Oslo",
  });
  let count = 0;

  // Oppgaver: fristen har gått ut (fristdagen er med), oppgaven er fortsatt åpen, og personen er fortsatt påmeldt
  const fromDay = [addDays(today, -7), enabledDay].sort().at(-1);
  const open = await queryAll({
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1PK = :p",
    ExpressionAttributeValues: { ":p": "TASKSTATUS#open" },
  });
  for (const t of open) {
    if (!t.deadline || t.deadline >= today || t.deadline < fromDay || t.claimedBy) continue;
    const signups = await queryAll({
      KeyConditionExpression: "PK = :p AND begins_with(SK, :s)",
      FilterExpression: "#st = :a AND attribute_not_exists(noShowAt)",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: { ":p": `TASK#${t.id}`, ":s": "SIGNUP#", ":a": "active" },
    });
    for (const su of signups) {
      try {
        await db.send(
          new UpdateCommand({
            TableName: TABLE,
            Key: signupKey(t.id, su.userId),
            UpdateExpression: "SET noShowAt = :ts",
            ConditionExpression: "#st = :a AND attribute_not_exists(noShowAt)",
            ExpressionAttributeNames: { "#st": "status" },
            ExpressionAttributeValues: { ":ts": now(), ":a": "active" },
          }),
        );
      } catch (err) {
        if (err.name === "ConditionalCheckFailedException") continue;
        throw err;
      }
      await recordNoShow(su.userId, `TASK${t.id}`, `oppgaven «${t.title}»`, settings);
      count++;
    }
  }

  // Møter: innsjekken er stengt, og påmeldte som ikke sjekket inn
  const closedBefore = new Date(
    Date.now() - settings.meetingCheckinAfterMin * 60000,
  ).toISOString();
  const lookback = [new Date(Date.now() - 3 * 86400000).toISOString(), enabledAt]
    .sort()
    .at(-1);
  const meetings =
    lookback < closedBefore
      ? await queryAll({
          IndexName: "GSI1",
          KeyConditionExpression: "GSI1PK = :p AND GSI1SK BETWEEN :a AND :b",
          FilterExpression: "attribute_not_exists(noShowCheckedAt)",
          ExpressionAttributeValues: { ":p": "MEETINGS", ":a": lookback, ":b": closedBefore },
        })
      : [];
  for (const m of meetings) {
    try {
      await db.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: meetingKey(m.id),
          UpdateExpression: "SET noShowCheckedAt = :ts",
          ConditionExpression: "attribute_not_exists(noShowCheckedAt)",
          ExpressionAttributeValues: { ":ts": now() },
        }),
      );
    } catch (err) {
      if (err.name === "ConditionalCheckFailedException") continue;
      throw err;
    }
    const { attendees } = await meetingPeople(m.id);
    for (const a of attendees) {
      if (a.attended) continue;
      await recordNoShow(a.userId, `MEETING${m.id}`, `møtet «${m.title}»`, settings);
      count++;
    }
  }
  return { noShows: count };
}

// /pause bruker dager: admin setter eller opphever (dager: 0) en pause
async function cmdPause(i, opts) {
  if (!isAdmin(i)) return ephemeral(NO_ACCESS);
  const target = opts.bruker;
  const days = opts.dager;
  if (days == null) {
    const until = await pauseOf(target);
    return ephemeral(
      until
        ? `<@${target}> har pause til ${fmtDate(until)}. Opphev med \`dager:0\`.`
        : `<@${target}> har ingen pause.`,
    );
  }
  const ts = now();
  if (days === 0) {
    await db.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: userKey(target),
        // Tidligere uteblivelser teller ikke lenger når pausen oppheves
        UpdateExpression: "SET pauseCountFrom = :ts REMOVE pausedUntil",
        ExpressionAttributeValues: { ":ts": ts },
      }),
    );
    await tryDM(target, { content: "▶️ Pausen din er opphevet. Velkommen tilbake 💙" });
    return ephemeral(`✅ Pausen for <@${target}> er opphevet.`);
  }
  const until = addDays(todayOslo(), days);
  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: userKey(target),
      UpdateExpression:
        "SET pausedUntil = :u, pauseCountFrom = :ts, createdAt = if_not_exists(createdAt, :ts)",
      ExpressionAttributeValues: { ":u": until, ":ts": ts },
    }),
  );
  return ephemeral(`✅ <@${target}> har pause fra påmelding til ${fmtDate(until)}.`);
}

/* ============================================================
 * Personvern: /slett-bruker sletter alt boten har lagret om en person
 * ============================================================ */

const ANON = "slettet";

async function cmdSlettBruker(i, opts) {
  if (!isAdmin(i)) return ephemeral(NO_ACCESS);
  const target = opts.bruker ?? String(opts.id ?? "").trim();
  if (!/^\d{5,25}$/.test(target))
    return ephemeral("Velg en bruker, eller lim inn Discord-ID-en hvis personen har forlatt serveren.");
  return ephemeral(
    `⚠️ Dette sletter **alt** boten har lagret om <@${target}> (\`${target}\`): poeng, poenglogg, påmeldinger, ferdigmeldinger, møteoppmøte, ideer, gjester og forslag. ` +
      `Der personen er nevnt hos andre (f.eks. «godkjent av»), byttes ID-en ut med «${ANON}». Dette kan ikke angres.\n` +
      `Meldinger som allerede ligger i Discord-kanaler, slettes ikke av boten.`,
    {
      components: [
        { type: 1, components: [button(4, "Slett alt om denne personen", `deluser:${target}`)] },
      ],
    },
  );
}

// Bytter ut ID-en i verdier hos andre: «<@id>» i tekst, ID alene, og fjerner den fra lister
function scrub(value, uid) {
  if (typeof value === "string") {
    if (value === uid) return ANON;
    return value.includes(uid) ? value.split(`<@${uid}>`).join(`(${ANON})`).split(uid).join(ANON) : value;
  }
  if (Array.isArray(value)) return value.filter((v) => v !== uid).map((v) => scrub(v, uid));
  return value;
}

const KEY_ATTRS = new Set(["PK", "SK", "GSI1PK", "GSI1SK", "GSI2PK", "GSI2SK"]);

async function runDeleteUser(p) {
  const uid = p.targetId;
  const edit = async (content) =>
    p.token &&
    discord(`/webhooks/${p.appId}/${p.token}/messages/@original`, {
      method: "PATCH",
      body: { content, components: [], allowed_mentions: { parse: [] } },
    }).catch((e) => console.warn("Kunne ikke oppdatere slettesvaret", e.message));

  try {
    const all = await scanAll({});
    const owns = (it) =>
      it.PK === `USER#${uid}` ||
      it.SK === `USER#${uid}` || // månedsteller
      String(it.SK ?? "").endsWith(`#${uid}`) || // påmelding, ferdigmelding, utkast, møtedeltaker, forfall, takk
      it.userId === uid; // ideer, gjester, forslag, utsatte DM-er
    const mine = all.filter(owns);

    // Ventende ferdigmeldinger henger sammen med andres påmeldinger. Vent til de er behandlet.
    const pending = mine.filter(
      (it) => String(it.SK).startsWith("SIGNUP#") && it.status === "submitted",
    );
    if (pending.length) {
      await edit(
        `⏳ <@${uid}> har ${pending.length} ferdigmelding(er) som venter på godkjenning. Godkjenn eller avslå dem først, og kjør \`/slett-bruker\` på nytt.`,
      );
      return { blocked: "pending" };
    }

    let deleted = 0;
    let scrubbed = 0;
    for (const it of mine) {
      const sk = String(it.SK);
      // Hold tellerne på oppgaver og møter riktige
      if (sk.startsWith("SIGNUP#") && it.status === "active")
        await db
          .send(new TransactWriteCommand({ TransactItems: [taskSlotUpdate(it.taskId, -1)] }))
          .catch(() => {});
      if (sk.startsWith("ATTENDEE#"))
        await db
          .send(
            new UpdateCommand({
              TableName: TABLE,
              Key: meetingKey(it.meetingId),
              UpdateExpression: it.attended ? "ADD filledSlots :m, attendedCount :m" : "ADD filledSlots :m",
              ConditionExpression: "filledSlots > :z",
              ExpressionAttributeValues: { ":m": -1, ":z": 0 },
            }),
          )
          .catch(() => {});
      await db.send(new DeleteCommand({ TableName: TABLE, Key: { PK: it.PK, SK: it.SK } }));
      deleted++;
    }

    // Anonymiser der personen er nevnt hos andre (godkjent av, gitt av, fullført av osv.)
    for (const it of all) {
      if (owns(it)) continue;
      const changes = {};
      for (const [k, v] of Object.entries(it)) {
        if (KEY_ATTRS.has(k)) continue;
        const nv = scrub(v, uid);
        if (JSON.stringify(nv) !== JSON.stringify(v)) changes[k] = nv;
      }
      const entries = Object.entries(changes);
      if (!entries.length) continue;
      const names = {};
      const values = {};
      const sets = entries.map(([k, v], n) => {
        names[`#a${n}`] = k;
        values[`:a${n}`] = v;
        return `#a${n} = :a${n}`;
      });
      await db.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: { PK: it.PK, SK: it.SK },
          UpdateExpression: `SET ${sets.join(", ")}`,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        }),
      );
      scrubbed++;
    }

    // Var personen sjekket inn på huset, oppdateres oversikten i admin-kanalen
    if (mine.some((it) => it.PK === PRESENCE_PK))
      await refreshPresenceBoard().catch((e) => console.warn("Oversikten feilet", e.message));

    // Nivårollene speiler poengene, så de fjernes også (Frivillig-rollen får stå)
    resetSettingsCache(); // CONFIG kan ha blitt anonymisert (setupBy)
    const settings = await loadSettings();
    const guild = guildIdOf(settings);
    if (guild)
      for (const l of LEVELS) {
        const role = settings[l.role];
        if (role)
          await discord(`/guilds/${guild}/members/${uid}/roles/${role}`, { method: "DELETE" }).catch(
            () => {},
          );
      }

    await edit(
      `🗑️ Ferdig. Slettet ${deleted} element(er) om \`${uid}\` og anonymiserte ${scrubbed} element(er) der personen var nevnt.\n` +
        `Meldinger i Discord-kanaler er ikke slettet. Fjern dem for hånd hvis det trengs.`,
    );
    if (settings.adminChannelId)
      await postToChannel(settings.adminChannelId, {
        content: `🗑️ <@${p.requestedBy}> slettet alle data om en bruker (personvern).`,
        allowed_mentions: { parse: [] },
      }).catch(() => {});
    return { deleted, scrubbed };
  } catch (err) {
    console.error("Sletting feilet", err);
    await edit(
      "⚠️ Slettingen stoppet underveis. Kjør `/slett-bruker` på nytt for å fullføre (det er trygt å kjøre flere ganger).",
    );
    return { error: err.message };
  }
}

/* ============================================================
 * Nettsiden for admin og ledere (selve sidene ligger i web.mjs)
 * Her ligger det nettsiden trenger fra boten: tilgangssjekk mot Discord-rollene, og at
 * handlinger kjøres gjennom de samme funksjonene som slash-kommandoene og knappene, så
 * regler, sjekker og Discord-meldinger blir helt like.
 * ============================================================ */

const STAFF_TTL_MS = 3 * 60000;
const staffCache = new Map();
let guildMetaCache = null;

// Serverens eier, roller og kanaler (hurtigbuffer i 5 min)
async function guildMeta({ fresh = false } = {}) {
  const g = guildIdOf(await loadSettings());
  if (!g) return null;
  if (!fresh && guildMetaCache?.g === g && Date.now() - guildMetaCache.at < 5 * 60000)
    return guildMetaCache;
  const [guild, roles, channels] = await Promise.all([
    discord(`/guilds/${g}`),
    discord(`/guilds/${g}/roles`),
    discord(`/guilds/${g}/channels`),
  ]);
  guildMetaCache = {
    g,
    at: Date.now(),
    ownerId: guild.owner_id,
    name: guild.name,
    roles: roles.filter((r) => r.id !== g && !r.managed).sort((a, b) => b.position - a.position),
    roleById: new Map(roles.map((r) => [r.id, r])),
    channels: channels.sort((a, b) => (a.position ?? 0) - (b.position ?? 0)),
  };
  return guildMetaCache;
}

// Er brukeren admin/leder i serveren? Sjekkes mot Discord (hurtigbuffer i 3 min), så det
// slutter å virke kort tid etter at noen mister rollen.
async function webStaffCheck(uid) {
  const settings = await loadSettings();
  const g = guildIdOf(settings);
  if (!g) return { ok: false, reason: "noGuild" };
  const hit = staffCache.get(uid);
  if (hit && Date.now() - hit.at < STAFF_TTL_MS) return hit.info;
  let member;
  try {
    member = await discord(`/guilds/${g}/members/${uid}`);
  } catch (err) {
    if (err.status === 404) {
      const info = { ok: false, reason: "notMember" };
      staffCache.set(uid, { at: Date.now(), info });
      return info;
    }
    throw err;
  }
  const meta = await guildMeta();
  const serverAdmin =
    meta.ownerId === uid ||
    member.roles.some((r) => (BigInt(meta.roleById.get(r)?.permissions ?? 0) & 0x8n) !== 0n);
  const staffRole = [adminRoleId(), leaderRoleId(), process.env.ADMIN_ROLE_ID, process.env.LEADER_ROLE_ID]
    .filter(Boolean)
    .some((r) => member.roles.includes(r));
  const info = {
    ok: serverAdmin || staffRole,
    reason: serverAdmin || staffRole ? null : "notStaff",
    user: {
      id: uid,
      name: member.nick || member.user?.global_name || member.user?.username || uid,
      roles: member.roles,
      permissions: serverAdmin ? "8" : "0",
    },
  };
  staffCache.set(uid, { at: Date.now(), info });
  return info;
}

// Lager en «interaksjon» for en innlogget admin/leder, så de vanlige funksjonene kan brukes
function webInteraction(user, data = {}, message) {
  return {
    guild_id: guildIdOf(cachedSettings),
    channel_id: data.channel_id ?? null,
    member: {
      user: { id: user.id, username: user.name },
      roles: user.roles,
      permissions: user.permissions,
    },
    data,
    message,
    application_id: null,
    token: null,
  };
}

const fetchAdminMessage = (ref) =>
  ref?.channelId && ref?.messageId
    ? discord(`/channels/${ref.channelId}/messages/${ref.messageId}`).catch(() => null)
    : Promise.resolve(null);

async function patchAdminMessage(msg, d) {
  if (!msg) return;
  await discord(`/channels/${msg.channel_id}/messages/${msg.id}`, {
    method: "PATCH",
    body: {
      content: d.content ?? "",
      embeds: d.embeds ?? [],
      components: d.components ?? [],
      allowed_mentions: { parse: [] },
    },
  }).catch((e) => console.warn("Kunne ikke oppdatere admin-meldingen", e.message));
}

// Kjører en kommando, knapp eller et skjema som om brukeren gjorde det i Discord.
// ref = { channelId, messageId }: meldingen i admin-kanalen som skal oppdateres (fjerner knappene).
async function webAct(user, kind, data, ref) {
  await loadSettings();
  const msg = await fetchAdminMessage(ref);
  const i = webInteraction(user, data, msg ?? undefined);
  const fn = { command: handleCommand, component: handleComponent, modal: handleModal }[kind];
  const res = await fn(i);
  const body = JSON.parse(res.body);
  const d = body.data ?? {};
  if (body.type === 7) await patchAdminMessage(msg, d);
  return {
    changed: body.type === 7,
    text: d.content || d.embeds?.[0]?.description || "",
    data: d,
  };
}

// Godkjenn en ferdigmelding fra nettsiden (samme regler som knappen, men uten bakgrunnsjobb)
async function webApproveCompletion(user, taskId, targetId) {
  await loadSettings();
  const completion = await getItem(completionKey(taskId, targetId));
  const msg = await fetchAdminMessage({
    channelId: completion?.adminChannelId,
    messageId: completion?.adminMessageId,
  });
  const i = webInteraction(user, {}, msg ?? undefined);
  if (!canManage(i)) return { text: NO_ACCESS };
  if (await isOwnCompletion(i, taskId, targetId)) return { text: SELF_REVIEW };
  const res = await approveAndRender(taskId, targetId, user.id, keptEmbeds(msg));
  if (res.payload) await patchAdminMessage(msg, res.payload);
  return { changed: Boolean(res.payload && !res.handled), text: res.payload?.content ?? res.text };
}

// Alt som venter på en admin/leder
async function webPending() {
  const open = await queryAll({
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1PK = :p",
    ExpressionAttributeValues: { ":p": "TASKSTATUS#open" },
  });
  const claimed = open.filter((t) => t.claimedBy);
  const completions = (
    await Promise.all(
      claimed.map(async (t) => {
        const c = await getItem(completionKey(t.id, t.claimedBy));
        if (c?.status !== "pending") return null;
        const kept = c.photoUrl ? await keptPhotoFrom(c.adminChannelId, c.adminMessageId) : null;
        return { task: t, completion: c, photo: kept?.url ?? c.photoUrl ?? null };
      }),
    )
  ).filter(Boolean);
  const [suggestions, ideas, guests] = await Promise.all([
    scanEntity("SUGGESTION"),
    scanEntity("IDEA"),
    scanEntity("GUEST"),
  ]);
  return {
    completions,
    suggestions: suggestions.filter((x) => x.status === "pending"),
    // Ideer er anonyme: avsenderen sendes aldri videre til nettsiden
    ideas: ideas
      .filter((x) => x.status === "new")
      .map(({ id, text, createdAt, adminChannelId, adminMessageId }) => ({
        id,
        text,
        createdAt,
        adminChannelId,
        adminMessageId,
      })),
    guests: guests.filter((x) => x.status === "pending"),
  };
}

async function webOpenTasks() {
  const tasks = await queryAll({
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1PK = :p",
    ExpressionAttributeValues: { ":p": "TASKSTATUS#open" },
  });
  return Promise.all(
    tasks.map(async (t) => {
      const signups = await queryAll({
        KeyConditionExpression: "PK = :p AND begins_with(SK, :s)",
        ExpressionAttributeValues: { ":p": `TASK#${t.id}`, ":s": "SIGNUP#" },
      });
      return {
        ...t,
        signed: signups.filter((x) => ["active", "submitted"].includes(x.status)).map((x) => x.userId),
      };
    }),
  );
}

async function webMeetings() {
  const from = new Date(Date.now() - 12 * 3600000).toISOString();
  const meetings = await queryAll({
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1PK = :p AND GSI1SK >= :a",
    ExpressionAttributeValues: { ":p": "MEETINGS", ":a": from },
  });
  return Promise.all(
    meetings.slice(0, 50).map(async (m) => ({ ...m, ...(await meetingPeople(m.id)) })),
  );
}

// Alle medlemmer med Frivillig-rollen (hurtigbuffer i 5 min). Krever at «Server Members Intent»
// er slått på for boten i Discord Developer Portal. Uten den gir Discord 403, og vi bruker bare profilene.
let roleMembersCache = null;
async function membersWithRole(roleId) {
  const g = guildIdOf(await loadSettings());
  if (!g || !roleId) return { members: [], error: roleId ? "noGuild" : "noRole" };
  if (roleMembersCache?.key === `${g}:${roleId}` && Date.now() - roleMembersCache.at < 5 * 60000)
    return roleMembersCache.value;
  const members = [];
  let after = "0";
  try {
    for (let page = 0; page < 20; page++) {
      const batch = await discord(`/guilds/${g}/members?limit=1000&after=${after}`);
      for (const m of batch)
        if (m.roles?.includes(roleId) && !m.user?.bot)
          members.push({
            id: m.user.id,
            name: m.nick || m.user.global_name || m.user.username,
            joinedAt: m.joined_at,
          });
      if (batch.length < 1000) break;
      after = batch.at(-1).user.id;
    }
  } catch (err) {
    if (err.status === 403 || err.status === 401) {
      console.warn("Fikk ikke liste medlemmer. Er «Server Members Intent» slått på?", err.message);
      return { members: [], error: "intent" };
    }
    throw err;
  }
  // Navnene er hentet uansett, så legg dem i navnebufferen (sparer ett oppslag per person)
  freshNameCache();
  for (const m of members) webNameCache.set(m.id, m.name);
  const value = { members, error: null };
  roleMembersCache = { key: `${g}:${roleId}`, at: Date.now(), value };
  return value;
}

// Alle frivillige: de med Frivillig-rollen (også uten poeng) og alle som har en profil
async function webVolunteers() {
  const [profiles, settings] = await Promise.all([
    scanAll({ FilterExpression: "SK = :p", ExpressionAttributeValues: { ":p": "PROFILE" } }),
    loadSettings(),
  ]);
  const { members, error } = await membersWithRole(settings.volunteerRoleId);
  const roleIds = new Set(members.map((m) => m.id));
  const today = todayOslo();
  const byId = new Map();
  for (const p of profiles.filter((x) => x.PK.startsWith("USER#"))) {
    const id = p.PK.slice(5);
    const streak = effectiveStreak(p, today, settings);
    byId.set(id, {
      id,
      points: p.points ?? 0,
      totalEarned: p.totalEarned ?? 0,
      level: levelFor(p.totalEarned ?? 0, settings).name,
      streak,
      multiplier: multiplierFor(streak, settings),
      pausedUntil: p.pausedUntil && today < p.pausedUntil ? p.pausedUntil : null,
    });
  }
  for (const m of members)
    if (!byId.has(m.id))
      byId.set(m.id, {
        id: m.id,
        points: 0,
        totalEarned: 0,
        level: levelFor(0, settings).name,
        streak: 0,
        multiplier: 1,
        pausedUntil: null,
        noProfile: true,
      });
  const list = [...byId.values()].map((v) => ({
    ...v,
    // Har profil, men ikke lenger rollen (bare når vi faktisk kjenner medlemslisten)
    formerVolunteer: !error && settings.volunteerRoleId ? !roleIds.has(v.id) : false,
  }));
  list.sort((a, b) => b.totalEarned - a.totalEarned);
  list.membersError = error;
  list.roleCount = members.length;
  return list;
}

async function webUserLog(uid, limit = 50) {
  const { Items = [] } = await db.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :p AND begins_with(SK, :l)",
      ExpressionAttributeValues: { ":p": `USER#${uid}`, ":l": "LOG#" },
      ScanIndexForward: false,
      Limit: limit,
    }),
  );
  return Items;
}

async function webVisits(days = 30) {
  const fromIso = new Date(Date.now() - days * 86400000).toISOString();
  return (await scanEntity("VISIT", { field: "checkedInAt", fromIso })).sort((a, b) =>
    b.checkedInAt.localeCompare(a.checkedInAt),
  );
}

// Navn på brukere, med hurtigbuffer på tvers av forespørsler (10 min)
const webNameCache = new Map();
let webNameCacheAt = 0;
// Tømmer navnebufferen når den er eldre enn 10 min
function freshNameCache() {
  if (Date.now() - webNameCacheAt > 10 * 60000) {
    webNameCache.clear();
    webNameCacheAt = Date.now();
  }
}

async function webNames(ids) {
  freshNameCache();
  await lookupNames(ids.filter(Boolean), webNameCache).catch((e) =>
    console.warn("Navneoppslag feilet", e.message),
  );
  return webNameCache;
}

// ---------- Redigere maler fra nettsiden ----------
// Endringer gjelder neste gang malen legger ut en oppgave/et møte. Det som allerede er lagt ut, røres ikke.

const SIZES_KEYS = new Set(Object.keys(SIZES));

// Sjekker feltene for en gjentakende oppgave (nettsiden). Gir { values } eller { err }.
async function templateValues(f) {
  const title = String(f.title ?? "").trim();
  if (!title || title.length > 80) return { err: "Tittel må være 1–80 tegn." };
  const description = String(f.description ?? "").trim();
  if (description.length > 300) return { err: "Beskrivelsen kan være maks 300 tegn." };
  if (!SIZES_KEYS.has(f.size)) return { err: "Velg størrelse." };
  if (!["weekly", "monthly", "quarterly"].includes(f.interval)) return { err: "Velg hvor ofte." };
  const day = Number(f.anchorDay);
  const maxDay = f.interval === "weekly" ? 7 : 28;
  if (!Number.isInteger(day) || day < 1 || day > maxDay)
    return { err: f.interval === "weekly" ? "Velg ukedag." : "Velg dag i måneden (1–28)." };
  const settings = await loadSettings();
  const points = f.points === "" || f.points == null ? settings[SIZE_SETTING[f.size]] : Number(f.points);
  if (!Number.isInteger(points) || points < 0 || points > 10000) return { err: "Poeng må være 0–10000." };
  const dueDays = f.dueDays === "" || f.dueDays == null ? null : Number(f.dueDays);
  if (dueDays != null && (!Number.isInteger(dueDays) || dueDays < 0 || dueDays > 60))
    return { err: "Velg frist fra listen." };
  let dueTime = null;
  if (dueDays != null && f.dueTime) {
    const m = /^([01]?\d|2[0-3])[:.]([0-5]\d)$/.exec(String(f.dueTime).trim());
    if (!m) return { err: "Klokkeslett for frist må være TT:MM." };
    dueTime = `${pad(Number(m[1]))}:${m[2]}`;
  }
  return {
    values: {
      title,
      description: description || null,
      size: f.size,
      points,
      interval: f.interval,
      anchorDay: day,
      dueDays,
      dueTime,
      canSkip: f.canSkip === true,
      photoRequired: f.photoRequired === true,
      noteRequired: f.noteRequired === true,
    },
  };
}

const describeDue = (v) =>
  v.dueDays == null
    ? "ingen frist"
    : `frist ${v.dueDays === 0 ? "samme dag" : `${v.dueDays} dag${v.dueDays === 1 ? "" : "er"} etter`}${v.dueTime ? ` kl. ${v.dueTime}` : ""}`;

async function webCreateTemplate(user, f) {
  if (!canManage(webInteraction(user))) return { err: NO_ACCESS };
  const r = await templateValues(f);
  if (r.err) return r;
  const v = r.values;
  const id = randomBytes(4).toString("hex");
  const tpl = {
    ...templateKey(id),
    entity: "TEMPLATE",
    id,
    title: v.title,
    ...(v.description ? { description: v.description } : {}),
    size: v.size,
    points: v.points,
    interval: v.interval,
    anchorDay: v.anchorDay,
    ...(v.dueDays != null ? { dueDays: v.dueDays } : {}),
    ...(v.dueTime ? { dueTime: v.dueTime } : {}),
    ...(v.canSkip ? { canSkip: true } : {}),
    ...(v.photoRequired ? { photoRequired: true } : {}),
    ...(v.noteRequired ? { noteRequired: true } : {}),
    rotation: "none",
    createdBy: user.id,
    createdAt: now(),
    GSI1PK: "TEMPLATES",
    GSI1SK: id,
  };
  await db.send(new PutCommand({ TableName: TABLE, Item: tpl, ConditionExpression: "attribute_not_exists(PK)" }));
  const spawned = await spawnFromTemplate(tpl, todayOslo());
  return {
    ok:
      `✅ Mal **${v.title}** opprettet: ${INTERVALS[v.interval]}, ${describeSchedule(tpl)}, ${describeDue(v)}. ` +
      (spawned ? "Oppgaven for denne perioden er allerede lagt ut." : "Første oppgave legges ut automatisk når perioden starter."),
  };
}

async function webEditTemplate(user, id, f) {
  if (!canManage(webInteraction(user))) return { err: NO_ACCESS };
  const tpl = await getItem(templateKey(id));
  if (!tpl) return { err: "Fant ikke malen." };
  const r = await templateValues(f);
  if (r.err) return r;
  const v = r.values;
  const names = {};
  const values = { ":ts": now(), ":by": user.id };
  const sets = ["updatedAt = :ts", "updatedBy = :by"];
  const removes = [];
  Object.entries(v).forEach(([key, val], n) => {
    names[`#f${n}`] = key;
    if (val === null) removes.push(`#f${n}`);
    else {
      values[`:f${n}`] = val;
      sets.push(`#f${n} = :f${n}`);
    }
  });
  // Ny plan: regn denne perioden som gjort hvis dagen har passert, så det ikke kommer en ekstra oppgave nå
  let note = "";
  if (v.interval !== tpl.interval || v.anchorDay !== tpl.anchorDay) {
    const today = todayOslo();
    const { key, anchorDate } = periodFor(v.interval, v.anchorDay, today);
    if (v.interval !== tpl.interval && today >= anchorDate) {
      sets.push("lastPeriod = :lp");
      values[":lp"] = key;
    }
    note = ` Neste oppgave legges ut ${describeSchedule(v)}.`;
  }
  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: templateKey(id),
      UpdateExpression: `SET ${sets.join(", ")}` + (removes.length ? ` REMOVE ${removes.join(", ")}` : ""),
      ConditionExpression: "attribute_exists(PK)",
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    }),
  );
  return { ok: `✅ Malen **${v.title}** er oppdatert (${describeDue(v)}). Endringen gjelder fra neste gang oppgaven legges ut.${note}` };
}

async function webEditMeetingTemplate(user, id, f) {
  if (!canManage(webInteraction(user))) return { err: NO_ACCESS };
  const tpl = await getItem(meetingTemplateKey(id));
  if (!tpl) return { err: "Fant ikke møtemalen." };
  const title = String(f.title ?? "").trim();
  if (!title || title.length > 80) return { err: "Tittel må være 1–80 tegn." };
  const m = /^([01]?\d|2[0-3])[:.]([0-5]\d)$/.exec(String(f.time ?? "").trim());
  if (!m) return { err: "Klokkeslett må være TT:MM, f.eks. 18:30." };
  const time = `${pad(Number(m[1]))}:${m[2]}`;
  if (!["weekly", "biweekly", "monthly"].includes(f.interval)) return { err: "Velg hvor ofte." };
  const day = Number(f.anchorDay);
  const maxDay = f.interval === "monthly" ? 28 : 7;
  if (!Number.isInteger(day) || day < 1 || day > maxDay)
    return { err: f.interval === "monthly" ? "Dag må være 1–28." : "Dag må være 1–7 (1 = mandag)." };
  const slots = f.slots === "" || f.slots == null ? null : Number(f.slots);
  if (slots != null && (!Number.isInteger(slots) || slots < 1 || slots > 200)) return { err: "Plasser må være 1–200, eller tom." };
  const leadDays = Number(f.leadDays ?? 0);
  if (!Number.isInteger(leadDays) || leadDays < 0 || leadDays > 14) return { err: "«Legg ut dager før» må være 0–14." };

  // Annenhver uke trenger en startdato. Behold den gamle hvis ukedagen er den samme.
  let startDate = tpl.startDate;
  if (f.interval === "biweekly" && (tpl.interval !== "biweekly" || tpl.anchorDay !== day || !startDate)) {
    const today = todayOslo();
    startDate = addDays(today, (day - isoWeekday(today) + 7) % 7);
    if (Date.parse(osloLocalToIso(startDate, time)) <= Date.now()) startDate = addDays(startDate, 7);
  }
  const values = { ":t": title, ":tm": time, ":i": f.interval, ":a": day, ":sl": slots, ":r": f.required === true, ":ld": leadDays, ":ts": now(), ":by": user.id };
  const sets = ["title = :t", "#tm = :tm", "#i = :i", "anchorDay = :a", "slots = :sl", "required = :r", "leadDays = :ld", "updatedAt = :ts", "updatedBy = :by"];
  const names = { "#tm": "time", "#i": "interval" };
  if (startDate) { sets.push("startDate = :sd"); values[":sd"] = startDate; }
  if (f.channelId && /^\d{5,25}$/.test(f.channelId)) { sets.push("channelId = :c"); values[":c"] = f.channelId; }
  await db.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: meetingTemplateKey(id),
      UpdateExpression: `SET ${sets.join(", ")}`,
      ConditionExpression: "attribute_exists(PK)",
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    }),
  );
  const updated = { ...tpl, title, time, interval: f.interval, anchorDay: day, slots, required: f.required === true, leadDays, startDate };
  // Kanskje skal neste møte legges ut nå (f.eks. hvis «dager før» ble økt). Gjør det med en gang.
  const spawned = await spawnMeetingFromTemplate(updated).catch(() => null);
  return {
    ok:
      `✅ Møtemalen **${title}** er oppdatert: ${describeMeetingSchedule(updated)}. Møter som allerede er lagt ut, er ikke endret.` +
      (spawned?.meeting ? ` Neste møte (${fmtDate(spawned.occ)}) ble lagt ut nå.` : ""),
  };
}

// Hvilken melding i admin-kanalen hører et element til (slås opp her, ikke tatt fra skjemaet)
async function webAdminRef(kind, id, uid) {
  const Key =
    kind === "completion"
      ? completionKey(id, uid)
      : kind === "suggestion"
        ? suggestionKey(id)
        : kind === "idea"
          ? { PK: `IDEA#${id}`, SK: "META" }
          : kind === "guest"
            ? { PK: `GUEST#${id}`, SK: "META" }
            : null;
  const item = Key ? await getItem(Key) : null;
  return item?.adminMessageId ? { channelId: item.adminChannelId, messageId: item.adminMessageId } : null;
}

async function webDeleteUser(user, targetId) {
  return runDeleteUser({ targetId, requestedBy: user.id });
}

// ---------- Rette registrerte besøk (innsjekk på huset) ----------

const visitKey = (uid, checkedInAt) => ({ PK: `USER#${uid}`, SK: `VISIT#${checkedInAt}` });

// Endre dato og klokkeslett på et besøk. Er ut-tiden før inn-tiden, regnes den som etter midnatt.
async function webEditVisit(user, uid, checkedInAt, { date, inTime, outTime }) {
  if (!canManage(webInteraction(user))) return { err: NO_ACCESS };
  const old = await getItem(visitKey(uid, checkedInAt));
  if (!old) return { err: "Fant ikke besøket (kanskje slettet allerede)." };
  const okTime = (t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "") || !okTime(inTime) || !okTime(outTime))
    return { err: "Fyll inn dato og begge klokkeslett." };
  const inIso = osloLocalToIso(date, inTime);
  let outIso = osloLocalToIso(date, outTime);
  if (outIso <= inIso) outIso = osloLocalToIso(addDays(date, 1), outTime);
  const minutes = Math.round((Date.parse(outIso) - Date.parse(inIso)) / 60000);
  if (minutes > 24 * 60) return { err: "Et besøk kan ikke vare mer enn 24 timer." };
  if (Date.parse(inIso) > Date.now()) return { err: "Innsjekken kan ikke være i fremtiden." };
  const item = {
    ...old,
    ...visitKey(uid, inIso),
    checkedInAt: inIso,
    checkedOutAt: outIso,
    minutes,
    editedBy: user.id,
    editedAt: now(),
  };
  delete item.auto; // rettet av en leder, ikke lenger «automatisk»
  if (inIso === checkedInAt) {
    await db.send(new PutCommand({ TableName: TABLE, Item: item }));
  } else {
    const r = await transact([
      { Delete: { TableName: TABLE, Key: visitKey(uid, checkedInAt), ConditionExpression: "attribute_exists(PK)" } },
      { Put: { TableName: TABLE, Item: item, ConditionExpression: "attribute_not_exists(PK)" } },
    ]);
    if (!r.ok) return { err: "Det finnes allerede et besøk med samme inn-tid for denne personen." };
  }
  console.log("Besøk rettet", uid, checkedInAt, "->", inIso, outIso, "av", user.id);
  return { ok: `✅ Besøket til <@${uid}> er rettet: ${date.split("-").reverse().join(".")} kl. ${inTime}–${outTime} (${Math.floor(minutes / 60)} t ${minutes % 60} min).` };
}

async function webDeleteVisit(user, uid, checkedInAt) {
  if (!canManage(webInteraction(user))) return { err: NO_ACCESS };
  try {
    await db.send(
      new DeleteCommand({ TableName: TABLE, Key: visitKey(uid, checkedInAt), ConditionExpression: "attribute_exists(PK)" }),
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return { err: "Besøket var allerede slettet." };
    throw err;
  }
  console.log("Besøk slettet", uid, checkedInAt, "av", user.id);
  return { ok: `🗑️ Besøket til <@${uid}> er slettet.` };
}

// Fjerne en innsjekk uten å lagre besøket (f.eks. sjekket inn ved en feil)
async function webRemovePresence(user, uid) {
  if (!canManage(webInteraction(user))) return { err: NO_ACCESS };
  try {
    await db.send(
      new DeleteCommand({ TableName: TABLE, Key: presenceKey(uid), ConditionExpression: "attribute_exists(PK)" }),
    );
  } catch (err) {
    if (err.name === "ConditionalCheckFailedException") return { err: "Personen var ikke sjekket inn." };
    throw err;
  }
  await refreshPresenceBoard().catch(() => {});
  console.log("Innsjekk fjernet", uid, "av", user.id);
  return { ok: `🗑️ Innsjekken til <@${uid}> er fjernet uten å lagre besøket.` };
}

async function webExpiredTasks(days = 60) {
  const fromIso = new Date(Date.now() - days * 86400000).toISOString();
  return (await scanEntity("TASK"))
    .map((t) => ({ ...t, closedAt: t.status === "deleted" ? t.deletedAt : t.expiredAt }))
    .filter((t) => ["expired", "deleted"].includes(t.status) && t.closedAt && t.closedAt >= fromIso)
    .sort((a, b) => b.closedAt.localeCompare(a.closedAt));
}

async function webReopenTask(user, taskId, raw) {
  if (!canManage(webInteraction(user))) return { err: NO_ACCESS };
  let due = null;
  if (String(raw ?? "").trim()) {
    due = parseDeadline(raw);
    if (due.error) return { err: due.error };
  }
  return reopenTask(taskId, due, user.id);
}

async function webCheckOut(uid) {
  const done = await checkOutUser(uid);
  if (done) await refreshPresenceBoard().catch(() => {});
  return done;
}

const webApi = {
  loadSettings,
  resetSettingsCache,
  SETTING_DEFS,
  DEFAULT_SETTINGS,
  parseSettingValue,
  applySettings,
  guildIdOf,
  guildMeta,
  webStaffCheck,
  webAct,
  webApproveCompletion,
  webAdminRef,
  webPending,
  webOpenTasks,
  webMeetings,
  webVolunteers,
  webUserLog,
  webVisits,
  webNames,
  webDeleteUser,
  webCheckOut,
  webExpiredTasks,
  webReopenTask,
  webEditVisit,
  webDeleteVisit,
  webRemovePresence,
  webEditTemplate,
  webCreateTemplate,
  webEditMeetingTemplate,
  fmtDeadline,
  taskChannelOf,
  presentNow,
  listTemplates,
  listMeetingTemplates,
  describeSchedule,
  describeMeetingSchedule,
  SIZES,
  INTERVALS,
  todayOslo,
  fmtDate,
  fmtMult,
};

/* ============================================================
 * Lambda-handler
 * ============================================================ */

export const handler = async (event) => {
  // Lambda gjenbruker modulen mellom kall: hent innstillingene på nytt for hver forespørsel
  resetSettingsCache();
  // Planlagt jobb fra EventBridge (Scheduler: input {"job":"checkin"})
  if (event.job || event.source === "aws.events") {
    return runJob(event.job ?? "checkin", event);
  }

  // Nettsiden for admin og ledere (web.mjs)
  const path = event.rawPath ?? "/";
  if (path === "/admin" || path.startsWith("/admin/")) return handleWeb(event, webApi);

  // HTTP fra Discord (Lambda Function URL)
  if (!event.body) return { statusCode: 400, body: "missing body" };
  const headers = Object.fromEntries(
    Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const body = event.isBase64Encoded
    ? Buffer.from(event.body, "base64").toString("utf8")
    : event.body;

  const valid = await verifyKey(
    body,
    headers["x-signature-ed25519"],
    headers["x-signature-timestamp"],
    process.env.DISCORD_PUBLIC_KEY,
  );
  if (!valid) return { statusCode: 401, body: "invalid request signature" };

  const interaction = JSON.parse(body);

  try {
    // Innstillingene (bl.a. admin- og lederrolle) trengs til tilgangssjekkene
    if (interaction.type !== 1)
      await loadSettings().catch((e) =>
        console.warn("Kunne ikke laste innstillinger:", e.message),
      );
    switch (interaction.type) {
      case 1: // PING
        return json({ type: 1 });
      case 2: // slash-kommando
        return await handleCommand(interaction);
      case 3: // knapp
        return await handleComponent(interaction);
      case 4: // autocomplete
        return await handleAutocomplete(interaction);
      case 5: // modal
        return await handleModal(interaction);
      default:
        return { statusCode: 400, body: "unhandled interaction type" };
    }
  } catch (err) {
    console.error(err);
    if (interaction.type === 4) return json({ type: 8, data: { choices: [] } });
    return ephemeral("Oi, noe gikk galt. Prøv igjen om litt 🙏");
  }
};

// Rene hjelpefunksjoner, eksportert bare for testene (test/*.test.mjs). Lambda bruker bare handler.
export const _test = {
  addDays,
  isoWeekday,
  isoWeekKey,
  osloLocalToIso,
  periodFor,
  mondayOf,
  quarterOf,
  sharePoints,
  skipPoints,
  isQuiet,
  multiplierFor,
  streakState,
  effectiveStreak,
  levelFor,
  csvCell,
  scrub,
  parseDeadline,
  fmtDeadline,
  setupOverwrites,
  taskChannelOf,
  runDeadlineExpiry,
  relocateOpenTasks,
  DEFAULT_SETTINGS,
};
