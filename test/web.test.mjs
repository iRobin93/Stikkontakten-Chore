// Tester for nettsidens sikkerhetshjelpere. Kjør med: npm test
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.WEB_SESSION_SECRET ??= "t".repeat(40);
const { _webTest: w } = await import("../web.mjs");
const secret = process.env.WEB_SESSION_SECRET;
const req = (cookie) => ({ cookies: new Map(cookie ? [cookie.split(";")[0].split("=")] : []) });

test("esc escaper HTML", () => {
  assert.equal(w.esc(`<script>"'&`), "&lt;script&gt;&quot;&#39;&amp;");
});

test("discordText viser navn og escaper alt annet", () => {
  const names = new Map([["123456", "<b>Ola</b>"]]);
  const html = w.discordText("**Hei** <@123456> <img src=x>", names);
  assert.equal(html, "<b>Hei</b> <b>@&lt;b&gt;Ola&lt;/b&gt;</b> &lt;img src=x&gt;");
});

test("safeBack slipper bare egne sider gjennom", () => {
  assert.equal(w.safeBack("/admin/oppgaver/abc"), "/admin/oppgaver/abc");
  assert.equal(w.safeBack("https://evil.example"), "/admin");
  assert.equal(w.safeBack("//evil.example"), "/admin");
  assert.equal(w.safeBack("/admin/../x"), "/admin");
});

test("økt: gyldig, manipulert og utløpt", () => {
  const c = w.sessionCookie(secret, "111111");
  const s = w.readSession(req(c), secret);
  assert.equal(s.uid, "111111");
  const [body, sig] = c.split(";")[0].split("=")[1].split(".");
  const evil = Buffer.from(JSON.stringify({ ...s, uid: "999999" })).toString("base64url");
  assert.equal(w.readSession(req(`__Host-stk=${evil}.${sig}`), secret), null);
  assert.equal(w.readSession(req(c), "annen-hemmelighet".repeat(3)), null);
  const old = Buffer.from(JSON.stringify({ ...s, exp: Date.now() - 1 })).toString("base64url");
  assert.equal(w.readSession(req(`__Host-stk=${old}.${sig}`), secret), null);
  assert.notEqual(w.csrfFor(secret, s), w.csrfFor(secret, { ...s, sid: "x" }));
});
