// node --experimental-sqlite --test server/test/safety.test.mjs
import test from "node:test"; import assert from "node:assert/strict"; import { clinic, sent } from "./harness.mjs"; import { allergyHits, allergyNotes } from "../safety.js";
const MAIL = { RESEND_API_KEY: "x", EMAIL_FROM: "a@b.co", TWILIO_ACCOUNT_SID: "AC1", TWILIO_AUTH_TOKEN: "t", TWILIO_FROM: "+1" };
const code = () => sent.at(-1).body.match(/(?<!\d)\d{6}(?!\d)/)?.[0];

test("allergy rules", () => {
  const lvl = (d, a) => allergyHits(d, a)[0]?.level || "none";
  for (const [d, a, w] of [["Amoxicillin", "Penicillin - anaphylaxis", "direct"], ["Tab Augmentin 625", "penicillin", "direct"], ["Inj Ceftriaxone 1 g", "Penicillin", "cross"], ["Azithromycin", "Penicillin", "none"], ["Diclofenac", "aspirin", "direct"], ["Combiflam", "allergic to brufen", "direct"], ["Paracetamol", "NSAID", "none"],
    ["Septran DS", "sulpha drugs", "direct"], ["Metronidazole", "Flagyl", "direct"], ["Pantoprazole", "Pantoprazole rash", "direct"], ["Amoxicillin", "Nil", "none"], ["Amoxicillin", "No known drug allergy", "none"], ["Amoxicillin", "", "none"], ["Amoxicillin", "No known allergies; penicillin rash", "direct"], ["Amoxicillin", "Peanuts, dust", "none"], ["Sodium chloride", "Diclofenac sodium", "none"], ["Tramadol", "morphine", "cross"], ["Ciprofloxacin", "ofloxacin", "direct"]])
    assert.equal(lvl(d, a), w, `${d} / ${a}`);
  assert.equal(allergyNotes("Nil", "NKDA", "no known drug allergies"), ""); assert.equal(allergyNotes("Penicillin", ["nil", "penicillin", "Dust"]), "Penicillin; Dust");
});
test("a prescription that matches an allergy needs a reason", async () => {
  const c = await clinic(), p = await c.patient("Asha Test", "9876500001", { allergy: "Penicillin - anaphylaxis" }), rx = { dx: "d", items: [{ generic: "Amoxicillin" }] };
  let r = await c.call("/api/hmis/chart", { session: c.doc, visitId: p.vid }); assert.equal(r.j.allergyAll, "Penicillin - anaphylaxis");
  r = await c.call("/api/doctor/visit/save", { session: c.doc, id: p.vid, patch: { rx } }); assert.equal(r.s, 200, "a draft is allowed");
  r = await c.call("/api/doctor/visit/save", { session: c.doc, id: p.vid, patch: { rx, status: "sent" } }); assert.equal(r.s, 409); assert.match(r.j.error, /^Allergy conflict/);
  r = await c.call("/api/doctor/visit", { session: c.doc, id: p.vid }); assert.equal(r.j.visit.status, "waiting");
  r = await c.call("/api/doctor/visit/save", { session: c.doc, id: p.vid, patch: { rx, status: "sent" }, override: "Skin test negative" }); assert.equal(r.s, 200);
  r = await c.call("/api/doctor/visit", { session: c.doc, id: p.vid }); assert.equal(r.j.visit.rxOverrides[0].reason, "Skin test negative"); assert.equal(r.j.visit.rxOverrides[0].by, "doc one");
});
test("allergy told at check-in is used too", async () => {
  const c = await clinic(), p = await c.patient("Bala Test", "9876500011");
  await c.call("/api/doctor/visit/save", { session: c.doc, id: p.vid, patch: { caseSheet: { past: { allergies: "sulfa rash" } } } });
  const r = await c.call("/api/doctor/visit/save", { session: c.doc, id: p.vid, patch: { rx: { items: [{ generic: "Cotrimoxazole" }] }, status: "sent" } }); assert.equal(r.s, 409);
});
test("nobody can open another patient's record with their own email or mobile", async () => {
  const c = await clinic(MAIL), v = await c.patient("Victim Test", "9876500001", {});
  let r = await c.call("/api/patient/register", { name: "Mallory", phone: "9000000009", password: "attack123", email: "evil@evil.com" }); const at = r.j.session, aid = r.j.patient.id;
  await c.call("/api/patient/update", { session: at, phone: "9876500001" });
  r = await c.call("/api/patient/otp/send", { login: "9876500001", channel: "email" }); assert.equal(r.s, 200);
  let k = code(); r = await c.call("/api/patient/otp/verify", { login: "9876500001", code: k, pick: v.pid }); assert.equal(r.s, 404); assert.ok(!r.j.session);
  r = await c.call("/api/patient/otp/verify", { login: "9876500001", code: k }); assert.equal(r.j.patient.id, aid, "only their own record");
  // sharing the victim's email doesn't help either
  await c.call("/api/patients/update", { session: c.nurse, id: v.pid, patient: { email: "victim@mail.com" } }); await c.call("/api/patient/update", { session: at, phone: "9000000009", email: "victim@mail.com" });
  r = await c.call("/api/patient/otp/send", { login: "victim@mail.com", channel: "sms" }); if (r.s === 200) { r = await c.call("/api/patient/otp/verify", { login: "victim@mail.com", code: code(), pick: v.pid }); assert.notEqual(r.j.patient?.id, v.pid); }
  // the real patient still gets in, by mobile and by email, and sees family members on the same mobile
  await c.patient("Victim Child", "9876500001", { age: "5" });
  sent.length = 0; r = await c.call("/api/patient/otp/send", { login: "9876500001", channel: "sms" }); assert.match(decodeURIComponent(sent.at(-1).body), /9876500001/);
  k = code(); r = await c.call("/api/patient/otp/verify", { login: "9876500001", code: k }); assert.equal(r.j.choose.length, 2);
  r = await c.call("/api/patient/otp/verify", { login: "9876500001", code: k, pick: v.pid }); assert.equal(r.j.patient.id, v.pid);
  r = await c.call("/api/patient/otp/send", { login: v.pid, channel: "email" }); r = await c.call("/api/patient/otp/verify", { login: v.pid, code: code() }); assert.equal(r.j.patient.id, v.pid);
});
test("bookings and check-ins aren't linked to an unproven mobile", async () => {
  const c = await clinic(MAIL), d = new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10);
  await c.call("/api/book", { name: "Priv Person", phone: "9876500002", date: d, time: "10:00", mode: "tele", reason: "SECRET" });
  let r = await c.call("/api/patient/register", { name: "Priv Person", phone: "9876500002", password: "attack123" }); const s = r.j.session, id = r.j.patient.id;
  r = await c.call("/api/patient/me", { session: s }); assert.equal(r.j.appointments.length, 0);
  r = await c.call("/api/checkin/finish", { patient: { name: "Priv Person", phone: "9876500002" }, qa: [] }); assert.notEqual(r.j.patientId, id);
  await c.call("/api/patient/otp/send", { login: id, channel: "sms" }); r = await c.call("/api/patient/otp/verify", { login: id, code: code() });
  r = await c.call("/api/patient/me", { session: r.j.session }); assert.equal(r.j.appointments[0].reason, "SECRET", "after the code, the real owner sees it");
});
test("password lock can't be avoided by typing the mobile differently", async () => {
  const c = await clinic(); await c.call("/api/patient/register", { name: "Lock Test", phone: "9876500004", password: "right123" });
  const st = []; for (let i = 0; i < 8; i++) st.push((await c.call("/api/patient/login", { login: "9876500004".padStart(10 + i, "0"), password: "bad" })).s);
  assert.deepEqual(st, [401, 401, 401, 401, 401, 429, 429, 429]); assert.equal((await c.call("/api/patient/login", { login: "9876500004", password: "right123" })).s, 429);
  const c2 = await clinic(); await c2.call("/api/patient/register", { name: "Lock Test", phone: "9876500004", password: "right123" }); await c2.call("/api/patient/login", { login: "9876500004", password: "bad" }); assert.equal((await c2.call("/api/patient/login", { login: "+91 98765 00004", password: "right123" })).s, 200);
});
test("changed prescriptions keep the old one and tell the pharmacy", async () => {
  const c = await clinic(), p = await c.patient("Rx Test", "9876500005"), save = (g, status) => c.call("/api/doctor/visit/save", { session: c.doc, id: p.vid, patch: { rx: { items: [{ generic: g }] }, ...(status ? { status } : {}) } });
  assert.equal((await c.call("/api/pharmacy/dispense", { session: c.pharm, id: p.vid })).s, 409, "nothing to dispense yet");
  await save("Metformin", "sent"); assert.equal((await c.call("/api/pharmacy/dispense", { session: c.pharm, id: p.vid })).s, 200);
  assert.equal((await save("Warfarin")).s, 200);
  let r = await c.call("/api/history/get", { session: c.doc, kind: "rx", id: p.vid }); assert.equal(r.j.versions.length, 1); assert.equal(r.j.versions[0].data.rx.items[0].generic, "Metformin"); assert.equal(r.j.versions[0].data.status, "dispensed");
  r = await c.call("/api/notify/list", { session: c.pharm }); assert.match(r.j.items[0].title, /changed after dispensing/);
  assert.equal((await c.call("/api/history/get", { session: c.pharm, kind: "rx", id: p.vid })).s, 403);
});
test("critical results alert, corrections keep the old result", async () => {
  const c = await clinic(), p = await c.patient("Lab Test", "9876500006"), mk = async (t) => (await c.call("/api/orders/create", { session: c.doc, visitId: p.vid, tests: [t] })).j.orders[0].id;
  const rep = (id, result, x = {}) => c.call("/api/orders/update", { session: c.lab, id, status: "reported", result, ...x }), crit = async () => (await c.call("/api/notify/list", { session: c.doc })).j.items.filter((n) => n.critical);
  const k = await mk("Serum Potassium"); let r = await rep(k, "Potassium: 7.2 mmol/L"); assert.deepEqual(r.j.critical, ["Potassium 7.2 mmol/L"]);
  let n = await crit(); assert.match(n[0].title, /^CRITICAL/); assert.equal((await c.call("/api/critical/ack", { session: c.nurse, id: n[0].id })).s, 403);
  r = await rep(k, "Potassium: 4.2 mmol/L"); assert.deepEqual(r.j.critical, []); n = await crit(); assert.ok(n[0].ack, "old alert closed by the correction");
  r = await c.call("/api/history/get", { session: c.doc, kind: "order", id: k }); assert.match(r.j.versions[0].data.result, /7\.2/);
  assert.equal((await c.call("/api/orders/update", { session: c.lab, id: k, status: "collected" })).s, 409);
  r = await rep(await mk("Haemoglobin"), "5.1 g/dL"); assert.equal(r.j.critical.length, 1, "a bare number for a single test"); n = (await crit()).find((x) => !x.ack); assert.equal((await c.call("/api/critical/ack", { session: c.doc, id: n.id })).s, 200); assert.ok(!(await crit()).some((x) => !x.ack));
  r = await rep(await mk("Sodium"), "Sodium 140"); assert.deepEqual(r.j.critical, []); r = await rep(await mk("Peripheral smear"), "Blasts seen", { critical: true }); assert.equal(r.j.critical.length, 1);
});
test("inpatient chart", async () => {
  const c = await clinic(), p = await c.patient("Ward Test", "9876500007", { allergy: "Penicillin" }), id = (await c.call("/api/ip/admit", { session: c.nurse, patientId: p.pid, ward: "General ward", wardRate: 100 })).j.admission.id;
  const rec = (s, kind, x) => c.call("/api/hmis/ip/record", { session: c[s], admissionId: id, kind, ...x }), get = async () => (await c.call("/api/hmis/ip/chart", { session: c.doc, admissionId: id })).j;
  assert.equal((await rec("doc", "drug", { drug: { name: "Inj Ampicillin", dose: "1 g" } })).s, 409); assert.equal((await rec("doc", "drug", { drug: { name: "Inj Amikacin", dose: "500 mg" } })).s, 200);
  assert.equal((await rec("doc", "drug", { drug: { name: "Inj Ampicillin", dose: "1 g" }, override: "Desensitised" })).s, 200); let a = (await get()).admission; assert.equal(a.drugs[1].override.reason, "Desensitised");
  await rec("doc", "drugStop", { drugId: a.drugs[0].id }); assert.equal((await rec("nurse", "dose", { drugId: a.drugs[0].id, status: "given" })).s, 409); assert.equal((await rec("nurse", "dose", { drugId: a.drugs[1].id, status: "given" })).s, 200);
  await rec("doc", "discharge", { fields: { a: "ONE" }, final: true }); await rec("doc", "discharge", { fields: { a: "TWO" }, final: true });
  let r = await c.call("/api/history/get", { session: c.doc, kind: "discharge", id }); assert.equal(r.j.versions[0].data.dischargeSummary.fields.a, "ONE");
  for (let i = 0; i < 3; i++) await rec("nurse", "vitals", { vitals: { bp: "1" + i } });
  assert.equal((await c.call("/api/ip/discharge", { session: c.bill, id })).s, 200); a = (await get()).admission; assert.equal(a.status, "discharged"); assert.equal(a.vitalsLog.length, 3); assert.ok(a.finalBillId);
  assert.equal((await rec("nurse", "vitals", { vitals: {} })).s, 409); assert.equal((await rec("nurse", "note", { type: "nursing", fields: { a: "x" } })).s, 200); assert.equal((await get()).admission.notes.at(-1).late, true);
});
test("nothing falls off a long chart", async () => {
  const c = await clinic(), p = await c.patient("Long Test", "9876500008"); for (let i = 0; i < 103; i++) await c.call("/api/hmis/vitals", { session: c.nurse, visitId: p.vid, vitals: { pulse: String(i) } });
  const all = c.env.DB.raw.prepare("SELECT data FROM docs WHERE coll='history' AND id LIKE '%full-vitalsLog%'").all().flatMap((r) => JSON.parse(r.data).data.vitalsLog.map((v) => v.vitals.pulse)); for (const x of ["0", "1", "2"]) assert.ok(all.includes(x));
});
test("everyone's entry survives when many save at once", async () => {
  const c = await clinic({}, 6), p = await c.patient("Race Test", "9876500009");
  const jobs = [c.call("/api/doctor/visit/save", { session: c.doc, id: p.vid, patch: { work: { x: "doctor" } } }), c.call("/api/nurse/vitals", { session: c.nurse, id: p.vid, vitals: { bp: "80/50" } }), c.call("/api/hmis/note", { session: c.doc, visitId: p.vid, fields: { a: "note" } }), c.call("/api/hmis/complaints", { session: c.doc, visitId: p.vid, hopi: "hopi text" })];
  assert.deepEqual((await Promise.all(jobs)).map((r) => r.s), [200, 200, 200, 200]); const v = (await c.call("/api/doctor/visit", { session: c.doc, id: p.vid })).j.visit;
  assert.equal(v.work.x, "doctor"); assert.equal(v.triage.vitals.bp, "80/50"); assert.equal(v.notes.length, 1); assert.equal(v.hopi, "hopi text");
});
test("birth and death records", async () => {
  const c = await clinic(), id = (await c.call("/api/rec/save", { session: c.doc, coll: "deaths", item: { name: "Rec Test" } })).j.item.id;
  await c.call("/api/rec/save", { session: c.doc, coll: "deaths", id, item: { name: "Rec Edited" } }); assert.equal((await c.call("/api/rec/delete", { session: c.doc, coll: "deaths", id })).s, 403); assert.equal((await c.call("/api/rec/delete", { session: c.admin, coll: "deaths", id })).s, 200);
  const h = c.env.DB.raw.prepare("SELECT data FROM docs WHERE coll='history' AND id LIKE ?").all(`deaths:${id}:%`).map((r) => JSON.parse(r.data)); assert.deepEqual(h.map((x) => x.data.name).sort(), ["Rec Edited", "Rec Test"]);
});
test("first admin password", async () => {
  const c = await clinic({ ADMIN_RESET_CODE: "owner-code-77" }); assert.ok(c.admin && c.doc);
  const { app } = await import("./harness.mjs"); assert.equal((await (await app({ ADMIN_RESET_CODE: "owner-code-77" })).call("/api/login", { username: "admin", password: "admin123" })).s, 401);
});
test("works on a database made before this update", async () => {
  const { app, d1 } = await import("./harness.mjs"); const DB = d1(); DB.raw.exec("CREATE TABLE docs (coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (coll, id))");
  DB.raw.prepare("INSERT INTO docs VALUES ('leads','a','{}',1)").run(); const a = await app({ DB }); assert.equal((await a.call("/api/login", { username: "admin", password: "admin123" })).s, 200); assert.equal(DB.raw.prepare("SELECT rev FROM docs WHERE coll='leads'").get().rev, 0);
});
