// A small stand-in for Cloudflare D1 and the outside services, with invented patients only.
import { DatabaseSync } from "node:sqlite";
export const sent = [];
globalThis.fetch = async (u, o) => { sent.push({ url: String(u), body: String(o?.body || "") }); return new Response("{}", { status: 200, headers: { "content-type": "application/json" } }); };
export function d1(delay = 0) {
  const s = new DatabaseSync(":memory:"), wait = () => (delay ? new Promise((r) => setTimeout(r, Math.random() * delay)) : null);
  const P = (q, a = []) => ({ bind: (...x) => P(q, x.map((v) => (v === undefined ? null : v))),
    async first() { const r = s.prepare(q).get(...a) ?? null; await wait(); return r; }, async all() { const r = { results: s.prepare(q).all(...a) }; await wait(); return r; },
    async run() { await wait(); const r = s.prepare(q).run(...a); return { meta: { changes: Number(r.changes) } }; } });
  return { prepare: (q) => P(q), async batch(l) { for (const x of l) await x.run(); }, raw: s };
}
let copy = 0;
export async function app(extra = {}, delay = 0) {
  const W = (await import("../worker.js?copy=" + ++copy)).default; // a fresh server for each test database
  const env = { DB: d1(delay), APP_SECRET: "test-secret", ...extra }; let ip = 1;
  const call = async (path, body = {}) => {
    const r = await W.fetch(new Request("https://x.test" + path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": `10.1.${(ip / 200) | 0}.${ip++ % 200}` }, body: JSON.stringify(body) }), env);
    const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { s: r.status, j };
  };
  return { env, call, W };
}
export async function clinic(extra, delay) {
  const a = await app(extra, delay), { call } = a;
  const first = extra?.ADMIN_RESET_CODE || "admin123";
  let r = await call("/api/login", { username: "admin", password: first });
  r = await call("/api/me/password", { session: r.j.session, old: first, password: "Str0ngpass!" }); a.admin = r.j.session;
  await call("/api/plan/set", { session: a.admin, tier: "platinum" });
  for (const [k, role] of Object.entries({ doc: "doctor", nurse: "staff", lab: "lab", pharm: "pharmacy", bill: "billing" })) {
    await call("/api/admin/users/save", { session: a.admin, user: { username: k + "1", name: k + " one", role, password: "temp1234" } });
    r = await call("/api/login", { username: k + "1", password: "temp1234" });
    r = await call("/api/me/password", { session: r.j.session, old: "temp1234", password: "perm12345" }); a[k] = r.j.session;
  }
  a.patient = async (name, phone, x = {}) => {
    const p = (await call("/api/patients/register", { session: a.nurse, name, phone, age: "40", sex: "Female", ...x })).j.patient;
    if (x.allergy) await call("/api/hmis/flags", { session: a.nurse, patientId: p.id, allergy: x.allergy });
    const v = (await call("/api/checkin/finish", { patient: { name, phone, age: x.age || "40", sex: x.sex || "Female" }, qa: [] })).j;
    return { pid: p.id, vid: v.id, linked: v.patientId };
  };
  return a;
}
