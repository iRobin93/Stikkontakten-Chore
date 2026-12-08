// Tester for rene hjelpefunksjoner. Kjør med: npm test
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.TABLE_NAME ??= "test";
process.env.AWS_REGION ??= "eu-north-1";
const { _test: h } = await import("../index.mjs");
const S = { ...h.DEFAULT_SETTINGS };

test("addDays krysser måneds- og årsskifte", () => {
  assert.equal(h.addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(h.addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(h.addDays("2028-02-28", 1), "2028-02-29");
});

test("isoWeekKey og mandag", () => {
  assert.equal(h.isoWeekKey("2026-12-08"), "2026-W50");
  assert.equal(h.isoWeekKey("2027-01-01"), "2026-W53"); // fredag hører til uke 53 i 2026
  assert.equal(h.isoWeekKey("2025-12-29"), "2026-W01");
  assert.equal(h.mondayOf("2026-12-13"), "2026-12-07"); // søndag → mandagen før
  assert.equal(h.isoWeekday("2026-12-07"), 1);
});

test("osloLocalToIso håndterer sommer- og vintertid", () => {
  assert.equal(h.osloLocalToIso("2026-01-15", "18:00"), "2026-01-15T17:00:00.000Z");
  assert.equal(h.osloLocalToIso("2026-07-15", "18:00"), "2026-07-15T16:00:00.000Z");
  // Dagen etter overgang til sommertid (29. mars 2026)
  assert.equal(h.osloLocalToIso("2026-03-29", "12:00"), "2026-03-29T10:00:00.000Z");
  assert.equal(h.osloLocalToIso("2026-10-25", "12:00"), "2026-10-25T11:00:00.000Z");
});

test("periodFor gir riktig periode og dag", () => {
  assert.deepEqual(h.periodFor("weekly", 3, "2026-12-08"), {
    key: "2026-W50",
    anchorDate: "2026-12-09",
  });
  assert.deepEqual(h.periodFor("monthly", 5, "2026-12-08"), {
    key: "2026-12",
    anchorDate: "2026-12-05",
  });
  assert.deepEqual(h.periodFor("quarterly", 2, "2026-12-08"), {
    key: "2026-Q4",
    anchorDate: "2026-10-02",
  });
  assert.equal(h.quarterOf("2026-03-31"), "2026-Q1");
  assert.equal(h.quarterOf("2026-04-01"), "2026-Q2");
});

test("sharePoints deler likt, resten til de første", () => {
  assert.deepEqual(h.sharePoints(25, 3), [9, 8, 8]);
  assert.deepEqual(h.sharePoints(10, 1), [10]);
  assert.equal(h.sharePoints(51, 4).reduce((a, b) => a + b), 51);
});

test("skipPoints gir minst 1 når oppgaven gir poeng", () => {
  assert.equal(h.skipPoints(10, 15), 2);
  assert.equal(h.skipPoints(2, 15), 1);
  assert.equal(h.skipPoints(0, 15), 0);
  assert.equal(h.skipPoints(10, 0), 0);
});

test("isQuiet: over midnatt, samme dag og av", () => {
  const at = (iso) => new Date(iso);
  const s = { quietStart: 21, quietEnd: 10 };
  assert.equal(h.isQuiet(s, at("2026-12-08T21:30:00Z")), true); // 22:30 Oslo
  assert.equal(h.isQuiet(s, at("2026-12-08T08:30:00Z")), true); // 09:30
  assert.equal(h.isQuiet(s, at("2026-12-08T09:00:00Z")), false); // 10:00
  assert.equal(h.isQuiet({ quietStart: 13, quietEnd: 15 }, at("2026-12-08T13:00:00Z")), true); // 14:00
  assert.equal(h.isQuiet({ quietStart: 5, quietEnd: 5 }, at("2026-12-08T04:00:00Z")), false);
});

test("multiplikator: summeres og kappes", () => {
  assert.equal(h.multiplierFor(0, S), 1);
  assert.equal(h.multiplierFor(3, S), 1.3);
  assert.equal(h.multiplierFor(9, S), 1.5);
  assert.equal(h.multiplierFor(3, { ...S, multiplierCap: 1.2 }), 1.2);
});

test("streak går ned ett trinn per tapte uke", () => {
  const p = { attendanceStreak: 4, lastStreakMonday: "2026-11-23" };
  assert.equal(h.effectiveStreak(p, "2026-11-30", S), 4); // neste uke: ingen tapt uke
  assert.equal(h.effectiveStreak(p, "2026-12-08", S), 3); // én tapt uke
  assert.equal(h.effectiveStreak(p, "2027-01-20", S), 0);
  assert.equal(h.effectiveStreak(null, "2026-12-08", S), 0);
});

test("frie hopp per kvartal", () => {
  const s = { ...S, streakFreeSkips: 1 };
  const p = { attendanceStreak: 4, lastStreakMonday: "2026-11-23" };
  // To uker senere (én tapt uke) teller ikke
  assert.deepEqual(h.streakState(p, "2026-12-08", s), {
    streak: 4,
    skipsUsed: 1,
    quarter: "2026-Q4",
    totalUsed: 1,
  });
  // Allerede brukt i kvartalet: vanlig nedtrapping
  const used = { ...p, freeSkipQuarter: "2026-Q4", freeSkipsUsed: 1 };
  assert.equal(h.effectiveStreak(used, "2026-12-08", s), 3);
  // Nytt kvartal: hoppet er tilgjengelig igjen
  const old = { attendanceStreak: 4, lastStreakMonday: "2027-01-04", freeSkipQuarter: "2026-Q4", freeSkipsUsed: 1 };
  assert.equal(h.effectiveStreak(old, "2027-01-18", s), 4);
});

test("nivå etter totalt opptjente poeng", () => {
  assert.equal(h.levelFor(0, S).key, "recruit");
  assert.equal(h.levelFor(100, S).key, "veteran");
  assert.equal(h.levelFor(9999, S).key, "legend");
});

test("csvCell beskytter mot formler og runding", () => {
  assert.equal(h.csvCell("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(h.csvCell("123456789012345678", true), '="123456789012345678"');
  assert.equal(h.csvCell(1.5), "1,5");
  assert.equal(h.csvCell('a;"b"'), '"a;""b"""');
});

test("scrub anonymiserer en bruker uten å røre andre", () => {
  const u = "111111111111111111";
  assert.equal(h.scrub(u, u), "slettet");
  assert.equal(h.scrub(`Takk fra <@${u}>`, u), "Takk fra (slettet)");
  assert.deepEqual(h.scrub([u, "222222222222222222"], u), ["222222222222222222"]);
  assert.equal(h.scrub("Vaske tastatur", u), "Vaske tastatur");
  assert.equal(h.scrub(42, u), 42);
});

test("parseDeadline: dato, klokkeslett og norsk format", () => {
  assert.deepEqual(h.parseDeadline("2099-12-20"), { date: "2099-12-20", time: null });
  assert.deepEqual(h.parseDeadline("2099-12-20 18:00"), { date: "2099-12-20", time: "18:00" });
  assert.deepEqual(h.parseDeadline("2099-12-20T7:05"), { date: "2099-12-20", time: "07:05" });
  assert.deepEqual(h.parseDeadline("20.12.2099"), { date: "2099-12-20", time: null });
  assert.deepEqual(h.parseDeadline("5.1.2099 kl. 18.30"), { date: "2099-01-05", time: "18:30" });
  assert.match(h.parseDeadline("2099-02-30").error, /ÅÅÅÅ-MM-DD/);
  assert.match(h.parseDeadline("2099-12-20 24:00").error, /00:00 og 23:59/);
  assert.match(h.parseDeadline("2020-01-01").error, /fortiden/);
  assert.match(h.parseDeadline("i morgen").error, /ÅÅÅÅ-MM-DD/);
  assert.equal(h.fmtDeadline({ deadline: "2099-12-20", deadlineTime: "18:00" }), "20.12.2099 kl. 18:00");
  assert.equal(h.fmtDeadline({ deadline: "2099-12-20" }), "20.12.2099");
});

test("oppgavekanal: frivillige kan se, men ikke skrive", () => {
  const ids = { everyone: "E", bot: "B", adminRoleId: "A", leaderRoleId: "L", volunteerRoleId: "V" };
  const ow = Object.fromEntries(h.setupOverwrites("readonly", ids).map((o) => [o.id, o]));
  const has = (bits, n) => (BigInt(bits) & (1n << BigInt(n))) !== 0n;
  assert.ok(has(ow.V.allow, 10) && has(ow.V.allow, 16)); // se kanal, lese historikk
  assert.ok(has(ow.V.deny, 11) && has(ow.V.deny, 35) && has(ow.V.deny, 38)); // ikke skrive, ikke tråder
  assert.ok(has(ow.E.deny, 10)); // andre ser den ikke
  assert.ok(has(ow.L.allow, 11) && has(ow.A.allow, 11) && has(ow.B.allow, 11)); // ledere, admin og boten kan skrive
  // Uten Frivillig-rolle: alle kan lese, ingen kan skrive
  const open = Object.fromEntries(h.setupOverwrites("readonly", { ...ids, volunteerRoleId: undefined }).map((o) => [o.id, o]));
  assert.ok(has(open.E.allow, 10) && has(open.E.deny, 11));
});

test("oppgavekanal brukes før kanalen for frivillige", () => {
  assert.equal(h.taskChannelOf({ taskChannelId: "T", hubChannelId: "H" }), "T");
  assert.equal(h.taskChannelOf({ hubChannelId: "H" }), "H");
  assert.equal(h.taskChannelOf({}), null);
});
