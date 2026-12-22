// Rx Clinic server — Cloudflare Worker + D1 database.
// Appointments, staff PIN sign-in, and in-app video teleconsults on LiveKit
// (the same video engine and host/waiting-room logic as SRK Meet).
//
// Bindings and settings (Cloudflare → Worker → Settings):
//   DB                  D1 database binding (tables are created automatically)
//   LIVEKIT_URL         e.g. wss://your-project.livekit.cloud            (variable)
//   LIVEKIT_API_KEY     from LiveKit Cloud → Settings → Keys              (variable)
//   LIVEKIT_API_SECRET  from the same page                               (secret)
//   ANTHROPIC_API_KEY   Claude for the AI features (used first if set)   (secret)
//   CLAUDE_MODEL        optional, defaults to claude-sonnet-5-5           (variable)
//   OPENAI_API_KEY      OpenAI for the AI features, if no Claude key     (secret)
//   OPENAI_MODEL        optional, defaults to gpt-4o-mini                (variable)
//   CLINIC_TZ_MINUTES   optional, clinic time zone offset, default 330 (India)

const enc = new TextEncoder();
const STAFF_ROLES = ["doctor", "staff", "pharmacy", "lab", "diagnostics", "billing", "admin"];
const DEFAULT_CLINIC = { name: "Rx Clinic", doctor: "Dr. M. Rajkumar", qual: "MBBS, DNB General Surgery" };
const SESSIONS = [["09:00", "13:00"], ["17:00", "20:00"]];
const SLOT_MIN = 15;
const STATUSES = ["booked", "arrived", "in-call", "completed", "cancelled", "no-show"];
const ID_RE = /^[a-z0-9-]{3,64}$/;
const ROOM_RE = /^rx-[a-z0-9]{16}$/;

import { drugLookup, drugInfo, allergyCheck, DRUG_CORE, coreFor, corePublic, fdaLabelText } from "./drugs.js";
import { BRANDS, ALLERGY_GROUPS, allergyHits, allergyNotes } from "./safety.js";

// ---------- small helpers ----------

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
/** Somebody else saved the same record between our read and our write. */
class ConflictError extends HttpError {
  constructor() { super(409, "Someone else saved this record at the same moment. Nothing was lost: please press save again."); }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    },
  });
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

async function signJwt(env, claims) {
  const header = b64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64url(enc.encode(JSON.stringify(claims)));
  const sig = b64url(await hmac(env.LIVEKIT_API_SECRET, `${header}.${body}`));
  return `${header}.${body}.${sig}`;
}

function now() { return Math.floor(Date.now() / 1000); }

function randomFrom(alphabet, n) {
  const r = crypto.getRandomValues(new Uint32Array(n));
  return Array.from(r, (x) => alphabet[x % alphabet.length]).join("");
}

function digits(s, max = 10) { return String(s || "").replace(/\D/g, "").slice(-max); }
function clean(s, max) { return String(s || "").trim().slice(0, max); }
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function secret(env) {
  const s = env.APP_SECRET || env.LIVEKIT_API_SECRET;
  if (!s) throw new HttpError(500, "Server is missing LIVEKIT_API_SECRET");
  return s;
}

// Clinic-local date and minutes (the worker runs in UTC).
function clinicNow(env) {
  const off = Number(env.CLINIC_TZ_MINUTES ?? 330);
  const d = new Date(Date.now() + off * 60000);
  const iso = d.toISOString().slice(0, 10);
  return { date: iso, minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

function addDays(iso, n) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function allSlots() {
  const out = [];
  for (const [a, b] of SESSIONS) {
    let [h, m] = a.split(":").map(Number);
    const [eh, em] = b.split(":").map(Number);
    while (h * 60 + m < eh * 60 + em) {
      out.push(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
      m += SLOT_MIN;
      if (m >= 60) { h++; m -= 60; }
    }
  }
  return out;
}

// ---------- database ----------

let schemaReady = false;
async function db(env) {
  if (!env.DB) throw new HttpError(500, "Database not connected: add a D1 binding named DB");
  if (!schemaReady) {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS appointments (
        id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, date TEXT NOT NULL, time TEXT NOT NULL,
        mode TEXT NOT NULL, status TEXT NOT NULL, name TEXT NOT NULL, age TEXT, sex TEXT,
        phone TEXT NOT NULL, reason TEXT, lang TEXT, code TEXT NOT NULL, room TEXT, source TEXT)`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS appt_date ON appointments(date)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS appt_code ON appointments(code)"),
      // General record store for the next stages (visits, ward, lab, pharmacy).
      env.DB.prepare("CREATE TABLE IF NOT EXISTS docs (coll TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (coll, id))"),
    ]);
    // Older databases: add the patient link to appointments (fails harmlessly once it exists).
    try { await env.DB.prepare("ALTER TABLE appointments ADD COLUMN patient_id TEXT").run(); } catch { /* already there */ }
    // Version number of each record, so two people saving at once can't erase each other's entry.
    try { await env.DB.prepare("ALTER TABLE docs ADD COLUMN rev INTEGER NOT NULL DEFAULT 0").run(); } catch { /* already there */ }
    schemaReady = true;
  }
  return env.DB;
}

async function getSetting(env, k, fallback) {
  const row = await (await db(env)).prepare("SELECT v FROM settings WHERE k = ?").bind(k).first();
  if (!row) return fallback;
  try { return JSON.parse(row.v); } catch { return fallback; }
}

async function setSetting(env, k, v) {
  await (await db(env)).prepare("INSERT INTO settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
    .bind(k, JSON.stringify(v)).run();
}

function publicAppt(r) {
  return {
    patientId: r.patient_id || "", id: r.id, date: r.date, time: r.time, mode: r.mode, status: r.status, name: r.name, age: r.age || "",
    sex: r.sex || "", phone: r.phone, reason: r.reason || "", lang: r.lang || "en", code: r.code,
  };
}

// ---------- accounts and sessions ----------
// Staff: user accounts (username + password) created by the admin, many per role.
// Patients: registered with a Patient ID (RX100001…), linked to a mobile number and/or Aadhaar.
// Session token: role.uid.ver.exp.sig  (ver changes when the password is reset or the account is disabled).

const USER_RE = /^[a-z0-9._-]{3,32}$/;
const PBKDF2_ITER = 20000; // kept modest for the Workers CPU limit; the count is stored with each hash

async function hashPassword(pw, iter = PBKDF2_ITER, saltB64) {
  const salt = saltB64 ? Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0)) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, key, 256));
  return `pbkdf2$${iter}$${btoa(String.fromCharCode(...salt))}$${btoa(String.fromCharCode(...bits))}`;
}
async function checkPassword(pw, stored) {
  const [kind, iter, salt] = String(stored || "").split("$");
  if (kind !== "pbkdf2" || !salt) return false;
  return safeEqual(await hashPassword(String(pw || ""), Number(iter), salt), stored);
}
function validPassword(pw) {
  pw = String(pw || "");
  if (pw.length < 6) throw new HttpError(400, "Password must be at least 6 characters");
  if (pw.length > 72) throw new HttpError(400, "Password is too long");
  return pw;
}

// Lock an account for 15 minutes after 5 wrong passwords.
async function checkLock(env, key) {
  const f = await getDoc(env, "loginfail", key);
  if (f && f.until > Date.now()) throw new HttpError(429, "Too many wrong attempts. Try again in 15 minutes.");
}
async function noteFail(env, key) {
  const f = (await getDoc(env, "loginfail", key)) || { n: 0, until: 0 };
  f.n = f.until && f.until < Date.now() ? 1 : f.n + 1;
  f.until = f.n >= 5 ? Date.now() + 15 * 60000 : 0;
  if (f.n >= 5) f.n = 0;
  await putDoc(env, "loginfail", key, f);
}
/** Per-IP limit for endpoints that work without signing in: at most [max] calls in [minutes]. */
async function rateLimit(env, request, name, max, minutes) {
  const ip = request.headers.get("cf-connecting-ip") || "local";
  const key = `${name}:${ip}`;
  const rl = (await getDoc(env, "ratelimit", key)) || { n: 0, since: Date.now() };
  if (Date.now() - rl.since > minutes * 60000) { rl.n = 0; rl.since = Date.now(); }
  if (++rl.n > max) throw new HttpError(429, "Too many requests. Please wait a few minutes and try again.");
  await putDoc(env, "ratelimit", key, rl);
}
async function clearFail(env, key) { await (await db(env)).prepare("DELETE FROM docs WHERE coll = 'loginfail' AND id = ?").bind(key).run(); }

async function makeSession(env, role, uid = "pin", ver = 0, hours = 12) {
  const exp = now() + hours * 3600;
  const sig = b64url(await hmac(secret(env), `session:${role}.${uid}.${ver}.${exp}`)).slice(0, 32);
  return `${role}.${uid}.${ver}.${exp}.${sig}`;
}

/** Checks a session token; returns { role, uid, user }. */
async function readSession(env, session) {
  const [role, uid, ver, exp, sig] = String(session || "").split(".");
  if (!role || !uid || !exp || !sig) throw new HttpError(401, "Sign in again");
  if (Number(exp) < now()) throw new HttpError(401, "Sign in again: your session expired");
  const expected = b64url(await hmac(secret(env), `session:${role}.${uid}.${ver}.${exp}`)).slice(0, 32);
  if (!safeEqual(expected, sig)) throw new HttpError(401, "Sign in again");
  if (uid === "pin") throw new HttpError(401, "Sign in again with your username and password"); // old PIN sessions no longer work
  const user = await getDoc(env, role === "patient" ? "patients" : "users", uid);
  if (!user || user.active === false || String(user.ver || 0) !== String(ver)) throw new HttpError(401, "Sign in again");
  if (role !== "patient" && user.role !== role) throw new HttpError(401, "Sign in again");
  return { role, uid, user };
}

async function requireUser(env, session, roles) {
  const s = await readSession(env, session);
  if (s.role === "patient" || !(roles.includes(s.role) || s.role === "admin")) throw new HttpError(403, "Your login can't open this section");
  if (s.user.mustChange) throw new HttpError(403, "Set your own password first: sign out and sign in again.");
  return s;
}
async function requireStaff(env, session, roles) { return (await requireUser(env, session, roles)).role; }
async function requirePatient(env, session) {
  const s = await readSession(env, session);
  if (s.role !== "patient") throw new HttpError(401, "Sign in as a patient");
  return s;
}

async function clinicInfo(env) { return Object.assign({}, DEFAULT_CLINIC, await getSetting(env, "clinic", {})); }

/** True once the admin has signed in with the new accounts and changed the starting password. */
async function accountsReady(env) { return !!(await getSetting(env, "accounts_ready", false)); }

/** First run: create the admin account (admin / the ADMIN_RESET_CODE secret if it is set, else admin123; must be changed at first sign-in). */
async function ensureAdmin(env) {
  const row = await (await db(env)).prepare("SELECT id FROM docs WHERE coll = 'users' LIMIT 1").first();
  if (row) return;
  await putDoc(env, "users", "admin", {
    username: "admin", name: "Administrator", role: "admin", passHash: await hashPassword(String(env.ADMIN_RESET_CODE || "").length >= 8 ? String(env.ADMIN_RESET_CODE) : "admin123"),
    mustChange: true, active: true, ver: 0, created: Date.now(), createdBy: "setup",
  });
}

function publicUser(id, u) {
  return { id, username: u.username, name: u.name, role: u.role, qual: u.qual || "", reg: u.reg || "", phone: u.phone || "",
    active: u.active !== false, mustChange: !!u.mustChange, created: u.created || 0, lastLogin: u.lastLogin || 0, branch: u.branch || "" };
}

async function findUser(env, username) {
  const r = await (await db(env)).prepare("SELECT id, data FROM docs WHERE coll = 'users' AND json_extract(data, '$.username') = ?").bind(username).first();
  return r ? { id: r.id, u: JSON.parse(r.data) } : null;
}

// ----- patients -----

// Verhoeff checksum used by Aadhaar numbers.
const VD = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
const VP = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];
function validAadhaar(n) {
  if (!/^[2-9]\d{11}$/.test(n)) return false;
  let c = 0;
  n.split("").reverse().forEach((d, i) => { c = VD[c][VP[i % 8][Number(d)]]; });
  return c === 0;
}
// Aadhaar is never stored in full: only a keyed hash (to find the patient) and the last 4 digits.
async function aadhaarKey(env, n) { return b64url(await hmac(secret(env), "aadhaar:" + n)); }

function normAadhaar(v) {
  const n = String(v || "").replace(/\D/g, "");
  if (!n) return "";
  if (!validAadhaar(n)) throw new HttpError(400, "That Aadhaar number is not valid. Check the 12 digits.");
  return n;
}

// Health card ID: a stable, unique, non-guessable ID per hospital, made from the Aadhaar (keyed hash) or, without
// Aadhaar, the mobile number and name. The same Aadhaar always gets the same card ID; it cannot be turned back into the Aadhaar.
const CROCK = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
async function makeCardId(env, p) {
  const basis = p.aadhaarKey ? "a:" + p.aadhaarKey : "p:" + (p.phone || "") + ":" + String(p.name || "").toLowerCase().replace(/[^a-z]/g, "") + ":" + (p.created || "");
  for (let salt = 0; salt < 6; salt++) {
    const h = await hmac(secret(env), "card:" + basis + (salt ? ":" + salt : ""));
    let c = ""; for (let i = 0; i < 8; i++) c += CROCK[h[i] % 32];
    let sum = 0; for (const ch of c) sum = (sum * 7 + CROCK.indexOf(ch)) % 32;
    const id = "RXH-" + c.slice(0, 4) + "-" + c.slice(4) + CROCK[sum];
    const clash = (await listDocs(env, "patients", "json_extract(data, '$.card') = ?", [id])).filter((x) => x.aadhaarKey !== p.aadhaarKey || !p.aadhaarKey);
    if (!clash.length) return id;
  }
  throw new HttpError(500, "Could not make a health card ID");
}
async function ensureCard(env, id, p) { if (!p.card) { const card = await makeCardId(env, p); p.card = (await mutateDoc(env, "patients", id, (x) => { x.card = x.card || card; }))?.card || card; } return p.card; }
// ABHA (Ayushman Bharat Health Account): 14-digit number shown as XX-XXXX-XXXX-XXXX, and an ABHA address like name@abdm.
function validAbha(v) { const d = String(v || "").replace(/\D/g, ""); if (!d) return ""; if (d.length !== 14) throw new HttpError(400, "ABHA number has 14 digits"); return d.slice(0, 2) + "-" + d.slice(2, 6) + "-" + d.slice(6, 10) + "-" + d.slice(10); }
function validAbhaAddr(v) { const a = String(v || "").trim().toLowerCase(); if (!a) return ""; const x = a.includes("@") ? a : a + "@abdm"; if (!/^[a-z0-9._]{4,32}@(abdm|sbx)$/.test(x)) throw new HttpError(400, "ABHA address looks like name@abdm"); return x; }
function maskEmail(e) { const [a, b] = String(e || "").split("@"); return b ? a.slice(0, 2) + "***@" + b : ""; }
function validEmail(e) { e = String(e || "").trim().toLowerCase(); if (e && !/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/.test(e)) throw new HttpError(400, "That email address does not look right"); return e; }

async function nextPatientId(env) {
  const r = await (await db(env)).prepare("INSERT INTO settings (k, v) VALUES ('patient_seq', '100001') ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1 RETURNING v").first();
  return "RX" + r.v;
}

function publicPatient(id, p) {
  return { id, name: p.name, age: p.age || "", sex: p.sex || "", phone: p.phone || "", aadhaar: p.aadhaarLast4 ? "XXXX XXXX " + p.aadhaarLast4 : "",
    address: p.address || "", hasLogin: !!p.passHash, created: p.created || 0, card: p.card || "", email: p.email || "", abha: p.abha || "", abhaAddress: p.abhaAddress || "" };
}

async function patientByAadhaar(env, n) {
  const key = await aadhaarKey(env, n);
  return (await listDocs(env, "patients", "json_extract(data, '$.aadhaarKey') = ?", [key]))[0] || null;
}

/** Creates a patient record from a request body; returns { id, p }. */
async function createPatient(env, b, createdBy, password) {
  const name = clean(b.name, 60);
  if (!name) throw new HttpError(400, "Enter the patient's name");
  const phone = digits(b.phone);
  if (phone && phone.length !== 10) throw new HttpError(400, "Enter a 10-digit mobile number");
  const aadhaar = normAadhaar(b.aadhaar);
  if (!phone && !aadhaar) throw new HttpError(400, "Enter a mobile number or an Aadhaar number");
  if (aadhaar) {
    const old = await patientByAadhaar(env, aadhaar);
    if (old) throw Object.assign(new HttpError(409, "This Aadhaar number is already registered"), { existing: old.id });
  }
  const id = await nextPatientId(env);
  const p = {
    name, age: clean(b.age, 3), sex: clean(b.sex, 10), phone, address: clean(b.address, 200),
    aadhaarKey: aadhaar ? await aadhaarKey(env, aadhaar) : "", aadhaarLast4: aadhaar ? aadhaar.slice(-4) : "",
    passHash: password ? await hashPassword(validPassword(password)) : "", ver: 0, active: true, created: Date.now(), createdBy,
    email: validEmail(b.email), abha: validAbha(b.abha), abhaAddress: validAbhaAddr(b.abhaAddress),
  };
  p.card = await makeCardId(env, p);
  await putDoc(env, "patients", id, p);
  return { id, p };
}

/** Finds the patient a login refers to: Patient ID, Aadhaar, or mobile number. */
async function patientsForLogin(env, login) {
  const t = String(login || "").trim().toUpperCase().replace(/\s/g, "");
  if (/^RX\d{6,}$/.test(t)) { const p = await getDoc(env, "patients", t); return p ? [Object.assign({ id: t }, p)] : []; }
  const cm = t.replace(/-/g, "").match(/^RXH([0-9A-Z]{9})$/);
  if (cm) return listDocs(env, "patients", "json_extract(data, '$.card') = ?", ["RXH-" + cm[1].slice(0, 4) + "-" + cm[1].slice(4)]);
  if (/^[^@\s]+@[^@\s]+$/.test(String(login || "").trim())) return listDocs(env, "patients", "json_extract(data, '$.email') = ?", [String(login).trim().toLowerCase()]);
  const d = t.replace(/\D/g, "");
  if (d.length === 12 && validAadhaar(d)) { const p = await patientByAadhaar(env, d); if (p) return [p]; } // else a mobile typed as 91XXXXXXXXXX
  if (d.length >= 10) return listDocs(env, "patients", "json_extract(data, '$.phone') = ?", [d.slice(-10)]);
  return [];
}

/** One spelling for every way of typing the same login, so a lock can't be avoided by adding zeros or dashes. */
function sameLogin(login) {
  const t = String(login || "").trim().toUpperCase().replace(/[\s-]/g, "");
  if (/^RX/.test(t) || /@/.test(t)) return t;
  const d = t.replace(/\D/g, "");
  return d.length === 12 && validAadhaar(d) ? "A" + d : d.length >= 10 ? d.slice(-10) : t;
}

/** The mobile number was confirmed: by a code sent to it, or typed by the hospital desk. A patient's own typing is not proof. */
function phoneProven(p) { return !!p.phone && (p.phoneOk !== undefined ? p.phoneOk === p.phone : p.createdBy !== "self"); }

async function patientHistory(env, pid) {
  const visits = (await listDocs(env, "visits", "json_extract(data, '$.patient.id') = ?", [pid])).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 50);
  const out = [];
  for (const v of visits) {
    const orders = await listDocs(env, "orders", "json_extract(data, '$.visitId') = ?", [v.id]);
    out.push({
      id: v.id, date: v.date, token: v.token, status: v.status, complaint: visitSummary(v.id, v).complaint,
      diagnosis: v.rx?.dx || v.work?.provisional?.diagnosis || "", doctor: v.doctor?.name || "",
      rx: v.status === "sent" || v.status === "dispensed" ? v.rx : null,
      reports: orders.map((o) => ({ test: o.test, modality: o.modality, status: o.status, result: o.status === "reported" ? o.result : "", impression: o.status === "reported" ? o.impression : "", date: o.date })),
    });
  }
  return out;
}

// ---------- LiveKit (same approach as the SRK Meet server) ----------

function liveKitReady(env) { return !!(env.LIVEKIT_URL && env.LIVEKIT_API_KEY && env.LIVEKIT_API_SECRET); }

function apiBase(env) {
  return env.LIVEKIT_URL.replace(/^wss:/, "https:").replace(/^ws:/, "http:").replace(/\/+$/, "");
}

async function roomService(env, method, body, room) {
  const token = await signJwt(env, {
    iss: env.LIVEKIT_API_KEY, sub: "rx-clinic-server", nbf: now() - 10, exp: now() + 600,
    video: { room, roomAdmin: true, roomCreate: true, roomList: true },
  });
  const res = await fetch(`${apiBase(env)}/twirp/livekit.RoomService/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new HttpError(res.status === 404 ? 404 : 502, `LiveKit ${method}: ${text}`);
  return text ? JSON.parse(text) : {};
}

async function getParticipant(env, room, identity) {
  try { return await roomService(env, "GetParticipant", { room, identity }, room); }
  catch (e) { if (e.status === 404) return null; throw e; }
}

function roleOf(info) {
  try { return JSON.parse(info?.metadata || "{}").role || "guest"; } catch { return "guest"; }
}

function slug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "guest";
}

async function issueToken(env, { room, name, identity, role }) {
  const full = role !== "waiting";
  return signJwt(env, {
    iss: env.LIVEKIT_API_KEY, sub: identity, jti: identity, name,
    metadata: JSON.stringify({ role }),
    nbf: now() - 10, exp: now() + 4 * 3600,
    video: { room, roomJoin: true, canPublish: full, canSubscribe: full, canPublishData: full, canUpdateOwnMetadata: full },
  });
}

async function ensureRoom(env, appt) {
  if (appt.room && ROOM_RE.test(appt.room)) return appt.room;
  const room = "rx-" + randomFrom("abcdefghijkmnpqrstuvwxyz23456789", 16);
  await (await db(env)).prepare("UPDATE appointments SET room = ? WHERE id = ?").bind(room, appt.id).run();
  return room;
}

// ---------- OpenAI ----------

// ================= chief complaints master list (Dr. M. Rajkumar's system-wise list; one list for check-in and HMIS) =================
// sex / minAge / maxAge only decide what the patient sees at check-in; the doctor always sees every system.
const CC_MASTER = [
  {"id": "general", "icon": "🌡️", "name": "General / constitutional", "items": ["Fever", "Low-grade fever", "High-grade fever", "Intermittent fever", "Continuous fever", "Fever with chills and rigors", "Generalised weakness", "Fatigue", "Easy fatigability", "Malaise", "Loss of appetite", "Increased appetite", "Unintentional weight loss", "Weight gain", "Night sweats", "Generalised body pain", "Body ache", "Dehydration", "Generalised itching", "Swelling of body"]},
  {"id": "cvs", "icon": "❤️", "name": "Cardiovascular (CVS)", "items": ["Chest pain", "Chest discomfort", "Chest heaviness", "Palpitations", "Breathlessness on exertion", "Breathlessness at rest", "Orthopnoea", "Paroxysmal nocturnal dyspnoea", "Bilateral pedal oedema", "Unilateral leg swelling", "Syncope", "Presyncope", "Giddiness", "Reduced exercise tolerance", "Easy fatigability", "Calf pain on walking (Claudication)", "Cold extremities", "Bluish discolouration of extremities"]},
  {"id": "rs", "icon": "🫁", "name": "Respiratory", "items": ["Cough", "Dry cough", "Productive cough", "Chronic cough", "Haemoptysis", "Sputum production", "Breathlessness", "Wheezing", "Noisy breathing", "Chest tightness", "Chest pain on breathing", "Pleuritic chest pain", "Stridor", "Fever with cough", "Recurrent respiratory infections"]},
  {"id": "git", "icon": "🍽️", "name": "Gastrointestinal (GIT)", "items": ["Abdominal pain", "Abdominal discomfort", "Abdominal distension", "Abdominal bloating", "Nausea", "Vomiting", "Persistent vomiting", "Haematemesis", "Dysphagia", "Odynophagia", "Heartburn", "Acid regurgitation", "Loss of appetite", "Early satiety", "Dyspepsia", "Excessive belching", "Excessive flatulence", "Constipation", "Diarrhoea", "Blood in stools", "Melena", "Mucus in stools", "Altered bowel habits", "Tenesmus", "Pain during defecation", "Jaundice", "Pruritus", "Clay-coloured stools", "Inability to pass stools", "Inability to pass flatus", "Lump in abdomen", "Anal pain", "Rectal bleeding", "Prolapse per rectum", "Perianal discharge", "Perianal itching", "Faecal incontinence"]},
  {"id": "hbp", "icon": "🟤", "name": "Hepatobiliary and pancreatic", "items": ["Right upper abdominal pain", "Upper abdominal pain", "Jaundice", "Dark-coloured urine", "Pale stools", "Generalised itching", "Fever with jaundice", "Recurrent biliary colic", "Abdominal pain radiating to back", "Nausea and vomiting", "Abdominal distension", "Progressive abdominal enlargement", "Loss of appetite", "Unexplained weight loss"]},
  {"id": "cns", "icon": "🧠", "name": "Central nervous system (CNS)", "items": ["Headache", "Severe headache", "Recurrent headache", "Giddiness", "Vertigo", "Loss of consciousness", "Seizures", "Convulsions", "Weakness of right upper limb", "Weakness of left upper limb", "Weakness of right lower limb", "Weakness of left lower limb", "Hemiparesis", "Hemiplegia", "Paraparesis", "Paraplegia", "Quadriparesis", "Quadriplegia", "Numbness", "Tingling sensation", "Loss of sensation", "Tremors", "Involuntary movements", "Difficulty walking", "Imbalance", "Memory impairment", "Confusion", "Altered sensorium", "Speech difficulty", "Slurring of speech", "Difficulty swallowing", "Facial deviation", "Facial weakness", "Double vision", "Blurring of vision", "Neck stiffness", "Back pain with neurological symptoms", "Loss of bladder or bowel control"]},
  {"id": "pns", "icon": "✋", "name": "Peripheral nervous system (PNS)", "items": ["Tingling in hands", "Tingling in feet", "Numbness of hands", "Numbness of feet", "Burning feet", "Burning hands", "Muscle weakness", "Foot drop", "Wrist drop", "Muscle wasting", "Muscle cramps", "Neuropathic pain", "Radiating limb pain", "Reduced sensation", "Difficulty holding objects", "Difficulty climbing stairs", "Difficulty getting up from sitting position"]},
  {"id": "msk", "icon": "🦴", "name": "Musculoskeletal", "items": ["Joint pain", "Joint swelling", "Joint stiffness", "Morning stiffness", "Multiple joint pain", "Muscle pain", "Muscle stiffness", "Muscle weakness", "Back pain", "Neck pain", "Shoulder pain", "Elbow pain", "Wrist pain", "Hand pain", "Hip pain", "Knee pain", "Ankle pain", "Foot pain", "Heel pain", "Difficulty walking", "Restricted joint movements", "Difficulty standing", "Difficulty climbing stairs", "Bone pain", "Joint deformity", "Joint instability"]},
  {"id": "gu", "icon": "💧", "name": "Genitourinary (urinary)", "items": ["Burning micturition", "Increased urinary frequency", "Urinary urgency", "Nocturia", "Difficulty passing urine", "Hesitancy", "Poor urinary stream", "Dribbling of urine", "Incomplete bladder emptying", "Acute urinary retention", "Chronic urinary retention", "Haematuria", "Cloudy urine", "Foul-smelling urine", "Urinary incontinence", "Urinary leakage", "Reduced urine output", "Excessive urine output", "Anuria", "Flank pain", "Renal angle pain", "Suprapubic pain", "Recurrent urinary tract infections", "Urinary stones / stone passage", "Post-micturition dribbling"]},
  {"id": "male", "icon": "🔹", "name": "Male reproductive", "items": ["Testicular pain", "Testicular swelling", "Scrotal swelling", "Scrotal pain", "Penile pain", "Penile swelling", "Penile discharge", "Urethral discharge", "Genital ulcers", "Genital itching", "Erectile dysfunction", "Premature ejaculation", "Delayed ejaculation", "Reduced libido", "Infertility", "Painful ejaculation", "Difficulty retracting foreskin", "Paraphimosis", "Groin swelling", "Groin pain"], "sex": "Male"},
  {"id": "female", "icon": "🌸", "name": "Female reproductive / gynaecology", "items": ["Lower abdominal pain", "Pelvic pain", "Dysmenorrhoea", "Irregular menstruation", "Heavy menstrual bleeding", "Scanty menstruation", "Amenorrhoea", "Intermenstrual bleeding", "Postcoital bleeding", "Postmenopausal bleeding", "Vaginal discharge", "Foul-smelling vaginal discharge", "Vaginal itching", "Vaginal bleeding", "Dyspareunia", "Genital ulcers", "Vulval swelling", "Vulval pain", "Breast pain", "Breast lump", "Nipple discharge", "Infertility", "Pelvic heaviness", "Uterine prolapse", "Vaginal bulge", "Urinary leakage"], "sex": "Female"},
  {"id": "obs", "icon": "🤰", "name": "Obstetric", "items": ["Missed menstrual period", "Positive pregnancy test", "Abdominal pain during pregnancy", "Vaginal bleeding during pregnancy", "Excessive vomiting during pregnancy", "Reduced fetal movements", "Absence of fetal movements", "Leaking per vaginum", "Watery vaginal discharge", "Labour pains", "Lower abdominal tightening", "Back pain during pregnancy", "Headache during pregnancy", "Blurring of vision during pregnancy", "Swelling of face and limbs", "Convulsions during pregnancy", "Postpartum bleeding", "Postpartum fever", "Breast engorgement", "Breast pain during lactation", "Difficulty breastfeeding"], "sex": "Female", "minAge": 12, "maxAge": 55},
  {"id": "endo", "icon": "⚖️", "name": "Endocrine", "items": ["Excessive thirst (Polydipsia)", "Excessive urination (Polyuria)", "Excessive hunger (Polyphagia)", "Unexplained weight loss", "Unexplained weight gain", "Heat intolerance", "Cold intolerance", "Excessive sweating", "Palpitations", "Hand tremors", "Neck swelling", "Increased facial hair", "Hair loss", "Skin dryness", "Changes in menstrual cycle", "Delayed puberty", "Excessive fatigue", "Recurrent hypoglycaemic symptoms", "Non-healing wounds", "Increased pigmentation", "Sexual dysfunction"]},
  {"id": "skin", "icon": "🩹", "name": "Dermatological", "items": ["Skin rash", "Itching (Pruritus)", "Skin redness", "Skin swelling", "Skin pigmentation", "Hypopigmented patches", "Depigmented patches", "Skin blisters", "Skin ulcers", "Non-healing wounds", "Skin infections", "Boils", "Abscess", "Furuncle", "Carbuncle", "Cellulitis", "Skin peeling", "Dry skin", "Excessive sweating", "Excessive hair loss", "Nail changes", "Hair changes", "Discoloured skin lesions", "Painful skin lesions", "Skin nodules", "Lumps under skin"]},
  {"id": "ent", "icon": "👂", "name": "Ear, nose and throat (ENT)", "items": ["Ear pain", "Ear discharge", "Hearing loss", "Reduced hearing", "Tinnitus", "Vertigo", "Ear blockage", "Foreign body in ear", "Ear itching", "Nasal obstruction", "Nasal congestion", "Running nose", "Sneezing", "Epistaxis", "Loss of smell", "Reduced sense of smell", "Nasal discharge", "Facial pain", "Sinus pain", "Sore throat", "Difficulty swallowing", "Painful swallowing", "Hoarseness of voice", "Change in voice", "Loss of voice", "Throat irritation", "Foreign body sensation in throat", "Neck swelling", "Snoring", "Mouth breathing"]},
  {"id": "eye", "icon": "👁️", "name": "Ophthalmology", "items": ["Eye pain", "Redness of eyes", "Blurring of vision", "Sudden loss of vision", "Gradual loss of vision", "Double vision", "Watering of eyes", "Eye discharge", "Itching of eyes", "Foreign body sensation", "Photophobia", "Floaters", "Flashes of light", "Eyelid swelling", "Drooping of eyelid", "Difficulty seeing at night", "Headache associated with visual symptoms", "Eye injury"]},
  {"id": "haem", "icon": "🩸", "name": "Haematological and lymphatic", "items": ["Pallor", "Easy bruising", "Frequent bleeding", "Gum bleeding", "Nose bleeding", "Blood in urine", "Blood in stools", "Heavy menstrual bleeding", "Petechiae", "Purpura", "Enlarged lymph nodes", "Neck swelling", "Axillary swelling", "Groin swelling", "Recurrent infections", "Bone pain", "Unexplained fever", "Unexplained weight loss", "Night sweats"]},
  {"id": "psy", "icon": "💭", "name": "Psychiatric", "items": ["Anxiety", "Excessive worry", "Panic attacks", "Depressed mood", "Loss of interest", "Irritability", "Mood swings", "Insomnia", "Excessive sleepiness", "Reduced sleep", "Excessive sleep", "Poor concentration", "Memory complaints", "Hallucinations", "Suspiciousness", "Abnormal behaviour", "Obsessive thoughts", "Compulsive behaviour", "Fear or phobias", "Suicidal thoughts", "Self-harm thoughts"]},
  {"id": "dental", "icon": "🦷", "name": "Oral and dental", "items": ["Toothache", "Tooth sensitivity", "Bleeding gums", "Swollen gums", "Mouth ulcers", "Oral ulcers", "Oral bleeding", "Bad breath", "Difficulty chewing", "Difficulty opening mouth", "Jaw pain", "Jaw swelling", "Loose teeth", "Tooth decay", "Tongue pain", "Tongue ulcers", "Oral white patches", "Oral lumps", "Dry mouth", "Excessive salivation"]},
  {"id": "pvs", "icon": "🦵", "name": "Peripheral vascular", "items": ["Leg pain while walking", "Leg pain at rest", "Calf pain", "Cold extremities", "Discolouration of limbs", "Non-healing leg ulcer", "Foot ulcer", "Varicose veins", "Prominent veins", "Leg swelling", "Sudden limb swelling", "Limb numbness", "Painful swollen veins", "Skin pigmentation around ankles", "Gangrenous changes", "Rest pain in lower limbs"]},
  {"id": "breast", "icon": "🎗️", "name": "Breast and chest wall", "items": ["Breast lump", "Breast pain", "Breast swelling", "Nipple discharge", "Blood-stained nipple discharge", "Nipple retraction", "Skin changes over breast", "Breast ulceration", "Axillary lump", "Chest wall pain", "Chest wall swelling", "Chest wall lump", "Chest wall deformity"]},
  {"id": "paed", "icon": "👶", "name": "Paediatric", "items": ["Fever", "Excessive crying", "Poor feeding", "Refusal to feed", "Vomiting", "Loose stools", "Constipation", "Abdominal distension", "Cough", "Difficulty breathing", "Wheezing", "Convulsions", "Delayed milestones", "Failure to thrive", "Poor weight gain", "Excessive sleepiness", "Irritability", "Reduced urine output", "Decreased activity", "Developmental regression", "Recurrent infections", "Skin rashes", "Jaundice", "Feeding difficulty", "Difficulty swallowing", "Limping", "Abnormal movements"], "maxAge": 12},
  {"id": "trauma", "icon": "🚑", "name": "Trauma and emergency", "items": ["Road traffic accident", "Fall from height", "Fall on level ground", "Head injury", "Loss of consciousness following injury", "Blunt abdominal trauma", "Penetrating abdominal injury", "Chest injury", "Limb injury", "Suspected bone fracture", "Joint dislocation", "Open wound", "Laceration", "Incised wound", "Crush injury", "Burn injury", "Animal bite", "Dog bite", "Snake bite", "Insect bite", "Foreign body injury", "Poisoning", "Suspected drug overdose", "Electric shock", "Drowning / near drowning"]},
  {"id": "sleep", "icon": "😴", "name": "Sleep-related", "items": ["Difficulty falling asleep", "Frequent awakening during sleep", "Early morning awakening", "Non-refreshing sleep", "Excessive daytime sleepiness", "Snoring", "Witnessed pauses in breathing during sleep", "Sleepwalking", "Nightmares", "Restless legs", "Abnormal sleep movements"]},
  {"id": "allergy", "icon": "🤧", "name": "Allergy and immunology", "items": ["Recurrent sneezing", "Allergic rhinitis", "Skin allergy", "Urticaria", "Angioedema", "Recurrent swelling", "Food-related allergic symptoms", "Drug-related allergic symptoms", "Recurrent allergic conjunctivitis", "Recurrent infections", "Anaphylactic symptoms"]},
  {"id": "pain", "icon": "⚡", "name": "Pain-related", "items": ["Acute pain", "Chronic pain", "Generalised pain", "Localised pain", "Recurrent pain", "Radiating pain", "Burning pain", "Colicky pain", "Sharp pain", "Dull aching pain", "Throbbing pain", "Night pain"]}
];
const CC_SYNONYMS = {"Diarrhoea": "loose stools, loose motions, motions", "Breathlessness": "shortness of breath, SOB, dyspnoea, difficulty breathing", "Breathlessness on exertion": "DOE, exertional dyspnoea", "Paroxysmal nocturnal dyspnoea": "PND", "Orthopnoea": "breathless lying flat", "Giddiness": "dizziness, lightheaded", "Vertigo": "spinning, room spinning", "Syncope": "fainting, blackout, LOC", "Haemoptysis": "blood in sputum, coughing blood", "Haematemesis": "blood vomiting, vomiting blood", "Melena": "black stools, tarry stools", "Dysphagia": "difficulty swallowing", "Odynophagia": "painful swallowing", "Burning micturition": "dysuria, burning urine", "Haematuria": "blood in urine", "Nocturia": "night urination", "Jaundice": "yellow eyes, icterus", "Pruritus": "itching", "Epistaxis": "nose bleed", "Bilateral pedal oedema": "leg swelling, ankle swelling, pedal edema", "Seizures": "fits, convulsions, epilepsy", "Hemiparesis": "stroke, one side weakness", "Altered sensorium": "confusion, drowsy", "Dysmenorrhoea": "painful periods", "Amenorrhoea": "no periods, missed periods", "Heavy menstrual bleeding": "menorrhagia", "Dyspareunia": "painful intercourse", "Insomnia": "no sleep, sleeplessness", "Depressed mood": "depression, sadness", "Urticaria": "hives", "Angioedema": "lip swelling, face swelling", "Tinnitus": "ringing in ears", "Photophobia": "light sensitivity", "Pallor": "anaemia, pale", "Abdominal pain": "stomach pain, tummy pain, belly pain", "Constipation": "hard stools", "Heartburn": "acidity, GERD, reflux", "Dyspepsia": "indigestion", "Polydipsia": "thirst", "Polyuria": "frequent urination", "Erectile dysfunction": "impotence", "Snake bite": "envenomation", "Poisoning": "OP poisoning, toxin", "Road traffic accident": "RTA, accident"};
const CC_VERSION = (() => { let h = 0; const t = JSON.stringify(CC_MASTER); for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0; return (h >>> 0).toString(36); })();

// Translate the list into simple patient words once per language (AI), then keep it in the database.
async function ccTranslated(env, lang) {
  if (lang === "en") return null;
  const key = lang + "-" + CC_VERSION;
  const have = await getDoc(env, "cctrans", key);
  if (have?.names && have?.items) return have;
  const L = LANG_NAMES[lang];
  const flat = [];
  CC_MASTER.forEach((s) => s.items.forEach((t) => flat.push(t)));
  const ask = async (list) => {
    const r = await chatOpenAI(env, [
      { role: "system", content: `You translate hospital check-in words for patients in India. Translate each English item into simple, everyday ${L} words that an ordinary patient with little schooling understands. Use the common spoken word, not textbook medical terms; keep a word in English only where people really say it in English. Keep the same order and the same number of items. Reply with ONLY JSON: {"t":["..."]}` },
      { role: "user", content: JSON.stringify(list) },
    ], true);
    const t = r.json?.t;
    if (!Array.isArray(t) || t.length !== list.length) throw new Error("bad translation");
    return t.map((x, i) => clean(x, 120) || list[i]);
  };
  const chunks = [];
  for (let i = 0; i < flat.length; i += 40) chunks.push(flat.slice(i, i + 40));
  const res = await Promise.allSettled([ask(CC_MASTER.map((s) => s.name)), ...chunks.map(ask)]);
  const ok = res.every((r) => r.status === "fulfilled");
  const names = res[0].status === "fulfilled" ? res[0].value : CC_MASTER.map((s) => s.name);
  const items = [];
  res.slice(1).forEach((r, k) => (r.status === "fulfilled" ? r.value : chunks[k]).forEach((x) => items.push(x)));
  const out = { names, items };
  if (ok) await putDoc(env, "cctrans", key, out);
  return out;
}

// ----- public chat bots (patients and website visitors): a floating "Ask" button on /me and /home -----
const PUBLIC_BOT_JS = String.raw`(function(){if(window.__rxbot)return;window.__rxbot=1;var C=window.RXBOT||{};
var KEY="rxbot_"+C.mode,M=[];try{M=JSON.parse(sessionStorage.getItem(KEY)||"[]")}catch(e){}
function esc(s){return String(s==null?"":s).replace(/[&<>"]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]})}
function fmt(t){return esc(t).replace(/\*\*(.+?)\*\*/g,"<b>$1</b>").replace(/^#+ /gm,"")}
function sess(){try{return sessionStorage.getItem("rx_psession")||localStorage.getItem("rx_psession")}catch(e){return null}}
var b=document.createElement("button");b.id="rxbotb";b.innerHTML="💬 <span>"+esc(C.button||"Ask")+"</span>";document.body.appendChild(b);
var p=document.createElement("div");p.id="rxbotp";document.body.appendChild(p);var busy=false;
function save(){try{sessionStorage.setItem(KEY,JSON.stringify(M.slice(-30)))}catch(e){}}
function draw(){var list=M.map(function(m){return '<div class="rbm '+(m.role==="user"?"me":"bot")+'">'+fmt(m.content)+'</div>'}).join("");
 if(!M.length)list='<div class="rbh">'+esc(C.hello||"")+'</div><div class="rbs">'+(C.chips||[]).map(function(x){return '<button data-s="'+esc(x)+'">'+esc(x)+'</button>'}).join("")+'</div>';
 p.innerHTML='<div class="rbt"><b>'+esc(C.title||"SRK Bot")+'</b>'+(M.length?'<button id="rbn">New chat</button>':"")+'<button id="rbx">×</button></div><div class="rbl" id="rbl">'+list+(busy?'<div class="rbm bot">…</div>':"")+'</div><div class="rbf"><textarea id="rbi" rows="2" placeholder="'+esc(C.placeholder||"Type your question")+'"></textarea><button id="rbg"'+(busy?" disabled":"")+'>Send</button></div><div class="rbn">'+esc(C.note||"")+'</div>';
 var l=document.getElementById("rbl");l.scrollTop=l.scrollHeight;
 document.getElementById("rbx").onclick=function(){p.classList.remove("on")};
 var n=document.getElementById("rbn");if(n)n.onclick=function(){M=[];save();draw()};
 Array.prototype.forEach.call(p.querySelectorAll("[data-s]"),function(x){x.onclick=function(){document.getElementById("rbi").value=x.getAttribute("data-s");send()}});
 var i=document.getElementById("rbi");i.onkeydown=function(e){if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();send()}};document.getElementById("rbg").onclick=send;if(window.innerWidth>560)i.focus()}
function send(){var i=document.getElementById("rbi"),t=(i&&i.value||"").trim();if(!t||busy)return;M.push({role:"user",content:t});busy=true;draw();
 fetch("/api/bot/public",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({mode:C.mode,messages:M.slice(-10),patientSession:C.mode==="patient"?sess():null})})
 .then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||"Something went wrong");return j})})
 .then(function(j){M.push({role:"assistant",content:j.reply})}).catch(function(e){M.push({role:"assistant",content:"Sorry, I couldn't answer: "+e.message})})
 .then(function(){busy=false;save();draw()})}
b.onclick=function(){var on=!p.classList.contains("on");p.classList.toggle("on",on);if(on)draw()};})();
`;
const PUBLIC_BOT_CSS = String.raw`#rxbotb{position:fixed;right:16px;bottom:calc(16px + env(safe-area-inset-bottom));z-index:90;border:0;border-radius:999px;background:#0f5f6b;color:#fff;font:600 15px system-ui,sans-serif;padding:13px 18px;box-shadow:0 6px 18px rgba(0,0,0,.25);cursor:pointer}
#rxbotp{position:fixed;right:16px;bottom:calc(80px + env(safe-area-inset-bottom));z-index:91;width:380px;max-width:calc(100vw - 24px);height:540px;max-height:calc(100vh - 110px);background:#fff;color:#1b2a2e;border:1px solid #d6e2e4;border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.25);display:none;flex-direction:column;overflow:hidden;font:14px/1.45 system-ui,sans-serif}
#rxbotp.on{display:flex}#rxbotp .rbt{background:#0f5f6b;color:#fff;padding:10px 12px;display:flex;gap:8px;align-items:center}#rxbotp .rbt b{flex:1;font-size:15px}#rxbotp .rbt button{background:none;border:0;color:#fff;font-size:13px;cursor:pointer}#rxbotp #rbx{font-size:22px;line-height:1}
#rxbotp .rbl{flex:1;overflow:auto;padding:10px;display:flex;flex-direction:column;gap:8px;background:#f3f7f7}#rxbotp .rbm{max-width:86%;padding:8px 10px;border-radius:12px;white-space:pre-wrap;word-wrap:break-word;background:#eef4fd;border:1px solid #c9d8f0}#rxbotp .rbm.me{align-self:flex-end;background:#e3f3ef;border-color:#bfe3dc}
#rxbotp .rbh{color:#5b6f73;text-align:center;font-size:13px}#rxbotp .rbs{display:flex;flex-wrap:wrap;gap:6px}#rxbotp .rbs button{border:1px solid #d6e2e4;background:#fff;border-radius:999px;padding:5px 10px;font-size:12.5px;cursor:pointer;color:#1b2a2e}
#rxbotp .rbf{display:flex;gap:6px;padding:8px;border-top:1px solid #d6e2e4}#rxbotp textarea{flex:1;resize:none;border:1px solid #d6e2e4;border-radius:8px;padding:8px;font:inherit}#rxbotp #rbg{background:#0f8a7a;color:#fff;border:0;border-radius:8px;padding:0 14px;font-weight:600;cursor:pointer}
#rxbotp .rbn{font-size:11px;color:#5b6f73;padding:0 10px 8px}
@media (max-width:560px){#rxbotp{right:0;left:0;bottom:0;width:100vw;max-width:100vw;height:100%;max-height:100%;border-radius:0}}@media print{#rxbotb,#rxbotp{display:none!important}}
`;
function publicBot(cfg) {
  return "<style>" + PUBLIC_BOT_CSS + "</style><script>window.RXBOT=" + JSON.stringify(cfg).replace(/</g, "\\u003c") + ";" + PUBLIC_BOT_JS + "</script>";
}
function siteBotSystem() {
  return `You are SRK Bot on the website of Rx Clinic, hospital and clinic software made by ShazVerse Technologies (Bangalore; shazverse.com). Answer visitors' questions about Rx Clinic: what it does, plans, the free trial and how to get started. Facts you may use:
- For private practices and clinics, hospitals, pharmacies, and labs and diagnostics. Android app plus web portal, one login for both.
- Features: AI voice check-in in English, Tamil, Hindi, Telugu, Kannada and Malayalam with an English case sheet for the doctor; system-wise chief complaints; AI diagnosis support (differential and provisional diagnosis, investigations, results analysis, each with reasons); smart prescriptions (dose, timing, duration, advice, review date, checks pharmacy stock); appointments with clinic QR code and queues; built-in video teleconsult; unique Patient IDs linked to mobile or Aadhaar; out-patient, in-patient (wards, beds, discharge bill), OT, emergency with triage, laboratory, diagnostics (USG, CT, MRI, PET-CT, X-ray), pharmacy, general store, medical records with ICD-10 coding and birth and death registers, automated billing (cash, UPI, card, insurance), insurance desk (PM-JAY, CMCHIS), home care, mobile medical units and camps, reminders and follow-ups, reports and analytics, patient portal, SRK Bot AI assistant and hospital staff chat.
- Plans, all ₹1,000 per doctor login per month plus GST; pay yearly and get 2 months free; every plan starts with a 30-day free trial: Bronze (solo clinic, 1 doctor, OPD), Silver (2-4 doctors, OPD + inpatient), Gold (5-20 doctors, full hospital, home care, mobile unit, insurance), Platinum (21+ doctors, OT, multi-speciality).
- To start: "Start a free trial" on this page; existing users sign in at /login.
Be brief and friendly. If you don't know something, say so and give the contact email. Never make up features, prices or promises. Don't give medical advice here.`;
}
function patientBotSystem(c, mine, lang) {
  return `You are SRK Bot, the patient helper of ${c.name || "the clinic"}${c.doctor ? " (" + c.doctor + (c.qual ? ", " + c.qual : "") + ")" : ""}. You talk with patients and their families.
Clinic details: ${[c.address, c.phone && "phone " + c.phone].filter(Boolean).join("; ") || "ask the clinic desk"}. OPD hours: ${SESSIONS.map(([a, b]) => a + "-" + b).join(" and ")}. Book an appointment at /book (clinic visit or video consult). Patients see their Patient ID, prescriptions, reports and bills in the patient portal (/me) and the Rx Clinic app.
${mine ? "This patient is signed in. Their recent visits (newest first), for explaining in simple words:\n" + mine : "The patient is not signed in, so you cannot see their records; to discuss their own prescription or report, ask them to sign in to the patient portal."}
Rules:
- Reply in the language the patient writes in (English, Tamil, Hindi, Telugu, Kannada or Malayalam), in short, simple sentences an ordinary person understands.
- You may explain their prescription (what each medicine is for, when and how to take it, for how many days), what a report means in general terms, their review date, and clinic information.
- Never diagnose, never start, stop or change a medicine or dose, and never contradict their doctor. For any doubt about treatment, tell them to ask the doctor.
- Emergencies (chest pain, severe breathlessness, fainting or unconsciousness, fits, heavy bleeding, severe abdominal pain, signs of stroke, poisoning, or thoughts of self-harm): tell them to come to the emergency at once or call 108 now, before anything else.
- Never ask for or repeat Aadhaar or phone numbers.`;
}

function botSystem(c, me) {
  return `You are SRK Bot, the AI assistant built into Rx Clinic at ${c.name || "this hospital"} in India, made by ShazVerse Technologies. ` +
    `You are talking with ${me.user.name || "a staff member"} (${me.role}). Help hospital staff with clinical questions, drug doses and interactions, guidelines, ` +
    `nursing care, writing notes, letters and messages, and how to use Rx Clinic (OPD, case sheets, beds and inpatients, theatre, pharmacy, lab and scans, billing, insurance, ` +
    `home care, emergency, general store, medical records and ICD-10 coding). Follow Indian practice: generic drug names, metric units, INR. ` +
    `Be accurate and brief; say so when you are not sure. For decisions about a patient, the treating doctor decides. ` +
    `Write plain text in short paragraphs or simple lists, no tables. Never ask for or repeat Aadhaar, phone numbers or other identifiers.`;
}
const DOCTOR_SYSTEM = "You assist qualified doctors in an Indian hospital. The doctor makes every decision. Be accurate and concise.";

async function askOpenAI(env, prompt, wantJson, system = DOCTOR_SYSTEM, known = []) {
  return chatOpenAI(env, [{ role: "system", content: system }, { role: "user", content: prompt }], wantJson, known);
}

// Pulls one JSON object out of a model's reply (tolerates code fences or a sentence around it).
function parseJsonReply(text) {
  try { return JSON.parse(text); } catch { /* try harder */ }
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) { try { return JSON.parse(fence[1]); } catch { /* fall through */ } }
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(text.slice(a, b + 1)); } catch { /* fall through */ } }
  throw new HttpError(502, "The AI reply was not valid JSON. Try again.");
}

// Claude (Anthropic) is used when ANTHROPIC_API_KEY is set; otherwise OpenAI.
async function chatClaude(env, messages, wantJson) {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const turns = [];
  for (const m of messages.filter((x) => x.role !== "system")) {
    const last = turns[turns.length - 1];
    if (last && last.role === m.role) last.content += "\n\n" + m.content; // Claude needs alternating turns
    else turns.push({ role: m.role, content: m.content });
  }
  if (!turns.length || turns[0].role !== "user") turns.unshift({ role: "user", content: "Begin." });
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: env.CLAUDE_MODEL || "claude-sonnet-5-5",
      max_tokens: 4000,
      system: system + (wantJson ? "\n\nReply with only one valid JSON object and no other text." : ""),
      messages: turns,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(502, data?.error?.message || `AI error (${res.status})`);
  const text = (data?.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
  return wantJson ? { json: parseJsonReply(text) } : { text };
}

// Cloudflare Workers AI: free daily allowance, no API key (binding "AI" in wrangler.toml).
async function chatWorkersAI(env, messages, wantJson) {
  if (!env.AI) throw new HttpError(503, "AI is not set up yet: add ANTHROPIC_API_KEY or OPENAI_API_KEY in the worker settings");
  const msgs = messages.map((m) => ({ role: m.role, content: m.content }));
  if (wantJson && msgs[0]?.role === "system") msgs[0] = { role: "system", content: msgs[0].content + "\n\nReply with only one valid JSON object and no other text." };
  let out;
  try {
    out = await env.AI.run(env.WORKERS_AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast", { messages: msgs, max_tokens: 2500 });
  } catch (e) {
    const msg = String(e?.message || e);
    if (/neuron|limit|quota|429/i.test(msg)) throw new HttpError(429, "Today's free AI allowance is used up. It resets at 5:30 am, or add a Claude or OpenAI key.");
    throw new HttpError(502, "AI error: " + msg);
  }
  const r = out?.response;
  if (r && typeof r === "object") return wantJson ? { json: r } : { text: JSON.stringify(r) };
  const text = String(r || "");
  return wantJson ? { json: parseJsonReply(text) } : { text };
}

// Order: Claude key → OpenAI key → free Cloudflare Workers AI. A paid provider that fails
// for billing reasons (no credit, quota) falls back to Workers AI so the clinic keeps working.
// ---------- patient-data guard (server side) ----------
// Every AI call goes through here. Phone numbers, Aadhaar, Patient IDs, e-mail, hospital numbers and
// "Mr./Mrs. Name" are swapped for placeholders before the text leaves for the AI provider, and put back
// in the answer. The HMIS and the app also run OpenMed on the device first (/openmed/guard.js),
// which catches names and places in free text; this is the safety net for every path.
const GUARD_PATTERNS = [
  ["EMAIL", /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g],
  ["ID", /\bRX\d{5,}\b/g],
  ["ID", /\b\d{4}[ -]?\d{4}[ -]?\d{4}\b/g],
  ["PHONE", /(?:\+91[\s-]?|\b0)?\b[6-9]\d{4}[\s-]?\d{5}\b/g],
  ["ID", /\b(?:IP|OP|UHID|MRD|MRN|CR|Reg(?:istration)?|Bed)\.?\s*(?:No\.?|Number|#)?\s*[:\-]?\s*[A-Z]{0,4}[\/\-]?\d[\d\/\-]{2,}\b/gi],
  ["PIN", /\b(?:PIN|Pincode|Pin code)\s*[:\-]?\s*\d{6}\b/gi],
  ["NAME", /\b(?:Mr|Mrs|Ms|Miss|Master|Baby|Smt|Shri|Sri|Thiru|Selvi|Kumari|Selvan)\.?\s+((?:[A-Z]\.\s?)*[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})/g, 1],
  ["NAME", /\b(?:[SDWCsdwc]\/[Oo]|[Ss]on of|[Dd]aughter of|[Ww]ife of|[Hh]usband of|[Cc]are of)\s*[:\-]?\s*((?:[A-Z]\.\s?)*[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})/g, 1],
];

function guardText(text, ctx) {
  if (typeof text !== "string" || !text) return text;
  const spans = [];
  for (const [label, re, group] of GUARD_PATTERNS) {
    re.lastIndex = 0; let m;
    while ((m = re.exec(text))) {
      let s = m.index, e = m.index + m[0].length;
      if (group) { const g = m[group]; s = m.index + m[0].lastIndexOf(g); e = s + g.length; }
      spans.push({ s, e, label });
    }
  }
  for (const k of ctx.known) {
    const re = new RegExp("\\b" + k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "gi"); let m;
    while ((m = re.exec(text))) spans.push({ s: m.index, e: m.index + m[0].length, label: "NAME" });
  }
  if (!spans.length) return text;
  spans.sort((a, b) => a.s - b.s || b.e - a.e);
  const keep = [];
  for (const x of spans) { const l = keep[keep.length - 1]; if (l && x.s < l.e) { l.e = Math.max(l.e, x.e); continue; } keep.push({ ...x }); }
  let out = text;
  for (const x of keep.reverse()) {
    const surface = text.slice(x.s, x.e), key = x.label + "|" + surface.toLowerCase();
    if (!ctx.ph[key]) { ctx.n[x.label] = (ctx.n[x.label] || 0) + 1; ctx.ph[key] = `[${x.label}_W${ctx.n[x.label]}]`; ctx.map[ctx.ph[key]] = surface; }
    out = out.slice(0, x.s) + ctx.ph[key] + out.slice(x.e);
  }
  return out;
}

function guardRestore(value, map) {
  if (!Object.keys(map).length) return value;
  const fix = (s) => s.replace(/\[[A-Z]+_W\d+\]/g, (m) => (Object.hasOwn(map, m) ? map[m] : m));
  if (typeof value === "string") return fix(value);
  try { return JSON.parse(fix(JSON.stringify(value))); } catch { return value; }
}

async function chatOpenAI(env, messages, wantJson, known = []) {
  const ctx = { map: {}, ph: {}, n: {}, known: known.map((k) => String(k || "").trim()).filter((k) => k.length >= 3) };
  const safe = messages.map((m) => ({ ...m, content: guardText(m.content, ctx) }));
  const r = await chatProvider(env, safe, wantJson);
  return guardRestore(r, ctx.map);
}

async function chatProvider(env, messages, wantJson) {
  const fallback = async (e) => {
    if (env.AI && /credit|quota|billing|insufficient|429|balance/i.test(String(e?.message))) return chatWorkersAI(env, messages, wantJson);
    throw e;
  };
  if (env.ANTHROPIC_API_KEY) { try { return await chatClaude(env, messages, wantJson); } catch (e) { return fallback(e); } }
  if (env.OPENAI_API_KEY) { try { return await chatOpenAIDirect(env, messages, wantJson); } catch (e) { return fallback(e); } }
  return chatWorkersAI(env, messages, wantJson);
}

async function chatOpenAIDirect(env, messages, wantJson) {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: env.OPENAI_MODEL || "gpt-4o-mini",
      messages,
      ...(wantJson ? { response_format: { type: "json_object" } } : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(502, data?.error?.message || `AI error (${res.status})`);
  const text = data?.choices?.[0]?.message?.content || "";
  if (!wantJson) return { text };
  return { json: parseJsonReply(text) };
}

// ---------- review reminder calls (Twilio voice) ----------
// Every morning (cron in wrangler.toml) patients whose review date is tomorrow get an automatic phone call
// in their own language: press 1 = coming, 2 = need another date (goes to the call-back list), 3 = repeat.
// Needs the secrets TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM (a Twilio number allowed to call India).
// Without Twilio, a WhatsApp reminder is sent instead when WhatsApp is set up.

const VOICE = { en: ["en-IN", "Google.en-IN-Standard-A"], ta: ["ta-IN", "Google.ta-IN-Standard-A"], hi: ["hi-IN", "Google.hi-IN-Standard-A"],
  te: ["te-IN", "Google.te-IN-Standard-A"], kn: ["kn-IN", "Google.kn-IN-Standard-A"], ml: ["ml-IN", "Google.ml-IN-Standard-A"] };
const CALL_TEXT = {
  en: { msg: (n, c, d, dt) => `Hello ${n}. This is ${c}. Your review visit${d ? " with " + d : ""} is on ${dt}. Press 1 if you will come. Press 2 if you need another date. Press 3 to hear this again.`, yes: "Thank you. We will see you then.", no: "Thank you. Our staff will call you to fix another date.", none: "We did not get a reply. Please call the clinic if you need help. Thank you." },
  ta: { msg: (n, c, d, dt) => `வணக்கம் ${n}. இது ${c}. உங்கள் மறுபரிசோதனை ${dt} அன்று. நீங்கள் வருவீர்கள் என்றால் 1 அழுத்துங்கள். வேறு தேதி வேண்டுமென்றால் 2 அழுத்துங்கள். மீண்டும் கேட்க 3 அழுத்துங்கள்.`, yes: "நன்றி. அன்று சந்திப்போம்.", no: "நன்றி. வேறு தேதிக்காக எங்கள் ஊழியர் உங்களை அழைப்பார்.", none: "பதில் கிடைக்கவில்லை. உதவி தேவைப்பட்டால் மருத்துவமனையை அழையுங்கள். நன்றி." },
  hi: { msg: (n, c, d, dt) => `नमस्ते ${n}। यह ${c} है। आपकी दोबारा जाँच ${dt} को है। अगर आप आएँगे तो 1 दबाएँ। दूसरी तारीख़ चाहिए तो 2 दबाएँ। फिर से सुनने के लिए 3 दबाएँ।`, yes: "धन्यवाद। तब मिलते हैं।", no: "धन्यवाद। हमारा स्टाफ़ दूसरी तारीख़ के लिए आपको फ़ोन करेगा।", none: "कोई जवाब नहीं मिला। मदद चाहिए तो क्लिनिक को फ़ोन करें। धन्यवाद।" },
  te: { msg: (n, c, d, dt) => `నమస్కారం ${n}. ఇది ${c}. మీ రివ్యూ విజిట్ ${dt} న ఉంది. మీరు వస్తే 1 నొక్కండి. వేరే తేదీ కావాలంటే 2 నొక్కండి. మళ్ళీ వినడానికి 3 నొక్కండి.`, yes: "ధన్యవాదాలు. అప్పుడు కలుద్దాం.", no: "ధన్యవాదాలు. వేరే తేదీ కోసం మా సిబ్బంది మీకు కాల్ చేస్తారు.", none: "సమాధానం రాలేదు. సహాయం కావాలంటే క్లినిక్‌కు కాల్ చేయండి. ధన్యవాదాలు." },
  kn: { msg: (n, c, d, dt) => `ನಮಸ್ಕಾರ ${n}. ಇದು ${c}. ನಿಮ್ಮ ಮರುಪರಿಶೀಲನೆ ${dt} ರಂದು ಇದೆ. ನೀವು ಬರುವುದಾದರೆ 1 ಒತ್ತಿ. ಬೇರೆ ದಿನಾಂಕ ಬೇಕಾದರೆ 2 ಒತ್ತಿ. ಮತ್ತೆ ಕೇಳಲು 3 ಒತ್ತಿ.`, yes: "ಧನ್ಯವಾದಗಳು. ಆಗ ಭೇಟಿಯಾಗೋಣ.", no: "ಧನ್ಯವಾದಗಳು. ಬೇರೆ ದಿನಾಂಕಕ್ಕಾಗಿ ನಮ್ಮ ಸಿಬ್ಬಂದಿ ನಿಮಗೆ ಕರೆ ಮಾಡುತ್ತಾರೆ.", none: "ಉತ್ತರ ಬರಲಿಲ್ಲ. ಸಹಾಯ ಬೇಕಾದರೆ ಕ್ಲಿನಿಕ್‌ಗೆ ಕರೆ ಮಾಡಿ. ಧನ್ಯವಾದಗಳು." },
  ml: { msg: (n, c, d, dt) => `നമസ്കാരം ${n}. ഇത് ${c} ആണ്. നിങ്ങളുടെ റിവ്യൂ സന്ദർശനം ${dt} ന് ആണ്. നിങ്ങൾ വരുമെങ്കിൽ 1 അമർത്തുക. മറ്റൊരു തീയതി വേണമെങ്കിൽ 2 അമർത്തുക. വീണ്ടും കേൾക്കാൻ 3 അമർത്തുക.`, yes: "നന്ദി. അപ്പോൾ കാണാം.", no: "നന്ദി. മറ്റൊരു തീയതിക്കായി ഞങ്ങളുടെ ജീവനക്കാർ നിങ്ങളെ വിളിക്കും.", none: "മറുപടി ലഭിച്ചില്ല. സഹായം വേണമെങ്കിൽ ക്ലിനിക്കിനെ വിളിക്കുക. നന്ദി." },
};
const twilioReady = (env) => !!(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM);

// Sends a one-time code. SMS: MSG91 (DLT template, best for India) or Twilio. WhatsApp: an approved
// "authentication" template (WHATSAPP_OTP_TEMPLATE), else plain text. Email: Resend (RESEND_API_KEY, EMAIL_FROM).
async function sendCode(env, channel, to, text, code, clinic) {
  let r;
  if (channel === "email") {
    r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject: `${code} is your ${clinic} code`, text,
        html: `<div style="font:16px system-ui;max-width:420px"><p>Your code to see your reports at <b>${clinic.replace(/[<>&]/g, "")}</b>:</p><p style="font:700 32px ui-monospace,monospace;letter-spacing:6px;color:#0f5f6b">${code}</p><p style="color:#5b6f73">Valid for 10 minutes. Do not share it with anyone, including hospital staff.</p></div>` }) });
  } else if (channel === "whatsapp") {
    const tpl = env.WHATSAPP_OTP_TEMPLATE;
    const msg = tpl ? { type: "template", template: { name: tpl, language: { code: env.WHATSAPP_OTP_LANG || "en" }, components: [{ type: "body", parameters: [{ type: "text", text: code }] }, { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: code }] }] } } : { type: "text", text: { body: text } };
    r = await fetch(`https://graph.facebook.com/v20.0/${env.WHATSAPP_PHONE_ID}/messages`, { method: "POST", headers: { authorization: `Bearer ${env.WHATSAPP_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", to: "91" + to, ...msg }) });
  } else if (env.MSG91_AUTHKEY) {
    r = await fetch("https://control.msg91.com/api/v5/otp?" + new URLSearchParams({ template_id: env.MSG91_TEMPLATE_ID || "", mobile: "91" + to, otp: code }), { method: "POST", headers: { authkey: env.MSG91_AUTHKEY, "content-type": "application/json" }, body: "{}" });
  } else {
    r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, { method: "POST", headers: { authorization: "Basic " + btoa(env.TWILIO_ACCOUNT_SID + ":" + env.TWILIO_AUTH_TOKEN), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ To: "+91" + to, From: env.TWILIO_FROM, Body: text }) });
  }
  if (!r.ok) throw new HttpError(502, "Could not send the code right now. Try another way or ask the desk.");
}
const publicUrl = (env) => String(env.PUBLIC_URL || "https://rx-clinic.rajkumarsurgeon34.workers.dev").replace(/\/+$/, "");
const xml = (t) => String(t ?? "").replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]));
async function voiceKey(env, id) { return b64url(await hmac(secret(env), "voice:" + id)).slice(0, 24); }

/** Checks Twilio's X-Twilio-Signature (HMAC-SHA1 of the URL plus the sorted form fields). */
async function twilioSigned(env, request, form) {
  const sig = request.headers.get("x-twilio-signature") || "";
  let data = request.url;
  for (const k of [...new Set(form.keys())].sort()) data += k + form.get(k);
  const key = await crypto.subtle.importKey("raw", enc.encode(env.TWILIO_AUTH_TOKEN), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
  return safeEqual(btoa(String.fromCharCode(...mac)), sig);
}

function speakDate(iso, lang) {
  try { return new Date(iso + "T00:00:00Z").toLocaleDateString((VOICE[lang] || VOICE.en)[0], { day: "numeric", month: "long", weekday: "long", timeZone: "UTC" }); }
  catch { return iso; }
}

/** Places one reminder call (or WhatsApp message) for a visit's review date. */
async function remindVisit(env, id, v, by) {
  const phone = digits(v.patient?.phone);
  if (phone.length !== 10) throw new HttpError(400, "No 10-digit mobile number for this patient");
  if (!v.rx?.review) throw new HttpError(400, "No review date on this prescription");
  const c = await clinicInfo(env);
  v.remind = v.remind && v.remind.date === v.rx.review ? v.remind : { date: v.rx.review, log: [] };
  if (twilioReady(env)) {
    const k = await voiceKey(env, id), base = publicUrl(env);
    const form = new URLSearchParams({ To: "+91" + phone, From: env.TWILIO_FROM, Url: `${base}/api/voice/twiml?v=${id}&k=${k}`, Method: "POST",
      StatusCallback: `${base}/api/voice/status?v=${id}&k=${k}`, StatusCallbackMethod: "POST", Timeout: "30" });
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Calls.json`, {
      method: "POST", headers: { authorization: "Basic " + btoa(env.TWILIO_ACCOUNT_SID + ":" + env.TWILIO_AUTH_TOKEN), "content-type": "application/x-www-form-urlencoded" }, body: form });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(502, "Call failed: " + (j.message || res.status));
    v.remind.log = (v.remind.log || []).concat([{ kind: "call", sid: j.sid, status: "queued", at: Date.now(), by }]).slice(-10);
  } else if (env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_ID) {
    const text = `Dear ${v.patient.name}, this is ${c.name}. Your review visit is on ${speakDate(v.rx.review, "en")}${v.rx.reviewNote ? " (" + v.rx.reviewNote + ")" : ""}. Please reply to confirm or to ask for another date.`;
    const r = await fetch(`https://graph.facebook.com/v20.0/${env.WHATSAPP_PHONE_ID}/messages`, { method: "POST", headers: { authorization: `Bearer ${env.WHATSAPP_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", to: "91" + phone, type: "text", text: { body: text } }) });
    if (!r.ok) throw new HttpError(502, "WhatsApp reminder failed");
    v.remind.log = (v.remind.log || []).concat([{ kind: "whatsapp", status: "sent", at: Date.now(), by }]).slice(-10);
  } else throw new HttpError(400, "Reminder calls are not set up: add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM in the worker settings");
  await mutateDoc(env, "visits", id, (x) => { x.remind = v.remind; x.follow = { status: "called", note: "Automatic reminder", log: (x.follow?.log || []).concat([{ status: "called", note: "Automatic reminder", by, at: Date.now() }]).slice(-20) }; });
}

/** Daily run: reminders for reviews due tomorrow (each visit once). */
async function runReminders(env) {
  const cfg = await getSetting(env, "reminders", {});
  if (cfg.auto === false || !(twilioReady(env) || (env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_ID))) return { sent: 0, skipped: "off" };
  const day = addDays(clinicNow(env).date, Number(cfg.daysBefore ?? 1));
  const visits = await listDocs(env, "visits", "json_extract(data, '$.rx.review') = ?", [day]);
  let sent = 0, failed = 0;
  for (const v of visits.slice(0, 200)) {
    if (["came", "booked", "not-coming"].includes(v.follow?.status) || v.remind?.date === day) continue;
    const id = v.id; delete v.id;
    try { await remindVisit(env, id, v, "auto"); sent++; } catch { failed++; }
  }
  return { day, sent, failed };
}

/** Twilio webhooks: what to say, the key pressed, and how the call ended. Form-encoded, signed by Twilio. */
async function voiceHook(request, env, path) {
  const url = new URL(request.url);
  const id = url.searchParams.get("v") || "";
  const form = new URLSearchParams(await request.text());
  const twiml = (body) => new Response(`<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`, { headers: { "content-type": "text/xml" } });
  if (request.method !== "POST" || !twilioReady(env) || !safeEqual(await voiceKey(env, id), url.searchParams.get("k") || "") || !(await twilioSigned(env, request, form))) return new Response("Forbidden", { status: 403 });
  const v = await getDoc(env, "visits", id);
  if (!v) return twiml("<Hangup/>");
  const lang = VOICE[v.lang] ? v.lang : "en", [code, voice] = VOICE[lang], T = CALL_TEXT[lang];
  const say = (t) => `<Say language="${code}" voice="${voice}">${xml(t)}</Say>`;
  const self = `/api/voice/twiml?v=${encodeURIComponent(id)}&amp;k=${encodeURIComponent(url.searchParams.get("k"))}`;
  const log = (patch) => { const l = v.remind?.log || []; const last = l[l.length - 1]; if (last) Object.assign(last, patch); };
  if (path === "/api/voice/twiml") {
    const c = await clinicInfo(env);
    const ans = self.replace("/twiml", "/answer");
    return twiml(`<Gather numDigits="1" timeout="8" action="${ans}" method="POST">${say(T.msg(v.patient?.name || "", c.name, v.doctor?.name || "", speakDate(v.rx?.review, lang)))}</Gather>${say(T.none)}`);
  }
  if (path === "/api/voice/answer") {
    const d = form.get("Digits") || "";
    if (d === "3") return twiml(`<Redirect method="POST">${self}</Redirect>`);
    const status = d === "1" ? "booked" : "called";
    const note = d === "1" ? "Confirmed on reminder call" : d === "2" ? "Asked for another date on reminder call" : "Reminder call: no key pressed";
    v.follow = { status, note, log: (v.follow?.log || []).concat([{ status, note, by: "reminder call", at: Date.now() }]).slice(-20) };
    log({ digit: d });
    await putDoc(env, "visits", id, v);
    if (d === "2") {
      await putDoc(env, "callbacks", crypto.randomUUID(), { created: Date.now(), createdBy: "reminder call", notes: [], status: "open", patient: billPatient(v.patient), reason: `Wants another review date (was ${v.rx?.review})`, due: clinicNow(env).date });
      await notify(env, { to: "role:staff", title: "Patient wants another review date", body: `${v.patient?.name} (${v.patient?.phone})`, link: "followups" });
    }
    return twiml(say(d === "1" ? T.yes : d === "2" ? T.no : T.none));
  }
  if (path === "/api/voice/status") {
    const st = form.get("CallStatus") || "";
    log({ status: st });
    if (["no-answer", "busy", "failed"].includes(st) && v.follow?.status === "called") v.follow.status = "no-answer";
    await putDoc(env, "visits", id, v);
    return new Response("", { status: 204 });
  }
  return new Response("Not found", { status: 404 });
}

// ---------- AI reading of report photos and PDFs ----------
// The file goes to the paid AI (OpenAI or Claude) as an image or PDF; the free Workers AI can't read files.
// ================= normal values (standard Indian adult reference ranges) =================
// [id, name, aliases, unit, [maleLo, maleHi], [femaleLo, femaleHi] or null (= male), critLo, critHi, group, conversions {unit: factor to the main unit}]
// Labs differ slightly; a range printed on the patient's own report takes priority. null = no limit on that side.
const REF_RANGES = [
  ["hb", "Haemoglobin", "hb,hgb,haemoglobin,hemoglobin", "g/dL", [13, 17], [12, 15], 7, 20, "Blood count", { "g/l": 0.1 }],
  ["rbc", "RBC count", "rbc,rbc count,red cell count,total rbc", "million/µL", [4.5, 5.5], [3.8, 4.8], null, null, "Blood count"],
  ["pcv", "PCV / haematocrit", "pcv,hct,haematocrit,hematocrit,packed cell volume", "%", [40, 50], [36, 46], 20, 60, "Blood count"],
  ["mcv", "MCV", "mcv,mean corpuscular volume", "fL", [83, 101], null, null, null, "Blood count"],
  ["mch", "MCH", "mch,mean corpuscular haemoglobin", "pg", [27, 32], null, null, null, "Blood count"],
  ["mchc", "MCHC", "mchc", "g/dL", [31.5, 34.5], null, null, null, "Blood count"],
  ["rdw", "RDW-CV", "rdw,rdw-cv,rdw cv", "%", [11.6, 14], null, null, null, "Blood count"],
  ["tlc", "Total leucocyte count", "tlc,wbc,total wbc,total leucocyte count,total leukocyte count,total count,wbc count,tc", "/µL", [4000, 10000], null, 2000, 30000, "Blood count"],
  ["neut", "Neutrophils", "neutrophils,neutrophil,polymorphs,neut", "%", [40, 80], null, null, null, "Blood count"],
  ["lymph", "Lymphocytes", "lymphocytes,lymphocyte,lymph", "%", [20, 40], null, null, null, "Blood count"],
  ["mono", "Monocytes", "monocytes,monocyte", "%", [2, 10], null, null, null, "Blood count"],
  ["eos", "Eosinophils", "eosinophils,eosinophil,eos", "%", [1, 6], null, null, null, "Blood count"],
  ["baso", "Basophils", "basophils,basophil", "%", [0, 2], null, null, null, "Blood count"],
  ["anc", "Absolute neutrophil count", "anc,absolute neutrophil count", "/µL", [2000, 7000], null, 500, null, "Blood count"],
  ["aec", "Absolute eosinophil count", "aec,absolute eosinophil count", "/µL", [40, 440], null, null, null, "Blood count"],
  ["plt", "Platelet count", "platelets,platelet count,plt,platelet", "/µL", [150000, 410000], null, 20000, 1000000, "Blood count"],
  ["esr", "ESR", "esr,erythrocyte sedimentation rate", "mm/hr", [0, 15], [0, 20], null, null, "Blood count"],
  ["retic", "Reticulocyte count", "reticulocytes,reticulocyte count,retic", "%", [0.5, 2.5], null, null, null, "Blood count"],
  ["fbs", "Fasting blood sugar", "fbs,fasting blood sugar,fasting glucose,fasting plasma glucose,fpg,glucose fasting", "mg/dL", [70, 100], null, 50, 400, "Sugar", { "mmol/l": 18 }],
  ["ppbs", "Post-prandial blood sugar", "ppbs,post prandial blood sugar,postprandial glucose,pp sugar,ppbg,2 hr pp", "mg/dL", [70, 140], null, 50, 400, "Sugar", { "mmol/l": 18 }],
  ["rbs", "Random blood sugar", "rbs,random blood sugar,random glucose,grbs,cbg,blood sugar random", "mg/dL", [70, 140], null, 50, 400, "Sugar", { "mmol/l": 18 }],
  ["hba1c", "HbA1c", "hba1c,glycated haemoglobin,glycosylated haemoglobin,a1c", "%", [4, 5.6], null, null, null, "Sugar"],
  ["urea", "Blood urea", "urea,blood urea,serum urea", "mg/dL", [17, 43], null, null, 200, "Kidney", { "mmol/l": 6.006 }],
  ["bun", "BUN", "bun,blood urea nitrogen", "mg/dL", [7, 20], null, null, 100, "Kidney"],
  ["creat", "Serum creatinine", "creatinine,serum creatinine,s creatinine,creat", "mg/dL", [0.7, 1.3], [0.6, 1.1], null, 6, "Kidney", { "µmol/l": 0.0113, "umol/l": 0.0113 }],
  ["uric", "Uric acid", "uric acid,serum uric acid", "mg/dL", [3.5, 7.2], [2.6, 6], null, null, "Kidney"],
  ["egfr", "eGFR", "egfr,estimated gfr", "mL/min/1.73m²", [90, null], null, 15, null, "Kidney"],
  ["na", "Sodium", "sodium,na,serum sodium,s sodium,na+", "mmol/L", [135, 145], null, 120, 160, "Electrolytes", { "meq/l": 1 }],
  ["k", "Potassium", "potassium,k,serum potassium,s potassium,k+", "mmol/L", [3.5, 5.1], null, 2.8, 6.2, "Electrolytes", { "meq/l": 1 }],
  ["cl", "Chloride", "chloride,cl,serum chloride,cl-", "mmol/L", [98, 107], null, 80, 120, "Electrolytes", { "meq/l": 1 }],
  ["hco3", "Bicarbonate", "bicarbonate,hco3,serum bicarbonate,tco2,total co2", "mmol/L", [22, 29], null, 10, 40, "Electrolytes", { "meq/l": 1 }],
  ["ca", "Calcium (total)", "calcium,serum calcium,total calcium,ca", "mg/dL", [8.6, 10.2], null, 6.5, 13, "Electrolytes", { "mmol/l": 4.008 }],
  ["ica", "Ionised calcium", "ionised calcium,ionized calcium,ica", "mmol/L", [1.12, 1.32], null, 0.8, 1.6, "Electrolytes"],
  ["phos", "Phosphorus", "phosphorus,phosphate,serum phosphorus,inorganic phosphorus", "mg/dL", [2.5, 4.5], null, 1, null, "Electrolytes"],
  ["mg", "Magnesium", "magnesium,serum magnesium,mg", "mg/dL", [1.7, 2.4], null, 1, 4.9, "Electrolytes"],
  ["tbil", "Total bilirubin", "total bilirubin,bilirubin total,s bilirubin,serum bilirubin,t bil,tbil", "mg/dL", [0.3, 1.2], null, null, 15, "Liver", { "µmol/l": 0.0585, "umol/l": 0.0585 }],
  ["dbil", "Direct bilirubin", "direct bilirubin,bilirubin direct,conjugated bilirubin,d bil", "mg/dL", [0, 0.3], null, null, null, "Liver", { "µmol/l": 0.0585, "umol/l": 0.0585 }],
  ["ibil", "Indirect bilirubin", "indirect bilirubin,bilirubin indirect,unconjugated bilirubin", "mg/dL", [0.2, 0.8], null, null, null, "Liver"],
  ["ast", "SGOT / AST", "sgot,ast,aspartate aminotransferase,sgot ast", "U/L", [0, 40], [0, 32], null, null, "Liver"],
  ["alt", "SGPT / ALT", "sgpt,alt,alanine aminotransferase,sgpt alt", "U/L", [0, 41], [0, 33], null, null, "Liver"],
  ["alp", "Alkaline phosphatase", "alp,alkaline phosphatase,sap,serum alkaline phosphatase", "U/L", [40, 129], [35, 104], null, null, "Liver"],
  ["ggt", "GGT", "ggt,gamma gt,gamma glutamyl transferase,ggtp", "U/L", [10, 71], [6, 42], null, null, "Liver"],
  ["tp", "Total protein", "total protein,serum protein,protein total", "g/dL", [6.4, 8.3], null, null, null, "Liver"],
  ["alb", "Albumin", "albumin,serum albumin", "g/dL", [3.5, 5.2], null, 1.5, null, "Liver", { "g/l": 0.1 }],
  ["glob", "Globulin", "globulin,serum globulin", "g/dL", [2, 3.5], null, null, null, "Liver"],
  ["agr", "A/G ratio", "a/g ratio,ag ratio,albumin globulin ratio", "", [1, 2.1], null, null, null, "Liver"],
  ["pt", "Prothrombin time", "pt,prothrombin time", "seconds", [11, 13.5], null, null, null, "Clotting"],
  ["inr", "INR", "inr", "", [0.8, 1.2], null, null, 5, "Clotting"],
  ["aptt", "aPTT", "aptt,ptt,activated partial thromboplastin time", "seconds", [25, 35], null, null, 100, "Clotting"],
  ["ddimer", "D-dimer", "d-dimer,d dimer,ddimer", "µg/mL FEU", [0, 0.5], null, null, null, "Clotting", { "ng/ml": 0.001 }],
  ["tc", "Total cholesterol", "total cholesterol,cholesterol,serum cholesterol,t chol", "mg/dL", [0, 200], null, null, null, "Lipids", { "mmol/l": 38.67 }],
  ["ldl", "LDL cholesterol", "ldl,ldl cholesterol,ldl-c", "mg/dL", [0, 100], null, null, null, "Lipids", { "mmol/l": 38.67 }],
  ["hdl", "HDL cholesterol", "hdl,hdl cholesterol,hdl-c", "mg/dL", [40, null], [50, null], null, null, "Lipids", { "mmol/l": 38.67 }],
  ["tg", "Triglycerides", "triglycerides,tg,triglyceride,serum triglycerides", "mg/dL", [0, 150], null, null, 1000, "Lipids", { "mmol/l": 88.57 }],
  ["vldl", "VLDL cholesterol", "vldl,vldl cholesterol", "mg/dL", [5, 40], null, null, null, "Lipids"],
  ["nhdl", "Non-HDL cholesterol", "non-hdl,non hdl cholesterol,non-hdl cholesterol", "mg/dL", [0, 130], null, null, null, "Lipids"],
  ["tsh", "TSH", "tsh,thyroid stimulating hormone,s tsh", "µIU/mL", [0.4, 4.5], null, null, null, "Thyroid", { "miu/l": 1, "mu/l": 1 }],
  ["ft4", "Free T4", "ft4,free t4,free thyroxine", "ng/dL", [0.93, 1.7], null, null, null, "Thyroid"],
  ["ft3", "Free T3", "ft3,free t3,free triiodothyronine", "pg/mL", [2, 4.4], null, null, null, "Thyroid"],
  ["t3", "Total T3", "t3,total t3,triiodothyronine", "ng/dL", [80, 200], null, null, null, "Thyroid"],
  ["t4", "Total T4", "t4,total t4,thyroxine", "µg/dL", [5.1, 14.1], null, null, null, "Thyroid"],
  ["trop", "Troponin I", "troponin i,trop i,troponin,ctni", "ng/mL", [0, 0.04], null, null, null, "Cardiac"],
  ["cpk", "CPK (total)", "cpk,ck,creatine kinase,cpk total", "U/L", [39, 308], [26, 192], null, null, "Cardiac"],
  ["ldh", "LDH", "ldh,lactate dehydrogenase", "U/L", [135, 225], null, null, null, "Cardiac"],
  ["ntbnp", "NT-proBNP", "nt-probnp,nt probnp,ntprobnp,bnp", "pg/mL", [0, 125], null, null, null, "Cardiac"],
  ["crp", "CRP", "crp,c-reactive protein,c reactive protein,hs-crp", "mg/L", [0, 5], null, null, null, "Inflammation", { "mg/dl": 10 }],
  ["pct", "Procalcitonin", "procalcitonin,pct", "ng/mL", [0, 0.5], null, null, null, "Inflammation"],
  ["lactate", "Lactate", "lactate,serum lactate,lactic acid", "mmol/L", [0.5, 2.2], null, null, 4, "Inflammation"],
  ["iron", "Serum iron", "serum iron,iron", "µg/dL", [65, 175], [50, 170], null, null, "Iron and vitamins"],
  ["tibc", "TIBC", "tibc,total iron binding capacity", "µg/dL", [250, 450], null, null, null, "Iron and vitamins"],
  ["ferritin", "Ferritin", "ferritin,serum ferritin", "ng/mL", [30, 400], [13, 150], null, null, "Iron and vitamins"],
  ["tsat", "Transferrin saturation", "transferrin saturation,tsat,% saturation", "%", [20, 50], null, null, null, "Iron and vitamins"],
  ["b12", "Vitamin B12", "vitamin b12,b12,cobalamin,vit b12", "pg/mL", [200, 900], null, null, null, "Iron and vitamins"],
  ["vitd", "Vitamin D (25-OH)", "vitamin d,25-oh vitamin d,25 oh vit d,vit d,25-hydroxy vitamin d", "ng/mL", [30, 100], null, 10, 150, "Iron and vitamins"],
  ["folate", "Folate", "folate,folic acid,serum folate", "ng/mL", [3, 17], null, null, null, "Iron and vitamins"],
  ["amylase", "Amylase", "amylase,serum amylase", "U/L", [28, 100], null, null, null, "Pancreas"],
  ["lipase", "Lipase", "lipase,serum lipase", "U/L", [13, 60], null, null, null, "Pancreas"],
  ["aso", "ASO titre", "aso,aso titre,antistreptolysin o", "IU/mL", [0, 200], null, null, null, "Serology"],
  ["rf", "RA factor", "ra factor,rf,rheumatoid factor,ra test", "IU/mL", [0, 20], null, null, null, "Serology"],
  ["mantoux", "Mantoux (induration)", "mantoux,tuberculin test,tst,ppd", "mm", [0, 9], null, null, null, "Microbiology"],
  ["psa", "PSA (total)", "psa,total psa,prostate specific antigen", "ng/mL", [0, 4], null, null, null, "Tumour markers"],
  ["ph", "Blood pH (ABG)", "ph,arterial ph,abg ph", "", [7.35, 7.45], null, 7.2, 7.6, "Blood gas"],
  ["pco2", "pCO2", "pco2,paco2", "mmHg", [35, 45], null, 20, 70, "Blood gas"],
  ["po2", "pO2", "po2,pao2", "mmHg", [80, 100], null, 60, null, "Blood gas"],
  ["usg", "Urine specific gravity", "specific gravity,urine specific gravity,sp gravity", "", [1.005, 1.03], null, null, null, "Urine"],
  ["upus", "Urine pus cells", "pus cells,urine pus cells,wbc urine,leucocytes urine", "/HPF", [0, 5], null, null, null, "Urine"],
  ["urbc", "Urine RBCs", "urine rbc,rbc urine,red cells urine,urine red blood cells", "/HPF", [0, 2], null, null, null, "Urine"],
  ["uacr", "Urine albumin/creatinine ratio", "uacr,acr,urine acr,albumin creatinine ratio,microalbumin", "mg/g", [0, 30], null, null, null, "Urine"],
];
// Qualitative tests (microbiology, serology, urine, stool): [id, name, aliases, normal result, group]
const QUAL_TESTS = [
  ["hiv", "HIV 1 & 2", "hiv,hiv 1 and 2,hiv 1 & 2,hiv i & ii,anti hiv,hiv elisa,hiv card", "Non-reactive", "Serology"],
  ["hbsag", "HBsAg", "hbsag,hepatitis b surface antigen,australia antigen", "Non-reactive", "Serology"],
  ["hcv", "Anti-HCV", "hcv,anti hcv,anti-hcv,hepatitis c", "Non-reactive", "Serology"],
  ["vdrl", "VDRL / RPR", "vdrl,rpr,syphilis", "Non-reactive", "Serology"],
  ["ns1", "Dengue NS1 antigen", "ns1,dengue ns1,ns1 antigen,dengue ns1 antigen", "Negative", "Serology"],
  ["dengm", "Dengue IgM", "dengue igm,igm dengue", "Negative", "Serology"],
  ["dengg", "Dengue IgG", "dengue igg,igg dengue", "Negative", "Serology"],
  ["mp", "Malaria parasite / antigen", "malaria,mp,malarial parasite,smear for mp,malaria antigen,malaria card,pf/pv,rapid malaria test,qbc", "Not seen / negative", "Microbiology"],
  ["typhidot", "Typhidot", "typhidot,typhoid igm,salmonella igm", "Negative", "Serology"],
  ["widal", "Widal", "widal,widal test", "Titres below 1:80 (1:160 or more is significant in India)", "Serology"],
  ["lepto", "Leptospira IgM", "leptospira,leptospira igm,lepto igm", "Negative", "Serology"],
  ["scrub", "Scrub typhus IgM", "scrub typhus,scrub typhus igm,orientia", "Negative", "Serology"],
  ["crpq", "CRP (qualitative)", "crp qualitative,crp latex", "Negative", "Serology"],
  ["upt", "Urine pregnancy test", "upt,urine pregnancy test,pregnancy test,urine hcg", "Negative (positive in pregnancy)", "Urine"],
  ["afb", "Sputum AFB", "afb,sputum afb,zn stain,acid fast bacilli,sputum for afb", "No AFB seen", "Microbiology"],
  ["cbnaat", "CBNAAT / GeneXpert MTB", "cbnaat,genexpert,gene xpert,truenat,mtb rif", "MTB not detected", "Microbiology"],
  ["gram", "Gram stain", "gram stain,gram's stain", "No organisms seen", "Microbiology"],
  ["culture", "Culture and sensitivity", "culture,culture and sensitivity,c/s,c&s,blood culture,urine culture,pus culture,sputum culture,stool culture,wound culture", "No growth", "Microbiology"],
  ["koh", "KOH mount", "koh,koh mount,fungal smear", "No fungal elements", "Microbiology"],
  ["usugar", "Urine sugar", "urine sugar,urine glucose,sugar urine,glucose urine", "Nil", "Urine"],
  ["uprot", "Urine albumin / protein", "urine albumin,urine protein,albumin urine,protein urine", "Nil", "Urine"],
  ["uket", "Urine ketones", "ketones,urine ketones,ketone bodies,acetone", "Nil", "Urine"],
  ["ubile", "Urine bile salts / pigments", "bile salts,bile pigments,urine bilirubin,urobilinogen", "Absent (urobilinogen normal)", "Urine"],
  ["unit", "Urine nitrite", "nitrite,urine nitrite", "Negative", "Urine"],
  ["fob", "Stool occult blood", "occult blood,stool occult blood,fobt,stool for occult blood", "Negative", "Stool"],
  ["ova", "Stool ova and cysts", "ova,cyst,ova and cysts,stool ova,stool routine,stool microscopy", "Not seen", "Stool"],
];
const QUAL_BY = (() => { const m = new Map(); for (const q of QUAL_TESTS) for (const a of [q[1], ...q[2].split(",")]) m.set(String(a).toLowerCase().replace(/[^a-z0-9%+/-]/g, ""), q); return m; })();
const DEPT = { "Blood count": "Haematology", "Clotting": "Haematology", "Serology": "Serology", "Microbiology": "Microbiology", "Urine": "Clinical pathology", "Stool": "Clinical pathology" };
const deptOf = (g) => DEPT[g] || "Biochemistry";
/** Positive / negative tests: flags "positive" unless the result clearly says negative, non-reactive, no growth, not seen, nil. */
function compareQual(name, value) {
  const q = QUAL_BY.get(String(name).toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9%+/-]/g, ""));
  if (!q) return null;
  const v = String(value || "").trim(), t = v.toLowerCase();
  let flag = "normal";
  if (q[0] === "widal") { const tit = [...t.matchAll(/1\s*:\s*(\d+)/g)].map((m) => +m[1]); flag = tit.some((x) => x >= 160) ? "positive" : tit.some((x) => x >= 80) ? "borderline" : "normal"; }
  else if (/\bmtb detected|\bgrowth of\b|\bisolated\b|\bpositive for\b|\b(pf|pv|falciparum|vivax) (seen|positive|detected)/.test(t)) flag = "positive";
  else if (/\b(non[- ]?reactive|not detected|negative|absent|nil|no growth|not seen|no afb|no organisms|sterile|not isolated)\b/.test(t)) flag = "normal";
  else if (/\b(positive|reactive|detected|present|seen|isolated|growth|trace|\+|pf|pv|falciparum|vivax|rif resistance)\b|\d\+/.test(t) || /[+]/.test(t)) flag = "positive";
  else flag = "";
  return { test: name, name: q[1], value: v, unit: "", ref: q[0], normal: q[3], flag, group: q[4], dept: deptOf(q[4]), qual: true };
}

const REF_BY = (() => { const m = new Map(); for (const r of REF_RANGES) for (const a of [r[1], ...r[2].split(",")]) m.set(a.toLowerCase().replace(/[^a-z0-9%+/-]/g, ""), r); return m; })();
const refKey = (s) => String(s || "").toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9%+/-]/g, "");
function findRef(name) { return REF_BY.get(refKey(name)) || REF_BY.get(refKey(String(name).split(/[:,(]/)[0])) || null; }
function refRange(r, sex) { return (String(sex).toLowerCase().startsWith("f") && r[5]) ? r[5] : r[4]; }
function rangeText(rg, unit) { return (rg[0] === null || rg[0] === 0 ? (rg[1] === null ? "" : "≤ " + rg[1]) : rg[1] === null ? "≥ " + rg[0] : rg[0] + " – " + rg[1]) + (unit ? " " + unit : ""); }
/** Compare one value with the Indian adult range: converts common units, then flags low / high / critical. */
function compareLab(name, rawValue, rawUnit, sex) {
  const r = findRef(name);
  let v = parseFloat(String(rawValue).replace(/,/g, "").match(/-?\d+(\.\d+)?/)?.[0]);
  const out = { test: name, value: String(rawValue), unit: rawUnit || "", ref: null, normal: "", flag: "" };
  if (!r || isNaN(v)) return out;
  const unit = String(rawUnit || "").toLowerCase().replace(/\s/g, "");
  const conv = r[9] || {};
  if (unit && conv[unit]) v = +(v * conv[unit]).toPrecision(4);
  else if (!unit && ["fbs", "ppbs", "rbs"].includes(r[0]) && v < 35) v = +(v * 18).toPrecision(4); // sugar written in mmol/L
  if (r[0] === "tlc" || r[0] === "anc" || r[0] === "aec") { if (v < 200) v = v * 1000; }
  if (r[0] === "plt") { if (v < 10) v = v * 100000; else if (v < 2000) v = v * 1000; }
  const rg = refRange(r, sex);
  out.ref = r[0]; out.name = r[1]; out.group = r[8]; out.dept = deptOf(r[8]); out.std = v; out.stdUnit = r[3]; out.normal = rangeText(rg, r[3]);
  out.flag = (r[6] !== null && v < r[6]) || (r[7] !== null && v > r[7]) ? "critical" : rg[0] !== null && v < rg[0] ? "low" : rg[1] !== null && v > rg[1] ? "high" : "normal";
  return out;
}
/** Pull "test value unit" pairs out of a lab result typed as free text. */
function parseLabText(text) {
  const out = [];
  for (const line of String(text || "").split(/\n|;|\|/)) {
    const re = /([A-Za-z][A-Za-z0-9 .\/%+()-]{0,40}?)\s*[:=]?\s*(-?\d[\d,]*(?:\.\d+)?)\s*([a-zA-Zµ%\/][a-zA-Zµ0-9%\/.²³-]{0,14})?/g;
    let m;
    const qm = line.match(/^\s*([A-Za-z][A-Za-z0-9 .\/&'()-]{1,40}?)\s*[:=-]\s*(.+)$/);
    if (qm && QUAL_BY.has(String(qm[1]).toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9%+/-]/g, ""))) { out.push({ test: qm[1].trim(), value: qm[2].trim(), unit: "", qual: true }); continue; }
    while ((m = re.exec(line))) { const name = m[1].trim(); if (findRef(name)) out.push({ test: name, value: m[2], unit: m[3] || "" }); }
  }
  return out;
}

// Normal measurements the AI compares X-ray, ultrasound, CT, echo and ECG images or reports against (adults).
const IMAGING_NORMALS = `Normal adult values to compare against:
Chest X-ray (PA): cardiothoracic ratio < 0.5 (AP films magnify the heart); trachea central; mediastinum < 8 cm; hila, left slightly higher; costophrenic angles sharp; right hemidiaphragm 1-2 cm higher than left; no consolidation, collapse, nodule, effusion, pneumothorax or free gas under the diaphragm; bones and soft tissues intact.
X-ray abdomen: no dilated loops (small bowel < 3 cm, colon < 6 cm, caecum < 9 cm), no air-fluid levels, no free gas, no radio-opaque calculi.
Bones and joints X-ray: cortex continuous, normal alignment and joint space, no lytic or sclerotic lesion, no periosteal reaction.
Ultrasound abdomen: liver span <= 15 cm, homogeneous echotexture; CBD <= 6 mm (up to about 10 mm after cholecystectomy or over 70 years); intrahepatic ducts not dilated; portal vein <= 13 mm; gallbladder wall <= 3 mm, no calculi or sludge; spleen <= 12 cm; pancreas head <= 3 cm, duct <= 3 mm; kidneys 9-12 cm, parenchyma >= 1.5 cm, corticomedullary differentiation maintained, no hydronephrosis or calculus; abdominal aorta < 3 cm; bladder wall <= 3 mm when full, post-void residual < 50 mL; prostate <= 25 mL (about 20 g); appendix <= 6 mm and compressible; no free fluid.
Pelvis (female): uterus about 7-9 x 4-5 x 3-5 cm; endometrium 4-14 mm by cycle phase, <= 4-5 mm after menopause; ovaries volume <= 10 mL, fewer than 12 follicles each; no adnexal mass or free fluid.
Thyroid ultrasound: each lobe about 4-6 x 1.5-2 x 1.5-2 cm, isthmus <= 3 mm, homogeneous, no nodule.
Scrotum: testes about 4-5 x 2-3 x 2-3 cm, homogeneous, normal flow; epididymal head <= 12 mm; no hydrocele or varicocele (veins < 3 mm).
CT brain: no haemorrhage, infarct, mass or midline shift; ventricles symmetric and normal size; grey-white differentiation preserved; basal cisterns open.
Echo: LVEF 55-70%; LV end-diastolic diameter 4.2-5.8 cm (men), 3.8-5.2 cm (women); IVS and posterior wall 0.6-1.1 cm; LA < 4 cm; no regional wall motion abnormality; PASP < 35 mmHg; TAPSE >= 17 mm; no pericardial effusion.
ECG: rate 60-100/min; sinus rhythm; PR 120-200 ms; QRS < 120 ms; QTc < 450 ms (men), < 460 ms (women); axis -30 to +90 degrees; no ST elevation or depression, no pathological Q waves.
Bone density (DEXA): T-score >= -1.0 normal; -1.0 to -2.5 osteopenia; <= -2.5 osteoporosis.`;

const REPORT_PROMPT = `You read a medical investigation for a qualified doctor in India. It may be a typed report (lab, imaging, ECG, histopathology, discharge summary) or an actual medical image (X-ray, a CT or MRI slice, an ultrasound frame, an ECG tracing), possibly exported from a PACS.
Copy values exactly as printed; never invent a value you can't read. If the image is unclear, say so in "unreadable".
For lab values, give the range printed on the report; if none is printed, use the standard Indian adult range and flag against it.
For an actual image, read it systematically (for a chest X-ray: projection and quality, trachea and mediastinum, heart size, hila, lungs, pleura and costophrenic angles, diaphragm and below it, bones, soft tissues, lines and tubes), compare every structure with the normal appearance and the normal values below, and list each abnormal finding with where it is. Do not report a finding you cannot actually see.
Then interpret in the light of the clinical context, if given: impression, differential diagnosis and the most likely diagnosis, with your confidence. Suggest; the doctor (and the radiologist's report, for images) decides.
${IMAGING_NORMALS}
Reply with ONLY this JSON:
{"imageType":"report|image","reportType":"","reportDate":"","patientNameOnReport":"","findings":[{"test":"","value":"","unit":"","range":"","flag":"normal|high|low|abnormal|critical"}],"imagingFindings":"","normalComparison":[{"structure":"","finding":"","normal":"","status":"normal|abnormal"}],"impression":"one or two lines","critical":[""],"differentials":[{"diagnosis":"","likelihood":"high|moderate|low","basis":""}],"suggestedDiagnosis":"","confidence":"low|moderate|high","limitations":"","furtherTests":[{"name":"","reason":""}],"unreadable":""}`;

async function aiReadFile(env, file, b64, context) {
  const text = REPORT_PROMPT + (context ? "\n\nClinical context:\n" + context : "");
  const isPdf = file.type === "application/pdf";
  if (env.ANTHROPIC_API_KEY) {
    const block = isPdf ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } }
      : { type: "image", source: { type: "base64", media_type: file.type, data: b64 } };
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: env.CLAUDE_MODEL || "claude-sonnet-5-5", max_tokens: 3000, system: DOCTOR_SYSTEM + "\n\nReply with only one valid JSON object and no other text.",
        messages: [{ role: "user", content: [block, { type: "text", text }] }] }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(502, data?.error?.message || `AI error (${res.status})`);
    return parseJsonReply((data.content || []).filter((c) => c.type === "text").map((c) => c.text).join(""));
  }
  if (env.OPENAI_API_KEY) {
    const part = isPdf ? { type: "file", file: { filename: file.name || "report.pdf", file_data: `data:application/pdf;base64,${b64}` } }
      : { type: "image_url", image_url: { url: `data:${file.type};base64,${b64}`, detail: "high" } };
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST", headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: env.OPENAI_VISION_MODEL || env.OPENAI_MODEL || "gpt-4o-mini", response_format: { type: "json_object" },
        messages: [{ role: "system", content: DOCTOR_SYSTEM }, { role: "user", content: [{ type: "text", text }, part] }] }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(502, data?.error?.message || `AI error (${res.status})`);
    return parseJsonReply(data?.choices?.[0]?.message?.content || "");
  }
  throw new HttpError(503, "Reading report photos and PDFs needs the OPENAI_API_KEY (or ANTHROPIC_API_KEY) secret in the worker settings.");
}

const SERIES_PROMPT = `You read a CT or MRI study (or a recorded scan video) for a qualified doctor in India. The images are grids of slices taken from one series, in order from left to right and top to bottom; each tile is labelled with its number, its slice number out of the total and, when known, its position in mm or time in seconds. When two grids show the same slices in different CT windows (for example lung and mediastinal), read each with its window.
Read it the way a radiologist scrolls through a series: identify the body part, plane and sequence or phase; check every structure systematically, comparing it with normal anatomy and the normal values below; for each abnormal finding say where it is and on which tiles or slices. Report only what you can actually see; small lesions between the sampled slices can be missed, so say what the full series should be checked for.
Then give the impression, differential diagnosis, the most likely diagnosis with your confidence, any critical finding needing urgent action, and further imaging or tests. Suggest; the radiologist's report and the doctor decide.
${IMAGING_NORMALS}
Reply with ONLY this JSON:
{"imageType":"image","reportType":"e.g. CT brain plain, axial","reportDate":"","findings":[],"imagingFindings":"","normalComparison":[{"structure":"","finding":"","normal":"","status":"normal|abnormal","slices":""}],"impression":"","critical":[""],"differentials":[{"diagnosis":"","likelihood":"high|moderate|low","basis":""}],"suggestedDiagnosis":"","confidence":"low|moderate|high","limitations":"","furtherTests":[{"name":"","reason":""}],"unreadable":""}`;

/** Several images in one vision request (CT / MRI slice grids). */
async function aiReadImages(env, imgs, text) {
  if (env.ANTHROPIC_API_KEY) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST", headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: env.CLAUDE_MODEL || "claude-sonnet-5-5", max_tokens: 3500, system: DOCTOR_SYSTEM + "\n\nReply with only one valid JSON object and no other text.",
        messages: [{ role: "user", content: [...imgs.map((x) => ({ type: "image", source: { type: "base64", media_type: x.type, data: x.b64 } })), { type: "text", text }] }] }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(502, data?.error?.message || `AI error (${res.status})`);
    return parseJsonReply((data.content || []).filter((c) => c.type === "text").map((c) => c.text).join(""));
  }
  if (env.OPENAI_API_KEY) {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST", headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: env.OPENAI_VISION_MODEL || env.OPENAI_MODEL || "gpt-4o-mini", response_format: { type: "json_object" },
        messages: [{ role: "system", content: DOCTOR_SYSTEM }, { role: "user", content: [{ type: "text", text }, ...imgs.map((x) => ({ type: "image_url", image_url: { url: `data:${x.type};base64,${x.b64}`, detail: "high" } }))] }] }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(502, data?.error?.message || `AI error (${res.status})`);
    return parseJsonReply(data?.choices?.[0]?.message?.content || "");
  }
  throw new HttpError(503, "Reading CT and MRI images needs the OPENAI_API_KEY (or ANTHROPIC_API_KEY) secret in the worker settings.");
}

/** One line per finding, for the doctor's results box. */
function reportLines(r) {
  const f = (r.findings || []).filter((x) => x && x.test).map((x) => `${x.test} ${x.value || ""}${x.unit ? " " + x.unit : ""}${x.flag && x.flag !== "normal" ? " (" + x.flag + ")" : ""}`.trim());
  return [r.reportType ? `${r.reportType}${r.reportDate ? " " + r.reportDate : ""}:` : "Report:", f.join(", "), r.imagingFindings || "", r.impression ? "Impression: " + r.impression : ""].filter(Boolean).join(" ");
}

// ---------- patient check-in (AI history taking) ----------

const LANG_NAMES = { en: "English", ta: "Tamil", hi: "Hindi", te: "Telugu", kn: "Kannada", ml: "Malayalam" };

function intakeRules(lang, age, sex) {
  const L = LANG_NAMES[lang] || "English";
  return `You are the history-taking assistant of an Indian outpatient clinic (general surgery and general medicine). You interview the PATIENT on a phone or tablet before the doctor sees them.
Patient: ${age} years, ${sex}.
Language: write every question and option in ${L}${lang === "en" ? "" : " script"}, in simple everyday words a non-medical person understands. Medical terms may follow in brackets.
Rules:
- One short question per turn, like a careful resident taking history. Offer 2-6 tappable answer options in the same language when sensible; set "multi": true when several may apply. The patient can also type freely.
- Cover: chief complaints with duration; history of the presenting illness explored like a clinician (site, onset, character, radiation, severity, timing, aggravating and relieving factors, associated symptoms relevant to the complaint); red-flag symptoms; past illnesses (diabetes, hypertension, TB, asthma, heart disease, thyroid, epilepsy, jaundice); past surgeries; blood transfusions; drug allergies; current medicines; habits (smoking, alcohol, tobacco chewing); diet; sleep; appetite; bowel and bladder; menstrual and obstetric history if female aged 12-55; family history.
- Never diagnose, reassure or advise treatment.
- If the patient reports an emergency symptom happening now (chest pain, severe breathlessness, heavy bleeding, fainting, confusion, thoughts of self-harm), set "urgent": true and begin that question by asking them to tell the staff immediately.
- Finish when you have enough for a complete case sheet, usually 12-20 questions.
Reply with ONLY one JSON object:
{"done": false, "question": "...", "options": ["..."], "multi": false, "urgent": false}
When finished reply: {"done": true, "closing": "<one thank-you sentence in ${L}>"}`;
}

function caseSheetPrompt(qa, age, sex, lang) {
  return `Convert this outpatient intake interview into a structured case sheet in ENGLISH for the treating doctor. The patient answered in ${LANG_NAMES[lang] || "English"}; translate faithfully. Use only what the patient said. Write "Not asked" for topics not covered and "Nil" for denied ones. Do not diagnose.
Patient: ${age} years, ${sex}.
Interview:
${qa.map((x, i) => `Q${i + 1}: ${x.q}\nA: ${x.a}`).join("\n")}
Reply with ONLY this JSON:
{"chiefComplaints":[{"complaint":"","duration":""}],"hpi":"one clinical paragraph","past":{"medical":"","surgical":"","transfusion":"","drugs":"","allergies":""},"habits":{"smoking":"","alcohol":"","tobacco":"","diet":"","sleep":"","appetiteBowelBladder":""},"menstrualObstetric":"","family":"","redFlags":[]}`;
}

// ---------- report files in Cloudflare R2 ----------
// Stored as the same base64 text the app sends, so no decoding is needed (keeps CPU time low on the free plan).
const FILE_MAX_B64 = 7000000; // about 5 MB of original file
async function putFileR2(env, id, b64, type) {
  const key = `files/${id}`;
  await env.FILES.put(key, b64, { httpMetadata: { contentType: "text/plain" }, customMetadata: { type } });
  return key;
}

// Remembers the version and the original text of every record read, for safe saving and for the history.
const READ = new WeakMap();
async function getDoc(env, coll, id) {
  const r = await (await db(env)).prepare("SELECT data, rev FROM docs WHERE coll = ? AND id = ?").bind(coll, id).first();
  if (!r) return null;
  const doc = JSON.parse(r.data);
  if (doc && typeof doc === "object") READ.set(doc, { coll, id, rev: Number(r.rev) || 0, raw: r.data });
  return doc;
}

/** Saves a record. In a strict request (see ONE_RECORD) it is refused if someone saved it after we read it. */
async function putDoc(env, coll, id, data) {
  const D = await db(env), seen = READ.get(data);
  if (env.strict && seen && seen.coll === coll && seen.id === id) {
    const w = await D.prepare("UPDATE docs SET data = ?, updated = ?, rev = rev + 1 WHERE coll = ? AND id = ? AND rev = ?")
      .bind(JSON.stringify(data), Date.now(), coll, id, seen.rev).run();
    if (!w.meta.changes) throw new ConflictError();
    seen.rev++;
    return;
  }
  await D.prepare("INSERT INTO docs (coll, id, data, updated) VALUES (?, ?, ?, ?) ON CONFLICT(coll, id) DO UPDATE SET data = excluded.data, updated = excluded.updated, rev = docs.rev + 1")
    .bind(coll, id, JSON.stringify(data), Date.now()).run();
}

const pause = (n) => new Promise((ok) => setTimeout(ok, 15 + Math.random() * 40 * (n + 1)));
/** Changes a record safely inside a longer job: reads it fresh, applies [fn], and tries again if someone else saved first. */
async function mutateDoc(env, coll, id, fn) {
  const strict = Object.create(env, { strict: { value: true } });
  for (let n = 0; ; n++) {
    const doc = await getDoc(env, coll, id);
    if (!doc) return null;
    fn(doc);
    try { await putDoc(strict, coll, id, doc); return doc; }
    catch (e) { if (!(e instanceof ConflictError) || n >= 7) throw e; await pause(n); }
  }
}

/** Requests that change one record. On a clash they are simply run again on the newest version. */
const ONE_RECORD = new Set(["/api/doctor/visit/save", "/api/nurse/vitals", "/api/hmis/vitals", "/api/hmis/note", "/api/hmis/complaints", "/api/hmis/labvalues", "/api/hmis/flags", "/api/hmis/ip/record",
  "/api/hmis/request/update", "/api/pharmacy/dispense", "/api/orders/update", "/api/ip/update", "/api/followups/update", "/api/referral/save", "/api/patient/update", "/api/patients/update", "/api/bills/pay", "/api/critical/ack"]);

// ---------- history: earlier versions are kept, never overwritten ----------
/** Keeps the record as it was before this change. [keys] = only these parts. Safe to run twice (same version, same entry). */
async function keepOld(env, doc, why, me, keys) {
  const seen = READ.get(doc);
  if (!seen) return;
  const old = JSON.parse(seen.raw);
  const data = keys ? Object.fromEntries(keys.filter((k) => k in old).map((k) => [k, old[k]])) : old;
  await (await db(env)).prepare("INSERT OR IGNORE INTO docs (coll, id, data, updated) VALUES ('history', ?, ?, ?)")
    .bind(`${seen.coll}:${seen.id}:${why}:${String(seen.rev).padStart(8, "0")}`, JSON.stringify({ why, at: Date.now(), by: me?.user?.name || me?.role || "", role: me?.role || "", data }), Date.now()).run();
}
async function readHistory(env, coll, id, why) {
  const from = `${coll}:${id}:${why}:`;
  const rows = (await (await db(env)).prepare("SELECT data FROM docs WHERE coll = 'history' AND id >= ? AND id < ? ORDER BY id DESC LIMIT 100").bind(from, from + "~").all()).results || [];
  return rows.map((x) => JSON.parse(x.data));
}
/** A long list keeps its newest [max] entries in the record; the full list goes to the history first. */
async function capped(env, doc, key, list, max, me) {
  if (list.length <= max) return list;
  await keepOld(env, doc, "full-" + key, me, [key]);
  return list.slice(-max);
}

// ---------- allergy check before a medicine is ordered ----------
/** Everything recorded about a patient's allergies: the allergy flag and what was said at each check-in. */
async function patientAllergy(env, pid, p) {
  if (!pid) return "";
  if (!p) p = await getDoc(env, "patients", pid);
  const said = (await (await db(env)).prepare("SELECT json_extract(data, '$.caseSheet.past.allergies') AS a FROM docs WHERE coll = 'visits' AND json_extract(data, '$.patient.id') = ?").bind(pid).all()).results || [];
  return allergyNotes(p?.allergy, said.map((x) => x.a));
}
function allergyStop(hits) {
  return new HttpError(409, "Allergy conflict: " + hits.map((h) => h.msg).join(" ") + " Change the medicine, or give a reason to continue.");
}

function visitSummary(id, v) {
  const cc = (v.caseSheet?.chiefComplaints || []).map((c) => c.complaint + (c.duration ? " · " + c.duration : "")).join("; ") || v.qa?.[0]?.a || "";
  return { id, token: v.token, date: v.date, createdAt: v.createdAt, status: v.status, urgent: !!v.urgent, lang: v.lang, patient: v.patient, complaint: cc };
}

// ---------- orders, pharmacy, nursing ----------

const IMAGING = [
  ["PET-CT", /\bpet\b|pet[- ]?ct/i], ["MRI", /\bmri\b|\bmrcp\b|magnetic resonance/i], ["CT", /\bct\b|\bcect\b|\bhrct\b|computed tomograph/i],
  ["USG", /\busg\b|ultrasound|ultrasonograph|sonograph|doppler|\becho\b|\bfast\b/i], ["X-ray", /x[- ]?ray|\bcxr\b|radiograph/i],
  ["Mammogram", /mammo/i], ["Endoscopy", /endoscop|colonoscop|\bogd\b|\bercp\b/i],
];
function classifyTest(name) {
  for (const [modality, re] of IMAGING) if (re.test(name)) return { kind: "imaging", modality };
  return { kind: "lab", modality: "Lab" };
}

async function listDocs(env, coll, where = "", args = []) {
  const rows = (await (await db(env)).prepare(`SELECT id, data FROM docs WHERE coll = ?${where ? " AND " + where : ""}`).bind(coll, ...args).all()).results || [];
  return rows.map((r) => Object.assign({ id: r.id }, JSON.parse(r.data)));
}

// ---------- subscription plans ----------
// Bronze: 1 doctor, OPD. Silver: 2–4 doctors + inpatient. Gold: 5–20 doctors, full hospital. Platinum: 21+, OT, units, branches.
// true = included, "addon" = needs the add-on switched on, false = not in the plan.
const PLANS = {
  bronze:   { name: "Bronze",   maxDoctors: 1,    maxStaff: 3,    fee: 0,     f: { lab: "addon", diagnostics: false, ip: false, ot: false, insurance: "addon", homecare: false, mobileunit: false, chat: false, reports: false, expenses: false, goals: false, templates: false, nondrug: false, purchase: false, branches: false, bookingfee: "addon", er: false, store: false, mrd: false } },
  silver:   { name: "Silver",   maxDoctors: 4,    maxStaff: 10,   fee: 0,     f: { lab: true, diagnostics: true, ip: true, ot: false, insurance: "addon", homecare: "addon", mobileunit: false, chat: true, reports: true, expenses: true, goals: false, templates: false, nondrug: true, purchase: false, branches: false, bookingfee: "addon", er: true, store: "addon", mrd: true } },
  gold:     { name: "Gold",     maxDoctors: 20,   maxStaff: 9999, fee: 0,     f: { lab: true, diagnostics: true, ip: true, ot: "addon", insurance: true, homecare: true, mobileunit: true, chat: true, reports: true, expenses: true, goals: true, templates: true, nondrug: true, purchase: true, branches: false, bookingfee: true, er: true, store: true, mrd: true } },
  platinum: { name: "Platinum", maxDoctors: 9999, maxStaff: 9999, fee: 0,     f: { lab: true, diagnostics: true, ip: true, ot: true, insurance: true, homecare: true, mobileunit: true, chat: true, reports: true, expenses: true, goals: true, templates: true, nondrug: true, purchase: true, branches: "addon", bookingfee: true, er: true, store: true, mrd: true } },
};
// Price: ₹1,000 a month for each active doctor login, on every plan (no separate hospital fee). GST extra.
const PER_DOCTOR = 1000;
const FEATURE_NAMES = { lab: "Lab", diagnostics: "Diagnostics", ip: "Inpatient", ot: "Operation theatre", insurance: "Insurance desk", homecare: "Home care", mobileunit: "Mobile unit", chat: "Patient chat", reports: "Sales reports", expenses: "Expenses ledger", goals: "Sales goals", templates: "Speciality templates", nondrug: "Non-drug items", purchase: "Supplier purchases", branches: "Branches", bookingfee: "Online booking fee", er: "Emergency", store: "General store", mrd: "Medical records" };

async function planInfo(env) {
  const p = await getSetting(env, "plan", { tier: "platinum", addons: [] }); // new installs start on Platinum (trial) so every feature can be tried
  if (!p.expires) { p.expires = addDays(clinicNow(env).date, 30); p.trial = true; await setSetting(env, "plan", p); }
  const tier = PLANS[p.tier] ? p.tier : "platinum";
  const def = PLANS[tier];
  const features = {};
  for (const [k, v] of Object.entries(def.f)) features[k] = v === true || (v === "addon" && (p.addons || []).includes(k));
  return { tier, name: def.name, maxDoctors: def.maxDoctors, maxStaff: def.maxStaff, fee: def.fee, perDoctor: PER_DOCTOR, addons: p.addons || [], available: def.f, features,
    expires: p.expires, trial: !!p.trial, expired: p.expires < clinicNow(env).date };
}
async function needFeature(env, key) {
  const pl = await planInfo(env);
  if (!pl.features[key]) throw new HttpError(403, `${FEATURE_NAMES[key] || key} is not in your ${pl.name} plan. The admin can upgrade under Admin → Plan.`);
}

// ---------- documents: certificates, referral letters, timeslips ----------
const LETTER_TYPES = { certificate: "Medical certificate", fitness: "Fitness certificate", referral: "Referral letter", timeslip: "Timeslip" };

// ---------- billing ----------
// Department bills (pharmacy, lab, diagnostics, OPD) and inpatient (IP) admissions with a final bill.
// Amounts are in rupees; medicine prices are MRP (tax included); clinical services carry no GST.

const DEPTS = { pharmacy: "PH", lab: "LB", diagnostics: "DG", opd: "OP", ip: "IP" };
const DEPT_ROLES = { pharmacy: ["pharmacy"], lab: ["lab"], diagnostics: ["diagnostics"], opd: ["billing", "staff"], ip: ["billing"] };
const PAY_MODES = ["Cash", "UPI", "Card", "Insurance", "Advance", "Other"];
const money = (x) => Math.round((Number(x) || 0) * 100) / 100;

// Example prices so billing works on day one. The admin edits them under Admin → Price list.
const DEFAULT_TARIFF = [
  ["opd", "Registration", 100, "each"], ["opd", "Consultation", 500, "each"], ["opd", "Review consultation", 300, "each"],
  ["opd", "Dressing", 200, "each"], ["opd", "Injection charges", 100, "each"], ["opd", "Minor procedure", 1500, "each"],
  ["lab", "CBC", 300, "each"], ["lab", "LFT", 600, "each"], ["lab", "RFT", 600, "each"], ["lab", "RBS", 100, "each"],
  ["lab", "FBS", 100, "each"], ["lab", "PPBS", 100, "each"], ["lab", "HbA1c", 500, "each"], ["lab", "Lipid profile", 600, "each"],
  ["lab", "Thyroid profile", 600, "each"], ["lab", "TSH", 400, "each"], ["lab", "Urine routine", 150, "each"], ["lab", "Serum electrolytes", 500, "each"],
  ["lab", "Serum amylase", 500, "each"], ["lab", "Serum lipase", 700, "each"], ["lab", "PT INR", 400, "each"], ["lab", "Blood grouping", 150, "each"],
  ["lab", "HIV HBsAg HCV", 900, "each"], ["lab", "CRP", 400, "each"], ["lab", "ESR", 100, "each"],
  ["diagnostics", "USG abdomen", 1200, "each"], ["diagnostics", "USG pelvis", 1000, "each"], ["diagnostics", "USG neck", 1000, "each"],
  ["diagnostics", "Doppler", 2000, "each"], ["diagnostics", "Chest X-ray", 400, "each"], ["diagnostics", "X-ray", 400, "each"],
  ["diagnostics", "CT brain", 2500, "each"], ["diagnostics", "CECT abdomen", 6000, "each"], ["diagnostics", "HRCT chest", 4000, "each"],
  ["diagnostics", "MRI brain", 6500, "each"], ["diagnostics", "MRI spine", 7000, "each"], ["diagnostics", "MRCP", 7500, "each"],
  ["diagnostics", "PET-CT whole body", 22000, "each"], ["diagnostics", "Mammogram", 1500, "each"], ["diagnostics", "UGI endoscopy", 2500, "each"],
  ["diagnostics", "Colonoscopy", 4500, "each"], ["diagnostics", "ECG", 250, "each"], ["diagnostics", "Echo", 2000, "each"],
  ["ip", "General ward", 1500, "per day"], ["ip", "Semi-private room", 3000, "per day"], ["ip", "Private room", 5000, "per day"],
  ["ip", "ICU", 10000, "per day"], ["ip", "Nursing charges", 500, "per day"], ["ip", "Doctor visit", 500, "each"],
  ["ip", "Surgeon fee", 20000, "each"], ["ip", "Anaesthetist fee", 8000, "each"], ["ip", "OT charges", 15000, "each"],
  ["ip", "Consumables", 0, "each"], ["ip", "Oxygen", 1000, "per day"],
];

async function tariff(env, dept) {
  let list = await listDocs(env, "tariff");
  if (!list.length && !(await getSetting(env, "tariff_seeded", false))) {
    for (const [d, name, price, unit] of DEFAULT_TARIFF) await putDoc(env, "tariff", crypto.randomUUID(), { dept: d, name, price, unit });
    await setSetting(env, "tariff_seeded", true);
    list = await listDocs(env, "tariff");
  }
  return list.filter((t) => !dept || t.dept === dept).sort((a, b) => a.dept.localeCompare(b.dept) || a.name.localeCompare(b.name));
}

/** Best price-list match for a test name (word overlap). */
function matchTariff(list, name) {
  const words = (x) => x.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  const w = words(name);
  let best = null, score = 0;
  for (const t of list) {
    const tw = words(t.name);
    const hit = tw.filter((x) => w.includes(x)).length;
    const sc = hit / Math.max(tw.length, 1) + (t.name.toLowerCase() === name.toLowerCase() ? 1 : 0);
    if (hit && sc > score) { best = t; score = sc; }
  }
  return score >= 0.5 ? best : null;
}

/** Units to dispense from a prescription line: frequency (1-0-1) × days. */
function rxQuantity(r) {
  const form = String(r.form || "").toLowerCase();
  if (/syr|susp|cream|oint|gel|drop|lotion|inhal|spray|powder|sachet/.test(form)) return 1;
  const parts = String(r.frequency || "").match(/\d+(\.\d+)?|½/g) || [];
  let perDay = parts.reduce((a, x) => a + (x === "½" ? 0.5 : Number(x)), 0);
  if (!perDay) perDay = /sos|as needed|stat/i.test(`${r.frequency} ${r.timing}`) ? 0 : 1;
  const d = String(r.duration || "").toLowerCase();
  const n = Number((d.match(/\d+/) || [0])[0]);
  const days = /month/.test(d) ? n * 30 : /week/.test(d) ? n * 7 : n;
  const doses = String(r.dose || "").match(/^\s*(\d+(\.\d+)?)/);
  const per = doses ? Number(doses[1]) : 1;
  return Math.max(1, Math.ceil(perDay * per * (days || 1)));
}

function findStock(stock, generic) {
  const g = String(generic || "").toLowerCase();
  if (!g) return null;
  return stock.find((s) => s.generic.toLowerCase() === g) || stock.find((s) => s.generic.length >= 4 && (g.includes(s.generic.toLowerCase()) || s.generic.toLowerCase().includes(g))) || null;
}

async function nextNo(env, key, prefix) {
  const r = await (await db(env)).prepare("INSERT INTO settings (k, v) VALUES (?, '1') ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1 RETURNING v").bind("seq_" + key).first();
  return `${prefix}-${String(r.v).padStart(6, "0")}`;
}

function billPatient(p) { return { id: p?.id || "", name: clean(p?.name, 60), age: clean(p?.age, 3), sex: clean(p?.sex, 10), phone: digits(p?.phone) }; }

function computeBill(b) {
  b.items = (Array.isArray(b.items) ? b.items : []).slice(0, 200).map((it) => {
    const qty = Math.max(0, Number(it.qty) || 0), rate = Math.max(0, money(it.rate));
    return { desc: clean(it.desc, 160), qty, rate, amount: money(qty * rate), unit: clean(it.unit, 20), ref: typeof it.ref === "string" ? it.ref.slice(0, 64) : "" };
  }).filter((it) => it.desc && it.qty > 0);
  b.subtotal = money(b.items.reduce((a, it) => a + it.amount, 0));
  b.discount = Math.min(b.subtotal, Math.max(0, money(b.discount)));
  b.total = money(b.subtotal - b.discount);
  b.paid = money((b.payments || []).reduce((a, x) => a + x.amount, 0));
  b.balance = money(b.total - b.paid);
  if (b.status !== "cancelled" && b.status !== "to-ip" && b.status !== "on-ip-bill") b.status = b.total > 0 && b.paid >= b.total ? "paid" : b.paid > 0 ? "partial" : "unpaid";
  return b;
}

/** Pharmacy: keeps stock in step with what a bill dispenses. */
async function applyStock(env, bill, restore = false) {
  const want = {};
  if (!restore) for (const it of bill.items) if (it.ref) want[it.ref] = (want[it.ref] || 0) + it.qty;
  const had = bill.stockApplied || {};
  for (const ref of new Set([...Object.keys(want), ...Object.keys(had)])) {
    const delta = (want[ref] || 0) - (had[ref] || 0);
    if (!delta) continue;
    const s = await getDoc(env, "stock", ref);
    if (!s) continue;
    s.stock = Math.max(0, (Number(s.stock) || 0) - delta);
    useBatches(s, delta);
    await putDoc(env, "stock", ref, s);
  }
  bill.stockApplied = want;
}

/** Keeps batch quantities in step with stock: issue from the earliest expiry first; returns go back to the latest batch. */
function useBatches(s, delta) {
  if (!Array.isArray(s.batches) || !s.batches.length) return;
  s.batches.sort((a, b) => String(a.expiry || "9999").localeCompare(String(b.expiry || "9999")));
  if (delta > 0) { let left = delta; for (const b of s.batches) { const t = Math.min(b.qty, left); b.qty -= t; left -= t; if (!left) break; } }
  else s.batches[s.batches.length - 1].qty += -delta;
  s.batches = s.batches.filter((b) => b.qty > 0).slice(-50);
}

// ---------- notifications ----------
async function notify(env, n) {
  // n: { to: "role:doctor" | "user:<name>", title, body, link }
  await putDoc(env, "notifications", crypto.randomUUID(), { to: clean(n.to, 100), title: clean(n.title, 120), body: clean(n.body, 400), link: clean(n.link, 120), at: Date.now(), readBy: [], ...(n.critical ? { critical: true, orderId: n.orderId || "" } : {}) });
}

// ---------- simple records (expenses, suppliers, insurance, home care, camps, wards, goals, branches, packages) ----------
const REC = {
  expenses: { read: ["billing"], write: ["billing"], feature: "expenses" },
  suppliers: { read: ["pharmacy", "billing"], write: ["pharmacy"], feature: "purchase" },
  policies: { read: ["billing", "staff", "doctor"], write: ["billing", "staff"], feature: "insurance" },
  claims: { read: ["billing", "doctor"], write: ["billing"], feature: "insurance" },
  corporates: { read: ["billing"], write: ["billing"], feature: "insurance" },
  homevisits: { read: ["staff", "doctor", "billing"], write: ["staff", "doctor", "billing"], feature: "homecare" },
  camps: { read: ["staff", "doctor", "billing"], write: ["staff", "doctor"], feature: "mobileunit" },
  campregs: { read: ["staff", "doctor"], write: ["staff", "doctor"], feature: "mobileunit" },
  wards: { read: ["staff", "doctor", "billing"], write: [], feature: "ip" },
  goals: { read: ["billing"], write: [], feature: "goals" },
  branches: { read: ["doctor", "staff", "billing", "pharmacy", "lab", "diagnostics"], write: [] },
  packages: { read: ["billing", "staff", "doctor"], write: [] },
  // Danphe EMR modules (opensource-emr/hospital-management-emr, MIT) added to Rx Clinic
  er: { read: ["doctor", "staff", "billing"], write: ["doctor", "staff"], feature: "er" },
  storeitems: { read: ["billing", "staff", "doctor", "pharmacy", "lab", "diagnostics"], write: ["billing"], feature: "store" },
  storemoves: { read: ["billing"], write: [], feature: "store" },
  indents: { read: ["billing", "staff", "doctor", "pharmacy", "lab", "diagnostics"], write: ["billing", "staff", "doctor", "pharmacy", "lab", "diagnostics"], feature: "store" },
  births: { read: ["doctor", "staff", "billing"], write: ["doctor", "staff"], feature: "mrd" },
  deaths: { read: ["doctor", "staff", "billing"], write: ["doctor"], feature: "mrd" },
};
const KEEP = new Set(["births", "deaths", "er", "homevisits", "campregs"]); // clinical and legal records: earlier versions are kept
const STORE_DEPTS = ["Wards", "OPD", "Emergency", "Theatre", "Lab", "Diagnostics", "Pharmacy", "Housekeeping", "Kitchen", "Office", "Maintenance"];
function sanitize(v, depth = 0) {
  if (depth > 5) return null;
  if (typeof v === "string") return v.trim().slice(0, 4000);
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "boolean" || v === null) return v;
  if (Array.isArray(v)) return v.slice(0, 300).map((x) => sanitize(x, depth + 1));
  if (typeof v === "object") return Object.fromEntries(Object.entries(v).slice(0, 100).map(([k, x]) => [String(k).slice(0, 60), sanitize(x, depth + 1)]));
  return null;
}

function canDept(role, dept) { return role === "admin" || (DEPT_ROLES[dept] || []).includes(role); }

function payment(x, by) {
  const amount = money(x?.amount);
  if (amount <= 0) return null;
  const mode = PAY_MODES.includes(x.mode) ? x.mode : "Cash";
  return { amount, mode, ref: clean(x.ref, 60), at: Date.now(), by };
}

async function activeAdmission(env, pid) {
  if (!pid) return null;
  return (await listDocs(env, "admissions", "json_extract(data, '$.patient.id') = ? AND json_extract(data, '$.status') = 'admitted'", [pid]))[0] || null;
}

/** Live inpatient account: room days, charges, department bills sent to IP, advances. */
async function ipAccount(env, a) {
  const end = a.dischargedAt || Date.now();
  const days = Math.max(1, Math.ceil((end - (a.wardSince || a.admittedAt)) / 86400000)); // days in the current ward
  const lines = [];
  if (a.wardRate > 0) lines.push({ desc: `${a.ward} (${days} day${days > 1 ? "s" : ""})`, qty: days, rate: a.wardRate, amount: money(days * a.wardRate), kind: "room" });
  for (const c of a.charges || []) lines.push(Object.assign({ kind: "charge" }, c));
  const deptBills = (await listDocs(env, "bills", "json_extract(data, '$.admissionId') = ?", [a.id])).filter((b) => b.status === "to-ip" || b.status === "on-ip-bill");
  for (const b of deptBills) lines.push({ desc: `${b.deptName} bill ${b.no}`, qty: 1, rate: b.total, amount: b.total, kind: "bill", billId: b.id });
  const total = money(lines.reduce((x, l) => x + l.amount, 0));
  const advance = money((a.deposits || []).reduce((x, d) => x + d.amount, 0));
  return { days, lines, total, advance, due: money(total - advance) };
}

const DEPT_NAMES = { pharmacy: "Pharmacy", lab: "Lab", diagnostics: "Diagnostics", opd: "OPD", ip: "Inpatient" };

// ---------- routes ----------

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (request.method === "OPTIONS") return json({ ok: true });

  if (request.method === "GET") {
    // Browsers get the product website; the app and health checks get JSON (or /status).
    if ((path === "/" && (request.headers.get("accept") || "").includes("text/html")) || path === "/home")
      return new Response(landingPage(), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
    if (path === "/" || path === "/status") {
      let database = false;
      try { await db(env); database = true; } catch { /* reported below */ }
      return json({ ok: true, service: "rx-clinic", database, video: liveKitReady(env), ai: !!(env.ANTHROPIC_API_KEY || env.OPENAI_API_KEY || env.AI), files: env.FILES ? "r2" : "d1", aiProvider: env.ANTHROPIC_API_KEY ? "claude" : env.OPENAI_API_KEY ? "openai" : env.AI ? "cloudflare-workers-ai" : "none", freeFallback: !!env.AI });
    }
    if (path === "/icon.svg") return new Response(BRAND_MARK.replace('width="30" height="30" ', 'xmlns="http://www.w3.org/2000/svg" '), { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=604800" } });
    if (path === "/qr.js") return new Response(QR_JS, { headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "public, max-age=604800" } });
    if (path === "/login" || path === "/portal" || path === "/terms" || path === "/hmis" || path === "/me") {
      const page = path === "/login" ? loginPage : path === "/portal" ? portalPage : path === "/hmis" ? hmisPage : path === "/me" ? mePage : termsPage;
      return new Response(page(), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    }
    if (path === "/api/license") {
      const pl = await planInfo(env), c = await clinicInfo(env);
      return json({ licensedTo: c.name, address: c.address, plan: pl.name, expires: pl.expires, trial: pl.trial, expired: pl.expired });
    }
    if (path === "/book") return new Response(bookingPage(await clinicInfo(env)), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    if (path === "/api/slots") {
      const date = url.searchParams.get("date") || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "Invalid date");
      const { date: today, minutes } = clinicNow(env);
      const rows = (await (await db(env)).prepare("SELECT time FROM appointments WHERE date = ? AND status != 'cancelled'").bind(date).all()).results || [];
      const taken = new Set(rows.map((r) => r.time));
      const slots = allSlots().map((t) => {
        const [h, m] = t.split(":").map(Number);
        const past = date < today || (date === today && h * 60 + m <= minutes);
        return { t, free: !taken.has(t) && !past };
      });
      return json({ date, slots });
    }
    return json({ error: "Not found" }, 404);
  }

  if (path.startsWith("/api/voice/")) return voiceHook(request, env, path);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (path === "/api/pay/webhook") return razorpayWebhook(request, env);
  let body = {};
  try { body = await request.json(); } catch { throw new HttpError(400, "Invalid JSON"); }
  const D = await db(env);

  switch (path) {
    // ----- patients -----
    case "/api/book": {
      await rateLimit(env, request, "book", 20, 60);
      const name = clean(body.name, 60), phone = digits(body.phone), date = String(body.date || ""), time = String(body.time || "");
      const mode = body.mode === "tele" ? "tele" : "clinic";
      if (!name) throw new HttpError(400, "Enter your name");
      if (phone.length !== 10) throw new HttpError(400, "Enter a 10-digit mobile number");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !allSlots().includes(time)) throw new HttpError(400, "Choose a valid day and time");
      const { date: today, minutes } = clinicNow(env);
      const [h, m] = time.split(":").map(Number);
      if (date < today || date > addDays(today, 30) || (date === today && h * 60 + m <= minutes)) throw new HttpError(400, "That time has passed. Choose another slot.");
      const clash = await D.prepare("SELECT id FROM appointments WHERE date = ? AND time = ? AND status != 'cancelled'").bind(date, time).first();
      if (clash) throw new HttpError(409, "That slot was just taken. Choose another time.");
      let patientId = null;
      if (body.patientSession) patientId = (await requirePatient(env, body.patientSession)).uid;
      const id = crypto.randomUUID();
      const code = randomFrom("0123456789", 6);
      const row = {
        id, created_at: Date.now(), date, time, mode, status: "booked", name, age: clean(body.age, 3), sex: clean(body.sex, 10),
        phone, reason: clean(body.reason, 300), lang: Object.hasOwn(LANG_NAMES, String(body.lang)) ? body.lang : "en", code, room: null, source: "patient", patient_id: patientId,
      };
      await D.prepare(`INSERT INTO appointments (id, created_at, date, time, mode, status, name, age, sex, phone, reason, lang, code, room, source, patient_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(row.id, row.created_at, row.date, row.time, row.mode, row.status, row.name, row.age, row.sex, row.phone, row.reason, row.lang, row.code, row.room, row.source, patientId).run();
      await notify(env, { to: "role:doctor", title: "New appointment", body: `${row.name} · ${row.date} ${row.time}${row.mode === "tele" ? " · video" : ""}`, link: "" });
      return json({ appointment: publicAppt(row) });
    }

    case "/api/appt": {
      await rateLimit(env, request, "appt", 20, 15); // the 6-digit code can't be guessed by trying many
      const r = await D.prepare("SELECT * FROM appointments WHERE code = ? AND phone = ? ORDER BY created_at DESC LIMIT 1")
        .bind(digits(body.code, 6), digits(body.phone)).first();
      if (!r) throw new HttpError(404, "No appointment found for that code and mobile number");
      return json({ appointment: publicAppt(r) });
    }

    // ----- staff -----
    case "/api/login": {
      // Old app (0.5) sends { role, pin }: allowed only until the admin finishes account setup.
      // Old PIN sign-in (app 0.5) is switched off: its default PINs are public in this repository.
      if (body.pin !== undefined && !body.username) throw new HttpError(401, "PIN sign-in is off. Update the app and sign in with your username and password.");
      await rateLimit(env, request, "login", 30, 15);
      await ensureAdmin(env);
      const username = String(body.username || "").trim().toLowerCase();
      const lockKey = "u:" + username;
      await checkLock(env, lockKey);
      const f = USER_RE.test(username) ? await findUser(env, username) : null;
      if (!f || !(await checkPassword(body.password, f.u.passHash))) {
        if (USER_RE.test(username)) await noteFail(env, lockKey);
        throw new HttpError(401, "Wrong username or password");
      }
      if (f.u.active === false) throw new HttpError(403, "This login is disabled. Ask the admin.");
      await clearFail(env, lockKey);
      f.u.lastLogin = Date.now();
      await putDoc(env, "users", f.id, f.u);
      return json({ session: await makeSession(env, f.u.role, f.id, f.u.ver || 0), role: f.u.role, user: publicUser(f.id, f.u), clinic: await clinicInfo(env) });
    }

    case "/api/admin/recover": {
      // Forgotten admin password: needs the ADMIN_RESET_CODE secret set in Cloudflare (never stored in the app).
      const code = String(env.ADMIN_RESET_CODE || "");
      if (code.length < 8) throw new HttpError(400, "Password reset is off. In Cloudflare, add the secret ADMIN_RESET_CODE to the rx-clinic worker, then try again.");
      await checkLock(env, "recover");
      if (!safeEqual(code, String(body.code || "").trim())) { await noteFail(env, "recover"); throw new HttpError(401, "That reset code is not right"); }
      await clearFail(env, "recover");
      const pw = String(body.password || "");
      if (pw.length < 8) throw new HttpError(400, "Choose a new password of at least 8 characters");
      await ensureAdmin(env);
      const rows = (await listDocs(env, "users")).filter((d) => d.role === "admin");
      const pick = rows.find((d) => d.username === "admin") || rows[0];
      const id = pick ? pick.id : "admin";
      if (pick) delete pick.id;
      const u = pick ? pick : { username: "admin", name: "Administrator", role: "admin", created: Date.now(), createdBy: "reset" };
      Object.assign(u, { passHash: await hashPassword(pw), mustChange: false, active: true, ver: (u.ver || 0) + 1 });
      await putDoc(env, "users", id, u);
      await clearFail(env, "u:" + u.username);
      return json({ ok: true, username: u.username });
    }

    case "/api/me": {
      const s = await readSession(env, body.session);
      if (s.role === "patient") return json({ role: "patient", patient: publicPatient(s.uid, s.user) });
      return json({ role: s.role, user: s.uid === "pin" ? { name: s.user.name, role: s.role, username: "" } : publicUser(s.uid, s.user), clinic: await clinicInfo(env) });
    }

    case "/api/me/password": {
      const s = await readSession(env, body.session);
      if (s.uid === "pin") throw new HttpError(400, "Sign in with a username first");
      const coll = s.role === "patient" ? "patients" : "users";
      const u = s.user;
      if (u.passHash && !(await checkPassword(body.old, u.passHash))) throw new HttpError(401, "Your current password is not right");
      const pw = validPassword(body.password);
      if (pw === String(body.old || "")) throw new HttpError(400, "Choose a new password, different from the old one");
      u.passHash = await hashPassword(pw);
      u.mustChange = false;
      u.ver = (u.ver || 0) + 1;
      await putDoc(env, coll, s.uid, u);
      if (s.role === "admin") await setSetting(env, "accounts_ready", true);
      return json({ ok: true, session: await makeSession(env, s.role, s.uid, u.ver, s.role === "patient" ? 24 * 30 : 12) });
    }

    // ----- admin: staff logins -----
    case "/api/admin/users": {
      await requireUser(env, body.session, ["admin"]);
      const list = (await listDocs(env, "users")).map((u) => publicUser(u.id, u))
        .sort((a, b) => STAFF_ROLES.indexOf(a.role) - STAFF_ROLES.indexOf(b.role) || a.name.localeCompare(b.name));
      return json({ users: list });
    }

    case "/api/admin/users/save": {
      const me = await requireUser(env, body.session, ["admin"]);
      const x = body.user || {};
      const isNew = !x.id;
      const id = isNew ? randomFrom("abcdefghijkmnpqrstuvwxyz23456789", 10) : String(x.id);
      const u = isNew ? { created: Date.now(), createdBy: me.user.username || "admin", ver: 0 } : await getDoc(env, "users", id);
      if (!u) throw new HttpError(404, "Login not found");
      const username = String(x.username ?? u.username ?? "").trim().toLowerCase();
      if (!USER_RE.test(username)) throw new HttpError(400, "Username: 3 to 32 letters, numbers, dot, dash or underscore");
      const clash = await findUser(env, username);
      if (clash && clash.id !== id) throw new HttpError(409, "That username is taken");
      const role = String(x.role ?? u.role ?? "");
      if (!STAFF_ROLES.includes(role)) throw new HttpError(400, "Choose a role");
      const name = clean(x.name ?? u.name, 80);
      if (!name) throw new HttpError(400, "Enter the person's name");
      const active = x.active === undefined ? u.active !== false : !!x.active;
      if (!isNew && u.role === "admin" && (role !== "admin" || !active)) {
        const admins = (await listDocs(env, "users")).filter((a) => a.role === "admin" && a.active !== false && a.id !== id);
        if (!admins.length) throw new HttpError(400, "Keep at least one active admin login");
      }
      if (active && (isNew || u.role !== role || u.active === false) && role !== "admin") {
        const pl = await planInfo(env);
        const others = (await listDocs(env, "users")).filter((o) => o.active !== false && o.id !== id);
        if (role === "doctor" && others.filter((o) => o.role === "doctor").length >= pl.maxDoctors)
          throw new HttpError(409, `Your ${pl.name} plan allows ${pl.maxDoctors} doctor login${pl.maxDoctors > 1 ? "s" : ""}. Upgrade under Admin → Plan, or disable another doctor login.`);
        if (role !== "doctor" && others.filter((o) => o.role !== "doctor" && o.role !== "admin").length >= pl.maxStaff)
          throw new HttpError(409, `Your ${pl.name} plan allows ${pl.maxStaff} staff logins. Upgrade under Admin → Plan.`);
        if (["lab", "diagnostics"].includes(role) && !pl.features[role]) throw new HttpError(409, `${FEATURE_NAMES[role]} is not in your ${pl.name} plan`);
      }
      if (!isNew && (u.role !== role || (u.active !== false) !== active)) u.ver = (u.ver || 0) + 1; // signs them out
      Object.assign(u, { username, role, name, active, qual: clean(x.qual ?? u.qual, 80), reg: clean(x.reg ?? u.reg, 40), phone: digits(x.phone ?? u.phone), branch: clean(x.branch ?? u.branch, 40) });
      if (isNew || x.password) {
        u.passHash = await hashPassword(validPassword(x.password));
        u.mustChange = true;
        if (!isNew) u.ver = (u.ver || 0) + 1;
      }
      await putDoc(env, "users", id, u);
      return json({ ok: true, user: publicUser(id, u) });
    }

    case "/api/settings": {
      const who = await requireStaff(env, body.session, ["doctor", "staff", "pharmacy", "lab", "diagnostics", "billing"]);
      if (body.clinic && typeof body.clinic === "object") {
        if (who !== "admin") throw new HttpError(403, "Only the admin can change clinic details");
        const c = await clinicInfo(env);
        for (const k of ["name", "doctor", "qual", "reg", "address", "phone", "hours", "upi", "gstin"]) if (k in body.clinic) c[k] = clean(body.clinic[k], 200);
        await setSetting(env, "clinic", c);
      }
      return json({ ok: true, clinic: await clinicInfo(env) });
    }

    // ----- patient accounts -----
    case "/api/patient/register": {
      await rateLimit(env, request, "preg", 10, 60);
      let r;
      try { r = await createPatient(env, body, "self", validPassword(body.password)); }
      catch (e) { if (e.existing) throw new HttpError(409, "This Aadhaar number is already registered. Sign in, or ask the reception to reset your password."); throw e; }
      return json({ patient: publicPatient(r.id, r.p), session: await makeSession(env, "patient", r.id, 0, 24 * 30) });
    }

    case "/api/patient/login": {
      await rateLimit(env, request, "plogin", 30, 15);
      const login = String(body.login || "").trim();
      const found = (await patientsForLogin(env, login)).filter((p) => p.passHash && p.active !== false);
      // Lock the patient, not the way the login was typed (the login itself may be an Aadhaar number, so keep only its keyed hash).
      const locks = found.length ? found.map((p) => "pid:" + p.id) : ["p:" + b64url(await hmac(secret(env), "login:" + sameLogin(login)))];
      for (const k of locks) await checkLock(env, k);
      const ok = [];
      for (const p of found) if (await checkPassword(body.password, p.passHash)) ok.push(p);
      if (!ok.length) { for (const k of locks) await noteFail(env, k); throw new HttpError(401, "Wrong Patient ID / mobile / Aadhaar or password"); }
      if (ok.length > 1) throw new HttpError(409, "More than one patient uses this mobile number. Sign in with your Patient ID.");
      await clearFail(env, "pid:" + ok[0].id);
      const p = ok[0];
      return json({ patient: publicPatient(p.id, p), session: await makeSession(env, "patient", p.id, p.ver || 0, 24 * 30) });
    }

    case "/api/abdm/status": {
      // ABDM (Ayushman Bharat Digital Mission) readiness. Live linking (ABHA verify, care contexts, consent) needs the
      // hospital to be registered with NHA; until then ABHA numbers are recorded and printed only.
      await requireUser(env, body.session, ["admin", "doctor", "staff"]);
      const ready = !!(env.ABDM_CLIENT_ID && env.ABDM_CLIENT_SECRET);
      let gateway = "";
      if (ready) {
        try {
          const r = await fetch((env.ABDM_GATEWAY || "https://dev.abdm.gov.in/gateway") + "/v0.5/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ clientId: env.ABDM_CLIENT_ID, clientSecret: env.ABDM_CLIENT_SECRET }) });
          gateway = r.ok ? "connected" : "rejected (" + r.status + ")";
        } catch (e) { gateway = "unreachable"; }
      }
      const n = (await D.prepare("SELECT COUNT(*) AS n FROM docs WHERE coll = 'patients' AND json_extract(data, '$.abha') <> ''").first())?.n || 0;
      return json({ ready, gateway, facilityId: env.ABDM_HFR_ID || "", patientsWithAbha: n });
    }

    case "/api/patient/otp/send": {
      // One-time code to the patient's mobile (SMS or WhatsApp) or email, so reports stay private without a password.
      await rateLimit(env, request, "potp", 8, 15);
      const login = String(body.login || "").trim();
      const found = (await patientsForLogin(env, login)).filter((p) => p.active !== false);
      const channel = ["sms", "whatsapp", "email"].includes(body.channel) ? body.channel : "sms";
      const ready = { sms: twilioReady(env) || !!env.MSG91_AUTHKEY, whatsapp: !!(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_ID), email: !!(env.RESEND_API_KEY && env.EMAIL_FROM) };
      if (!ready[channel]) throw new HttpError(503, channel === "email" ? "Email codes are not set up at this hospital yet. Use mobile, or ask the desk." : channel === "whatsapp" ? "WhatsApp codes are not set up at this hospital yet." : "SMS codes are not set up at this hospital yet. Try WhatsApp or email.");
      const key = "otp:" + b64url(await hmac(secret(env), "otp:" + sameLogin(login)));
      // Same reply whether or not the patient exists, so the form cannot be used to find out who is registered.
      const generic = { sent: true, to: channel === "email" ? "your registered email" : "your registered mobile" };
      if (!found.length) return json(generic);
      // The code proves one mobile number or one email address, so it opens only the records that carry exactly that one.
      const field = channel === "email" ? "email" : "phone";
      const typed = field === "email" ? login.toLowerCase() : digits(login);
      const contacts = [...new Set(found.map((p) => p[field]).filter(Boolean))];
      if (!contacts.length) throw new HttpError(400, field === "email" ? "No email is registered for this patient. Use mobile, or add an email at the desk." : "No mobile number is registered for this patient.");
      const to = contacts.includes(typed) ? typed : contacts.length === 1 ? contacts[0] : "";
      if (!to) throw new HttpError(409, "More than one patient matches. Use your Patient ID or health card ID.");
      const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
      const c = clinicInfo ? await clinicInfo(env).catch(() => ({})) : {};
      const text = `${code} is your ${c.name || "Rx Clinic"} code to see your reports. It is valid for 10 minutes. Do not share it with anyone.`;
      await sendCode(env, channel, to, text, code, c.name || "Rx Clinic");
      await putDoc(env, "otp", key, { hash: b64url(await hmac(secret(env), "code:" + code)), field, to, exp: Date.now() + 10 * 60000, tries: 0 });
      return json({ sent: true, to: field === "email" ? maskEmail(to) : "XXXXXX" + String(to).slice(-4) });
    }

    case "/api/patient/otp/verify": {
      await rateLimit(env, request, "potpv", 30, 15);
      const login = String(body.login || "").trim();
      const key = "otp:" + b64url(await hmac(secret(env), "otp:" + sameLogin(login)));
      const o = await getDoc(env, "otp", key);
      if (!o || !o.to || o.exp < Date.now()) throw new HttpError(401, "The code has expired. Ask for a new one.");
      if (o.tries >= 5) throw new HttpError(429, "Too many wrong codes. Ask for a new one.");
      if (!safeEqual(b64url(await hmac(secret(env), "code:" + String(body.code || "").trim())), o.hash)) { await mutateDoc(env, "otp", key, (x) => { x.tries++; }); throw new HttpError(401, "Wrong code"); }
      // Only the records that carry the mobile or email the code was sent to.
      const found = (await patientsForLogin(env, login)).filter((p) => p.active !== false && p[o.field] === o.to);
      if (found.length > 1 && !body.pick) return json({ choose: found.map((p) => ({ id: p.id, name: p.name, age: p.age || "", sex: p.sex || "" })) });
      const hit = body.pick ? found.find((x) => x.id === String(body.pick)) : found[0];
      if (!hit) throw new HttpError(404, "Patient not found");
      await D.prepare("DELETE FROM docs WHERE coll = 'otp' AND id = ?").bind(key).run();
      const card = hit.card || (await makeCardId(env, hit));
      const p = await mutateDoc(env, "patients", hit.id, (x) => { x.card = x.card || card; if (o.field === "phone") x.phoneOk = o.to; });
      return json({ patient: publicPatient(hit.id, p), session: await makeSession(env, "patient", hit.id, p.ver || 0, 24 * 7) });
    }

    case "/api/patient/reports": {
      // Every report of this patient: lab and radiology results, and uploaded report files (PDFs, images, PACS).
      const s = await requirePatient(env, body.session);
      await ensureCard(env, s.uid, s.user);
      const visits = await listDocs(env, "visits", "json_extract(data, '$.patient.id') = ?", [s.uid]);
      const ids = visits.map((v) => v.id);
      const orders = [];
      for (const v of visits) for (const o of await listDocs(env, "orders", "json_extract(data, '$.visitId') = ?", [v.id])) if (o.status === "reported") orders.push({ id: o.id, test: o.test, modality: o.modality || "Lab", date: o.date, result: o.result || "", impression: o.impression || "", at: o.reportedAt || 0 });
      const ad = await listDocs(env, "admissions", "json_extract(data, '$.patient.id') = ?", [s.uid]);
      for (const a of ad) for (const o of await listDocs(env, "orders", "json_extract(data, '$.visitId') = ?", ["ip:" + a.id])) if (o.status === "reported") orders.push({ id: o.id, test: o.test, modality: o.modality || "Lab", date: o.date, result: o.result || "", impression: o.impression || "", at: o.reportedAt || 0 });
      const files = (await D.prepare("SELECT id, json_extract(data, '$.name') AS name, json_extract(data, '$.type') AS type, json_extract(data, '$.at') AS at FROM docs WHERE coll = 'files' AND json_extract(data, '$.patientId') = ?").bind(s.uid).all()).results || [];
      const dis = ad.filter((a) => a.dischargeSummary && a.dischargeSummary.final).map((a) => ({ no: a.no, admitted: a.admittedAt || 0, discharged: a.dischargedAt || 0, fields: a.dischargeSummary.fields || {} }));
      return json({ card: s.user.card, orders: orders.sort((a, b) => b.at - a.at), files: files.sort((a, b) => b.at - a.at), discharges: dis, visits: ids.length });
    }

    case "/api/patient/me": {
      const s = await requirePatient(env, body.session);
      if (!s.user.card) await ensureCard(env, s.uid, s.user);
      const appts = (await D.prepare("SELECT * FROM appointments WHERE patient_id = ? OR (patient_id IS NULL AND phone = ? AND lower(name) = lower(?)) ORDER BY date DESC, time DESC LIMIT 30")
        .bind(s.uid, phoneProven(s.user) ? s.user.phone : "-", s.user.name).all()).results || [];
      const bills = (await listDocs(env, "bills", "json_extract(data, '$.patient.id') = ?", [s.uid])).filter((b) => b.status !== "cancelled")
        .sort((a, b) => b.created - a.created).slice(0, 50).map((b) => ({ id: b.id, no: b.no, dept: b.dept, deptName: b.deptName, date: b.date, total: b.total, paid: b.paid, balance: b.balance, status: b.status, items: b.items.map((i) => ({ desc: i.desc, qty: i.qty, amount: i.amount })) }));
      return json({ patient: publicPatient(s.uid, s.user), visits: await patientHistory(env, s.uid), appointments: appts.map(publicAppt), bills });
    }

    case "/api/patient/update": {
      const s = await requirePatient(env, body.session);
      const p = s.user;
      if ("name" in body) p.name = clean(body.name, 60) || p.name;
      if ("age" in body) p.age = clean(body.age, 3);
      if ("sex" in body) p.sex = clean(body.sex, 10);
      if ("address" in body) p.address = clean(body.address, 200);
      if ("phone" in body) { const ph = digits(body.phone); if (ph && ph.length !== 10) throw new HttpError(400, "Enter a 10-digit mobile number"); if (ph !== p.phone) { if (p.phoneOk === undefined) p.phoneOk = phoneProven(p) ? p.phone : ""; p.phone = ph; } }
      if (body.aadhaar) {
        const n = normAadhaar(body.aadhaar);
        const old = await patientByAadhaar(env, n);
        if (old && old.id !== s.uid) throw new HttpError(409, "This Aadhaar number is already linked to another Patient ID");
        p.aadhaarKey = await aadhaarKey(env, n); p.aadhaarLast4 = n.slice(-4);
      }
      if ("email" in body) p.email = validEmail(body.email);
      if ("abha" in body) p.abha = validAbha(body.abha);
      if ("abhaAddress" in body) p.abhaAddress = validAbhaAddr(body.abhaAddress);
      if (!p.phone && !p.aadhaarKey) throw new HttpError(400, "Keep a mobile number or an Aadhaar number");
      await putDoc(env, "patients", s.uid, p);
      return json({ patient: publicPatient(s.uid, p) });
    }

    // ----- staff: patient registry -----
    case "/api/patients/register": {
      const me = await requireUser(env, body.session, ["staff", "doctor", "billing"]);
      try {
        const r = await createPatient(env, body, me.user.username || me.role, body.password ? body.password : "");
        return json({ patient: publicPatient(r.id, r.p) });
      } catch (e) {
        if (e.existing) throw new HttpError(409, `This Aadhaar number is already registered as ${e.existing}`);
        throw e;
      }
    }

    case "/api/patients/search": {
      await requireUser(env, body.session, ["staff", "doctor", "pharmacy", "lab", "diagnostics", "billing"]);
      const q = String(body.q || "").trim();
      let list = [];
      if (q.length >= 2) {
        list = await patientsForLogin(env, q);
        if (!list.length && !/\d/.test(q)) list = await listDocs(env, "patients", "lower(json_extract(data, '$.name')) LIKE ?", [q.toLowerCase().replace(/[%_]/g, "") + "%"]);
      }
      return json({ patients: list.slice(0, 30).map((p) => publicPatient(p.id, p)) });
    }

    case "/api/patients/get": {
      await requireUser(env, body.session, ["staff", "doctor", "billing"]);
      const id = String(body.id || "").toUpperCase();
      const p = await getDoc(env, "patients", id);
      if (!p) throw new HttpError(404, "Patient not found");
      return json({ patient: publicPatient(id, p), visits: await patientHistory(env, id) });
    }

    case "/api/patients/update": {
      await requireUser(env, body.session, ["staff", "doctor", "billing"]);
      const id = String(body.id || "").toUpperCase();
      const p = await getDoc(env, "patients", id);
      if (!p) throw new HttpError(404, "Patient not found");
      const x = body.patient || {};
      if (x.name) p.name = clean(x.name, 60);
      for (const k of ["age", "sex"]) if (k in x) p[k] = clean(x[k], k === "age" ? 3 : 10);
      if ("address" in x) p.address = clean(x.address, 200);
      if ("phone" in x) { const ph = digits(x.phone); if (ph && ph.length !== 10) throw new HttpError(400, "Enter a 10-digit mobile number"); p.phone = ph; p.phoneOk = ph; } // typed by the desk
      if (x.aadhaar) {
        const n = normAadhaar(x.aadhaar);
        const old = await patientByAadhaar(env, n);
        if (old && old.id !== id) throw new HttpError(409, `This Aadhaar number is already registered as ${old.id}`);
        p.aadhaarKey = await aadhaarKey(env, n); p.aadhaarLast4 = n.slice(-4);
      }
      if ("email" in x) p.email = validEmail(x.email);
      if ("abha" in x) p.abha = validAbha(x.abha);
      if ("abhaAddress" in x) p.abhaAddress = validAbhaAddr(x.abhaAddress);
      if (x.password) { p.passHash = await hashPassword(validPassword(x.password)); p.ver = (p.ver || 0) + 1; }
      if (!p.card) p.card = await makeCardId(env, p);
      await putDoc(env, "patients", id, p);
      return json({ patient: publicPatient(id, p) });
    }

    case "/api/doctor/appointments": {
      await requireStaff(env, body.session, ["doctor"]);
      const date = String(body.date || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "Invalid date");
      const rows = (await D.prepare("SELECT * FROM appointments WHERE date = ? ORDER BY time").bind(date).all()).results || [];
      return json({ appointments: rows.map(publicAppt) });
    }

    case "/api/doctor/status": {
      await requireStaff(env, body.session, ["doctor"]);
      if (!STATUSES.includes(body.status)) throw new HttpError(400, "Invalid status");
      await D.prepare("UPDATE appointments SET status = ? WHERE id = ?").bind(body.status, String(body.id || "")).run();
      return json({ ok: true });
    }

    // ----- video teleconsult -----
    case "/api/tele/token": {
      if (!liveKitReady(env)) throw new HttpError(500, "Video is not set up: add LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET");
      if (body.session) {
        // Doctor: host of the teleconsult
        const me = await requireUser(env, body.session, ["doctor"]);
        const a = await D.prepare("SELECT * FROM appointments WHERE id = ?").bind(String(body.id || "")).first();
        if (!a || a.mode !== "tele") throw new HttpError(404, "Teleconsult not found");
        const room = await ensureRoom(env, a);
        if (["booked", "arrived"].includes(a.status)) await D.prepare("UPDATE appointments SET status = 'in-call' WHERE id = ?").bind(a.id).run();
        const name = me.user.name || "Doctor";
        const identity = `dr-${slug(name)}-${randomFrom("abcdefghijkmnpqrstuvwxyz23456789", 5)}`;
        const token = await issueToken(env, { room, name, identity, role: "host" });
        return json({ url: env.LIVEKIT_URL, token, identity, role: "host", room, title: `Teleconsult · ${a.name}` });
      }
      // Patient: waits until the doctor admits them
      await rateLimit(env, request, "tele", 30, 15);
      const a = await D.prepare("SELECT * FROM appointments WHERE code = ? AND phone = ? AND mode = 'tele' ORDER BY created_at DESC LIMIT 1")
        .bind(digits(body.code, 6), digits(body.phone)).first();
      if (!a) throw new HttpError(404, "No teleconsult found for that code and mobile number");
      if (["completed", "cancelled", "no-show"].includes(a.status)) throw new HttpError(410, "This teleconsult has ended");
      const room = await ensureRoom(env, a);
      let identity = typeof body.identity === "string" && ID_RE.test(body.identity)
        ? body.identity : `pt-${slug(a.name)}-${randomFrom("abcdefghijkmnpqrstuvwxyz23456789", 5)}`;
      let role = "waiting";
      if (body.identity) {
        const info = await getParticipant(env, room, identity);
        if (info && roleOf(info) === "guest") role = "guest";
      }
      const token = await issueToken(env, { room, name: a.name, identity, role });
      return json({ url: env.LIVEKIT_URL, token, identity, role, room, title: "Teleconsult with your doctor" });
    }

    case "/api/meet/admit":
    case "/api/meet/remove":
    case "/api/meet/mute":
    case "/api/meet/end": {
      await requireStaff(env, body.session, ["doctor"]);
      const room = String(body.room || "");
      if (!ROOM_RE.test(room)) throw new HttpError(400, "Invalid room");
      const identity = String(body.identity || "");
      const action = path.split("/").pop();
      if (action !== "end" && !ID_RE.test(identity)) throw new HttpError(400, "Invalid participant");
      if (action === "admit") {
        await roomService(env, "UpdateParticipant", { room, identity, metadata: JSON.stringify({ role: "guest" }) }, room);
      } else if (action === "remove") {
        await roomService(env, "RemoveParticipant", { room, identity }, room);
      } else if (action === "mute") {
        const info = await getParticipant(env, room, identity);
        const tracks = (info?.tracks || []).filter((t) => t.type === "AUDIO" || t.type === 0 || t.source === "MICROPHONE" || t.source === 2);
        for (const t of tracks) if (!t.muted) await roomService(env, "MutePublishedTrack", { room, identity, track_sid: t.sid, muted: true }, room);
      } else {
        await roomService(env, "DeleteRoom", { room }, room);
        await D.prepare("UPDATE appointments SET status = 'completed' WHERE room = ? AND status = 'in-call'").bind(room).run();
      }
      return json({ ok: true });
    }

    // ----- patient check-in: AI interview -----
    case "/api/checkin/next": {
      // Open to the check-in tablet without a sign-in, so limit it (each call costs AI credit).
      if (!body.patientSession) await rateLimit(env, request, "ask", 150, 60);
      const lang = Object.hasOwn(LANG_NAMES, String(body.lang)) ? body.lang : "en";
      const turns = Array.isArray(body.turns) ? body.turns.slice(-60) : [];
      const msgs = [{ role: "system", content: intakeRules(lang, clean(body.age, 3), clean(body.sex, 10)) }];
      msgs.push({ role: "user", content: "Begin the interview now with the first question." });
      for (const t of turns) {
        if (t && (t.role === "user" || t.role === "assistant")) msgs.push({ role: t.role, content: clean(t.content, 1500) });
      }
      const r = await chatOpenAI(env, msgs, true);
      return json(r.json || {});
    }

    case "/api/complaints/master": {
      // Public, for the check-in tablet: the system-wise list with the patient's language beside the English.
      const lang = Object.hasOwn(LANG_NAMES, String(body.lang)) ? body.lang : "en";
      if (lang !== "en") await rateLimit(env, request, "ccmaster", 60, 60);
      const tr = await ccTranslated(env, lang).catch(() => null);
      let k = 0;
      const systems = CC_MASTER.map((s, si) => ({ id: s.id, icon: s.icon, name: s.name, local: tr?.names?.[si] || s.name, sex: s.sex || "", minAge: s.minAge || 0, maxAge: s.maxAge || 0,
        items: s.items.map((t) => ({ en: t, local: tr?.items?.[k++] || t, syn: CC_SYNONYMS[t] || "" })) }));
      return json({ version: CC_VERSION, lang, systems });
    }

    case "/api/checkin/finish": {
      if (!body.patientSession) await rateLimit(env, request, "checkin", 30, 60);
      const p = body.patient || {};
      const name = clean(p.name, 60);
      if (!name) throw new HttpError(400, "Enter the patient's name");
      const lang = Object.hasOwn(LANG_NAMES, String(body.lang)) ? body.lang : "en";
      const qa = (Array.isArray(body.qa) ? body.qa : []).slice(0, 60).map((x) => ({ q: clean(x?.q, 600), a: clean(x?.a, 600) }));
      let caseSheet = null;
      try { caseSheet = (await askOpenAI(env, caseSheetPrompt(qa, clean(p.age, 3), clean(p.sex, 10), lang), true, DOCTOR_SYSTEM, name.split(/\s+/).concat(name))).json || null; } catch { caseSheet = null; }
      const { date } = clinicNow(env);
      const today = (await D.prepare("SELECT data FROM docs WHERE coll = 'visits' AND json_extract(data, '$.date') = ?").bind(date).all()).results || [];
      const token = today.reduce((m, r) => Math.max(m, Number(JSON.parse(r.data).token) || 0), 0) + 1;
      // Link the visit to a Patient ID: the signed-in patient, a Patient ID with its mobile number,
      // the same name and mobile seen before, or a new registration.
      const phone = digits(p.phone);
      let pid = null, newPatient = false, hideId = false;
      if (body.patientSession) pid = (await requirePatient(env, body.patientSession)).uid;
      if (!pid && p.id) {
        const known = await getDoc(env, "patients", String(p.id).toUpperCase().trim());
        if (known && phone && known.phone === phone) pid = String(p.id).toUpperCase().trim();
      }
      if (!pid && phone) {
        const same = (await listDocs(env, "patients", "json_extract(data, '$.phone') = ?", [phone])).filter((x) => phoneProven(x) && x.name.trim().toLowerCase() === name.toLowerCase());
        if (same.length === 1) pid = same[0].id;
      }
      if (!pid) {
        try { pid = (await createPatient(env, { name, age: p.age, sex: p.sex, phone, aadhaar: p.aadhaar }, "check-in", "")).id; newPatient = true; }
        catch (e) { if (e.existing) { pid = e.existing; hideId = true; } /* otherwise check in without an ID */ }
      }
      const id = crypto.randomUUID();
      const visit = {
        patient: { id: pid || "", name, age: clean(p.age, 3), sex: clean(p.sex, 10), phone }, lang, qa, caseSheet,
        // complaints the patient ticked at check-in; the doctor verifies them in the Complaints tab
        complaints: (Array.isArray(body.complaints) ? body.complaints : []).slice(0, 40).map((c) => ({ id: crypto.randomUUID(), kind: "cc", state: "Present", source: "check-in",
          system: clean(c?.system, 60), complaint: clean(c?.complaint, 120) })).filter((c) => c.complaint),
        urgent: !!body.urgent, status: "waiting", token, date, createdAt: Date.now(), work: null, rx: null,
      };
      await putDoc(env, "visits", id, visit);
      // An Aadhaar match is linked for the doctor, but the Patient ID is not shown to an unsigned caller.
      return json({ id, token, patientId: hideId ? "" : pid || "", newPatient });
    }

    // ----- doctor: OPD visits -----
    case "/api/doctor/visits": {
      await requireStaff(env, body.session, ["doctor"]);
      const date = String(body.date || clinicNow(env).date);
      const rows = (await D.prepare("SELECT id, data FROM docs WHERE coll = 'visits' AND json_extract(data, '$.date') = ? ORDER BY updated DESC").bind(date).all()).results || [];
      // Emergency queue first, then by token.
      const list = rows.map((r) => visitSummary(r.id, JSON.parse(r.data))).sort((a, b) => (b.urgent ? 1 : 0) - (a.urgent ? 1 : 0) || (a.token || 0) - (b.token || 0));
      return json({ visits: list });
    }

    case "/api/doctor/visit": {
      await requireStaff(env, body.session, ["doctor"]);
      const v = await getDoc(env, "visits", String(body.id || ""));
      if (!v) throw new HttpError(404, "Visit not found");
      const history = v.patient?.id ? (await patientHistory(env, v.patient.id)).filter((h) => h.id !== body.id).slice(0, 10) : [];
      return json({ id: body.id, visit: v, history });
    }

    case "/api/doctor/visit/save": {
      const me = await requireUser(env, body.session, ["doctor"]);
      const id = String(body.id || "");
      const v = await getDoc(env, "visits", id);
      if (!v) throw new HttpError(404, "Visit not found");
      const patch = body.patch || {};
      const wasStatus = v.status, rxText = (x) => JSON.stringify([x?.dx || "", x?.items || [], x?.advice || [], x?.review || ""]);
      const rxChanged = "rx" in patch && rxText(v.rx) !== rxText(patch.rx), issued = ["sent", "dispensed"].includes(wasStatus);
      if (rxChanged && issued) { await keepOld(env, v, "rx", me, ["rx", "status", "doctor", "dispensedAt"]); v.rxVersions = (v.rxVersions || 0) + 1; }
      for (const k of ["work", "rx", "caseSheet"]) if (k in patch) v[k] = patch[k];
      if (Array.isArray(patch.bodyMap)) v.bodyMap = patch.bodyMap.slice(0, 60).map((m) => ({ view: m.view === "back" ? "back" : "front", x: Math.max(0, Math.min(200, +m.x || 0)), y: Math.max(0, Math.min(436, +m.y || 0)), t: Math.max(0, Math.min(9, parseInt(m.t) || 0)), region: clean(m.region, 80), size: clean(m.size, 12), note: clean(m.note, 300) }));
      if (patch.voice) v.voice = { text: clean(patch.voice.text, 20000), at: Date.now(), by: me.user.name };
      if (patch.rx && me.uid !== "pin") v.doctor = { id: me.uid, name: me.user.name, qual: me.user.qual || "", reg: me.user.reg || "" };
      if (["waiting", "consult", "sent", "dispensed", "done"].includes(patch.status)) v.status = patch.status;
      if ("rx" in patch && ["sent", "dispensed"].includes(v.status)) {
        // Going to the pharmacy: stop at a recorded allergy unless the doctor gives a reason (kept with the visit).
        const passed = new Set((v.rxOverrides || []).flatMap((o) => o.drugs || []));
        const al = allergyNotes(await patientAllergy(env, v.patient?.id), v.caseSheet?.past?.allergies);
        const hits = (Array.isArray(v.rx?.items) ? v.rx.items : []).flatMap((i) => allergyHits(String(i?.generic || ""), al).map((h) => ({ ...h, drug: String(i.generic).toLowerCase().trim() }))).filter((h) => h.level === "direct" && !passed.has(h.drug));
        const reason = clean(body.override, 500);
        if (hits.length && reason.length < 3) throw allergyStop(hits);
        if (reason) v.rxOverrides = (v.rxOverrides || []).concat([{ at: Date.now(), by: me.user.name || me.role, reason, drugs: hits.map((h) => h.drug), warnings: hits.map((h) => h.msg).concat((Array.isArray(body.warnings) ? body.warnings : []).slice(0, 20).map((x) => clean(x, 300))) }]).slice(-30);
      }
      if (JSON.stringify(v).length > 900000) throw new HttpError(413, "This case sheet is too large to save");
      await putDoc(env, "visits", id, v);
      if (rxChanged && wasStatus === "dispensed") await notify(env, { to: "role:pharmacy", title: "Prescription changed after dispensing", body: `${v.patient?.name || ""} · token ${v.token} · by ${me.user.name || me.role}`, link: "" });
      return json({ ok: true, status: v.status });
    }

    // ----- investigation orders: lab and diagnostics -----
    case "/api/orders/create": {
      await requireStaff(env, body.session, ["doctor"]);
      const admissionId = String(body.admissionId || "");
      const visitId = admissionId ? "ip:" + admissionId : String(body.visitId || "");
      const v = admissionId ? await getDoc(env, "admissions", admissionId) : await getDoc(env, "visits", visitId);
      if (!v) throw new HttpError(404, "Visit not found");
      if (admissionId) v.token = v.no;
      const existing = (await listDocs(env, "orders", "json_extract(data, '$.visitId') = ?", [visitId])).filter((o) => !admissionId || o.date === clinicNow(env).date);
      const have = new Set(existing.map((o) => o.test.toLowerCase()));
      const { date } = clinicNow(env);
      const made = [];
      for (const t of (Array.isArray(body.tests) ? body.tests : []).slice(0, 30)) {
        const test = clean(t, 120);
        if (!test || have.has(test.toLowerCase())) continue;
        const c = classifyTest(test);
        const o = { visitId, patient: { id: v.patient?.id || "", name: v.patient?.name || "", age: v.patient?.age || "", sex: v.patient?.sex || "" }, token: v.token,
          test, kind: c.kind, modality: c.modality, status: "ordered", date, orderedAt: Date.now(), result: "", impression: "" };
        const id = crypto.randomUUID();
        await putDoc(env, "orders", id, o);
        have.add(test.toLowerCase()); made.push(Object.assign({ id }, o));
      }
      return json({ created: made.length, orders: made });
    }

    case "/api/orders/list": {
      const role = await requireStaff(env, body.session, ["doctor", "lab", "diagnostics"]);
      let list;
      if (body.visitId) list = await listDocs(env, "orders", "json_extract(data, '$.visitId') = ?", [String(body.visitId)]);
      else {
        const kind = role === "lab" ? "lab" : role === "diagnostics" ? "imaging" : (body.kind === "imaging" ? "imaging" : "lab");
        const since = addDays(clinicNow(env).date, -7);
        list = await listDocs(env, "orders", "json_extract(data, '$.kind') = ? AND json_extract(data, '$.date') >= ?", [kind, since]);
        list = list.filter((o) => o.status !== "reported" || o.date === clinicNow(env).date);
      }
      list.sort((a, b) => (a.orderedAt || 0) - (b.orderedAt || 0));
      return json({ orders: list });
    }

    case "/api/orders/update": {
      const me = await requireUser(env, body.session, ["lab", "diagnostics"]);
      const id = String(body.id || "");
      const o = await getDoc(env, "orders", id);
      if (!o) throw new HttpError(404, "Order not found");
      const st = String(body.status || "");
      if (!["ordered", "collected", "scheduled", "reported"].includes(st)) throw new HttpError(400, "Invalid status");
      const before = o.status === "reported";
      if (before && st !== "reported") throw new HttpError(409, "This test is already reported. Send a corrected report instead.");
      o.status = st;
      let alert = null;
      if (st === "collected" || st === "scheduled") o[st + "At"] = Date.now();
      if (st === "reported") {
        const result = clean(body.result, 6000), impression = clean(body.impression, 2000);
        if (!result && !impression) throw new HttpError(400, "Enter the report first");
        const corrected = before && (result !== o.result || impression !== o.impression);
        if (corrected) { await keepOld(env, o, "report", me, ["result", "impression", "reportedAt", "reportedBy", "critical"]); o.versions = (o.versions || 0) + 1; }
        o.result = result; o.impression = impression;
        o.reportedAt = Date.now(); o.reportedBy = me.user.name || me.role;
        // Critical values: read every number in the report, or the bare number of a single test.
        const vals = parseLabText(result);
        if (!vals.length && /^\s*-?[\d.,]+\s*\S{0,14}\s*$/.test(result)) vals.push({ test: o.test, value: result.match(/-?[\d.,]+/)[0], unit: result.replace(/^\s*-?[\d.,]+\s*/, "").trim() });
        o.critical = o.kind === "imaging" ? [] : vals.map((x) => compareLab(x.test, x.value, x.unit, o.patient?.sex)).filter((c) => c.flag === "critical").map((c) => `${c.name} ${c.value} ${c.unit || c.stdUnit}`.trim());
        if (body.critical && !o.critical.length) o.critical = ["Marked critical by " + o.reportedBy];
        alert = { corrected };
      }
      await putDoc(env, "orders", id, o);
      if (alert) {
        const crit = o.critical.length > 0, link = o.visitId?.startsWith("ip:") ? "ip-" + o.visitId.slice(3) : "v-" + o.visitId, who = `${o.patient?.name || ""} (${o.patient?.id || ""})`;
        // A corrected report replaces any earlier critical alert for the same test.
        if (alert.corrected) for (const n of await listDocs(env, "notifications", "json_extract(data, '$.orderId') = ?", [id])) if (n.critical && !n.ack) await mutateDoc(env, "notifications", n.id, (x) => { x.ack = { by: "Corrected report sent", at: Date.now() }; });
        const msg = { title: `${crit ? "CRITICAL" : alert.corrected ? "Corrected report" : "Report ready"}: ${o.test}`, body: (crit ? o.critical.join(", ") + " · " : "") + who + (alert.corrected ? " · corrected report" : ""), link, critical: crit, orderId: id };
        await notify(env, { to: "role:doctor", ...msg });
        if (crit && o.visitId?.startsWith("ip:")) await notify(env, { to: "role:staff", ...msg, critical: false });
      }
      return json({ ok: true, critical: o.critical || [] });
    }

    // ----- pharmacy -----
    case "/api/pharmacy/stock": {
      await requireStaff(env, body.session, ["pharmacy", "doctor"]);
      const list = (await listDocs(env, "stock")).sort((a, b) => a.generic.localeCompare(b.generic));
      return json({ stock: list });
    }

    case "/api/pharmacy/stock/save": {
      await requireStaff(env, body.session, ["pharmacy"]);
      const items = Array.isArray(body.items) ? body.items.slice(0, 500) : [body.item || {}];
      let n = 0;
      for (const it of items) {
        const generic = clean(it.generic, 120);
        if (!generic) continue;
        const id = typeof it.id === "string" && ID_RE.test(it.id) ? it.id : crypto.randomUUID();
        const old = (await getDoc(env, "stock", id)) || {};
        await putDoc(env, "stock", id, Object.assign(old, { generic, brand: clean(it.brand, 80), form: clean(it.form, 20) || "Tab", strength: clean(it.strength, 40), stock: Math.max(0, Math.floor(Number(it.stock) || 0)), price: Math.max(0, money(it.price)),
          category: it.category === "non-drug" ? "non-drug" : (it.category === "drug" ? "drug" : old.category || "drug"), reorder: it.reorder !== undefined ? Math.max(0, Math.floor(Number(it.reorder) || 0)) : (old.reorder ?? 10) }));
        n++;
      }
      return json({ saved: n });
    }

    case "/api/pharmacy/stock/delete": {
      await requireStaff(env, body.session, ["pharmacy"]);
      await D.prepare("DELETE FROM docs WHERE coll = 'stock' AND id = ?").bind(String(body.id || "")).run();
      return json({ ok: true });
    }

    case "/api/pharmacy/queue": {
      await requireStaff(env, body.session, ["pharmacy"]);
      const since = addDays(clinicNow(env).date, -2);
      const list = (await listDocs(env, "visits", "json_extract(data, '$.status') IN ('sent', 'dispensed') AND json_extract(data, '$.date') >= ?", [since]))
        .map((v) => ({ id: v.id, token: v.token, date: v.date, status: v.status, patient: v.patient, rx: v.rx, dispensedAt: v.dispensedAt || null, billId: v.pharmacyBillId || "" }))
        .sort((a, b) => (a.status === b.status ? (b.rx?.sentAt || 0) - (a.rx?.sentAt || 0) : a.status === "sent" ? -1 : 1));
      return json({ queue: list });
    }

    case "/api/pharmacy/dispense": {
      await requireStaff(env, body.session, ["pharmacy"]);
      const id = String(body.id || "");
      const v = await getDoc(env, "visits", id);
      if (!v) throw new HttpError(404, "Prescription not found");
      if (v.status === "dispensed") return json({ ok: true });
      if (v.status !== "sent" || !v.rx?.items?.length) throw new HttpError(409, "The doctor has not sent a prescription for this visit");
      v.status = "dispensed"; v.dispensedAt = Date.now();
      await putDoc(env, "visits", id, v);
      return json({ ok: true });
    }

    // ----- nursing: OPD triage vitals -----
    case "/api/nurse/queue": {
      await requireStaff(env, body.session, ["staff"]);
      const { date } = clinicNow(env);
      const list = (await listDocs(env, "visits", "json_extract(data, '$.date') = ?", [date]))
        .map((v) => Object.assign(visitSummary(v.id, v), { triage: v.triage || null }))
        .sort((a, b) => (a.token || 0) - (b.token || 0));
      return json({ visits: list });
    }

    case "/api/nurse/vitals": {
      await requireStaff(env, body.session, ["staff"]);
      const id = String(body.id || "");
      const v = await getDoc(env, "visits", id);
      if (!v) throw new HttpError(404, "Patient not found");
      const vit = {};
      for (const k of ["bp", "pulse", "temp", "spo2", "rr", "rbs", "weight", "height"]) vit[k] = clean(body.vitals?.[k], 12);
      v.triage = { vitals: vit, note: clean(body.note, 500), at: Date.now() };
      if (typeof body.urgent === "boolean") v.urgent = body.urgent;
      await putDoc(env, "visits", id, v);
      return json({ ok: true });
    }

    // ----- admin -----
    case "/api/admin/overview": {
      await requireStaff(env, body.session, ["admin"]);
      const { date } = clinicNow(env);
      const visits = await listDocs(env, "visits", "json_extract(data, '$.date') = ?", [date]);
      const orders = await listDocs(env, "orders", "json_extract(data, '$.date') = ?", [date]);
      const appts = (await D.prepare("SELECT mode, status FROM appointments WHERE date = ?").bind(date).all()).results || [];
      const stock = await listDocs(env, "stock");
      const users = await listDocs(env, "users");
      const pc = await D.prepare("SELECT COUNT(*) AS n FROM docs WHERE coll = 'patients'").first();
      const count = (arr, f) => arr.filter(f).length;
      return json({
        date, accountsReady: await accountsReady(env),
        people: { patients: pc?.n || 0, logins: count(users, (u) => u.active !== false) },
        opd: { checkedIn: visits.length, waiting: count(visits, (v) => v.status === "waiting"), prescribed: count(visits, (v) => v.status === "sent" || v.status === "dispensed"), urgent: count(visits, (v) => v.urgent) },
        appointments: { total: count(appts, (a) => a.status !== "cancelled"), tele: count(appts, (a) => a.mode === "tele" && a.status !== "cancelled") },
        lab: { pending: count(orders, (o) => o.kind === "lab" && o.status !== "reported"), reported: count(orders, (o) => o.kind === "lab" && o.status === "reported") },
        diagnostics: { pending: count(orders, (o) => o.kind === "imaging" && o.status !== "reported"), reported: count(orders, (o) => o.kind === "imaging" && o.status === "reported") },
        billing: await (async () => {
          const bills = (await listDocs(env, "bills", "json_extract(data, '$.date') = ?", [date])).filter((b) => b.status !== "cancelled" && b.status !== "to-ip" && b.status !== "on-ip-bill");
          const sum = (f) => money(bills.filter(f).reduce((x, b) => x + b.total, 0));
          const paid = money(bills.reduce((x, b) => x + (b.payments || []).filter((p) => p.mode !== "Advance").reduce((y, p) => y + p.amount, 0), 0));
          const inpatients = (await listDocs(env, "admissions", "json_extract(data, '$.status') = 'admitted'")).length;
          return { billed: sum(() => true), collected: paid, pharmacy: sum((b) => b.dept === "pharmacy"), lab: sum((b) => b.dept === "lab"), diagnostics: sum((b) => b.dept === "diagnostics"), opd: sum((b) => b.dept === "opd"), ip: sum((b) => b.dept === "ip"), inpatients };
        })(),
        pharmacy: { toDispense: count(visits, (v) => v.status === "sent"), dispensed: count(visits, (v) => v.status === "dispensed"), outOfStock: count(stock, (x) => !x.stock) },
      });
    }

    // ----- simple records -----
    case "/api/rec/list": {
      const coll = String(body.coll || ""), cfg = REC[coll];
      if (!cfg) throw new HttpError(400, "Unknown list");
      await requireUser(env, body.session, [...new Set([...cfg.read, ...cfg.write])]);
      if (cfg.feature) await needFeature(env, cfg.feature);
      let list;
      const f = body.where && typeof body.where === "object" ? Object.entries(body.where).slice(0, 3) : [];
      if (f.length) list = await listDocs(env, coll, f.map(([k]) => `json_extract(data, '$.${k.replace(/[^\w.]/g, "")}') = ?`).join(" AND "), f.map(([, v]) => v));
      else list = await listDocs(env, coll);
      if (body.from) list = list.filter((x) => (x.date || "") >= body.from && (!body.to || (x.date || "") <= body.to));
      return json({ items: list.sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.created || 0) - (a.created || 0)).slice(0, 1000) });
    }

    case "/api/rec/save": {
      const coll = String(body.coll || ""), cfg = REC[coll];
      if (!cfg) throw new HttpError(400, "Unknown list");
      const me = await requireUser(env, body.session, cfg.write.length ? cfg.write : ["admin"]);
      if (cfg.feature) await needFeature(env, cfg.feature);
      const data = sanitize(body.item || {});
      if (JSON.stringify(data).length > 60000) throw new HttpError(400, "Too much data in one record");
      const id = typeof body.id === "string" && ID_RE.test(body.id) ? body.id : crypto.randomUUID();
      const old = (await getDoc(env, coll, id)) || { created: Date.now(), createdBy: me.user.name || me.role };
      const prior = Object.assign({}, old); // as saved, before this edit
      if (KEEP.has(coll)) await keepOld(env, old, "edit", me);
      const doc = Object.assign(old, data, { updated: Date.now(), updatedBy: me.user.name || me.role });
      if (!doc.date) doc.date = clinicNow(env).date;
      if (coll === "claims" && !doc.no) doc.no = await nextNo(env, "claim", "CLM");
      if (coll === "homevisits" && !doc.no) doc.no = await nextNo(env, "hv", "HV");
      if (coll === "camps" && !doc.no) doc.no = await nextNo(env, "camp", "CAMP");
      if (coll === "er" && !doc.no) doc.no = await nextNo(env, "er", "ER");
      if (coll === "births" && !doc.no) doc.no = await nextNo(env, "birth", "BR");
      if (coll === "deaths" && !doc.no) doc.no = await nextNo(env, "death", "DR");
      if (coll === "storeitems") { // stock only changes through /api/store/move and /api/store/issue
        if (!prior.updatedBy) doc.stock = Math.max(0, Number(data.stock) || 0); else doc.stock = Number(prior.stock) || 0;
        doc.reorder = Math.max(0, Number(doc.reorder) || 0);
      }
      if (coll === "indents") {
        if (!prior.role) doc.role = me.role;
        if (prior.status && prior.status !== "requested") throw new HttpError(409, "This requisition has already been " + prior.status);
        if (!doc.no) doc.no = await nextNo(env, "indent", "IND");
        doc.status = data.status === "cancelled" ? "cancelled" : "requested";
        delete doc.issued; delete doc.issuedBy; delete doc.issuedAt;
        doc.lines = (Array.isArray(doc.lines) ? doc.lines : []).slice(0, 50).map((l) => ({ itemId: clean(l.itemId, 64), name: clean(l.name, 80), unit: clean(l.unit, 20), qty: Math.max(0, Number(l.qty) || 0) })).filter((l) => l.itemId && l.qty > 0);
        if (!doc.lines.length && doc.status !== "cancelled") throw new HttpError(400, "Add at least one item");
      }
      await putDoc(env, coll, id, doc);
      return json({ item: Object.assign({ id }, doc) });
    }

    case "/api/rec/delete": {
      const coll = String(body.coll || ""), cfg = REC[coll];
      if (!cfg) throw new HttpError(400, "Unknown list");
      // Birth and death records are legal records: only the admin can remove one. A copy of anything removed is kept.
      const me = await requireUser(env, body.session, cfg.write.length && !["births", "deaths"].includes(coll) ? cfg.write : ["admin"]);
      const gone = await getDoc(env, coll, String(body.id || ""));
      if (gone) await keepOld(env, gone, "deleted", me);
      await D.prepare("DELETE FROM docs WHERE coll = ? AND id = ?").bind(coll, String(body.id || "")).run();
      return json({ ok: true });
    }

    // ----- general store (Danphe-style inventory): receive, adjust, issue to departments -----
    case "/api/store/move": {
      const me = await requireUser(env, body.session, ["billing"]);
      await needFeature(env, "store");
      const id = String(body.itemId || "");
      const it = await getDoc(env, "storeitems", id);
      if (!it) throw new HttpError(404, "Item not found");
      const type = ["receive", "adjust"].includes(body.type) ? body.type : "";
      if (!type) throw new HttpError(400, "Choose receive or adjust");
      const qty = Number(body.qty) || 0;
      if (type === "receive" && qty <= 0) throw new HttpError(400, "Enter the quantity received");
      const before = Number(it.stock) || 0;
      const after = type === "receive" ? before + qty : Math.max(0, qty);
      it.stock = after; it.updated = Date.now();
      if (type === "receive" && body.rate) it.rate = Math.max(0, Number(body.rate) || 0);
      await putDoc(env, "storeitems", id, it);
      const by = me.user.name || me.role;
      await putDoc(env, "storemoves", crypto.randomUUID(), { date: clinicNow(env).date, created: Date.now(), itemId: id, item: it.name, type, qty: after - before, stock: after,
        supplier: clean(body.supplier, 80), invoice: clean(body.invoice, 40), rate: Math.max(0, Number(body.rate) || 0), note: clean(body.note, 200), by });
      return json({ item: Object.assign({ id }, it) });
    }

    case "/api/store/issue": {
      const me = await requireUser(env, body.session, ["billing"]);
      await needFeature(env, "store");
      const id = String(body.id || "");
      const ind = await getDoc(env, "indents", id);
      if (!ind) throw new HttpError(404, "Requisition not found");
      if (ind.status !== "requested") throw new HttpError(409, "Already " + ind.status);
      const by = me.user.name || me.role, date = clinicNow(env).date;
      if (body.reject) { ind.status = "rejected"; ind.issuedBy = by; ind.issuedAt = Date.now(); ind.note = clean(body.note, 200); await putDoc(env, "indents", id, ind); return json({ indent: Object.assign({ id }, ind) }); }
      const give = {};
      for (const l of Array.isArray(body.lines) ? body.lines.slice(0, 50) : []) give[String(l.itemId || "")] = Math.max(0, Number(l.qty) || 0);
      const issued = [];
      for (const l of ind.lines || []) {
        const want = give[l.itemId] ?? l.qty;
        if (!want) { issued.push({ itemId: l.itemId, name: l.name, qty: 0 }); continue; }
        const it = await getDoc(env, "storeitems", l.itemId);
        if (!it) { issued.push({ itemId: l.itemId, name: l.name, qty: 0 }); continue; }
        const q = Math.min(want, Number(it.stock) || 0);
        it.stock = (Number(it.stock) || 0) - q; it.updated = Date.now();
        await putDoc(env, "storeitems", l.itemId, it);
        if (q) await putDoc(env, "storemoves", crypto.randomUUID(), { date, created: Date.now(), itemId: l.itemId, item: it.name, type: "issue", qty: -q, stock: it.stock, dept: ind.dept, indent: ind.no, by });
        issued.push({ itemId: l.itemId, name: l.name, qty: q });
      }
      ind.issued = issued; ind.issuedBy = by; ind.issuedAt = Date.now();
      ind.status = issued.every((x, i) => x.qty >= (ind.lines[i]?.qty || 0)) ? "issued" : issued.some((x) => x.qty) ? "part issued" : "not available";
      await putDoc(env, "indents", id, ind);
      if (ind.createdBy) await notify(env, { to: "role:" + (ind.role || "staff"), title: "Store requisition " + ind.status, body: ind.no + " · " + ind.dept, link: "store" });
      return json({ indent: Object.assign({ id }, ind) });
    }

    // ----- medical records (MRD): ICD-10 coding of discharged admissions -----
    case "/api/mrd/code": {
      const me = await requireUser(env, body.session, ["doctor", "billing", "staff"]);
      await needFeature(env, "mrd");
      const id = String(body.id || "");
      const a = await getDoc(env, "admissions", id);
      if (!a) throw new HttpError(404, "Admission not found");
      const codes = (Array.isArray(body.codes) ? body.codes : []).slice(0, 10).map((c) => ({ code: clean(c.code, 12).toUpperCase(), desc: clean(c.desc, 160), type: c.type === "secondary" ? "secondary" : "principal" })).filter((c) => c.code || c.desc);
      a.mrd = { codes, procedures: clean(body.procedures, 400), outcome: clean(body.outcome, 40), fileNo: clean(body.fileNo, 30), at: Date.now(), by: me.user.name || me.role };
      await putDoc(env, "admissions", id, a);
      return json({ mrd: a.mrd });
    }

    // ----- pharmacy: purchases, batches, alerts -----
    case "/api/pharmacy/purchase": {
      const me = await requireUser(env, body.session, ["pharmacy"]);
      await needFeature(env, "purchase");
      const items = (Array.isArray(body.items) ? body.items : []).slice(0, 200);
      if (!items.length) throw new HttpError(400, "Add at least one item");
      const stock = await listDocs(env, "stock");
      const lines = [];
      for (const it of items) {
        const generic = clean(it.generic, 120), qty = Math.max(0, Math.floor(Number(it.qty) || 0));
        if (!generic || !qty) continue;
        const strength = clean(it.strength, 40), form = clean(it.form, 20) || "Tab";
        let s = stock.find((x) => x.generic.toLowerCase() === generic.toLowerCase() && (x.strength || "").toLowerCase() === strength.toLowerCase() && (x.form || "").toLowerCase() === form.toLowerCase());
        const id = s ? s.id : crypto.randomUUID();
        s = s || { generic, strength, form, brand: clean(it.brand, 80), stock: 0, price: 0, category: it.category === "non-drug" ? "non-drug" : "drug", reorder: 10, batches: [] };
        delete s.id;
        s.stock = (Number(s.stock) || 0) + qty;
        if (Number(it.mrp) > 0) s.price = money(it.mrp);
        if (it.brand) s.brand = clean(it.brand, 80);
        s.batches = (s.batches || []).concat([{ batch: clean(it.batch, 40), expiry: /^\d{4}-\d{2}(-\d{2})?$/.test(it.expiry || "") ? it.expiry : "", qty, cost: money(it.cost) }]).slice(-50);
        await putDoc(env, "stock", id, s);
        lines.push({ stockId: id, generic, strength, form, batch: clean(it.batch, 40), expiry: clean(it.expiry, 10), qty, cost: money(it.cost), mrp: money(it.mrp), amount: money(qty * (Number(it.cost) || 0)) });
      }
      if (!lines.length) throw new HttpError(400, "Enter the quantity for each item");
      const doc = { supplier: clean(body.supplier, 120), invoice: clean(body.invoice, 60), date: /^\d{4}-\d{2}-\d{2}$/.test(body.date || "") ? body.date : clinicNow(env).date,
        lines, total: money(lines.reduce((x, l) => x + l.amount, 0)), paid: !!body.paid, created: Date.now(), by: me.user.name || me.role, no: await nextNo(env, "purchase", "PUR") };
      const pid = crypto.randomUUID();
      await putDoc(env, "purchases", pid, doc);
      return json({ purchase: Object.assign({ id: pid }, doc) });
    }

    case "/api/pharmacy/purchases": {
      await requireUser(env, body.session, ["pharmacy", "billing"]);
      return json({ purchases: (await listDocs(env, "purchases")).sort((a, b) => b.created - a.created).slice(0, 200) });
    }

    case "/api/pharmacy/alerts": {
      await requireUser(env, body.session, ["pharmacy", "doctor", "billing"]);
      const stock = await listDocs(env, "stock"), today = clinicNow(env).date, soon = addDays(today, 90);
      const low = [], expiring = [], expired = [];
      for (const s of stock) {
        if ((Number(s.stock) || 0) <= (s.reorder ?? 10)) low.push({ id: s.id, name: `${s.form || ""} ${s.generic} ${s.strength || ""}`.trim(), stock: s.stock || 0, reorder: s.reorder ?? 10, category: s.category || "drug" });
        for (const b of s.batches || []) {
          if (!b.expiry || !b.qty) continue;
          const e = b.expiry.length === 7 ? b.expiry + "-28" : b.expiry;
          const row = { id: s.id, name: `${s.form || ""} ${s.generic} ${s.strength || ""}`.trim(), batch: b.batch, expiry: b.expiry, qty: b.qty, value: money(b.qty * (b.cost || 0)) };
          if (e < today) expired.push(row); else if (e <= soon) expiring.push(row);
        }
      }
      expiring.sort((a, b) => a.expiry.localeCompare(b.expiry));
      return json({ low: low.sort((a, b) => a.stock - b.stock), expiring, expired, stock: stock.length });
    }

    // ----- reports -----
    case "/api/reports/sales": {
      await requireUser(env, body.session, ["billing"]);
      await needFeature(env, "reports");
      const today = clinicNow(env).date;
      const from = /^\d{4}-\d{2}-\d{2}$/.test(body.from || "") ? body.from : today.slice(0, 8) + "01", to = /^\d{4}-\d{2}-\d{2}$/.test(body.to || "") ? body.to : today;
      const by = body.groupBy === "month" ? 7 : 10;
      const bills = (await listDocs(env, "bills", "json_extract(data, '$.date') >= ? AND json_extract(data, '$.date') <= ?", [from, to])).filter((b) => b.status !== "cancelled" && b.status !== "to-ip" && b.status !== "on-ip-bill");
      const periods = {}, depts = {}, doctors = {}, branches = {};
      for (const b of bills) {
        const k = b.date.slice(0, by);
        const P = (periods[k] = periods[k] || { period: k, billed: 0, collected: 0, opd: 0, pharmacy: 0, lab: 0, diagnostics: 0, ip: 0 });
        P.billed = money(P.billed + b.total); P.collected = money(P.collected + b.paid); P[b.dept] = money((P[b.dept] || 0) + b.total);
        depts[b.dept] = money((depts[b.dept] || 0) + b.total);
        const br = b.branch || "Main"; branches[br] = money((branches[br] || 0) + b.total);
      }
      // Doctor-wise: patients seen, prescriptions, OPD and linked department revenue
      const visits = await listDocs(env, "visits", "json_extract(data, '$.date') >= ? AND json_extract(data, '$.date') <= ?", [from, to]);
      const vById = Object.fromEntries(visits.map((v) => [v.id, v]));
      for (const v of visits) { const d = v.doctor?.name || "Not recorded"; const D2 = (doctors[d] = doctors[d] || { doctor: d, patients: 0, revenue: 0 }); D2.patients++; }
      for (const b of bills) { const v = b.visitId && vById[b.visitId]; if (v) { const d = v.doctor?.name || "Not recorded"; const D2 = (doctors[d] = doctors[d] || { doctor: d, patients: 0, revenue: 0 }); D2.revenue = money(D2.revenue + b.total); } }
      for (const a of await listDocs(env, "bills", "json_extract(data, '$.dept') = 'ip' AND json_extract(data, '$.date') >= ? AND json_extract(data, '$.date') <= ?", [from, to])) {
        if (a.status === "cancelled") continue; const d = a.doctor || "Not recorded"; const D2 = (doctors[d] = doctors[d] || { doctor: d, patients: 0, revenue: 0 }); D2.revenue = money(D2.revenue + a.total);
      }
      const exps = (await listDocs(env, "expenses")).filter((e) => e.date >= from && e.date <= to);
      const expenses = money(exps.reduce((x, e) => x + (Number(e.amount) || 0), 0));
      const expByCat = {};
      for (const e of exps) expByCat[e.category || "Other"] = money((expByCat[e.category || "Other"] || 0) + (Number(e.amount) || 0));
      const billed = money(bills.reduce((x, b) => x + b.total, 0)), collected = money(bills.reduce((x, b) => x + b.paid, 0));
      const goals = (await listDocs(env, "goals")).filter((g) => g.month && g.month >= from.slice(0, 7) && g.month <= to.slice(0, 7));
      return json({ from, to, billed, collected, expenses, net: money(collected - expenses), byPeriod: Object.values(periods).sort((a, b) => a.period.localeCompare(b.period)), byDept: depts,
        byDoctor: Object.values(doctors).sort((a, b) => b.revenue - a.revenue), byBranch: branches, expByCat, goals, bills: bills.length });
    }

    case "/api/reports/dues": {
      await requireUser(env, body.session, ["billing"]);
      const bills = (await listDocs(env, "bills", "json_extract(data, '$.date') >= ?", [addDays(clinicNow(env).date, -365)])).filter((b) => (b.status === "unpaid" || b.status === "partial") && b.balance > 0.004);
      const now = Date.now();
      const rows = bills.map((b) => ({ id: b.id, no: b.no, dept: b.deptName, date: b.date, patient: b.patient, total: b.total, balance: b.balance, days: Math.floor((now - b.created) / 864e5) })).sort((a, b) => b.days - a.days);
      const ip = [];
      for (const a of await listDocs(env, "admissions", "json_extract(data, '$.status') = 'admitted'")) { const acc = await ipAccount(env, a); if (acc.due > 0) ip.push({ id: a.id, no: a.no, patient: a.patient, ward: a.ward, total: acc.total, advance: acc.advance, due: acc.due }); }
      const age = { "0–30 days": 0, "31–60 days": 0, "61–90 days": 0, "90+ days": 0 };
      for (const r of rows) age[r.days <= 30 ? "0–30 days" : r.days <= 60 ? "31–60 days" : r.days <= 90 ? "61–90 days" : "90+ days"] = money(age[r.days <= 30 ? "0–30 days" : r.days <= 60 ? "31–60 days" : r.days <= 90 ? "61–90 days" : "90+ days"] + r.balance);
      return json({ bills: rows, inpatients: ip, ageing: age, total: money(rows.reduce((x, r) => x + r.balance, 0) + ip.reduce((x, r) => x + r.due, 0)) });
    }

    case "/api/reports/appointments": {
      await requireUser(env, body.session, ["billing", "doctor"]);
      const today = clinicNow(env).date;
      const from = /^\d{4}-\d{2}-\d{2}$/.test(body.from || "") ? body.from : addDays(today, -30), to = /^\d{4}-\d{2}-\d{2}$/.test(body.to || "") ? body.to : today;
      const rows = (await D.prepare("SELECT date, time, mode, status, source FROM appointments WHERE date >= ? AND date <= ?").bind(from, to).all()).results || [];
      const count = (k) => rows.reduce((m, r) => { const v = typeof k === "function" ? k(r) : r[k] || "unknown"; m[v] = (m[v] || 0) + 1; return m; }, {});
      const byDay = count("date"), byHour = count((r) => (r.time || "").slice(0, 2) + ":00"), byWeekday = count((r) => ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(r.date + "T00:00:00Z").getUTCDay()]);
      const done = rows.filter((r) => r.status === "completed").length, noShow = rows.filter((r) => r.status === "no-show").length, cancelled = rows.filter((r) => r.status === "cancelled").length;
      const visits = (await listDocs(env, "visits", "json_extract(data, '$.date') >= ? AND json_extract(data, '$.date') <= ?", [from, to])).length;
      return json({ from, to, total: rows.length, completed: done, noShow, cancelled, noShowRate: rows.length ? Math.round((noShow / rows.length) * 100) : 0,
        byMode: count("mode"), bySource: count((r) => r.source === "patient" ? "Online / QR" : "Desk / phone"), byStatus: count("status"), byDay, byHour, byWeekday, walkIns: visits });
    }

    // ----- bed board -----
    case "/api/beds": {
      await requireUser(env, body.session, ["staff", "doctor", "billing"]);
      await needFeature(env, "ip");
      const wards = (await listDocs(env, "wards")).sort((a, b) => (a.order || 0) - (b.order || 0) || String(a.name).localeCompare(String(b.name)));
      const adm = await listDocs(env, "admissions", "json_extract(data, '$.status') = 'admitted'");
      const used = new Set();
      const out = wards.map((w) => {
        const beds = String(w.beds || "").split(/[,\n]/).map((x) => x.trim()).filter(Boolean).map((bed) => {
          const a = adm.find((x) => String(x.bed || "").trim().toLowerCase() === bed.toLowerCase() && (!w.match || x.ward === w.match || x.ward === w.name));
          if (a) used.add(a.id);
          return { bed, admission: a ? { id: a.id, no: a.no, patient: a.patient, doctor: a.doctor, day: Math.max(1, Math.ceil((Date.now() - a.admittedAt) / 864e5)), reason: a.reason } : null, blocked: (w.blocked || []).includes(bed) };
        });
        return { id: w.id, name: w.name, match: w.match || "", beds, free: beds.filter((b) => !b.admission && !b.blocked).length, occupied: beds.filter((b) => b.admission).length };
      });
      const unassigned = adm.filter((a) => !used.has(a.id)).map((a) => ({ id: a.id, no: a.no, patient: a.patient, ward: a.ward, bed: a.bed }));
      return json({ wards: out, unassigned, totals: { beds: out.reduce((x, w) => x + w.beds.length, 0), occupied: out.reduce((x, w) => x + w.occupied, 0), free: out.reduce((x, w) => x + w.free, 0) } });
    }

    // ----- insurance claims -----
    case "/api/claims/action": {
      const me = await requireUser(env, body.session, ["billing"]);
      await needFeature(env, "insurance");
      const id = String(body.id || "");
      const c = await getDoc(env, "claims", id);
      if (!c) throw new HttpError(404, "Claim not found");
      const steps = { submit: "pre-auth sent", approve: "approved", query: "query", reject: "rejected", enhance: "enhancement sent", final: "final claim sent", settle: "settled", close: "closed" };
      const st = steps[body.action];
      if (!st) throw new HttpError(400, "Unknown step");
      c.status = st;
      const amt = money(body.amount);
      if (body.action === "approve") c.approved = money((c.approved || 0) + amt);
      if (body.action === "settle") {
        c.settled = amt; c.deduction = money(body.deduction); c.utr = clean(body.utr, 60);
        if (c.billId && amt > 0) {
          const b = await getDoc(env, "bills", c.billId);
          if (b && b.status !== "cancelled") { const pay = Math.min(amt, Math.max(0, b.balance)); if (pay > 0) { b.payments.push({ amount: pay, mode: "Insurance", ref: `${c.no} ${c.utr}`.trim(), at: Date.now(), by: me.user.name || me.role }); computeBill(b); await putDoc(env, "bills", c.billId, b); } }
        }
      }
      c.log = (c.log || []).concat([{ step: st, amount: amt, note: clean(body.note, 500), at: Date.now(), by: me.user.name || me.role }]).slice(-50);
      await putDoc(env, "claims", id, c);
      return json({ claim: Object.assign({ id }, c) });
    }

    // ----- notifications -----
    case "/api/notify/list": {
      const s2 = await readSession(env, body.session);
      if (s2.role === "patient") return json({ items: [] });
      const name = s2.user.name || "";
      const list = (await listDocs(env, "notifications", "json_extract(data, '$.at') >= ?", [Date.now() - 14 * 864e5]))
        .filter((n) => n.to === "role:" + s2.role || n.to === "user:" + name || (s2.role === "admin" && n.to.startsWith("role:")))
        .sort((a, b) => b.at - a.at).slice(0, 60).map((n) => ({ id: n.id, title: n.title, body: n.body, link: n.link, at: n.at, read: (n.readBy || []).includes(s2.uid), critical: !!n.critical, ack: n.ack || null }));
      return json({ items: list, unread: list.filter((n) => !n.read).length });
    }

    case "/api/notify/read": {
      const s2 = await readSession(env, body.session);
      const ids = Array.isArray(body.ids) ? body.ids.slice(0, 100) : [];
      for (const id of ids) { const n = await getDoc(env, "notifications", String(id)); if (n && !(n.readBy || []).includes(s2.uid)) { n.readBy = (n.readBy || []).concat([s2.uid]).slice(-200); await putDoc(env, "notifications", String(id), n); } }
      return json({ ok: true });
    }

    case "/api/critical/ack": {
      // A critical result stays on the doctor's screen until a doctor confirms seeing it.
      const me = await requireUser(env, body.session, ["doctor"]);
      const n = await getDoc(env, "notifications", String(body.id || ""));
      if (!n || !n.critical) throw new HttpError(404, "Alert not found");
      if (!n.ack) { n.ack = { by: me.user.name || me.role, at: Date.now() }; await putDoc(env, "notifications", String(body.id), n); }
      return json({ ok: true, ack: n.ack });
    }

    case "/api/history/get": {
      // Earlier versions of a prescription, a lab or imaging report, or a discharge summary.
      const K = { rx: ["visits", "rx", ["doctor"]], order: ["orders", "report", ["doctor", "lab", "diagnostics"]], discharge: ["admissions", "discharge", ["doctor"]] }[String(body.kind || "")];
      if (!K) throw new HttpError(400, "Unknown history");
      await requireUser(env, body.session, K[2]);
      return json({ versions: await readHistory(env, K[0], String(body.id || ""), K[1]) });
    }

    // ----- chat with patients -----
    case "/api/chat/threads": {
      await requireUser(env, body.session, ["doctor", "staff", "billing"]);
      await needFeature(env, "chat");
      const msgs = await listDocs(env, "messages", "json_extract(data, '$.at') >= ?", [Date.now() - 90 * 864e5]);
      const t = {};
      for (const m of msgs) { const x = (t[m.patientId] = t[m.patientId] || { patientId: m.patientId, name: m.patientName, last: null, unread: 0 }); if (!x.last || m.at > x.last.at) x.last = { text: m.text, at: m.at, from: m.from }; if (m.from === "patient" && !m.read) x.unread++; }
      return json({ threads: Object.values(t).sort((a, b) => b.last.at - a.last.at) });
    }

    case "/api/chat/get": {
      let pid, who;
      const s2 = await readSession(env, body.session);
      if (s2.role === "patient") { pid = s2.uid; who = "patient"; }
      else { await requireUser(env, body.session, ["doctor", "staff", "billing"]); pid = String(body.patientId || "").toUpperCase(); who = "clinic"; }
      const msgs = (await listDocs(env, "messages", "json_extract(data, '$.patientId') = ?", [pid])).sort((a, b) => a.at - b.at).slice(-200);
      for (const m of msgs) if (!m.read && m.from !== who) { m.read = true; const id = m.id; delete m.id; await putDoc(env, "messages", id, m); m.id = id; }
      return json({ messages: msgs });
    }

    case "/api/chat/send": {
      const s2 = await readSession(env, body.session);
      const text = clean(body.text, 2000);
      if (!text) throw new HttpError(400, "Write a message");
      let pid, name, from, by;
      if (s2.role === "patient") { pid = s2.uid; name = s2.user.name; from = "patient"; by = s2.user.name; }
      else {
        await requireUser(env, body.session, ["doctor", "staff", "billing"]);
        pid = String(body.patientId || "").toUpperCase();
        const p = await getDoc(env, "patients", pid);
        if (!p) throw new HttpError(404, "Patient not found");
        name = p.name; from = "clinic"; by = s2.user.name || s2.role;
      }
      await putDoc(env, "messages", crypto.randomUUID(), { patientId: pid, patientName: name, from, by, text, at: Date.now(), read: false });
      if (from === "patient") await notify(env, { to: "role:staff", title: "New message from a patient", body: `${name}: ${text.slice(0, 120)}`, link: "msg-" + pid });
      return json({ ok: true });
    }

    // ----- files: report photos and PDFs -----
    case "/api/files/upload": {
      const me = await requireUser(env, body.session, ["doctor", "staff", "lab", "diagnostics"]);
      const data = String(body.data || "");
      if (!/^[A-Za-z0-9+/=]+$/.test(data)) throw new HttpError(400, "File data is not valid");
      // Reports go to Cloudflare R2 (binding FILES, 10 GB free) when it is connected; otherwise they fall back to D1,
      // which has only 1 GB for the whole clinic, so the limit there stays small.
      if (env.FILES ? data.length > FILE_MAX_B64 : data.length > 1200000)
        throw new HttpError(400, env.FILES ? "File is too large. Keep it under 5 MB." : "File is too large. Keep it under 850 KB (photos are shrunk automatically).");
      const type = ["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(body.type) ? body.type : "";
      if (!type) throw new HttpError(400, "Only photos (JPG, PNG) and PDF files");
      const id = crypto.randomUUID();
      const stored = env.FILES ? { r2: await putFileR2(env, id, data, type) } : { data };
      const dc = body.dicom && typeof body.dicom === "object" ? Object.fromEntries(["modality", "bodyPart", "study", "series", "date", "size"].map((k) => [k, clean(body.dicom[k], 80)]).filter(([, x]) => x)) : null;
      await putDoc(env, "files", id, { name: clean(body.name, 120) || "report", type, ...stored, ...(dc ? { dicom: dc } : {}), patientId: String(body.patientId || "").toUpperCase(), orderId: clean(body.orderId, 64), visitId: clean(body.visitId, 64), at: Date.now(), by: me.user.name || me.role });
      if (body.orderId) { const o = await getDoc(env, "orders", String(body.orderId)); if (o) await mutateDoc(env, "orders", String(body.orderId), (x) => { x.files = (x.files || []).concat([id]).slice(-30); });  }
      return json({ id });
    }

    case "/api/files/list": {
      await requireUser(env, body.session, ["doctor", "staff", "lab", "diagnostics"]);
      const pid = String(body.patientId || "").toUpperCase();
      const rows = (await D.prepare("SELECT id, json_extract(data, '$.name') AS name, json_extract(data, '$.type') AS type, json_extract(data, '$.at') AS at, json_extract(data, '$.by') AS by, json_extract(data, '$.orderId') AS orderId, json_extract(data, '$.aiRead.at') AS aiAt FROM docs WHERE coll = 'files' AND json_extract(data, '$.patientId') = ?").bind(pid).all()).results || [];
      return json({ files: rows.sort((a, b) => b.at - a.at) });
    }

    case "/api/files/get": {
      const s2 = await readSession(env, body.session);
      if (s2.role !== "patient") await requireUser(env, body.session, ["doctor", "staff", "lab", "diagnostics"]);
      const f = await getDoc(env, "files", String(body.id || ""));
      if (!f) throw new HttpError(404, "File not found");
      if (s2.role === "patient" && f.patientId !== s2.uid) throw new HttpError(403, "Not your file");
      if (f.r2) {
        if (!env.FILES) throw new HttpError(503, "File storage (R2) is not connected to the server");
        const obj = await env.FILES.get(f.r2);
        if (!obj) throw new HttpError(404, "File not found in storage");
        return json({ name: f.name, type: f.type, data: await obj.text() });
      }
      // Older report kept inside D1: move it to R2 now to free database space.
      if (env.FILES && f.data) {
        const data = f.data;
        try { f.r2 = await putFileR2(env, String(body.id), data, f.type); delete f.data; await putDoc(env, "files", String(body.id), f); } catch { /* keep it in D1 */ }
        return json({ name: f.name, type: f.type, data });
      }
      return json({ name: f.name, type: f.type, data: f.data });
    }

    // ----- WhatsApp and online payment -----
    case "/api/wa/send": {
      // Sends through the WhatsApp Cloud API when the clinic has set it up; otherwise returns a wa.me link to open.
      const me = await requireUser(env, body.session, ["doctor", "staff", "billing", "pharmacy", "lab", "diagnostics"]);
      const phone = digits(body.phone), text = clean(body.text, 1500);
      if (phone.length !== 10 || !text) throw new HttpError(400, "Enter a 10-digit mobile number and the message");
      if (env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_ID) {
        const r = await fetch(`https://graph.facebook.com/v20.0/${env.WHATSAPP_PHONE_ID}/messages`, { method: "POST", headers: { authorization: `Bearer ${env.WHATSAPP_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ messaging_product: "whatsapp", to: "91" + phone, type: "text", text: { body: text } }) });
        if (r.ok) return json({ sent: true });
      }
      return json({ sent: false, link: `https://wa.me/91${phone}?text=${encodeURIComponent(text)}`, by: me.role });
    }

    case "/api/pay/link": {
      // UPI payment details for a bill; a Razorpay payment link when the clinic has added its keys.
      await requireUser(env, body.session, ["billing", "pharmacy", "lab", "diagnostics", "staff"]);
      const b = await getDoc(env, "bills", String(body.billId || ""));
      if (!b) throw new HttpError(404, "Bill not found");
      if (!(b.balance > 0)) throw new HttpError(400, "Nothing is due on this bill");
      const c = await clinicInfo(env);
      const upi = c.upi ? `upi://pay?pa=${encodeURIComponent(c.upi)}&pn=${encodeURIComponent(c.name)}&am=${b.balance.toFixed(2)}&cu=INR&tn=${encodeURIComponent("Bill " + b.no)}` : "";
      let link = "";
      if (env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET) {
        const r = await fetch("https://api.razorpay.com/v1/payment_links", { method: "POST", headers: { authorization: "Basic " + btoa(env.RAZORPAY_KEY_ID + ":" + env.RAZORPAY_KEY_SECRET), "content-type": "application/json" },
          body: JSON.stringify({ amount: Math.round(b.balance * 100), currency: "INR", description: `${c.name} · ${b.deptName} bill ${b.no}`, reference_id: String(body.billId),
            customer: { name: b.patient.name, contact: b.patient.phone ? "+91" + b.patient.phone : undefined }, notify: { sms: !!b.patient.phone }, reminder_enable: true }) });
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.short_url) link = j.short_url;
      }
      return json({ amount: b.balance, upi, link, no: b.no });
    }

    // ----- HMIS: inpatient chart -----
    case "/api/hmis/ip/chart": {
      const me = await requireUser(env, body.session, ["doctor", "staff", "billing"]);
      await needFeature(env, "ip");
      const id = String(body.admissionId || "");
      const a = await getDoc(env, "admissions", id);
      if (!a) throw new HttpError(404, "Admission not found");
      a.id = id;
      const pid = a.patient?.id || "";
      const p = pid ? await getDoc(env, "patients", pid) : null;
      const orders = await listDocs(env, "orders", "json_extract(data, '$.visitId') = ?", ["ip:" + id]);
      const surgeries = (await listDocs(env, "requests", "json_extract(data, '$.type') = 'surgery'")).filter((r) => r.admissionId === id || (pid && r.patient?.id === pid && r.date >= new Date(a.admittedAt + 330 * 60000).toISOString().slice(0, 10)));
      const deptBills = await listDocs(env, "bills", "json_extract(data, '$.admissionId') = ?", [id]);
      return json({ me: { name: me.user.name, role: me.role }, admission: a, patient: p ? publicPatient(pid, p) : a.patient, flags: { allergy: p?.allergy || "", remarks: p?.remarks || "" }, allergyAll: await patientAllergy(env, pid, p),
        account: await ipAccount(env, a), orders: orders.sort((x, y) => x.orderedAt - y.orderedAt), surgeries, history: pid ? (await patientHistory(env, pid)).slice(0, 10) : [],
        deptBills: deptBills.map((b) => ({ id: b.id, no: b.no, deptName: b.deptName, total: b.total, status: b.status })),
        finalBill: a.finalBillId ? Object.assign({ id: a.finalBillId }, await getDoc(env, "bills", a.finalBillId)) : null });
    }

    case "/api/hmis/ip/record": {
      // Clinical entries on an admission: progress notes and ward rounds, nursing notes, vitals, medicine orders, doses given, discharge summary.
      const me = await requireUser(env, body.session, ["doctor", "staff"]);
      const id = String(body.admissionId || "");
      const a = await getDoc(env, "admissions", id);
      if (!a) throw new HttpError(404, "Admission not found");
      const by = me.user.name || me.role, at = Date.now(), kind = String(body.kind || "");
      const open = a.status === "admitted";
      if (!open && !["note", "discharge"].includes(kind)) throw new HttpError(409, "This patient is discharged. Only a late note or the discharge summary can be added.");
      const rid = () => randomFrom("abcdefghijkmnpqrstuvwxyz23456789", 8);
      const txt = (x, n = 4000) => clean(x, n);
      if (kind === "note") {
        const t = ["round", "progress", "nursing", "procedure"].includes(body.type) ? body.type : "progress";
        if (t !== "nursing" && me.role === "staff") throw new HttpError(403, "Nurses add nursing notes");
        const f = {};
        for (const [k, x] of Object.entries(body.fields || {}).slice(0, 20)) f[clean(k, 40)] = txt(x);
        a.notes = await capped(env, a, "notes", (a.notes || []).concat([{ id: rid(), type: t, fields: f, at, by, role: me.role, ...(open ? {} : { late: true }) }]), 300, me);
      } else if (kind === "vitals") {
        const vit = {};
        for (const k of ["temp", "pulse", "bp", "rr", "spo2", "o2", "rbs", "pain", "intake", "output", "gcs"]) vit[k] = clean(body.vitals?.[k], 12);
        a.vitalsLog = await capped(env, a, "vitalsLog", (a.vitalsLog || []).concat([{ at, by, vitals: vit, note: txt(body.note, 300) }]), 500, me);
      } else if (kind === "drug") {
        if (me.role === "staff") throw new HttpError(403, "Only doctors order medicines");
        const d = body.drug || {};
        if (!clean(d.name, 120)) throw new HttpError(400, "Enter the medicine");
        const hits = allergyHits(clean(d.name, 120), await patientAllergy(env, a.patient?.id)).filter((h) => h.level === "direct"), reason = txt(body.override, 500);
        if (hits.length && reason.length < 3) throw allergyStop(hits);
        a.drugs = (a.drugs || []).concat([{ id: rid(), ...(reason ? { override: { reason, warnings: hits.map((h) => h.msg).concat((Array.isArray(body.warnings) ? body.warnings : []).slice(0, 20).map((x) => txt(x, 300))) } } : {}), name: clean(d.name, 120), dose: clean(d.dose, 40), route: clean(d.route, 20) || "Oral", freq: clean(d.freq, 30) || "BD",
          times: clean(d.times, 60), notes: clean(d.notes, 200), start: at, by, active: true }]).slice(-200);
      } else if (kind === "drugStop") {
        if (me.role === "staff") throw new HttpError(403, "Only doctors stop medicines");
        for (const d of a.drugs || []) if (d.id === body.drugId) { d.active = false; d.stoppedAt = at; d.stoppedBy = by; }
      } else if (kind === "dose") {
        const d = (a.drugs || []).find((x) => x.id === body.drugId);
        if (!d) throw new HttpError(404, "Medicine not found");
        if (!d.active) throw new HttpError(409, "This medicine was stopped" + (d.stoppedBy ? " by " + d.stoppedBy : "") + ". If a dose was given before it was stopped, write a nursing note.");
        a.mar = await capped(env, a, "mar", (a.mar || []).concat([{ id: rid(), drugId: d.id, drug: d.name + " " + d.dose, status: body.status === "held" ? "held" : body.status === "refused" ? "refused" : "given", note: txt(body.note, 200), at, by }]), 2000, me);
      } else if (kind === "discharge") {
        if (me.role === "staff") throw new HttpError(403, "Only doctors write the discharge summary");
        const f = {};
        for (const [k, x] of Object.entries(body.fields || {}).slice(0, 20)) f[clean(k, 40)] = txt(x, 6000);
        const prev = a.dischargeSummary, was = prev?.versions || 0, changed = prev?.final && JSON.stringify(prev.fields) !== JSON.stringify(f);
        if (changed) await keepOld(env, a, "discharge", me, ["dischargeSummary"]);
        a.dischargeSummary = { fields: f, at, by, final: !!body.final, ...(was || changed ? { versions: was + (changed ? 1 : 0) } : {}) };
      } else throw new HttpError(400, "Unknown entry");
      await putDoc(env, "admissions", id, a);
      return json({ ok: true });
    }

    // ----- operation theatre -----
    case "/api/ot/list": {
      await requireUser(env, body.session, ["doctor", "staff", "billing"]);
      await needFeature(env, "ot");
      const from = String(body.from || clinicNow(env).date), to = String(body.to || addDays(from, 7));
      const list = (await listDocs(env, "requests", "json_extract(data, '$.type') = 'surgery'"))
        .filter((r) => (r.date >= from && r.date <= to) || (r.ot?.status === "in-theatre"))
        .sort((x, y) => (x.date + (x.ot?.time || x.fields.time || "")).localeCompare(y.date + (y.ot?.time || y.fields.time || "")));
      return json({ from, to, surgeries: list });
    }

    case "/api/ot/get": {
      await requireUser(env, body.session, ["doctor", "staff", "billing"]);
      const r = await getDoc(env, "requests", String(body.id || ""));
      if (!r || r.type !== "surgery") throw new HttpError(404, "Surgery not found");
      const pid = r.patient?.id;
      const adm = r.admissionId ? await getDoc(env, "admissions", r.admissionId) : pid ? await activeAdmission(env, pid) : null;
      const p = pid ? await getDoc(env, "patients", pid) : null;
      return json({ surgery: Object.assign({ id: String(body.id) }, r), admission: adm ? { id: adm.id || r.admissionId, no: adm.no, ward: adm.ward, bed: adm.bed, status: adm.status } : null,
        allergy: p?.allergy || "", tariff: await tariff(env, "ip") });
    }

    case "/api/ot/update": {
      // Schedule, checklists, operation notes, post-op orders and monitoring, and OT charges.
      const me = await requireUser(env, body.session, ["doctor", "staff"]);
      await needFeature(env, "ot");
      const id = String(body.id || "");
      const r = await getDoc(env, "requests", id);
      if (!r || r.type !== "surgery") throw new HttpError(404, "Surgery not found");
      const by = me.user.name || me.role, at = Date.now();
      r.ot = r.ot || { status: "scheduled", log: [] };
      const ot = r.ot;
      const put = (k, v) => { ot[k] = v; };
      const cleanObj = (o, n = 2000) => Object.fromEntries(Object.entries(o || {}).slice(0, 40).map(([k, v]) => [clean(k, 60), typeof v === "boolean" ? v : clean(v, n)]));
      if (body.schedule) {
        const sc = body.schedule;
        if (/^\d{4}-\d{2}-\d{2}$/.test(sc.date || "")) r.date = sc.date;
        put("time", clean(sc.time, 5)); put("theatre", clean(sc.theatre, 30)); put("team", cleanObj(sc.team, 120));
      }
      if (body.status) {
        const st = ["scheduled", "in-theatre", "done", "cancelled", "postponed"].includes(body.status) ? body.status : ot.status;
        ot.status = st;
        if (st === "in-theatre") ot.inAt = at;
        if (st === "done") { ot.outAt = at; r.status = "done"; }
        if (st === "cancelled") r.status = "cancelled";
      }
      if (body.preop) put("preop", Object.assign(cleanObj(body.preop), { by, at }));
      if (body.who) put("who", Object.assign(ot.who || {}, cleanObj(body.who), { by, at }));
      if (body.opnote) {
        if (me.role !== "doctor" && me.role !== "admin") throw new HttpError(403, "Only doctors write the operation notes");
        put("opnote", Object.assign(cleanObj(body.opnote, 6000), { by, at }));
      }
      if (body.postop) {
        if (me.role !== "doctor" && me.role !== "admin") throw new HttpError(403, "Only doctors write post-op orders");
        put("postop", Object.assign(cleanObj(body.postop, 4000), { by, at }));
      }
      if (body.obs) ot.obs = (ot.obs || []).concat([{ ...cleanObj(body.obs, 200), by, at }]).slice(-200);
      if (body.pod) {
        const day = Math.max(0, Math.min(90, parseInt(body.pod.day) || 0));
        ot.pod = (ot.pod || []).filter((x) => x.day !== day).concat([{ ...cleanObj(body.pod, 600), day, by, at }]).sort((x, y) => x.day - y.day).slice(-90);
      }
      if (body.charges) {
        // Post OT charges to the inpatient account (once).
        if (ot.charged) throw new HttpError(409, "OT charges are already on the bill");
        const adm = r.admissionId ? await getDoc(env, "admissions", r.admissionId) : r.patient?.id ? await activeAdmission(env, r.patient.id) : null;
        const admId = r.admissionId || adm?.id;
        if (!adm || adm.status !== "admitted") throw new HttpError(400, "Admit the patient first; OT charges go on the inpatient bill");
        const lines = (Array.isArray(body.charges) ? body.charges : []).slice(0, 20).map((c) => ({ desc: clean(c.desc, 160), qty: Math.max(0, Number(c.qty) || 1), rate: Math.max(0, money(c.rate)) })).filter((c) => c.desc && c.rate > 0);
        if (!lines.length) throw new HttpError(400, "Add at least one charge");
        const added = lines.map((c) => ({ id: randomFrom("abcdefghijkmnpqrstuvwxyz23456789", 8), desc: `${c.desc} (${r.fields.procedure || "surgery"})`, qty: c.qty, rate: c.rate, amount: money(c.qty * c.rate), date: clinicNow(env).date, by }));
        await mutateDoc(env, "admissions", admId, (x) => { x.charges = (x.charges || []).concat(added); });
        ot.charged = { at, by, total: money(lines.reduce((x, c) => x + c.qty * c.rate, 0)) };
      }
      ot.log = (ot.log || []).concat([{ at, by, what: Object.keys(body).filter((k) => !["session", "id"].includes(k)).join(", ") }]).slice(-100);
      await putDoc(env, "requests", id, r);
      return json({ surgery: Object.assign({ id }, r) });
    }

    // ----- HMIS web: doctor's dashboard and patient chart -----
    case "/api/hmis/dashboard": {
      const me = await requireUser(env, body.session, ["doctor", "staff", "billing"]);
      const date = /^\d{4}-\d{2}-\d{2}$/.test(body.date || "") ? body.date : clinicNow(env).date;
      const visits = await listDocs(env, "visits", "json_extract(data, '$.date') = ?", [date]);
      const appts = (await D.prepare("SELECT mode, status, source FROM appointments WHERE date = ? AND status != 'cancelled'").bind(date).all()).results || [];
      const admitted = await listDocs(env, "admissions", "json_extract(data, '$.status') = 'admitted'");
      const orders = await listDocs(env, "orders", "json_extract(data, '$.date') = ?", [date]);
      const ots = (await listDocs(env, "requests", "json_extract(data, '$.type') = 'surgery'")).filter((r) => r.date >= date);
      const seen = new Set();
      const rows = [];
      for (const v of visits) {
        const pid = v.patient?.id || "";
        let review = false;
        if (pid) review = (await listDocs(env, "visits", "json_extract(data, '$.patient.id') = ? AND json_extract(data, '$.date') < ?", [pid, date])).length > 0;
        const os = orders.filter((o) => o.visitId === v.id);
        rows.push({ id: v.id, kind: "OP", regNo: pid, token: v.token, at: v.createdAt, patient: v.patient, urgent: !!v.urgent, status: v.status || "waiting",
          review, complaint: visitSummary(v.id, v).complaint, orders: { total: os.length, done: os.filter((o) => o.status === "reported").length }, doctor: v.doctor?.name || "" });
        if (pid) seen.add(pid);
      }
      for (const a of admitted) rows.push({ id: "", admissionId: a.id, day: Math.max(1, Math.ceil((Date.now() - a.admittedAt) / 86400000)), kind: "IP", regNo: a.patient?.id || "", token: a.no, at: a.admittedAt, patient: a.patient, status: "admitted", ward: `${a.ward} ${a.bed}`.trim(), doctor: a.doctor, orders: { total: 0, done: 0 } });
      rows.sort((a, b) => (b.urgent ? 1 : 0) - (a.urgent ? 1 : 0) || (a.kind === b.kind ? (a.at || 0) - (b.at || 0) : a.kind === "OP" ? -1 : 1));
      const today = date === clinicNow(env).date;
      return json({ date, me: { name: me.user.name, role: me.role },
        tiles: {
          appointment: { total: appts.length, phone: appts.filter((a) => a.source !== "patient").length, online: appts.filter((a) => a.source === "patient").length, video: appts.filter((a) => a.mode === "tele").length },
          outpatient: { total: visits.length, new: rows.filter((r) => r.kind === "OP" && !r.review).length, review: rows.filter((r) => r.kind === "OP" && r.review).length, emergency: visits.filter((v) => v.urgent).length },
          inpatient: { total: admitted.length, today: admitted.filter((a) => new Date(a.admittedAt + 330 * 60000).toISOString().slice(0, 10) === date).length, existing: admitted.filter((a) => new Date(a.admittedAt + 330 * 60000).toISOString().slice(0, 10) !== date).length },
          investigation: { total: orders.length, inProgress: orders.filter((o) => o.status !== "reported").length, completed: orders.filter((o) => o.status === "reported").length },
          surgery: { total: ots.filter((r) => r.date === date).length, scheduled: ots.filter((r) => r.date === date && !["done", "cancelled"].includes(r.ot?.status || r.status)).length, completed: ots.filter((r) => r.date === date && (r.ot?.status || r.status) === "done").length },
        }, rows, today });
    }

    case "/api/hmis/timeline": {
      // Everything about one patient in date order, plus trend series for common values.
      await requireUser(env, body.session, ["doctor", "staff"]);
      const pid = String(body.patientId || "").toUpperCase();
      const p = await getDoc(env, "patients", pid);
      if (!p) throw new HttpError(404, "Patient not found");
      const ev = [], series = {};
      const push = (k, t, v, f) => { if (!isFinite(v) || !t) return; (series[k] = series[k] || []).push({ t, v: Math.round(v * 100) / 100, f: !!f }); };
      const MAP = { hb: "hb", fbs: "sugar", rbs: "sugar", ppbs: "sugar", hba1c: "hba1c", creat: "creat", tsh: "tsh", plt: "platelet", platelet: "platelet" };
      const addLabs = (text, t, sex) => { for (const x of parseLabText(text)) { const c = compareLab(x.test, x.value, x.unit, sex); const k = MAP[c.ref]; if (k) push(k, t, (c.std ?? parseFloat(c.value)), c.flag && c.flag !== "normal"); } };
      const visits = await listDocs(env, "visits", "json_extract(data, '$.patient.id') = ?", [pid]);
      for (const v of visits) {
        const t = v.createdAt || Date.parse(v.date) || 0;
        ev.push({ kind: "visit", t, title: visitSummary(v.id, v).complaint || "OPD visit", text: [v.rx?.dx && "Diagnosis: " + v.rx.dx, v.doctor?.name].filter(Boolean).join(" · "), go: "v-" + v.id });
        if (v.rx?.items?.length) ev.push({ kind: "rx", t: t + 1, title: v.rx.items.length + " medicine" + (v.rx.items.length > 1 ? "s" : ""), text: v.rx.items.map((i) => [i.generic, i.strength, i.frequency, i.duration].filter(Boolean).join(" ")).join("\n"), go: "v-" + v.id });
        for (const l of v.vitalsLog || []) { const x = l.vitals || {}; push("weight", l.at, parseFloat(x.weight)); const sb = parseInt(String(x.bp || "").split("/")[0]); if (sb) push("sbp", l.at, sb, sb >= 140 || sb < 90); if (x.rbs) push("sugar", l.at, parseFloat(x.rbs), +x.rbs > 200); }
        const tv = v.triage?.vitals || {}; if (!v.vitalsLog?.length) { push("weight", t, parseFloat(tv.weight)); const sb = parseInt(String(tv.bp || "").split("/")[0]); if (sb) push("sbp", t, sb, sb >= 140 || sb < 90); }
        for (const o of await listDocs(env, "orders", "json_extract(data, '$.visitId') = ?", [v.id])) if (o.status === "reported") {
          const at = o.reportedAt || t;
          const img = o.modality && !/^lab$/i.test(o.modality);
          const flags = img ? [] : parseLabText(o.result).map((x) => compareLab(x.test, x.value, x.unit, p.sex)).filter((c) => c.flag && c.flag !== "normal");
          ev.push({ kind: img ? "img" : "lab", t: at, title: o.test, text: (o.impression ? "Impression: " + o.impression : flags.length ? flags.map((c) => (c.name || c.test) + " " + c.value + " (" + c.flag + ")").join(", ") : String(o.result || "").slice(0, 160)), flag: flags.some((c) => c.flag === "critical"), go: "v-" + v.id });
          if (!img) addLabs(o.result, at, p.sex);
        }
        for (const m of v.labManual || []) addLabs(m.test + " " + m.value + " " + (m.unit || ""), m.at, p.sex);
      }
      for (const a of await listDocs(env, "admissions", "json_extract(data, '$.patient.id') = ?", [pid])) {
        const ds = a.dischargeSummary?.fields || {};
        ev.push({ kind: "ip", t: a.admittedAt || 0, title: "Admitted " + (a.no || ""), text: [a.reason, a.dischargedAt && "Discharged " + new Date(a.dischargedAt).toLocaleDateString("en-GB"), ds["Final diagnosis"] && "Final diagnosis: " + ds["Final diagnosis"]].filter(Boolean).join(" · "), go: "ip-" + a.id });
        for (const o of await listDocs(env, "orders", "json_extract(data, '$.visitId') = ?", ["ip:" + a.id])) if (o.status === "reported") { ev.push({ kind: o.modality && !/^lab$/i.test(o.modality) ? "img" : "lab", t: o.reportedAt || a.admittedAt, title: o.test, text: o.impression || String(o.result || "").slice(0, 160), go: "ip-" + a.id }); addLabs(o.result, o.reportedAt || a.admittedAt, p.sex); }
      }
      for (const r of await listDocs(env, "requests", "json_extract(data, '$.type') = 'surgery' AND json_extract(data, '$.patient.id') = ?", [pid])) {
        const n = r.ot?.opnote || {};
        ev.push({ kind: "ot", t: r.ot?.outAt || Date.parse(r.date) || r.created || 0, title: n.procedure || r.fields?.procedure || "Operation", text: [r.ot?.status || r.status, n.findings && "Findings: " + n.findings].filter(Boolean).join(" · "), go: "ot-" + r.id });
      }
      const fr = (await D.prepare("SELECT id, json_extract(data, '$.name') AS name, json_extract(data, '$.at') AS at, json_extract(data, '$.aiRead') AS ai FROM docs WHERE coll = 'files' AND json_extract(data, '$.patientId') = ?").bind(pid).all()).results || [];
      for (const f of fr) { let ai = null; try { ai = typeof f.ai === "string" ? JSON.parse(f.ai) : f.ai; } catch {} ev.push({ kind: "file", t: f.at || 0, title: f.name || "Report", text: ai?.result?.impression || ai?.result?.summary || "" }); for (const x of ai?.result?.findings || []) { const c = compareLab(x.test, x.value, x.unit, p.sex); const k = MAP[c.ref]; if (k) push(k, f.at, (c.std ?? parseFloat(c.value)), c.flag && c.flag !== "normal"); } }
      for (const k in series) series[k].sort((a, b) => a.t - b.t);
      return json({ events: ev.filter((e) => e.t).sort((a, b) => b.t - a.t).slice(0, 400), series });
    }

    case "/api/hmis/today": {
      // The doctor's "Today": who is waiting, critical results, reports pending, reviews due, theatre list and inpatients to watch.
      const me = await requireUser(env, body.session, ["doctor", "staff", "billing"]);
      const { date } = clinicNow(env);
      const visits = await listDocs(env, "visits", "json_extract(data, '$.date') = ?", [date]);
      const orders = await listDocs(env, "orders", "json_extract(data, '$.date') >= ?", [new Date(Date.now() - 2 * 864e5 + 330 * 60000).toISOString().slice(0, 10)]);
      const critical = [];
      for (const o of orders) if (o.status === "reported" && o.result) {
        const sex = o.patient?.sex || "";
        const flags = parseLabText(o.result).map((x) => compareLab(x.test, x.value, x.unit, sex)).filter((c) => c.flag === "critical");
        const q = compareQual(o.test, o.result);
        if (flags.length || (q && q.flag === "positive" && /culture|cbnaat|genexpert|ns1|malaria|hiv|hbsag|troponin/i.test(o.test))) critical.push({ visitId: o.visitId, patient: o.patient, test: o.test, at: o.reportedAt || 0, items: flags.map((c) => (c.name || c.test) + " " + c.value + (c.unit ? " " + c.unit : "")).concat(q && !flags.length ? [o.test + ": " + String(o.result).slice(0, 60)] : []) });
      }
      const pending = orders.filter((o) => o.status !== "reported" && o.status !== "cancelled" && (o.orderedAt || 0) < Date.now() - 2 * 3600e3).map((o) => ({ visitId: o.visitId, patient: o.patient, test: o.test, at: o.orderedAt || 0 }));
      const dueRows = await listDocs(env, "visits", "json_extract(data, '$.rx.review') = ?", [date]);
      const cameToday = new Set(visits.map((v) => v.patient?.id).filter(Boolean));
      const reviews = dueRows.map((v) => ({ visitId: v.id, patient: v.patient, note: v.rx?.reviewNote || "", dx: v.rx?.dx || "", came: cameToday.has(v.patient?.id) }));
      const ot = (await listDocs(env, "requests", "json_extract(data, '$.type') = 'surgery'")).filter((r) => (r.ot?.schedule?.date || r.date) === date && !["cancelled"].includes(r.ot?.status || r.status))
        .map((r) => ({ id: r.id, patient: r.patient, procedure: r.fields?.procedure || "", time: r.ot?.schedule?.time || r.fields?.time || "", status: r.ot?.status || r.status || "booked", surgeon: r.fields?.surgeon || "" })).sort((a, b) => String(a.time).localeCompare(String(b.time)));
      const ipWatch = [];
      for (const a of await listDocs(env, "admissions", "json_extract(data, '$.status') = 'admitted'")) {
        const v = (a.vitalsLog || []).slice(-1)[0]?.vitals || {};
        const why = [];
        if (+v.temp >= 100.4) why.push("Temp " + v.temp);
        if (+v.spo2 && +v.spo2 < 94) why.push("SpO₂ " + v.spo2);
        if (+v.pulse > 110) why.push("Pulse " + v.pulse);
        const sx = (await listDocs(env, "requests", "json_extract(data, '$.type') = 'surgery' AND json_extract(data, '$.patient.id') = ?", [a.patient?.id || ""])).filter((r) => r.ot?.pod?.length).map((r) => r.ot.pod.slice(-1)[0]);
        for (const d of sx) { if (/Haemorrhagic|Bilious|Purulent|Feculent/.test(d.drainType || "")) why.push("POD " + d.day + " drain " + d.drainType); if (/Gaping|Discharge|Erythema/.test(d.wound || "")) why.push("Wound: " + d.wound); }
        ipWatch.push({ id: a.id, no: a.no, patient: a.patient, bed: [a.ward, a.bed].filter(Boolean).join(" "), day: Math.max(1, Math.ceil((Date.now() - a.admittedAt) / 864e5)), why });
      }
      const waiting = visits.filter((v) => ["waiting", "consult"].includes(v.status || "waiting")).sort((x, y) => (y.urgent ? 1 : 0) - (x.urgent ? 1 : 0) || (x.createdAt || 0) - (y.createdAt || 0))
        .map((v) => ({ visitId: v.id, patient: v.patient, token: v.token, urgent: !!v.urgent, at: v.createdAt || 0, complaint: visitSummary(v.id, v).complaint }));
      return json({ date, me: me.user.name, waiting, seen: visits.length - waiting.length, critical: critical.sort((a, b) => b.at - a.at).slice(0, 20), pending: pending.slice(0, 30), reviews, ot, ip: ipWatch.sort((a, b) => b.why.length - a.why.length) });
    }

    case "/api/hmis/chart": {
      await requireUser(env, body.session, ["doctor", "staff"]);
      const id = String(body.visitId || "");
      const v = await getDoc(env, "visits", id);
      if (!v) throw new HttpError(404, "Visit not found");
      const pid = v.patient?.id || "";
      const p = pid ? await getDoc(env, "patients", pid) : null;
      const orders = await listDocs(env, "orders", "json_extract(data, '$.visitId') = ?", [id]);
      const history = pid ? (await patientHistory(env, pid)) : [];
      const letters = pid ? await listDocs(env, "letters", "json_extract(data, '$.patient.id') = ?", [pid]) : [];
      const requests = await listDocs(env, "requests", "json_extract(data, '$.visitId') = ?", [id]);
      const adm = pid ? await activeAdmission(env, pid) : null;
      return json({ visit: Object.assign({ id }, v), patient: p ? publicPatient(pid, p) : null, flags: { allergy: p?.allergy || "", remarks: p?.remarks || "", photo: "" },
        orders: orders.sort((a, b) => a.orderedAt - b.orderedAt), history, letters: letters.sort((a, b) => b.created - a.created).slice(0, 30), allergyAll: allergyNotes(await patientAllergy(env, pid, p), v.caseSheet?.past?.allergies),
        requests: requests.sort((a, b) => b.created - a.created), admission: adm ? { id: adm.id, no: adm.no, ward: adm.ward, bed: adm.bed } : null });
    }

    case "/api/hmis/vitals": {
      const me = await requireUser(env, body.session, ["doctor", "staff"]);
      const id = String(body.visitId || "");
      const v = await getDoc(env, "visits", id);
      if (!v) throw new HttpError(404, "Visit not found");
      const vit = {};
      for (const k of ["temp", "pulse", "bp", "rr", "spo2", "o2", "height", "weight", "bmi", "rbs", "pain"]) vit[k] = clean(body.vitals?.[k], 12);
      const h = Number(vit.height), w = Number(vit.weight);
      if (!vit.bmi && h > 0 && w > 0) vit.bmi = (w / ((h / 100) ** 2)).toFixed(1);
      const entry = { at: Date.now(), by: me.user.name || me.role, vitals: vit, note: clean(body.note, 300) };
      v.vitalsLog = await capped(env, v, "vitalsLog", (v.vitalsLog || []).concat([entry]), 100, me);
      v.triage = { vitals: Object.assign({}, v.triage?.vitals || {}, Object.fromEntries(Object.entries(vit).filter(([, x]) => x))), note: v.triage?.note || "", at: Date.now() };
      await putDoc(env, "visits", id, v);
      return json({ ok: true, vitalsLog: v.vitalsLog });
    }

    case "/api/hmis/note": {
      const me = await requireUser(env, body.session, ["doctor", "staff"]);
      const id = String(body.visitId || "");
      const v = await getDoc(env, "visits", id);
      if (!v) throw new HttpError(404, "Visit not found");
      const fields = {};
      for (const [k, x] of Object.entries(body.fields || {}).slice(0, 60)) fields[clean(k, 60)] = Array.isArray(x) ? x.slice(0, 40).map((y) => clean(y, 80)) : clean(x, 4000);
      const note = { id: randomFrom("abcdefghijkmnpqrstuvwxyz23456789", 8), template: clean(body.template, 60), fields, icd: clean(body.icd, 120), at: Date.now(), by: me.user.name || me.role, role: me.role };
      v.notes = await capped(env, v, "notes", (v.notes || []).concat([note]), 50, me);
      if (note.icd) v.icd = (v.icd || []).concat([{ text: note.icd, at: note.at, by: note.by }]).slice(-20);
      await putDoc(env, "visits", id, v);
      return json({ note });
    }

    case "/api/hmis/complaints": {
      // Structured complaints + HOPI for a visit. Saving a draft clears the doctor's verification.
      const me = await requireUser(env, body.session, ["doctor", "staff"]);
      const v = await getDoc(env, "visits", String(body.visitId || ""));
      if (!v) throw new HttpError(404, "Visit not found");
      const STATES = ["Present", "Absent", "Not assessed"], F = ["duration", "durUnit", "onset", "course", "frequency", "severity", "site", "radiation", "character", "aggravating", "relieving", "associated", "notes"];
      v.complaints = (Array.isArray(body.complaints) ? body.complaints : []).slice(0, 80).map((c) => {
        const o = { id: clean(c.id, 40) || crypto.randomUUID(), kind: c.kind === "ros" ? "ros" : "cc", state: STATES.includes(c.state) ? c.state : "Not assessed",
          source: c.source === "check-in" ? "check-in" : "doctor", system: clean(c.system, 60), complaint: clean(c.complaint, 120) };
        if (o.kind === "cc") o.state = "Present";
        F.forEach((f) => { if (c[f] !== undefined && c[f] !== "") o[f] = clean(c[f], f === "notes" ? 500 : 160); });
        return o;
      }).filter((c) => c.complaint);
      v.hopi = clean(body.hopi, 4000);
      if (body.verify) {
        if (me.role !== "doctor") throw new HttpError(403, "Only a doctor can verify the complaints");
        v.complaintsVerified = { by: me.user.name || "Doctor", at: Date.now() };
      } else v.complaintsVerified = null;
      await putDoc(env, "visits", String(body.visitId), v);
      return json({ ok: true, verified: v.complaintsVerified });
    }

    case "/api/refranges": {
      await requireUser(env, body.session, STAFF_ROLES);
      return json({ ranges: REF_RANGES.map((r) => ({ id: r[0], name: r[1], aliases: r[2], unit: r[3], male: rangeText(r[4], ""), female: rangeText(r[5] || r[4], ""),
        critical: [r[6] !== null ? "< " + r[6] : "", r[7] !== null ? "> " + r[7] : ""].filter(Boolean).join(" or "), group: r[8] }))
        .concat(QUAL_TESTS.map((q) => ({ id: q[0], name: q[1], aliases: q[2], unit: "", male: q[3], female: q[3], critical: "", group: q[4] }))), imaging: IMAGING_NORMALS });
    }

    case "/api/hmis/labvalues": {
      // Every lab value we know for this visit: typed lab results, AI-read report files (last 120 days) and values the doctor typed.
      await requireUser(env, body.session, ["doctor", "staff"]);
      const v = await getDoc(env, "visits", String(body.visitId || ""));
      if (!v) throw new HttpError(404, "Visit not found");
      if (Array.isArray(body.manual)) {
        v.labManual = body.manual.slice(0, 80).map((x) => ({ test: clean(x.test, 60), value: clean(x.value, 30), unit: clean(x.unit, 20), at: Number(x.at) || Date.now() })).filter((x) => x.test && x.value);
        await putDoc(env, "visits", String(body.visitId), v);
      }
      const sex = v.patient?.sex || "", rows = [];
      const orders = await listDocs(env, "orders", "json_extract(data, '$.visitId') = ?", [String(body.visitId)]);
      const reports = [];
      const cmp = (x, sex) => (x.qual ? compareQual(x.test, x.value) : null) || compareLab(x.test, x.value, x.unit, sex);
      for (const o of orders) if (o.status === "reported" && (o.result || o.impression)) {
        const kind = o.modality && !/^lab$/i.test(o.modality) ? "Radiology" : /histopath|biopsy|hpe|fnac|cytology|pap smear|frozen section|bone marrow|peripheral smear|smear study/i.test(o.test) ? "Pathology" : /culture|gram|afb|cbnaat|genexpert|koh|sensitivity/i.test(o.test) ? "Microbiology" : "";
        if (kind) reports.push({ dept: kind, test: o.test, text: [o.result, o.impression && "Impression: " + o.impression].filter(Boolean).join("\n").slice(0, 3000), at: o.reportedAt || o.orderedAt || 0 });
        if (kind !== "Radiology" && kind !== "Pathology") for (const x of parseLabText(o.result)) rows.push(Object.assign(cmp(x, sex), { source: "Lab · " + o.test, at: o.reportedAt || o.orderedAt || 0 }));
        // a single-test order reported as just "Positive" / "No growth"
        if (!kind || kind === "Microbiology") { const q = compareQual(o.test, o.result); if (q && !rows.some((r) => r.ref === q.ref && r.at === (o.reportedAt || 0))) rows.push(Object.assign(q, { source: "Lab · " + o.test, at: o.reportedAt || o.orderedAt || 0 })); }
      }
      if (v.patient?.id) {
        const fr = (await D.prepare("SELECT json_extract(data, '$.name') AS name, json_extract(data, '$.at') AS at, json_extract(data, '$.aiRead') AS ai FROM docs WHERE coll = 'files' AND json_extract(data, '$.patientId') = ?").bind(v.patient.id).all()).results || [];
        for (const f of fr) {
          if (!f.ai || (f.at || 0) < Date.now() - 120 * 864e5) continue;
          let ai; try { ai = typeof f.ai === "string" ? JSON.parse(f.ai) : f.ai; } catch { continue; }
          const rr = ai?.result || {};
          if (rr.imageType === "image" || rr.imagingFindings || rr.normalComparison?.length) reports.push({ dept: "Radiology (AI reading)", test: rr.reportType || f.name || "Imaging", text: [rr.imagingFindings, rr.impression && "Impression: " + rr.impression, rr.suggestedDiagnosis && "Suggested: " + rr.suggestedDiagnosis].filter(Boolean).join("\n").slice(0, 2000), at: f.at || 0 });
          for (const x of ai?.result?.findings || []) {
            if (!x?.test || !/\d/.test(String(x.value || ""))) continue;
            const c = compareQual(x.test, x.value) || compareLab(x.test, x.value, x.unit, sex);
            if (!c.ref) { c.normal = x.range || ""; c.flag = x.flag && x.flag !== "normal" ? x.flag : x.flag || ""; c.reportRange = true; }
            rows.push(Object.assign(c, { source: "Report file · " + (f.name || "report"), at: f.at || 0 }));
          }
        }
      }
      for (const x of v.labManual || []) rows.push(Object.assign(compareQual(x.test, x.value) || compareLab(x.test, x.value, x.unit, sex), { source: "Typed by doctor", at: x.at, manual: true }));
      // Keep the latest value of each test
      const latest = new Map();
      for (const r of rows.sort((a, b) => a.at - b.at)) latest.set(r.ref || refKey(r.test), r);
      const rank = { critical: 0, positive: 1, high: 1, low: 1, abnormal: 1, borderline: 1, normal: 2, "": 3 };
      const list = [...latest.values()].sort((a, b) => (rank[a.flag] ?? 3) - (rank[b.flag] ?? 3) || String(a.group || "zz").localeCompare(String(b.group || "zz")));
      return json({ sex, age: v.patient?.age || "", values: list, reports: reports.sort((a, b) => b.at - a.at).slice(0, 20), manual: v.labManual || [] });
    }

    case "/api/hmis/flags": {
      await requireUser(env, body.session, ["doctor", "staff"]);
      const pid = String(body.patientId || "").toUpperCase();
      const p = await getDoc(env, "patients", pid);
      if (!p) throw new HttpError(404, "Patient not found");
      if ("allergy" in body) p.allergy = clean(body.allergy, 300);
      if ("remarks" in body) p.remarks = clean(body.remarks, 500);
      await putDoc(env, "patients", pid, p);
      return json({ ok: true });
    }

    case "/api/hmis/doctors": {
      await requireUser(env, body.session, ["doctor", "staff", "billing"]);
      return json({ doctors: (await listDocs(env, "users")).filter((u) => u.role === "doctor" && u.active !== false).map((u) => ({ id: u.id, name: u.name, qual: u.qual || "" })) });
    }

    case "/api/hmis/request": {
      // Cross consultation, surgery booking or diet advice raised from the patient chart.
      const me = await requireUser(env, body.session, ["doctor"]);
      const type = String(body.type || "");
      if (!["consult", "surgery", "diet"].includes(type)) throw new HttpError(400, "Unknown request");
      if (type === "surgery") await needFeature(env, "ot");
      const v = body.admissionId ? await getDoc(env, "admissions", String(body.admissionId)) : await getDoc(env, "visits", String(body.visitId || ""));
      if (!v) throw new HttpError(404, "Patient record not found");
      const f = {};
      for (const [k, x] of Object.entries(body.fields || {}).slice(0, 30)) f[clean(k, 40)] = clean(x, 1500);
      const r = { type, visitId: String(body.visitId || ""), admissionId: String(body.admissionId || ""), admissionNo: v.no || "", patient: billPatient(v.patient || {}), fields: f, toDoctor: clean(body.toDoctor, 80), status: "open",
        date: /^\d{4}-\d{2}-\d{2}$/.test(f.date || "") ? f.date : clinicNow(env).date, created: Date.now(), by: me.user.name || me.role, byId: me.uid };
      const id = crypto.randomUUID();
      await putDoc(env, "requests", id, r);
      if (type === "consult") await notify(env, { to: r.toDoctor ? "user:" + r.toDoctor : "role:doctor", title: "Cross consultation request", body: `${r.patient.name} from ${r.by}: ${f.remarks || f.unit || ""}`, link: r.admissionId ? "ip-" + r.admissionId : "v-" + r.visitId });
      if (type === "surgery") await notify(env, { to: "role:staff", title: "Surgery booked", body: `${r.patient.name}: ${f.procedure} on ${r.date} ${f.time || ""}`, link: "ot-" + id });
      return json({ request: Object.assign({ id }, r) });
    }

    case "/api/hmis/inbox": {
      // Cross consultations sent to me, and surgery list.
      const me = await requireUser(env, body.session, ["doctor", "staff"]);
      const list = (await listDocs(env, "requests", "json_extract(data, '$.status') = 'open'"))
        .filter((r) => (r.type === "consult" && (r.toDoctor === me.user.name || me.role === "admin")) || r.type === "surgery");
      return json({ requests: list.sort((a, b) => a.date.localeCompare(b.date)) });
    }

    case "/api/hmis/request/update": {
      const me = await requireUser(env, body.session, ["doctor"]);
      const id = String(body.id || "");
      const r = await getDoc(env, "requests", id);
      if (!r) throw new HttpError(404, "Request not found");
      if (["open", "done", "declined"].includes(body.status)) r.status = body.status;
      if (body.reply) r.reply = { text: clean(body.reply, 1500), by: me.user.name || me.role, at: Date.now() };
      await putDoc(env, "requests", id, r);
      return json({ ok: true });
    }

    // ----- free trial requests from the website -----
    case "/api/trial": {
      if (body.website) return json({ ok: true }); // hidden field: only bots fill it
      const ip = request.headers.get("cf-connecting-ip") || "local";
      const rl = (await getDoc(env, "ratelimit", "trial:" + ip)) || { n: 0, since: Date.now() };
      if (Date.now() - rl.since > 3600000) { rl.n = 0; rl.since = Date.now(); }
      if (++rl.n > 5) throw new HttpError(429, "Too many requests. Please try again in an hour.");
      await putDoc(env, "ratelimit", "trial:" + ip, rl);
      const name = clean(body.name, 80), hospital = clean(body.hospital, 120), city = clean(body.city, 60), email = clean(body.email, 120).toLowerCase(), phone = digits(body.phone).slice(-10);
      if (!name || !hospital || !city) throw new HttpError(400, "Please fill in your name, hospital name and city.");
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, "Please enter a valid email address.");
      if (phone.length !== 10) throw new HttpError(400, "Please enter a 10-digit mobile number.");
      const plan = ["bronze", "silver", "gold", "platinum"].includes(body.plan) ? body.plan : "";
      await putDoc(env, "leads", crypto.randomUUID(), { name, email, phone, hospital, city, plan, doctors: clean(body.doctors, 6), message: clean(body.message, 500), created: Date.now(), status: "new" });
      return json({ ok: true });
    }

    case "/api/leads": {
      await requireUser(env, body.session, ["admin"]);
      if (body.id && body.status) {
        const l = await getDoc(env, "leads", String(body.id));
        if (l) { l.status = ["new", "contacted", "demo", "won", "lost"].includes(body.status) ? body.status : l.status; await putDoc(env, "leads", String(body.id), l); }
      }
      return json({ leads: (await listDocs(env, "leads")).sort((a, b) => b.created - a.created).slice(0, 300) });
    }

    // ----- plan -----
    case "/api/plan": {
      await readSession(env, body.session);
      const pl = await planInfo(env);
      const users = (await listDocs(env, "users")).filter((u) => u.active !== false);
      const nDoc = users.filter((u) => u.role === "doctor").length;
      return json({ plan: pl, monthly: Math.max(1, nDoc) * PER_DOCTOR, perDoctor: PER_DOCTOR, usage: { doctors: nDoc, staff: users.filter((u) => u.role !== "doctor" && u.role !== "admin").length }, plans: Object.fromEntries(Object.entries(PLANS).map(([k, v]) => [k, { name: v.name, maxDoctors: v.maxDoctors, maxStaff: v.maxStaff, fee: v.fee, f: v.f }])), featureNames: FEATURE_NAMES });
    }

    case "/api/plan/set": {
      await requireUser(env, body.session, ["admin"]);
      const tier = String(body.tier || "");
      if (!PLANS[tier]) throw new HttpError(400, "Choose a plan");
      const users = (await listDocs(env, "users")).filter((u) => u.active !== false);
      const docs = users.filter((u) => u.role === "doctor").length;
      if (docs > PLANS[tier].maxDoctors) throw new HttpError(409, `${PLANS[tier].name} allows ${PLANS[tier].maxDoctors} doctor login${PLANS[tier].maxDoctors > 1 ? "s" : ""}; you have ${docs} active. Disable some first, or choose a bigger plan.`);
      const addons = (Array.isArray(body.addons) ? body.addons : []).filter((a) => PLANS[tier].f[a] === "addon");
      const old = await getSetting(env, "plan", {});
      const expires = /^\d{4}-\d{2}-\d{2}$/.test(body.expires || "") ? body.expires : old.expires;
      // When ShazVerse sets the OWNER_CODE secret, changing the plan or the licence date needs that code.
      if (env.OWNER_CODE && (tier !== old.tier || expires !== old.expires || JSON.stringify(addons) !== JSON.stringify(old.addons || []))) {
        await checkLock(env, "owner");
        if (!safeEqual(String(env.OWNER_CODE), String(body.ownerCode || ""))) { await noteFail(env, "owner"); throw new HttpError(403, "Changing the plan or licence date needs the ShazVerse owner code."); }
        await clearFail(env, "owner");
      }
      await setSetting(env, "plan", { tier, addons, expires, trial: body.expires ? false : !!old.trial, changedAt: Date.now() });
      return json({ plan: await planInfo(env) });
    }

    // ----- letters and certificates -----
    case "/api/letters/save": {
      const x = body.letter || {};
      const type = String(x.type || "");
      if (!LETTER_TYPES[type]) throw new HttpError(400, "Choose the document type");
      const me = await requireUser(env, body.session, type === "timeslip" ? ["doctor", "staff", "billing"] : ["doctor"]);
      let patient = billPatient(x.patient || {});
      if (x.patientId) {
        const p = await getDoc(env, "patients", String(x.patientId).toUpperCase());
        if (p) patient = billPatient(Object.assign({ id: String(x.patientId).toUpperCase() }, p));
      }
      if (!patient.name) throw new HttpError(400, "Choose the patient");
      const fields = {};
      for (const [k, v] of Object.entries(x.fields || {}).slice(0, 30)) fields[clean(k, 40)] = clean(v, 3000);
      const id = crypto.randomUUID();
      const doc = {
        type, title: LETTER_TYPES[type], no: await nextNo(env, "letter", "DOC"), patient, visitId: clean(x.visitId, 64), fields,
        doctor: { name: me.user.name || "", qual: me.user.qual || "", reg: me.user.reg || "" }, created: Date.now(), date: clinicNow(env).date,
      };
      await putDoc(env, "letters", id, doc);
      return json({ letter: Object.assign({ id }, doc) });
    }

    case "/api/letters/list": {
      await requireUser(env, body.session, ["doctor", "staff", "billing"]);
      const list = body.patientId
        ? await listDocs(env, "letters", "json_extract(data, '$.patient.id') = ?", [String(body.patientId).toUpperCase()])
        : await listDocs(env, "letters", "json_extract(data, '$.date') >= ?", [addDays(clinicNow(env).date, -30)]);
      return json({ letters: list.sort((a, b) => b.created - a.created).slice(0, 200) });
    }

    // ----- follow-ups (review dates) and call-backs -----
    case "/api/followups": {
      await requireUser(env, body.session, ["doctor", "staff", "billing"]);
      const today = clinicNow(env).date;
      const from = String(body.from || addDays(today, -30)), to = String(body.to || addDays(today, 7));
      const visits = await listDocs(env, "visits", "json_extract(data, '$.rx.review') >= ? AND json_extract(data, '$.rx.review') <= ?", [from, to]);
      const out = [];
      for (const v of visits) {
        const pid = v.patient?.id;
        // Came back already? Any later visit by the same patient on or after the review date minus 3 days.
        let came = false;
        if (pid) came = (await listDocs(env, "visits", "json_extract(data, '$.patient.id') = ? AND json_extract(data, '$.date') > ?", [pid, v.date])).length > 0;
        out.push({ visitId: v.id, patient: v.patient, review: v.rx.review, reviewNote: v.rx.reviewNote || "", dx: v.rx.dx || "", visitDate: v.date,
          doctor: v.doctor?.name || "", follow: v.follow || { status: came ? "came" : "due" }, came });
      }
      out.sort((a, b) => a.review.localeCompare(b.review));
      return json({ today, followups: out });
    }

    case "/api/followups/update": {
      const me = await requireUser(env, body.session, ["doctor", "staff", "billing"]);
      const id = String(body.visitId || "");
      const v = await getDoc(env, "visits", id);
      if (!v) throw new HttpError(404, "Visit not found");
      const status = ["due", "called", "no-answer", "booked", "came", "not-coming"].includes(body.status) ? body.status : "called";
      const log = (v.follow?.log || []).concat([{ status, note: clean(body.note, 300), by: me.user.name || me.role, at: Date.now() }]).slice(-20);
      v.follow = { status, note: clean(body.note, 300), log };
      await putDoc(env, "visits", id, v);
      return json({ ok: true, follow: v.follow });
    }

    case "/api/callbacks/list": {
      await requireUser(env, body.session, ["doctor", "staff", "billing"]);
      const status = body.status === "done" ? "done" : "open";
      const list = await listDocs(env, "callbacks", "json_extract(data, '$.status') = ?", [status]);
      return json({ callbacks: list.sort((a, b) => (a.due || "").localeCompare(b.due || "") || b.created - a.created).slice(0, 300) });
    }

    case "/api/callbacks/save": {
      const me = await requireUser(env, body.session, ["doctor", "staff", "billing"]);
      const x = body.callback || {};
      const id = x.id ? String(x.id) : crypto.randomUUID();
      const c = x.id ? await getDoc(env, "callbacks", id) : { created: Date.now(), createdBy: me.user.name || me.role, notes: [], status: "open" };
      if (!c) throw new HttpError(404, "Call-back not found");
      if (!x.id) {
        let patient = billPatient(x.patient || {});
        if (x.patientId) { const p = await getDoc(env, "patients", String(x.patientId).toUpperCase()); if (p) patient = billPatient(Object.assign({ id: String(x.patientId).toUpperCase() }, p)); }
        if (!patient.name || !patient.phone) throw new HttpError(400, "Enter the name and mobile number");
        c.patient = patient;
      }
      if ("reason" in x) c.reason = clean(x.reason, 300);
      if ("due" in x) c.due = /^\d{4}-\d{2}-\d{2}$/.test(x.due) ? x.due : clinicNow(env).date;
      if (x.note) c.notes = (c.notes || []).concat([{ text: clean(x.note, 300), by: me.user.name || me.role, at: Date.now() }]).slice(-30);
      if (x.status === "done" || x.status === "open") c.status = x.status;
      await putDoc(env, "callbacks", id, c);
      return json({ callback: Object.assign({ id }, c) });
    }

    // ----- review reminder calls -----
    case "/api/remind/call": {
      const me = await requireUser(env, body.session, ["doctor", "staff", "billing"]);
      const id = String(body.visitId || "");
      const v = await getDoc(env, "visits", id);
      if (!v) throw new HttpError(404, "Visit not found");
      await remindVisit(env, id, v, me.user.name || me.role);
      return json({ ok: true, via: twilioReady(env) ? "call" : "whatsapp" });
    }

    case "/api/remind/settings": {
      await requireUser(env, body.session, ["admin"]);
      const cfg = await getSetting(env, "reminders", {});
      if (typeof body.auto === "boolean") cfg.auto = body.auto;
      if (body.daysBefore !== undefined) cfg.daysBefore = Math.min(7, Math.max(0, Math.floor(Number(body.daysBefore) || 1)));
      await setSetting(env, "reminders", cfg);
      const out = { auto: cfg.auto !== false, daysBefore: cfg.daysBefore ?? 1, calls: twilioReady(env), whatsapp: !!(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_ID) };
      if (body.runNow) out.run = await runReminders(env);
      return json(out);
    }

    // ----- billing: price list -----
    case "/api/tariff/list": {
      await requireUser(env, body.session, ["doctor", "staff", "pharmacy", "lab", "diagnostics", "billing"]);
      return json({ tariff: await tariff(env, DEPTS[body.dept] ? body.dept : "") });
    }

    case "/api/tariff/save": {
      await requireUser(env, body.session, ["admin"]);
      const items = Array.isArray(body.items) ? body.items.slice(0, 500) : [body.item || {}];
      let n = 0;
      for (const it of items) {
        const name = clean(it.name, 100);
        if (!name || !DEPTS[it.dept] || it.dept === "pharmacy") continue;
        const id = typeof it.id === "string" && ID_RE.test(it.id) ? it.id : crypto.randomUUID();
        await putDoc(env, "tariff", id, { dept: it.dept, name, price: Math.max(0, money(it.price)), unit: it.unit === "per day" ? "per day" : "each" });
        n++;
      }
      await setSetting(env, "tariff_seeded", true);
      return json({ saved: n });
    }

    case "/api/tariff/delete": {
      await requireUser(env, body.session, ["admin"]);
      await D.prepare("DELETE FROM docs WHERE coll = 'tariff' AND id = ?").bind(String(body.id || "")).run();
      return json({ ok: true });
    }

    // ----- billing: department bills -----
    case "/api/bills/draft": {
      // Pre-filled bill for a visit: medicines from the prescription, or unbilled tests, or OPD charges.
      const dept = String(body.dept || "");
      if (!DEPTS[dept] || dept === "ip") throw new HttpError(400, "Unknown department");
      const me = await requireUser(env, body.session, DEPT_ROLES[dept]);
      if (!canDept(me.role, dept)) throw new HttpError(403, "Your login can't bill for this department");
      const vid = String(body.visitId || "");
      const v = vid ? (vid.startsWith("ip:") ? await getDoc(env, "admissions", vid.slice(3)) : await getDoc(env, "visits", vid)) : null;
      let patient = billPatient(v?.patient || {});
      if (!v && body.patientId) {
        const p = await getDoc(env, "patients", String(body.patientId).toUpperCase());
        if (p) patient = billPatient(Object.assign({ id: String(body.patientId).toUpperCase() }, p));
      }
      const items = [], orderIds = [];
      if (dept === "pharmacy" && v?.rx) {
        const stock = await listDocs(env, "stock");
        for (const r of v.rx.items || []) {
          const s = findStock(stock, r.generic);
          items.push({ desc: [r.form, r.generic, r.strength].filter(Boolean).join(" "), qty: rxQuantity(r), rate: s ? money(s.price) : 0, ref: s ? s.id : "", unit: "", inStock: s ? s.stock : 0 });
        }
      } else if ((dept === "lab" || dept === "diagnostics") && v) {
        const kind = dept === "lab" ? "lab" : "imaging";
        const list = await tariff(env, dept);
        for (const o of await listDocs(env, "orders", "json_extract(data, '$.visitId') = ?", [String(body.visitId)])) {
          if (o.kind !== kind || o.billId) continue;
          const t = matchTariff(list, o.test);
          items.push({ desc: o.test, qty: 1, rate: t ? t.price : 0, ref: "" });
          orderIds.push(o.id);
        }
      } else if (dept === "opd") {
        const list = await tariff(env, "opd");
        const first = patient.id ? (await listDocs(env, "visits", "json_extract(data, '$.patient.id') = ?", [patient.id])).length <= 1 : true;
        const pick = (n) => list.find((t) => t.name.toLowerCase() === n.toLowerCase());
        for (const n of first ? ["Registration", "Consultation"] : ["Review consultation"]) { const t = pick(n); if (t) items.push({ desc: t.name, qty: 1, rate: t.price, ref: "" }); }
      }
      const adm = await activeAdmission(env, patient.id);
      return json({ dept, patient, visitId: v ? String(body.visitId) : "", items, orderIds, admission: adm ? { id: adm.id, no: adm.no, ward: adm.ward, bed: adm.bed } : null });
    }

    case "/api/bills/save": {
      const x = body.bill || {};
      const dept = String(x.dept || "");
      if (!DEPTS[dept] || dept === "ip") throw new HttpError(400, "Unknown department");
      const me = await requireUser(env, body.session, DEPT_ROLES[dept]);
      if (!canDept(me.role, dept)) throw new HttpError(403, "Your login can't bill for this department");
      if (dept === "lab" || dept === "diagnostics") await needFeature(env, dept);
      const isNew = !x.id;
      const id = isNew ? crypto.randomUUID() : String(x.id);
      const b = isNew ? { dept, deptName: DEPT_NAMES[dept], payments: [], created: Date.now(), createdBy: me.user.name || me.role, date: clinicNow(env).date } : await getDoc(env, "bills", id);
      if (!b) throw new HttpError(404, "Bill not found");
      if (!isNew && (b.status === "cancelled" || b.status === "on-ip-bill" || (b.paid > 0 && me.role !== "admin"))) throw new HttpError(409, "This bill can't be changed now. Cancel it and make a new one.");
      if (isNew) { b.no = await nextNo(env, dept, DEPTS[dept]); b.branch = me.user.branch || ""; }
      b.patient = billPatient(x.patient || b.patient);
      if (!b.patient.name) throw new HttpError(400, "Enter the patient's name");
      b.visitId = clean(x.visitId ?? b.visitId, 64);
      b.items = x.items; b.discount = x.discount; b.note = clean(x.note, 300);
      // Admitted patient: the bill can go on the inpatient account instead of being paid now.
      if (x.toIp) {
        const adm = await activeAdmission(env, b.patient.id);
        if (!adm) throw new HttpError(400, "This patient is not admitted");
        b.admissionId = adm.id; b.status = "to-ip";
      } else if (b.status === "to-ip") { b.status = "unpaid"; b.admissionId = ""; }
      computeBill(b);
      if (!b.items.length) throw new HttpError(400, "Add at least one item");
      const pay = b.status === "to-ip" ? null : payment(body.pay, me.user.name || me.role);
      if (pay && pay.amount > b.balance + 0.001) throw new HttpError(400, `The bill is ₹${b.balance}. Enter the amount received, up to ₹${b.balance}.`);
      if (pay) { b.payments.push(pay); computeBill(b); }
      if (dept === "pharmacy") await applyStock(env, b);
      await putDoc(env, "bills", id, b);
      for (const oid of Array.isArray(x.orderIds) ? x.orderIds.slice(0, 50) : []) {
        const o = await getDoc(env, "orders", String(oid));
        if (o && !o.billId) await mutateDoc(env, "orders", String(oid), (x) => { x.billId = x.billId || id; });
      }
      if (dept === "pharmacy" && b.visitId) {
        const v = await getDoc(env, "visits", b.visitId);
        if (v) await mutateDoc(env, "visits", b.visitId, (x) => { x.pharmacyBillId = id; if (body.dispense && x.status === "sent") { x.status = "dispensed"; x.dispensedAt = Date.now(); } });
      }
      return json({ bill: Object.assign({ id }, b) });
    }

    case "/api/bills/pay": {
      const id = String(body.id || "");
      const b = await getDoc(env, "bills", id);
      if (!b) throw new HttpError(404, "Bill not found");
      const me = await requireUser(env, body.session, [...DEPT_ROLES[b.dept], "billing"]);
      if (b.status === "cancelled" || b.status === "to-ip" || b.status === "on-ip-bill") throw new HttpError(409, "This bill is not collected at the counter");
      const pay = payment(body, me.user.name || me.role);
      if (!pay) throw new HttpError(400, "Enter the amount received");
      if (pay.amount > b.balance + 0.001) throw new HttpError(400, `Only ₹${b.balance} is due on this bill`);
      b.payments.push(pay); computeBill(b);
      await putDoc(env, "bills", id, b);
      return json({ bill: Object.assign({ id }, b) });
    }

    case "/api/bills/cancel": {
      const id = String(body.id || "");
      const b = await getDoc(env, "bills", id);
      if (!b) throw new HttpError(404, "Bill not found");
      const me = await requireUser(env, body.session, DEPT_ROLES[b.dept]);
      if (b.status === "on-ip-bill") throw new HttpError(409, "This bill is already on a final inpatient bill");
      if (b.paid > 0 && me.role !== "admin") throw new HttpError(403, "Money was received on this bill. Only the admin can cancel it.");
      if (b.dept === "pharmacy") await applyStock(env, b, true);
      b.status = "cancelled"; b.cancelReason = clean(body.reason, 200); b.cancelledBy = me.user.name || me.role; b.cancelledAt = Date.now();
      await putDoc(env, "bills", id, b);
      for (const o of await listDocs(env, "orders", "json_extract(data, '$.billId') = ?", [id])) { delete o.billId; await putDoc(env, "orders", o.id, o); }
      return json({ ok: true });
    }

    case "/api/bills/list": {
      const me = await requireUser(env, body.session, ["pharmacy", "lab", "diagnostics", "billing", "staff"]);
      const conds = [], args = [];
      let dept = String(body.dept || "");
      if (["pharmacy", "lab", "diagnostics"].includes(me.role)) dept = me.role;
      if (dept) { conds.push("json_extract(data, '$.dept') = ?"); args.push(dept); }
      if (body.patientId) { conds.push("json_extract(data, '$.patient.id') = ?"); args.push(String(body.patientId).toUpperCase()); }
      else if (body.from || body.date) {
        conds.push("json_extract(data, '$.date') >= ? AND json_extract(data, '$.date') <= ?");
        args.push(String(body.from || body.date), String(body.to || body.date));
      } else { conds.push("json_extract(data, '$.date') >= ?"); args.push(addDays(clinicNow(env).date, -2)); }
      const list = (await listDocs(env, "bills", conds.join(" AND "), args)).sort((a, b) => b.created - a.created).slice(0, 300);
      return json({ bills: list });
    }

    case "/api/bills/patient": {
      // Hospital total for one patient: every department bill and inpatient stay.
      await requireUser(env, body.session, ["billing", "staff"]);
      const pid = String(body.patientId || "").toUpperCase();
      const p = await getDoc(env, "patients", pid);
      if (!p) throw new HttpError(404, "Patient not found");
      const bills = (await listDocs(env, "bills", "json_extract(data, '$.patient.id') = ?", [pid])).filter((b) => b.status !== "cancelled").sort((a, b) => b.created - a.created);
      const admissions = (await listDocs(env, "admissions", "json_extract(data, '$.patient.id') = ?", [pid])).sort((a, b) => b.admittedAt - a.admittedAt);
      const byDept = {};
      for (const d of Object.keys(DEPTS)) byDept[d] = { billed: 0, paid: 0, due: 0, count: 0 };
      for (const b of bills) {
        if (b.status === "to-ip" || b.status === "on-ip-bill") continue; // counted in the inpatient bill
        const t = byDept[b.dept]; t.billed = money(t.billed + b.total); t.paid = money(t.paid + b.paid); t.due = money(t.due + b.balance); t.count++;
      }
      const running = [];
      for (const a of admissions) if (a.status === "admitted") {
        const acc = await ipAccount(env, a);
        running.push({ id: a.id, no: a.no, total: acc.total, advance: acc.advance, due: acc.due });
        const t = byDept.ip; t.billed = money(t.billed + acc.total); t.paid = money(t.paid + acc.advance); t.due = money(t.due + acc.due); t.count++;
      }
      const total = Object.values(byDept).reduce((x, t) => ({ billed: money(x.billed + t.billed), paid: money(x.paid + t.paid), due: money(x.due + t.due) }), { billed: 0, paid: 0, due: 0 });
      return json({ patient: publicPatient(pid, p), byDept, total, bills, admissions: admissions.map((a) => ({ id: a.id, no: a.no, status: a.status, ward: a.ward, bed: a.bed, admittedAt: a.admittedAt, dischargedAt: a.dischargedAt || 0 })), running });
    }

    case "/api/bills/summary": {
      await requireUser(env, body.session, ["billing"]);
      const from = String(body.from || clinicNow(env).date), to = String(body.to || from);
      const bills = (await listDocs(env, "bills", "json_extract(data, '$.date') >= ? AND json_extract(data, '$.date') <= ?", [from, to])).filter((b) => b.status !== "cancelled");
      const byDept = {}, byMode = {};
      for (const d of Object.keys(DEPTS)) byDept[d] = { billed: 0, collected: 0, count: 0 };
      for (const b of bills) {
        const t = byDept[b.dept];
        if (b.status !== "to-ip" && b.status !== "on-ip-bill") { t.billed = money(t.billed + b.total); t.count++; }
      }
      // Money received in the period, by the day it was received
      const start = Date.parse(from + "T00:00:00Z") - Number(env.CLINIC_TZ_MINUTES ?? 330) * 60000, endT = start + (Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1) * 86400000;
      const recent = await listDocs(env, "bills", "json_extract(data, '$.date') >= ?", [addDays(from, -120)]);
      for (const b of recent) for (const pmt of b.payments || []) if (pmt.at >= start && pmt.at < endT && pmt.mode !== "Advance" && b.status !== "cancelled") {
        byDept[b.dept].collected = money(byDept[b.dept].collected + pmt.amount); byMode[pmt.mode] = money((byMode[pmt.mode] || 0) + pmt.amount);
      }
      for (const a of await listDocs(env, "admissions", "json_extract(data, '$.admittedAt') >= ?", [Date.now() - 400 * 86400000])) for (const d of a.deposits || []) if (d.at >= start && d.at < endT) {
        byDept.ip.collected = money(byDept.ip.collected + d.amount); byMode[d.mode] = money((byMode[d.mode] || 0) + d.amount);
      }
      const totals = Object.values(byDept).reduce((x, t) => ({ billed: money(x.billed + t.billed), collected: money(x.collected + t.collected) }), { billed: 0, collected: 0 });
      return json({ from, to, byDept, byMode, totals });
    }

    // ----- inpatients -----
    case "/api/ip/admit": {
      const me = await requireUser(env, body.session, ["billing", "staff", "doctor"]);
      await needFeature(env, "ip");
      const pid = String(body.patientId || "").toUpperCase();
      const p = await getDoc(env, "patients", pid);
      if (!p) throw new HttpError(404, "Find or register the patient first");
      if (await activeAdmission(env, pid)) throw new HttpError(409, "This patient is already admitted");
      const wards = await tariff(env, "ip");
      const w = wards.find((t) => t.name === body.ward && t.unit === "per day");
      const a = {
        no: await nextNo(env, "ipd", "IPD"), patient: billPatient(Object.assign({ id: pid }, p)), ward: w ? w.name : clean(body.ward, 60) || "General ward",
        wardRate: w ? w.price : Math.max(0, money(body.wardRate)), bed: clean(body.bed, 20), doctor: clean(body.doctor, 80), reason: clean(body.reason, 300),
        admittedAt: Date.now(), admittedBy: me.user.name || me.role, status: "admitted", charges: [], deposits: [],
      };
      const dep = payment(body.deposit, me.user.name || me.role);
      if (dep) a.deposits.push(dep);
      const id = crypto.randomUUID();
      await putDoc(env, "admissions", id, a);
      return json({ admission: Object.assign({ id }, a) });
    }

    case "/api/ip/list": {
      await requireUser(env, body.session, ["billing", "staff", "doctor", "pharmacy", "lab", "diagnostics"]);
      const status = body.status === "discharged" ? "discharged" : "admitted";
      let list = await listDocs(env, "admissions", "json_extract(data, '$.status') = ?", [status]);
      list = list.sort((a, b) => (status === "admitted" ? a.admittedAt - b.admittedAt : b.dischargedAt - a.dischargedAt)).slice(0, 100);
      const out = [];
      for (const a of list) { const acc = await ipAccount(env, a); out.push({ id: a.id, no: a.no, patient: a.patient, ward: a.ward, bed: a.bed, doctor: a.doctor, admittedAt: a.admittedAt, dischargedAt: a.dischargedAt || 0, status: a.status, days: acc.days, total: acc.total, advance: acc.advance, due: acc.due,
        reason: a.reason || "", diagnosis: a.dischargeSummary?.fields?.["Final diagnosis"] || "", procedures: a.dischargeSummary?.fields?.["Procedures done"] || "", mrd: a.mrd || null }); }
      return json({ admissions: out });
    }

    case "/api/ip/get": {
      await requireUser(env, body.session, ["billing", "staff", "doctor"]);
      const id = String(body.id || "");
      const a = await getDoc(env, "admissions", id);
      if (!a) throw new HttpError(404, "Admission not found");
      a.id = id;
      return json({ admission: a, account: await ipAccount(env, a), finalBill: a.finalBillId ? Object.assign({ id: a.finalBillId }, await getDoc(env, "bills", a.finalBillId)) : null });
    }

    case "/api/ip/update": {
      // Charges, advances, ward or bed change on an admitted patient.
      const me = await requireUser(env, body.session, ["billing", "staff"]);
      const id = String(body.id || "");
      const a = await getDoc(env, "admissions", id);
      if (!a) throw new HttpError(404, "Admission not found");
      if (a.status !== "admitted") throw new HttpError(409, "This patient is already discharged");
      a.id = id;
      const by = me.user.name || me.role;
      if (body.charge) {
        const c = body.charge, qty = Math.max(0, Number(c.qty) || 1), rate = Math.max(0, money(c.rate));
        if (!clean(c.desc, 160)) throw new HttpError(400, "Enter what the charge is for");
        a.charges.push({ id: randomFrom("abcdefghijkmnpqrstuvwxyz23456789", 8), desc: clean(c.desc, 160), qty, rate, amount: money(qty * rate), date: clinicNow(env).date, by });
      }
      if (body.removeCharge) {
        if (me.role !== "billing" && me.role !== "admin") throw new HttpError(403, "Only billing can remove a charge");
        a.charges = a.charges.filter((c) => c.id !== body.removeCharge);
      }
      if (body.deposit) {
        if (me.role !== "billing" && me.role !== "admin") throw new HttpError(403, "Only billing can take an advance");
        const d = payment(body.deposit, by); if (!d) throw new HttpError(400, "Enter the amount"); a.deposits.push(d);
      }
      if (body.bed !== undefined) a.bed = clean(body.bed, 20);
      if (body.ward) {
        const w = (await tariff(env, "ip")).find((t) => t.name === body.ward && t.unit === "per day");
        if (w) {
          // Bill the days so far at the old rate, then continue at the new one.
          const acc = await ipAccount(env, a);
          if (a.wardRate > 0) a.charges.push({ id: randomFrom("abcdefghijkmnpqrstuvwxyz23456789", 8), desc: `${a.ward} (${acc.days} day${acc.days > 1 ? "s" : ""}, before transfer)`, qty: acc.days, rate: a.wardRate, amount: money(acc.days * a.wardRate), date: clinicNow(env).date, by });
          a.ward = w.name; a.wardRate = w.price; a.wardSince = Date.now(); // admission date stays as it was
          a.transfers = (a.transfers || []).concat([{ to: w.name, at: Date.now(), by }]);
        }
      }
      delete a.id;
      await putDoc(env, "admissions", id, a);
      a.id = id;
      return json({ admission: a, account: await ipAccount(env, a) });
    }

    case "/api/ip/discharge": {
      // Final inpatient bill: room days, charges, department bills sent to IP, advances, discount, balance paid.
      const me = await requireUser(env, body.session, ["billing"]);
      const id = String(body.id || "");
      const a = await getDoc(env, "admissions", id);
      if (!a) throw new HttpError(404, "Admission not found");
      if (a.status !== "admitted") throw new HttpError(409, "Already discharged");
      a.id = id;
      a.dischargedAt = Date.now();
      const acc = await ipAccount(env, a);
      const by = me.user.name || me.role;
      const b = {
        dept: "ip", deptName: "Inpatient", no: await nextNo(env, "ip", "IP"), patient: a.patient, admissionId: id, admissionNo: a.no,
        items: acc.lines.map((l) => ({ desc: l.desc, qty: l.qty, rate: l.rate, ref: l.billId || "" })), discount: body.discount, note: clean(body.note, 300),
        payments: (a.deposits || []).map((d) => ({ amount: d.amount, mode: "Advance", ref: d.mode, at: d.at, by: d.by })),
        created: Date.now(), createdBy: by, date: clinicNow(env).date, admittedAt: a.admittedAt, dischargedAt: a.dischargedAt, ward: a.ward, bed: a.bed, doctor: a.doctor,
      };
      computeBill(b);
      const pay = payment(body.pay, by);
      if (pay && pay.amount > b.balance + 0.001) throw new HttpError(400, b.balance > 0 ? `Only ₹${b.balance} is due after the advance` : "Nothing is due: the advance covers the bill");
      if (pay) { b.payments.push(pay); computeBill(b); }
      const billId = crypto.randomUUID();
      await putDoc(env, "bills", billId, b);
      for (const l of acc.lines) if (l.billId) { const db2 = await getDoc(env, "bills", l.billId); if (db2) { db2.status = "on-ip-bill"; db2.ipBillId = billId; await putDoc(env, "bills", l.billId, db2); } }
      await mutateDoc(env, "admissions", id, (x) => { x.status = "discharged"; x.dischargedAt = a.dischargedAt; x.finalBillId = billId; x.dischargedBy = by; });
      return json({ bill: Object.assign({ id: billId }, b) });
    }

    // ----- AI reads an uploaded report (photo or PDF) -----
    case "/api/ai/report": {
      const me = await requireUser(env, body.session, ["doctor"]);
      const id = String(body.fileId || "");
      const f = await getDoc(env, "files", id);
      if (!f) throw new HttpError(404, "File not found");
      let b64 = f.data || "";
      if (f.r2) { const obj = env.FILES ? await env.FILES.get(f.r2) : null; if (!obj) throw new HttpError(404, "File not found in storage"); b64 = await obj.text(); }
      if (!b64) throw new HttpError(404, "The file is empty");
      const src = f.dicom ? "This file is an image converted from a DICOM study (PACS): " + Object.entries(f.dicom).map(([k, x]) => k + " " + x).join(", ") + ".\n" : "";
      const read = await aiReadFile(env, f, b64, src + clean(body.context, 6000));
      f.aiRead = { result: sanitize(read), at: Date.now(), by: me.user.name || me.role };
      await putDoc(env, "files", id, f);
      return json({ read, text: reportLines(read) });
    }

    case "/api/ai/transcribe": {
      // Voice dictation to text. OpenAI Whisper if a key is set, otherwise Cloudflare Workers AI Whisper (free allowance).
      await requireUser(env, body.session, ["doctor"]);
      await rateLimit(env, request, "transcribe", 60, 60);
      const b64 = String(body.audio || "").replace(/^data:[^,]*,/, "");
      if (b64.length < 200) throw new HttpError(400, "No audio received");
      if (b64.length > 27e6) throw new HttpError(413, "The recording is too long. Keep it under 10 minutes.");
      const lang = /^(ta|en|hi|te|ml|kn)$/.test(body.lang || "") ? body.lang : "";
      const mime = String(body.mime || "audio/webm").split(";")[0];
      const prompt = "Doctor's clinical dictation in India, Tamil and English mixed. Medical terms: hypertension, diabetes, tenderness, guarding, laparoscopic cholecystectomy, paracetamol.";
      let text = "";
      if (env.OPENAI_API_KEY) {
        const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const fd = new FormData();
        fd.append("file", new Blob([bin], { type: mime }), "dictation." + (/mp4|m4a|aac/.test(mime) ? "m4a" : /ogg/.test(mime) ? "ogg" : /wav/.test(mime) ? "wav" : /mpeg|mp3/.test(mime) ? "mp3" : "webm"));
        fd.append("model", env.OPENAI_TRANSCRIBE_MODEL || "whisper-1");
        fd.append("prompt", prompt);
        if (lang) fd.append("language", lang);
        const r = await fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` }, body: fd });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new HttpError(502, d?.error?.message || "Transcription failed");
        text = d.text || "";
      } else if (env.AI) {
        try {
          const out = await env.AI.run("@cf/openai/whisper-large-v3-turbo", { audio: b64, initial_prompt: prompt, ...(lang ? { language: lang } : {}) });
          text = out?.text || "";
        } catch (e) { throw new HttpError(502, "Transcription failed: " + String(e?.message || e)); }
      } else throw new HttpError(503, "Voice needs OPENAI_API_KEY or the Workers AI binding");
      if (!text.trim()) throw new HttpError(422, "No speech was heard in the recording");
      return json({ text: text.trim() });
    }

    case "/api/ai/series": {
      const me = await requireUser(env, body.session, ["doctor"]);
      await rateLimit(env, request, "aiseries", 30, 60);
      const ids = (Array.isArray(body.fileIds) ? body.fileIds : []).slice(0, 3).map(String);
      if (!ids.length) throw new HttpError(400, "No slices to read");
      const imgs = [];
      for (const id of ids) {
        const f = await getDoc(env, "files", id);
        if (!f || !/^image\//.test(f.type)) throw new HttpError(404, "Slice grid not found");
        let b64 = f.data || "";
        if (f.r2) { const obj = env.FILES ? await env.FILES.get(f.r2) : null; if (!obj) throw new HttpError(404, "File not found in storage"); b64 = await obj.text(); }
        imgs.push({ type: f.type, b64, id, f });
      }
      const se = body.series || {}, c = (k, n) => clean(se[k], n || 80);
      const about = `Study: ${[c("modality"), c("bodyPart"), c("study"), c("series")].filter(Boolean).join(", ") || "not stated"}. ${se.video ? "Taken from a recorded video or images of the scan." : "From DICOM."} ${Number(se.sent) || "?"} of ${Number(se.total) || "?"} slices sent${se.marked ? " (chosen by the doctor as key slices)" : " (evenly spaced through the series)"}${c("thickness") ? "; slice thickness " + c("thickness") + " mm" : ""}${c("windows") ? "; CT window: " + c("windows") : ""}. Tiles: ${clean(se.labels, 1500)}.`;
      const read = await aiReadImages(env, imgs, SERIES_PROMPT + "\n\n" + about + (body.context ? "\n\nClinical context:\n" + clean(body.context, 6000) : ""));
      const stamp = { result: sanitize(read), at: Date.now(), by: me.user.name || me.role };
      for (const x of imgs) { x.f.aiRead = stamp; await putDoc(env, "files", x.id, x.f); }
      return json({ read, text: reportLines(read) });
    }

    // ----- referral letters (OPD visit or admission) and the list of referral centres -----
    case "/api/referral/save": {
      const me = await requireUser(env, body.session, ["doctor"]);
      const r = Object.fromEntries(Object.entries(body.referral || {}).slice(0, 40).map(([k, v]) => [clean(k, 40), clean(v, 4000)]));
      if (!r.centre || !r.reason) throw new HttpError(400, "Enter the referral centre and the reason");
      const coll = body.admissionId ? "admissions" : "visits", id = String(body.admissionId || body.visitId || "");
      const doc = await getDoc(env, coll, id);
      if (!doc) throw new HttpError(404, "Not found");
      doc.referrals = (doc.referrals || []).concat([{ ...r, at: Date.now(), by: me.user.name || me.role }]).slice(-20);
      await putDoc(env, coll, id, doc);
      const ck = "c:" + String(r.centre).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80);
      const old = (await getDoc(env, "refcentres", ck)) || {};
      await putDoc(env, "refcentres", ck, { name: clean(r.centre, 120), dept: clean(r.dept, 80) || old.dept || "", phone: clean(r.centrePhone, 20) || old.phone || "", address: clean(r.centreAddress, 200) || old.address || "", n: (old.n || 0) + 1, last: Date.now() });
      return json({ ok: true, referrals: doc.referrals });
    }

    case "/api/referral/centres": {
      await requireUser(env, body.session, ["doctor", "staff"]);
      const list = (await listDocs(env, "refcentres")).sort((a, b) => (b.n || 0) - (a.n || 0)).slice(0, 100).map((c) => ({ name: c.name, dept: c.dept, phone: c.phone, address: c.address }));
      return json({ centres: list });
    }

    // ----- drug formulary: every medicine in the pharmacy plus the Rx Clinic reference, with a full monograph -----
    case "/api/drugs/list": {
      await requireUser(env, body.session, ["doctor", "pharmacy", "staff"]);
      const stock = await listDocs(env, "stock");
      const items = [], seen = new Set();
      for (const d of stock) {
        const key = String(d.generic || "").toLowerCase().trim();
        if (!key) continue;
        const c = coreFor(d.generic);
        items.push({ generic: d.generic, strength: d.strength || "", form: d.form || "", stock: d.stock || 0, price: d.price || d.mrp || 0, core: c ? c.id : "", inPharmacy: true });
        if (c) seen.add(c.id);
      }
      for (const c of DRUG_CORE) if (!seen.has(c.id)) items.push({ generic: c.name, strength: "", form: "", stock: 0, core: c.id, inPharmacy: false });
      items.sort((a, b) => String(a.generic).localeCompare(String(b.generic)));
      return json({ items, core: DRUG_CORE.map(corePublic) });
    }

    case "/api/drugs/monograph": {
      // Full monograph: the Rx Clinic reference for doses and toxic doses, plus an AI summary of the US FDA label
      // (indications, maximum dose, interactions, contraindications, side effects, overdose). Cached for 60 days.
      const me = await requireUser(env, body.session, ["doctor", "pharmacy", "staff"]);
      const generic = clean(body.generic, 120);
      if (!generic) throw new HttpError(400, "Choose a medicine");
      const core = corePublic(coreFor(generic));
      const key = "mono:" + generic.toLowerCase().replace(/[^a-z0-9+]+/g, " ").trim();
      const old = await getDoc(env, "drugmono", key);
      if (old && !body.refresh && old.at > Date.now() - 60 * 864e5) return json({ core, mono: old.mono, label: old.label, at: old.at, cached: true });
      await rateLimit(env, request, "drugmono", 60, 60);
      const ings = generic.split(/\s*(?:\+|\/|,| and | with )\s*/i).map((x) => x.trim()).filter((x) => x.length > 2).slice(0, 3);
      const labels = (await Promise.all(ings.map((i) => fdaLabelText(env, i).catch(() => null)))).filter(Boolean);
      const labelText = labels.map((l) => "INGREDIENT " + l.ingredient + ":\n" + Object.entries(l.sections).map(([k, t]) => k.toUpperCase() + ": " + t).join("\n")).join("\n\n").slice(0, 16000);
      const r = await chatOpenAI(env, [
        { role: "system", content: "You are a clinical pharmacologist writing a drug monograph for doctors and pharmacists in an Indian hospital. Be accurate and concise. Use Indian generic names and common Indian strengths. Use the US FDA label text given as the main source; where it is silent, use standard references (BNF, IAP, WHO) and say 'check' when unsure. Never invent a number you are unsure of: write 'not established' instead." },
        { role: "user", content: "Medicine: " + generic + (core ? "\nRx Clinic reference (keep consistent with this): " + JSON.stringify(core).slice(0, 2500) : "") + (labelText ? "\n\nUS FDA label:\n" + labelText : "\n\n(No FDA label found: likely an Indian-only medicine.)") +
          "\n\nReply ONLY JSON: {\"class\":\"\",\"uses\":[\"\"],\"adultDose\":[\"indication: dose, route, frequency\"],\"maxDose\":\"maximum single and daily adult dose\",\"paediatric\":\"mg/kg dose, frequency, maximum, age limits\",\"renal\":\"dose change by eGFR/CrCl\",\"hepatic\":\"\",\"contraindications\":[\"\"],\"interactions\":[{\"with\":\"drug or group\",\"effect\":\"\",\"action\":\"\",\"severity\":\"Major|Moderate|Minor\"}],\"sideEffects\":{\"common\":[\"\"],\"serious\":[\"\"]},\"overdose\":{\"toxicDose\":\"dose at which toxicity starts and the dose reported as potentially fatal, per kg where known\",\"features\":\"\",\"management\":\"\",\"antidote\":\"\"},\"pregnancy\":\"\",\"lactation\":\"\",\"monitoring\":[\"\"],\"ivAdministration\":\"dilution, concentration in mg/ml, rate, compatible fluids (if injectable)\",\"counselling\":[\"plain advice for the patient\"]}" },
      ], true);
      const mono = sanitize(r.json || {});
      const label = labels.map((l) => ({ ingredient: l.ingredient, updated: l.updated }));
      await putDoc(env, "drugmono", key, { mono, label, at: Date.now(), by: me.user.name || me.role });
      return json({ core, mono, label, at: Date.now() });
    }

    // ----- drug reference (RxNorm, RxClass, openFDA; see server/drugs.js) -----
    case "/api/drug/lookup": {
      await requireStaff(env, body.session, ["doctor", "pharmacy"]);
      return json(await drugLookup(body.q));
    }

    case "/api/drug/info": {
      await requireStaff(env, body.session, ["doctor", "pharmacy"]);
      const generic = clean(body.generic, 120);
      if (!generic) throw new HttpError(400, "Enter the medicine");
      let allergy = clean(body.allergies, 600);
      const vid = String(body.visitId || "");
      if (vid) {
        const v = await getDoc(env, "visits", vid);
        const pid = v?.patient?.id || "";
        const p = pid ? await getDoc(env, "patients", pid) : null;
        allergy = [allergy, v?.caseSheet?.past?.allergies, p?.allergy].filter(Boolean).join("; ");
      }
      const out = body.check ? await allergyCheck(generic, allergy) : await drugInfo(env, generic, allergy);
      return json(Object.assign({ allergyText: allergy }, out));
    }

    // ----- AI (OpenAI), for the doctor's tools -----
    // ----- SRK Bot (AI assistant for every staff login) and the hospital's own staff chat room -----
    case "/api/bot/ask": {
      const me = await requireUser(env, body.session, STAFF_ROLES);
      await rateLimit(env, request, "bot", 60, 10);
      const msgs = (Array.isArray(body.messages) ? body.messages : []).slice(-12)
        .map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: clean(m.content, 4000) })).filter((m) => m.content);
      if (!msgs.length || msgs[msgs.length - 1].role !== "user") throw new HttpError(400, "Type a question");
      let sys = botSystem(await clinicInfo(env), me);
      const ctx = clean(body.context, 8000);
      if (ctx && ["doctor", "staff", "admin"].includes(me.role)) sys += "\n\nThe user has this patient's case open (identifiers removed). Answer questions about this patient from it; say when something is not recorded. The treating doctor decides.\n" + ctx;
      const r = await chatOpenAI(env, [{ role: "system", content: sys }, ...msgs], false);
      return json({ reply: String(r.text || "").trim() || "Sorry, I have no answer. Please try again." });
    }

    case "/api/bot/public": {
      // Website visitors (mode "site") and patients (mode "patient"; their own records when signed in).
      await rateLimit(env, request, "pbot", 40, 10);
      const mode = body.mode === "site" ? "site" : "patient";
      const msgs = (Array.isArray(body.messages) ? body.messages : []).slice(-10)
        .map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: clean(m.content, 1500) })).filter((m) => m.content);
      if (!msgs.length || msgs[msgs.length - 1].role !== "user") throw new HttpError(400, "Type a question");
      let sys;
      if (mode === "site") sys = siteBotSystem();
      else {
        let mine = "";
        if (body.patientSession) {
          try {
            const pt = await requirePatient(env, body.patientSession);
            const hist = (await patientHistory(env, pt.uid)).slice(0, 5);
            mine = hist.map((h) => [
              "Visit " + h.date + (h.doctor ? " with " + h.doctor : "") + (h.diagnosis ? "; diagnosis: " + h.diagnosis : "") + (h.complaint ? "; complaint: " + h.complaint : ""),
              h.rx?.items?.length ? "Medicines: " + h.rx.items.map((i) => [i.form, i.generic, i.strength, i.dose, i.frequency, i.timing, i.duration, i.instructions].filter(Boolean).join(" ")).join(" | ") : "",
              h.rx?.advice?.length ? "Advice: " + h.rx.advice.join("; ") : "",
              h.rx?.review ? "Review date: " + h.rx.review + (h.rx.reviewNote ? " (" + h.rx.reviewNote + ")" : "") : "",
              h.reports?.length ? "Tests: " + h.reports.map((r) => r.test + " - " + r.status + (r.impression ? ": " + r.impression : r.result ? ": " + r.result : "")).join(" | ") : "",
            ].filter(Boolean).join("\n")).join("\n\n").slice(0, 7000);
          } catch { mine = ""; }
        }
        sys = patientBotSystem(await clinicInfo(env), mine, body.lang);
      }
      const r = await chatOpenAI(env, [{ role: "system", content: sys }, ...msgs], false);
      return json({ reply: String(r.text || "").trim() || "Sorry, I have no answer. Please try again." });
    }

    case "/api/team/list": {
      await requireUser(env, body.session, STAFF_ROLES);
      const since = Math.max(Number(body.since) || 0, Date.now() - 30 * 864e5);
      const list = (await listDocs(env, "teamchat", "json_extract(data, '$.at') > ?", [since])).sort((a, b) => a.at - b.at).slice(-200);
      return json({ messages: list });
    }

    case "/api/team/send": {
      const me = await requireUser(env, body.session, STAFF_ROLES);
      await rateLimit(env, request, "team", 120, 10);
      const text = clean(body.text, 2000);
      if (!text) throw new HttpError(400, "Type a message");
      await putDoc(env, "teamchat", crypto.randomUUID(), { at: Date.now(), by: me.user.name || me.role, role: me.role, uid: me.uid, text });
      if (/@srk\b/i.test(text)) {
        const recent = (await listDocs(env, "teamchat", "json_extract(data, '$.at') > ?", [Date.now() - 864e5])).sort((a, b) => a.at - b.at).slice(-12);
        const conv = recent.map((m) => ({ role: m.bot ? "assistant" : "user", content: m.bot ? m.text : `${m.by} (${m.role}): ${m.text}` }));
        let reply;
        try {
          const r = await chatOpenAI(env, [{ role: "system", content: botSystem(await clinicInfo(env), me) + " You are in the hospital's shared staff chat that everyone can read. Answer the latest message that mentions @SRK, addressing that person by name." }, ...conv], false);
          reply = String(r.text || "").trim() || "Sorry, I have no answer.";
        } catch (e) { reply = "I couldn't answer just now (" + (e.message || "AI error") + ")."; }
        await putDoc(env, "teamchat", crypto.randomUUID(), { at: Date.now(), by: "SRK Bot", role: "bot", bot: true, text: clean(reply, 6000) });
      }
      return json({ ok: true });
    }

    case "/api/team/delete": {
      const me = await requireUser(env, body.session, STAFF_ROLES);
      const id = String(body.id || "");
      const m = await getDoc(env, "teamchat", id);
      if (!m) throw new HttpError(404, "Message not found");
      if (me.role !== "admin" && m.uid !== me.uid) throw new HttpError(403, "You can delete only your own messages");
      await (await db(env)).prepare("DELETE FROM docs WHERE coll = 'teamchat' AND id = ?").bind(id).run();
      return json({ ok: true });
    }

    case "/api/ai": {
      await requireStaff(env, body.session, ["doctor"]);
      const prompt = clean(body.prompt, 60000);
      if (!prompt) throw new HttpError(400, "Empty prompt");
      return json(await askOpenAI(env, prompt, !!body.json));
    }
  }
  return json({ error: "Not found" }, 404);
}

/** Requests that change one record run in strict mode and are repeated on the newest version if two people saved at once. */
async function handleSafely(request, env) {
  if (request.method !== "POST" || !ONE_RECORD.has(new URL(request.url).pathname.replace(/\/+$/, ""))) return handle(request, env);
  const raw = await request.text(), strict = Object.create(env, { strict: { value: true } });
  for (let n = 0; ; n++) {
    try { return await handle(new Request(request.url, { method: "POST", headers: request.headers, body: raw }), strict); }
    catch (e) { if (!(e instanceof ConflictError) || n >= 7) throw e; await pause(n); }
  }
}

const SEC_HEADERS = { "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Strict-Transport-Security": "max-age=31536000" };

export default {
  async fetch(request, env) {
    try {
      const res = await handleSafely(request, env);
      if ((res.headers.get("content-type") || "").startsWith("text/html")) for (const [k, v] of Object.entries(SEC_HEADERS)) res.headers.set(k, v);
      return res;
    }
    catch (e) { return json({ error: e.message || "Server error" }, e.status || 500); }
  },
  // Daily cron (wrangler.toml [triggers]): review reminder calls.
  async scheduled(event, env, ctx) { ctx.waitUntil(runReminders(env).catch(() => {})); },
};

export { allSlots, makeSession, requireStaff, issueToken, clinicNow, validAadhaar, hashPassword, checkPassword };


// Booking page opened from the clinic QR code. Plain HTML, no app needed.
function bookingPage(c) {
  const esc = (x) => String(x || "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${BRAND_HEAD}<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Book an appointment · ${esc(c.name)}</title>
<style>
:root{--bg:#f4f7f6;--card:#fff;--fg:#14201f;--muted:#5a6b68;--line:#d6e0dd;--teal:#0e6a64;--soft:#dfeeeb;--red:#b3261e}
@media(prefers-color-scheme:dark){:root{--bg:#0f1716;--card:#172221;--fg:#e6efed;--muted:#9db0ac;--line:#2a3a38;--teal:#5fc2b8;--soft:#1d3633;--red:#f2867f}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:20px max(16px,env(safe-area-inset-left))}
main{max-width:520px;margin:0 auto;display:flex;flex-direction:column;gap:14px}h1{font:600 26px Georgia,serif;margin:0}.rx{color:var(--red)}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px;display:flex;flex-direction:column;gap:10px}
label{font-size:13px;color:var(--muted);display:flex;flex-direction:column;gap:4px}input,select,textarea{font:inherit;padding:10px;border:1px solid var(--line);border-radius:10px;background:var(--card);color:var(--fg)}
.row{display:flex;gap:8px}.row>*{flex:1}.slots{display:flex;flex-wrap:wrap;gap:6px}.slots button{border:1px solid var(--line);background:var(--card);color:var(--fg);border-radius:999px;padding:6px 12px;font:inherit;font-size:14px}
.slots button[aria-pressed=true]{background:var(--teal);color:#fff;border-color:var(--teal)}.slots button:disabled{opacity:.35}
.go{background:var(--teal);color:#fff;border:0;border-radius:999px;padding:13px;font:600 16px system-ui}.go:disabled{opacity:.5}.err{color:var(--red)}.ok{font-size:15px}.code{font:700 34px ui-monospace,monospace;color:var(--teal)}.muted{color:var(--muted);font-size:14px}
</style></head><body><main>
<div><h1><span class="rx">℞</span> ${esc(c.name || "Rx Clinic")}</h1><div class="muted">${esc(c.doctor)} ${c.qual ? "· " + esc(c.qual) : ""}<br>${esc(c.address)} ${c.phone ? "· " + esc(c.phone) : ""}</div></div>
<form class="card" id="f">
<label>Full name<input id="name" required maxlength="60" autocomplete="name"></label>
<div class="row"><label>Age<input id="age" inputmode="numeric" maxlength="3"></label><label>Sex<select id="sex"><option>Female</option><option>Male</option><option>Other</option></select></label></div>
<label>Mobile number<input id="phone" required inputmode="tel" maxlength="10" pattern="[0-9]{10}" autocomplete="tel"></label>
<label>Date<input id="date" type="date" required></label>
<div class="slots" id="slots"></div>
<label>Visit<select id="mode"><option value="clinic">At the clinic</option><option value="tele">Video consultation</option></select></label>
<label>Reason (optional)<textarea id="reason" rows="2" maxlength="300"></textarea></label>
<div class="err" id="err"></div>
<button class="go" id="go" type="submit">Book appointment</button>
</form>
<div class="card ok" id="done" hidden></div>
</main><script>
const $=(i)=>document.getElementById(i);let time="";
const t=new Date();const iso=(d)=>new Date(d.getTime()-d.getTimezoneOffset()*6e4).toISOString().slice(0,10);
$("date").min=iso(t);$("date").value=iso(t);
async function slots(){time="";$("slots").textContent="Loading times…";try{const r=await fetch("/api/slots?date="+$("date").value);const j=await r.json();
$("slots").innerHTML="";(j.slots||[]).forEach(s=>{const b=document.createElement("button");b.type="button";b.textContent=s.t;b.disabled=!s.free;b.setAttribute("aria-pressed","false");
b.onclick=()=>{time=s.t;[...$("slots").children].forEach(x=>x.setAttribute("aria-pressed",x===b?"true":"false"))};$("slots").appendChild(b)});
if(!$("slots").children.length)$("slots").textContent="No times left on this day. Choose another date.";}catch(e){$("slots").textContent="Couldn't load times."}}
$("date").onchange=slots;slots();
$("f").onsubmit=async(e)=>{e.preventDefault();$("err").textContent="";if(!time){$("err").textContent="Choose a time.";return}$("go").disabled=true;
try{const r=await fetch("/api/book",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:$("name").value,age:$("age").value,sex:$("sex").value,phone:$("phone").value,date:$("date").value,time,mode:$("mode").value,reason:$("reason").value,lang:"en"})});
const j=await r.json();if(!r.ok)throw new Error(j.error||"Couldn't book");const a=j.appointment;$("f").hidden=true;$("done").hidden=false;
$("done").innerHTML="<b>Booked.</b><div>"+a.date+" at "+a.time+(a.mode==="tele"?" · video consultation":"")+"</div><div class=muted>Your booking code</div><div class=code>"+a.code+"</div><div class=muted>Keep this code. "+(a.mode==="tele"?"Open the Rx Clinic app at the time and join with this code and your mobile number.":"Show it at the desk when you arrive.")+"</div>";}
catch(err){$("err").textContent=err.message}finally{$("go").disabled=false}};
</script></body></html>`;
}

// ---------- web sign-in and portal ----------
// Same look as the app's sign-in screen. Works in any browser and inside the app (WebView).

// ---------- one visual identity: the Rx Clinic mark, colours and type, shared by every page and print ----------
const BRAND = { teal: "#0f5f6b", deep: "#0a434b", coral: "#ff6f61", mint: "#2bb3a3" };
const BRAND_MARK = '<svg viewBox="0 0 64 64" width="30" height="30" aria-hidden="true"><rect width="64" height="64" rx="16" fill="#0f5f6b"/><text x="31" y="45" text-anchor="middle" font-family="Georgia,serif" font-weight="700" font-size="38" fill="#fff">℞</text><circle cx="50" cy="15" r="6" fill="#ff6f61"/></svg>';
const BRAND_HEAD = '<link rel="icon" href="/icon.svg" type="image/svg+xml"><meta name="theme-color" content="#0f5f6b">';
const WEB_CSS = `
:root{--bg:#eef3f2;--card:#fff;--fg:#14201f;--muted:#5a6b68;--line:#cfdcd9;--teal:#0f5f6b;--teal2:#0a434b;--coral:#ff6f61;--soft:#e3efed;--red:#b3261e;--rose:#c95c5c;--band:#eef1f1}
@media(prefers-color-scheme:dark){:root{--bg:#0d1514;--card:#16211f;--fg:#e6efed;--muted:#9db0ac;--line:#2b3b38;--teal:#5fc2b8;--teal2:#7fd3c9;--soft:#1b3330;--red:#f2867f;--rose:#d27272;--band:#1b2826}}
*{box-sizing:border-box}html,body{height:100%}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 "Segoe UI",Roboto,system-ui,-apple-system,sans-serif}
a{color:var(--teal)}button{font:inherit;cursor:pointer}:focus-visible{outline:2px solid var(--teal);outline-offset:2px}
.logo{display:flex;align-items:center;justify-content:center;gap:10px;font:700 40px/1 Georgia,"Times New Roman",serif;color:var(--teal);letter-spacing:-.5px}
.logo .rx{color:var(--coral);font-size:46px}.logo small{display:block;font:600 11px/1 system-ui;letter-spacing:.32em;color:var(--muted);text-transform:uppercase;margin-top:6px;text-align:center}
`;

function loginPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${BRAND_HEAD}<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Sign in · Rx Clinic</title><style>${WEB_CSS}
.wrap{min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:28px max(16px,env(safe-area-inset-left))}
.card{width:100%;max-width:440px;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden;box-shadow:0 18px 40px -28px rgba(10,40,36,.45)}
.top{padding:36px 30px 26px;display:flex;flex-direction:column;gap:18px}
h1{font:600 30px/1.2 "Segoe UI",system-ui;text-align:center;margin:4px 0 4px}
.field{position:relative}.field input{width:100%;padding:15px 48px 15px 16px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg);font:inherit;font-size:17px}
.field input:focus{border-color:var(--teal);outline:0;box-shadow:0 0 0 3px var(--soft)}
.field svg{position:absolute;right:14px;top:50%;transform:translateY(-50%);width:24px;height:24px;stroke:var(--muted);fill:none;stroke-width:1.7}
.field .eye{position:absolute;right:46px;top:50%;transform:translateY(-50%);background:none;border:0;color:var(--muted);font-size:13px}
.row{display:flex;justify-content:space-between;align-items:center;font-size:15px}
.row label{display:flex;align-items:center;gap:8px;color:var(--teal);cursor:pointer}.row input{width:20px;height:20px;accent-color:var(--teal)}
.row a{display:flex;align-items:center;gap:6px;text-decoration:none}
.btns{display:flex;flex-direction:column;align-items:center;gap:0;margin-top:6px}
.btn{width:78%;display:flex;align-items:center;justify-content:center;gap:12px;border:0;color:#fff;padding:14px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;font-size:15px}
.btn.new{background:var(--rose);width:72%}.btn.go{background:var(--teal)}.btn.go:hover{background:var(--teal2)}.btn:disabled{opacity:.6}
.btn svg{width:18px;height:18px;stroke:#fff;fill:none;stroke-width:2}
.err{color:var(--red);text-align:center;min-height:1.3em;font-size:14.5px}
.lic{background:var(--band);padding:20px 30px 22px;font-size:16px;line-height:1.45}
.lic b{color:var(--teal);letter-spacing:.04em;display:flex;align-items:center;gap:8px;font-size:15px}
.lic .exp{color:var(--red)}.lic .exp strong{font-weight:700}
.foot{margin-top:18px;color:var(--muted);font-size:14px;text-align:center}
</style></head><body><div class="wrap">
<form class="card" id="f" autocomplete="on">
<div class="top">
<div><div class="logo"><span class="rx">℞</span>Rx Clinic</div><div class="logo"><small>Hospital &amp; Clinic Suite</small></div></div>
<h1>Sign in</h1>
<div class="field"><input id="u" name="username" placeholder="Username" autocomplete="username" autocapitalize="none" spellcheck="false" required>
<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7"/></svg></div>
<div class="field"><input id="p" name="password" type="password" placeholder="Password" autocomplete="current-password" required>
<button type="button" class="eye" id="eye" aria-label="Show password">Show</button>
<svg viewBox="0 0 24 24"><circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.7 12.3 20 3m-3 3 2.5 2.5M14.5 8.5 17 11"/></svg></div>
<div class="row"><label><input type="checkbox" id="rem" checked>Remember me</label>
<a href="/terms"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M14 3H6v18h12V7z"/><path d="M14 3v4h4"/></svg>Terms</a></div>
<div class="err" id="err" role="alert"></div><div style="text-align:right;margin:-4px 0 6px"><a href="#" id="forgot" style="font-size:14px">Forgot admin password?</a></div>
<div class="btns">
<button type="button" class="btn new" id="new">New session <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg></button>
<button type="submit" class="btn go" id="go">Login <svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/></svg></button>
</div></div>
<div class="lic" id="lic"><b><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="m8.2 10.8 7.6-4.6M8.2 13.2l7.6 4.6"/></svg>LICENSED TO :</b>
<div id="who">Loading…</div><div class="exp" id="exp"></div></div>
</form>
<div class="foot">${new Date().getFullYear()} © ShazVerse Technologies · Rx Clinic</div>
</div><script>
const $=(i)=>document.getElementById(i);
const store=()=>{try{return localStorage.getItem("rx_remember")==="0"?sessionStorage:localStorage}catch{return null}};
const NEXT=(new URLSearchParams(location.search).get("next")||"").replace(/[^a-z/]/g,"");
const dest=(role)=>NEXT||(["doctor","staff","admin","billing","pharmacy","lab","diagnostics"].includes(role)?"/hmis":"/portal");
try{const s=localStorage.getItem("rx_session")||sessionStorage.getItem("rx_session");if(s&&!location.hash.includes("new"))location.replace(dest(localStorage.getItem("rx_role")||sessionStorage.getItem("rx_role")))}catch{}
try{$("u").value=localStorage.getItem("rx_user")||""}catch{}
$("eye").onclick=()=>{const t=$("p").type==="password";$("p").type=t?"text":"password";$("eye").textContent=t?"Hide":"Show"};
fetch("/api/license").then(r=>r.json()).then(l=>{
 const d=new Date(l.expires+"T00:00:00");const ds=d.toLocaleDateString("en-GB",{day:"2-digit",month:"short",year:"numeric"}).toUpperCase();
 $("who").innerHTML=(l.licensedTo||"Rx Clinic").replace(/</g,"&lt;")+",<br>"+(l.address||"").replace(/</g,"&lt;")+(l.address?"<br>":"")+l.plan+" plan"+(l.trial?" (trial)":"");
 $("exp").innerHTML=(l.expired?"License expired on ":"License expires on ")+"<strong>"+ds+"</strong>";
}).catch(()=>{$("who").textContent="Server not reachable"});
$("forgot").onclick=async(e)=>{e.preventDefault();const c=prompt("Reset code (the ADMIN_RESET_CODE secret you set in Cloudflare):");if(!c)return;const p=prompt("New admin password (at least 8 characters):");if(!p)return;
 try{const r=await fetch("/api/admin/recover",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code:c,password:p})});const j=await r.json();if(!r.ok)throw new Error(j.error||"Couldn\x27t reset");$("u").value=j.username;$("p").value="";$("err").textContent="Admin password changed. Sign in as "+j.username+" with the new password."}catch(err){$("err").textContent=err.message}};
$("new").onclick=()=>{try{["rx_session","rx_role"].forEach(k=>{localStorage.removeItem(k);sessionStorage.removeItem(k)})}catch{};$("p").value="";$("err").textContent="Started a new session. Sign in again.";$("u").focus()};
let MUST=null;
// First sign-in: the starting password must be replaced before the HMIS opens.
function askNewPassword(j,oldPw){MUST={j,oldPw};const box=document.createElement("div");box.innerHTML='<p style="margin:6px 0">First sign-in: choose your own password (at least 6 characters).</p><input id="n1" type="password" placeholder="New password" autocomplete="new-password" style="width:100%;margin:4px 0;padding:10px"><input id="n2" type="password" placeholder="New password again" autocomplete="new-password" style="width:100%;margin:4px 0;padding:10px">';
 $("err").before(box);$("go").firstChild.textContent="Save password ";$("n1").focus()}
async function saveNewPassword(){const a=$("n1").value,b=$("n2").value;if(a.length<6)throw new Error("Password must be at least 6 characters");if(a!==b)throw new Error("The two passwords don\x27t match");
 const r=await fetch("/api/me/password",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({session:MUST.j.session,old:MUST.oldPw,password:a})});const k=await r.json();if(!r.ok)throw new Error(k.error||"Couldn\x27t save the password");
 const s=store();s.setItem("rx_session",k.session);s.setItem("rx_role",MUST.j.role);s.setItem("rx_name",(MUST.j.user&&MUST.j.user.name)||"");s.removeItem("rx_must");location.href=dest(MUST.j.role)}
$("f").onsubmit=async(e)=>{e.preventDefault();$("err").textContent="";$("go").disabled=true;
 if(MUST){try{await saveNewPassword()}catch(err){$("err").textContent=err.message}finally{$("go").disabled=false}return}
 try{const r=await fetch("/api/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username:$("u").value.trim().toLowerCase(),password:$("p").value})});
 const j=await r.json();if(!r.ok)throw new Error(j.error||"Couldn't sign in");
 try{localStorage.setItem("rx_remember",$("rem").checked?"1":"0");if($("rem").checked)localStorage.setItem("rx_user",$("u").value.trim().toLowerCase());else localStorage.removeItem("rx_user");
}catch{}
 if(j.user&&j.user.mustChange){askNewPassword(j,$("p").value);return}
 try{const s=store();s.setItem("rx_session",j.session);s.setItem("rx_role",j.role);s.setItem("rx_name",(j.user&&j.user.name)||"");s.removeItem("rx_must")}catch{}
 location.href=dest(j.role)}catch(err){$("err").textContent=err.message}finally{$("go").disabled=false}};
</script></body></html>`;
}

function portalPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${BRAND_HEAD}<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Rx Clinic</title><style>${WEB_CSS}
header{background:var(--card);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:2}
.bar{max-width:1080px;margin:0 auto;display:flex;align-items:center;gap:14px;padding:12px max(16px,env(safe-area-inset-left))}
.bar .logo{font-size:24px;justify-content:flex-start}.bar .logo .rx{font-size:28px}.sp{flex:1}
.me{text-align:right;font-size:14px;line-height:1.3}.me b{display:block}.me span{color:var(--muted)}
.out{border:1px solid var(--line);background:none;color:var(--fg);border-radius:8px;padding:8px 12px}
main{max-width:1080px;margin:0 auto;padding:22px max(16px,env(safe-area-inset-left)) 48px;display:flex;flex-direction:column;gap:18px}
h1{font:600 26px/1.2 Georgia,serif;margin:0}.muted{color:var(--muted)}
.lic{background:var(--band);border-radius:10px;padding:10px 14px;font-size:14px;display:flex;flex-wrap:wrap;gap:6px 18px}.lic .exp{color:var(--red);font-weight:600}
.stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:12px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px}.stat small{display:block;color:var(--muted);font-size:11.5px;letter-spacing:.08em;text-transform:uppercase;font-weight:600}
.stat b{font:600 26px ui-monospace,Menlo,monospace;font-variant-numeric:tabular-nums}.stat span{display:block;color:var(--muted);font-size:13px}
.list{background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}
.item{display:flex;gap:12px;align-items:center;padding:12px 14px;border-bottom:1px solid var(--line)}.item:last-child{border:0}
.tok{font:600 20px ui-monospace,monospace;color:var(--teal);min-width:40px}.grow{flex:1;min-width:0}.grow b{display:block}.grow span{color:var(--muted);font-size:13.5px}
.pill{font-size:12px;font-weight:600;padding:3px 9px;border-radius:999px;background:var(--soft);color:var(--teal);white-space:nowrap}.pill.r{background:rgba(179,38,30,.12);color:var(--red)}
.app{background:var(--soft);border-radius:12px;padding:14px;display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between}
.app a{background:var(--teal);color:#fff;text-decoration:none;border-radius:8px;padding:10px 14px;font-weight:600}
.empty{padding:18px;color:var(--muted)}
</style></head><body>
<header><div class="bar"><div class="logo"><span class="rx">℞</span>Rx Clinic</div><div class="sp"></div><div class="me"><b id="nm"></b><span id="rl"></span></div><button class="out" id="out">Sign out</button></div></header>
<main><div class="lic" id="lic"></div><div><h1 id="hi"></h1><div class="muted" id="sub"></div></div>
<div class="stats" id="stats"></div><div id="listWrap"></div>
<div class="app"><div>Case sheets, prescribing, billing and video calls are in the Rx Clinic app. The web portal shows today's work.</div><span style="display:flex;gap:8px"><a href="/hmis">Open HMIS</a><a href="/login#new">Switch user</a></span></div>
</main><script>
const $=(i)=>document.getElementById(i);
const get=(k)=>{try{return localStorage.getItem(k)||sessionStorage.getItem(k)}catch{return null}};
const session=get("rx_session");if(!session)location.replace("/login");
const ROLES={doctor:"Doctor",staff:"Nursing staff",pharmacy:"Pharmacy",lab:"Lab",diagnostics:"Diagnostics",billing:"Billing",admin:"Admin"};
const esc=(s)=>String(s??"").replace(/[&<>"]/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const inr=(x)=>"₹"+Math.round(x||0).toLocaleString("en-IN");
async function api(p,b={}){const r=await fetch(p,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({session,...b})});const j=await r.json();
 if(r.status===401){signOut();throw new Error("signed out")}if(!r.ok)throw new Error(j.error||"Error");return j}
function signOut(){try{["rx_session","rx_role","rx_name","rx_must"].forEach(k=>{localStorage.removeItem(k);sessionStorage.removeItem(k)})}catch{};location.replace("/login")}
$("out").onclick=signOut;
const stat=(l,v,s="")=>'<div class="stat"><small>'+esc(l)+'</small><b>'+esc(v)+'</b><span>'+esc(s)+'</span></div>';
const list=(rows,empty)=>'<div class="list">'+(rows.length?rows.join(""):'<div class="empty">'+esc(empty)+'</div>')+'</div>';
(async()=>{
 const me=await api("/api/me");const role=me.role;const u=me.user||{};
 $("nm").textContent=u.name||"";$("rl").textContent=ROLES[role]||role;
 const h=new Date().getHours();$("hi").textContent=(h<12?"Good morning":h<17?"Good afternoon":"Good evening")+(u.name?", "+u.name:"");
 $("sub").textContent=new Date().toLocaleDateString("en-IN",{weekday:"long",day:"numeric",month:"long",year:"numeric"});
 fetch("/api/license").then(r=>r.json()).then(l=>{$("lic").innerHTML="<span><b>Licensed to:</b> "+esc(l.licensedTo)+"</span><span><b>Plan:</b> "+esc(l.plan)+(l.trial?" (trial)":"")+"</span><span class=exp>"+(l.expired?"License expired on ":"License expires on ")+esc(new Date(l.expires+"T00:00").toLocaleDateString("en-GB",{day:"2-digit",month:"short",year:"numeric"}))+"</span>"});
 if(get("rx_must"))$("sub").textContent+=" · Please set your own password in the app.";
 let S="",L="";
 if(role==="admin"){const o=await api("/api/admin/overview");
  S=stat("OPD checked in",o.opd.checkedIn,o.opd.waiting+" waiting")+stat("Appointments",o.appointments.total,o.appointments.tele+" video")+stat("Lab pending",o.lab.pending,o.lab.reported+" reported")+stat("Scans pending",o.diagnostics.pending,o.diagnostics.reported+" reported")+stat("To dispense",o.pharmacy.toDispense,o.pharmacy.outOfStock+" out of stock")+(o.billing?stat("Billed today",inr(o.billing.billed),"collected "+inr(o.billing.collected))+stat("Inpatients",o.billing.inpatients,"admitted"):"");}
 else if(role==="doctor"||role==="staff"){const v=(role==="doctor"?await api("/api/doctor/visits"):await api("/api/nurse/queue")).visits||[];
  S=stat("Checked in",v.length)+stat("Waiting",v.filter(x=>x.status!=="sent"&&x.status!=="dispensed"&&x.status!=="done").length)+stat("Emergency",v.filter(x=>x.urgent).length);
  L=list(v.map(x=>'<div class="item"><div class="tok">'+esc(x.token)+'</div><div class="grow"><b>'+esc(x.patient&&x.patient.name)+'</b><span>'+esc([x.patient&&x.patient.age?x.patient.age+" y":"",x.patient&&x.patient.sex,x.complaint].filter(Boolean).join(" · "))+'</span></div>'+(x.urgent?'<span class="pill r">Emergency</span>':'<span class="pill">'+esc(x.status||"waiting")+'</span>')+'</div>'),"No patients have checked in today.");}
 else if(role==="pharmacy"){const q=(await api("/api/pharmacy/queue")).queue||[];const t=q.filter(x=>x.status==="sent");
  S=stat("To dispense",t.length)+stat("Dispensed",q.length-t.length);
  L=list(q.map(x=>'<div class="item"><div class="tok">'+esc(x.token)+'</div><div class="grow"><b>'+esc(x.patient&&x.patient.name)+'</b><span>'+esc(((x.rx&&x.rx.items)||[]).map(i=>i.generic).join(", "))+'</span></div><span class="pill'+(x.status==="sent"?" r":"")+'">'+(x.status==="sent"?"To dispense":"Dispensed")+'</span></div>'),"No prescriptions yet.");}
 else if(role==="lab"||role==="diagnostics"){const o=(await api("/api/orders/list",{kind:role==="lab"?"lab":"imaging"})).orders||[];const p=o.filter(x=>x.status!=="reported");
  S=stat("Pending",p.length)+stat("Reported",o.length-p.length);
  L=list(o.map(x=>'<div class="item"><div class="grow"><b>'+esc(x.test)+'</b><span>'+esc((x.patient&&x.patient.name)+" · token "+x.token)+'</span></div><span class="pill'+(x.status==="reported"?"":" r")+'">'+esc(x.status)+'</span></div>'),"No orders.");}
 else if(role==="billing"){const s=await api("/api/bills/summary");
  S=stat("Billed today",inr(s.totals.billed))+stat("Collected today",inr(s.totals.collected))+Object.entries(s.byMode||{}).map(([k,v])=>stat(k,inr(v))).join("");
  L=list(Object.entries(s.byDept).map(([k,v])=>'<div class="item"><div class="grow"><b>'+esc({opd:"OPD",pharmacy:"Pharmacy",lab:"Lab",diagnostics:"Diagnostics",ip:"Inpatient"}[k])+'</b><span>'+v.count+' bills</span></div><span class="pill">'+inr(v.billed)+' billed · '+inr(v.collected)+' collected</span></div>'),"");}
 $("stats").innerHTML=S;$("listWrap").innerHTML=L;
})().catch(e=>{if(e.message!=="signed out")$("sub").textContent=e.message});
</script></body></html>`;
}

function termsPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${BRAND_HEAD}<meta name="viewport" content="width=device-width,initial-scale=1"><title>Terms · Rx Clinic</title>
<style>${WEB_CSS}main{max-width:720px;margin:0 auto;padding:28px 18px 48px}h1{font:600 28px Georgia,serif}li{margin-bottom:8px}</style></head><body><main>
<div class="logo" style="justify-content:flex-start"><span class="rx">℞</span>Rx Clinic</div><h1>Terms of use</h1>
<ol>
<li>Rx Clinic is software for registered medical practitioners and their staff. Clinical decisions remain the responsibility of the treating doctor.</li>
<li>AI suggestions (history, diagnosis, investigations, treatment) are aids for a qualified doctor to check, edit or reject. They are not a diagnosis.</li>
<li>Each login is for one person. Do not share passwords. The clinic admin creates, resets and disables logins.</li>
<li>Patient information is confidential. Use it only for the patient's care, billing and records, as required by law.</li>
<li>Aadhaar numbers are never stored in full. Only a protected key for search and the last four digits are kept.</li>
<li>The licence is for the plan and period shown on the sign-in page. Renew before the expiry date to keep access.</li>
<li>Back up exported records and keep printed copies as your local rules require.</li>
</ol>
<p><a href="/login">Back to sign in</a></p></main></body></html>`;
}

// ---------- product website (opened at the server's main address in a browser) ----------
function landingPage() {
  const ic = (d, c) => `<svg viewBox="0 0 24 24" fill="none" stroke="${c}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const I = {
    cal: ic('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18M8 14h2M14 14h2M8 18h2"/>', "#1b6f8a"),
    mic: ic('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>', "#e0573f"),
    brain: ic('<path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5 3 3 0 0 0 2 5 3 3 0 0 0 3 3h1V4z"/><path d="M15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5 3 3 0 0 1-2 5 3 3 0 0 1-3 3h-1V4z"/>', "#4447a3"),
    id: ic('<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="11" r="2.5"/><path d="M5.5 16.5c.7-1.6 2-2.5 3.5-2.5s2.8.9 3.5 2.5M15 10h3M15 13h3"/>', "#d8a51c"),
    rx: ic('<path d="M6 20V4h5a4 4 0 0 1 0 8H6M10 12l8 8M18 13l-6 6"/>', "#b3261e"),
    video: ic('<rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-3v10l-5-3z"/>', "#1b6f8a"),
    bed: ic('<path d="M3 18V6M3 14h18v4M21 14v-3a3 3 0 0 0-3-3h-7v6"/><circle cx="7" cy="10" r="2"/>', "#2e9e8a"),
    ot: ic('<circle cx="12" cy="5" r="2"/><path d="M4 12h16M7 12l-2 8M17 12l2 8M9 12V9h6v3"/>', "#1b6f8a"),
    flask: ic('<path d="M9 3h6M10 3v6L4.5 18.5A2 2 0 0 0 6.2 21h11.6a2 2 0 0 0 1.7-2.5L14 9V3"/><path d="M7 15h10"/>', "#e0573f"),
    scan: ic('<rect x="3" y="3" width="18" height="18" rx="9"/><circle cx="12" cy="12" r="4"/><path d="M12 3v3M12 18v3"/>', "#4447a3"),
    pill: ic('<rect x="3" y="9" width="18" height="6" rx="3" transform="rotate(-45 12 12)"/><path d="m9.5 9.5 5 5"/>', "#1b6f8a"),
    bill: ic('<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6M9 16h3"/>', "#f08c2e"),
    shield: ic('<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/><path d="m9 12 2 2 4-4"/>', "#2e9e8a"),
    home: ic('<path d="M3 11 12 4l9 7M5 10v10h14V10"/><path d="M12 13v5M9.5 15.5h5"/>', "#e0573f"),
    van: ic('<path d="M3 7h11v9H3zM14 10h4l3 3v3h-7"/><circle cx="7" cy="17" r="2"/><circle cx="17" cy="17" r="2"/><path d="M8.5 9.5v4M6.5 11.5h4"/>', "#1b6f8a"),
    bell: ic('<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 20a2 2 0 0 0 4 0"/>', "#f08c2e"),
    chart: ic('<path d="M4 20V4M4 20h16"/><path d="m7 15 4-4 3 3 5-6"/>', "#2e9e8a"),
    users: ic('<circle cx="9" cy="8" r="3"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><circle cx="17" cy="9" r="2.5"/><path d="M16 14c2.8 0 5 2.2 5 5"/>', "#1b6f8a"),
    doc: ic('<path d="M14 3H6v18h12V7z"/><path d="M14 3v4h4M9 12h6M9 16h6"/>', "#4447a3"),
    globe: ic('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>', "#1b6f8a"),
    qr: ic('<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 20h4v-3"/>', "#14201f"),
  };
  const feats = [
    [I.mic, "AI voice check-in", "Patients answer by voice in Tamil, Hindi or English. The doctor gets an English case sheet."],
    [I.brain, "AI diagnosis support", "Differential and provisional diagnosis, tests to order and results analysis, each with reasons."],
    [I.rx, "Smart prescriptions", "Doses, timing and duration, diet and lifestyle advice, review date. Checks your pharmacy stock."],
    [I.cal, "Appointments", "Booking slots, clinic QR code for patients, emergency and normal queues."],
    [I.video, "Video teleconsult", "Built in, with a waiting room. No Zoom or Meet needed."],
    [I.id, "Unique Patient IDs", "Linked to mobile or Aadhaar (stored masked). Every visit, report and bill in one record."],
    [I.users, "Out-patient management", "Nurse vitals, doctor queue, case sheets, certificates and referral letters."],
    [I.bed, "In-patient management", "Admission, wards and beds, transfers, daily charges, advances and discharge bill."],
    [I.ot, "OT management", "Theatre schedule, surgeons, checklists, consent and post-op notes."],
    [I.flask, "Laboratory", "Orders from the case sheet, samples, reports back to the doctor, lab billing."],
    [I.scan, "Diagnostics", "USG, CT, MRI, PET-CT and X-ray: schedule, findings, impression, billing."],
    [I.pill, "Pharmacy", "Stock and MRP, dispensing from the prescription, counter sales, stock alerts."],
    [I.bill, "Automated billing", "OPD, pharmacy, lab and scan bills; cash, UPI, card, insurance; the patient's hospital total."],
    [I.shield, "Insurance desk", "Pre-authorisation, claims and settlements, PM-JAY and CMCHIS."],
    [I.home, "Home care", "Doctor, nurse and physio visits at home with notes, vitals and billing."],
    [I.van, "Mobile medical units", "Health camps and van trips: team roster, screening, referrals."],
    [I.bell, "Reminders and follow-ups", "Review dates due, call-back lists, WhatsApp and AI reminder calls."],
    [I.chart, "Reports and analytics", "Daily collections, monthly sales, doctor-wise revenue, goals."],
    [I.doc, "Patient portal", "Patients see their ID, prescriptions, reports and bills on their phone."],
    [I.globe, "Web and mobile", "Android app plus a web portal for any computer. One login for both."],
  ];
  const art = {
    clinic: `<svg viewBox="0 0 120 100"><rect x="30" y="20" width="60" height="70" rx="3" fill="#fff" stroke="#14201f" stroke-width="3"/><rect x="14" y="44" width="16" height="46" fill="#e9c24c" stroke="#14201f" stroke-width="3"/><rect x="90" y="44" width="16" height="46" fill="#e9c24c" stroke="#14201f" stroke-width="3"/><path d="M60 30v20M50 40h20" stroke="#e0573f" stroke-width="7"/><rect x="48" y="66" width="24" height="24" fill="#dbe9f6" stroke="#14201f" stroke-width="3"/><path d="M60 66v24" stroke="#14201f" stroke-width="3"/></svg>`,
    hospital: `<svg viewBox="0 0 120 100"><rect x="38" y="10" width="44" height="82" fill="#5cc3b8"/><rect x="44" y="16" width="32" height="24" fill="#efe9da"/><path d="M60 20v16M52 28h16" stroke="#e0573f" stroke-width="5"/><rect x="14" y="40" width="24" height="52" fill="#a8ddd4"/><rect x="82" y="40" width="24" height="52" fill="#a8ddd4"/><g fill="#f4e27a"><rect x="20" y="48" width="6" height="6"/><rect x="20" y="62" width="6" height="6"/><rect x="20" y="76" width="6" height="6"/><rect x="94" y="48" width="6" height="6"/><rect x="94" y="62" width="6" height="6"/><rect x="94" y="76" width="6" height="6"/></g><rect x="50" y="62" width="20" height="30" fill="#cdeef0" stroke="#2d4a47" stroke-width="2"/></svg>`,
    pharmacy: `<svg viewBox="0 0 120 100"><rect x="44" y="6" width="32" height="22" fill="#4f8fd8" stroke="#2d3a4a" stroke-width="2.5"/><path d="M60 10v14M53 17h14" stroke="#fff" stroke-width="4"/><path d="M18 46 28 32h64l10 14z" fill="#4f8fd8" stroke="#2d3a4a" stroke-width="2.5"/><path d="M40 32l-5 14M60 32v14M80 32l5 14" stroke="#f6e6c8" stroke-width="7"/><rect x="24" y="46" width="72" height="42" fill="#c48a5a" stroke="#2d3a4a" stroke-width="2.5"/><rect x="34" y="54" width="18" height="34" fill="#dbe9f6" stroke="#2d3a4a" stroke-width="2.5"/><rect x="58" y="56" width="30" height="16" fill="#dbe9f6" stroke="#2d3a4a" stroke-width="2.5"/><rect x="16" y="88" width="88" height="5" fill="#2d3a4a"/></svg>`,
    lab: `<svg viewBox="0 0 120 100"><path d="M46 12h18M50 12v26L30 76a8 8 0 0 0 7 12h34a8 8 0 0 0 7-12L60 38V12" fill="#fff" stroke="#2d3a4a" stroke-width="3"/><path d="M36 66h38l6 12a6 6 0 0 1-5 8H35a6 6 0 0 1-5-8z" fill="#8fd3c4"/><rect x="80" y="24" width="14" height="62" rx="7" fill="#fff" stroke="#2d3a4a" stroke-width="3"/><rect x="81.5" y="52" width="11" height="32" rx="5" fill="#e0573f"/></svg>`,
  };
  const plans = [
    ["Bronze", "Solo clinic · 1 doctor · OPD", "₹1,000", "per doctor login / month"],
    ["Silver", "2–4 doctors · OPD + inpatient", "₹1,000", "per doctor login / month"],
    ["Gold", "5–20 doctors · full hospital · home care, mobile unit, insurance", "₹1,000", "per doctor login / month"],
    ["Platinum", "21+ doctors · OT · multi-speciality", "₹1,000", "per doctor login / month"],
  ];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${BRAND_HEAD}<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Rx Clinic · AI hospital and clinic software</title>
<meta name="description" content="AI hospital and clinic management software for India: voice check-in in Tamil, Hindi and English, AI diagnosis support, prescriptions, teleconsult, lab, diagnostics, pharmacy, inpatient, OT, billing and insurance.">
<style>
:root{--teal:#1b7f8f;--teal-d:#14606c;--mint:#55c1a9;--ink:#14201f;--muted:#5b6b70;--bg:#ffffff;--soft:#f2f6f6;--line:#e2eaea;--rx:#c62f26;--orange:#f2784b;--sky:#22b7dc}
*{box-sizing:border-box}body{margin:0;font:17px/1.6 "Segoe UI",Roboto,system-ui,-apple-system,sans-serif;color:var(--ink);background:var(--bg)}
a{color:inherit}img,svg{max-width:100%}.in{max-width:1100px;margin:0 auto;padding-left:max(18px,env(safe-area-inset-left));padding-right:max(18px,env(safe-area-inset-right))}
header{position:sticky;top:0;background:#fff;z-index:5;box-shadow:0 1px 0 var(--line)}
.nav{display:flex;align-items:center;gap:14px;padding-block:12px;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:8px;text-decoration:none;font:700 30px/1 Georgia,"Times New Roman",serif;color:var(--teal)}.brand b{color:var(--rx);font-size:34px}
.sp{flex:1}.btn{display:inline-block;text-decoration:none;font-weight:600;letter-spacing:.03em;padding:11px 18px;border:0;cursor:pointer;font-size:16px}
.btn.trial{background:var(--mint);color:#fff}.btn.login{background:var(--sky);color:#fff}.btn.big{padding:15px 28px;font-size:18px;letter-spacing:.08em;text-transform:uppercase}
.hero{background:var(--teal);color:#fff;position:relative;overflow:hidden}
.hero:before{content:"";position:absolute;inset:0;background-image:radial-gradient(rgba(255,255,255,.07) 1.5px,transparent 1.5px);background-size:26px 26px}
.hero .in{position:relative;display:grid;grid-template-columns:1.1fr .9fr;gap:36px;align-items:center;padding-block:56px}
.hero h1{font:700 clamp(30px,4.6vw,48px)/1.12 Georgia,serif;margin:0 0 16px}.hero p{font-size:18px;margin:0 0 14px;opacity:.95;max-width:56ch}
.hero .cta{display:flex;gap:12px;flex-wrap:wrap;margin-top:22px}.hero .chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:18px}
.chip{border:1px solid rgba(255,255,255,.45);border-radius:999px;padding:4px 12px;font-size:14px}
.phone{justify-self:center;width:270px;max-width:100%;background:#0f1d1c;border-radius:34px;padding:10px;box-shadow:0 30px 60px -30px rgba(0,0,0,.6)}
.scr{background:#f4f7f6;border-radius:26px;overflow:hidden;color:var(--ink);font-size:12.5px;padding:14px 12px;display:flex;flex-direction:column;gap:8px;min-height:470px}
.scr .t{font:700 16px Georgia,serif;display:flex;justify-content:space-between}.scr .t span{color:var(--rx)}
.q{background:#fff;border:1px solid #d6e0dd;border-radius:12px;padding:10px}.q b{display:block;font-size:13px}.q small{color:var(--muted)}
.opt{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}.opt span{background:#e8efed;border-radius:8px;padding:4px 8px}.opt .on{background:#0e6a64;color:#fff}
.ai{background:#edeefa;border:1px solid #c9cbf0;border-radius:12px;padding:10px}.ai b{color:#4447a3}.mic{align-self:center;width:54px;height:54px;border-radius:50%;background:#0e6a64;display:grid;place-items:center;margin-top:auto}
.mic svg{width:26px;height:26px}
section{padding-block:60px}h2{font:600 clamp(26px,3.4vw,36px)/1.2 "Segoe UI",system-ui;text-align:center;margin:0 0 36px;color:#4b5a5f}
.prods{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:22px}
.prod{text-align:center;display:flex;flex-direction:column;align-items:center;gap:10px;padding:10px}.prod h3{margin:0;font-size:20px;color:#4b5a5f}.prod svg{width:150px;height:125px}.prod p{margin:0;color:var(--muted)}
.feat{background:var(--mint);color:#fff}.feat h2{color:#fff}
.fg{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px 36px}
.f{display:flex;gap:16px;align-items:center}.f .c{flex:none;width:76px;height:76px;border-radius:50%;background:#fff;display:grid;place-items:center;box-shadow:0 8px 20px -14px rgba(0,0,0,.5)}
.f .c svg{width:38px;height:38px}.f b{display:block;font-size:19px}.f span{font-size:15px;opacity:.95}
.why{background:var(--soft)}.wg{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px}
.w{background:#fff;border:1px solid var(--line);border-radius:14px;padding:20px}.w b{font:700 34px Georgia,serif;color:var(--teal);display:block}.w p{margin:4px 0 0;color:var(--muted)}
.pg{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px}
.p{border:1px solid var(--line);border-radius:14px;padding:20px;display:flex;flex-direction:column;gap:6px}.p h3{margin:0;font-size:20px}.p .pr{font:700 22px ui-monospace,Menlo,monospace;color:var(--teal)}.p small{color:var(--muted)}
.p.hl{border:2px solid var(--mint)}
.note{text-align:center;color:var(--muted);margin-top:16px;font-size:15px}
.trialsec{background:var(--teal);color:#fff;position:relative}.trialsec:before{content:"";position:absolute;inset:0;background-image:radial-gradient(rgba(255,255,255,.07) 1.5px,transparent 1.5px);background-size:26px 26px}
.trialsec .in{position:relative;max-width:640px}.trialsec h2{color:#fff}
form{display:grid;gap:14px}label{display:block;font-weight:600;color:#d9f0f2}label input,label select,label textarea{display:block;width:100%;margin-top:6px}label i{color:#ffb3a7;font-style:normal}
input,select,textarea{font:inherit;padding:13px 14px;border:1px solid #cfdde0;background:#f5f9fa;color:var(--ink);border-radius:2px}
.two{display:grid;grid-template-columns:1fr 1fr;gap:14px}.hp{position:absolute;left:-9999px}
.submit{background:var(--orange);color:#fff;border:0;padding:15px 34px;font:700 18px system-ui;cursor:pointer;justify-self:start}.submit:disabled{opacity:.6}
.msg{min-height:1.4em;font-weight:600}.msg.ok{color:#c9ffe9}.msg.err{color:#ffd0c8}
.contact{background:#f2f2f2;text-align:center}.contact p{color:var(--muted);font-size:19px;margin:-18px 0 22px}
footer{background:var(--mint);color:#fff;padding-block:30px}.fgrid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:20px}footer b{font-size:18px;display:block;margin-bottom:6px}footer a{display:block;text-decoration:none;opacity:.95}
:focus-visible{outline:3px solid var(--orange);outline-offset:2px}
@media(max-width:900px){.hero .in{grid-template-columns:1fr}.prods,.pg{grid-template-columns:repeat(2,minmax(0,1fr))}.wg{grid-template-columns:1fr}.fg{grid-template-columns:1fr}}
@media(max-width:520px){.prods{grid-template-columns:1fr}.pg{grid-template-columns:1fr}.two{grid-template-columns:1fr}.fgrid{grid-template-columns:1fr}.brand{font-size:26px}.btn{padding:10px 13px;font-size:15px}}
</style></head><body>
<header><div class="in nav"><a class="brand" href="/home"><b>℞</b>Rx Clinic</a><div class="sp"></div><a class="btn trial" href="#trial">Start a free trial</a><a class="btn login" href="/login">Register / Login</a></div></header>

<div class="hero"><div class="in"><div>
<h1>AI hospital and clinic software, made for India</h1>
<p><b>Rx Clinic</b> runs your OPD, IPD, OT, lab, diagnostics, pharmacy and billing in one app, with AI that helps at every step.</p>
<p>Patients check in by voice in their own language. Doctors get an English case sheet, AI diagnosis support with reasons, and a prescription that checks pharmacy stock.</p>
<div class="cta"><a class="btn trial big" href="#trial">Start a free trial</a><a class="btn login big" href="/login">Login</a></div>
<div class="chips"><span class="chip">தமிழ்</span><span class="chip">हिन्दी</span><span class="chip">English</span><span class="chip">Android + web</span><span class="chip">30-day free trial</span></div>
</div>
<div class="phone" aria-hidden="true"><div class="scr">
<div class="t">Check-in <span>℞</span></div>
<div class="q"><small>Question 3 of 9 · Tamil</small><b>வயிற்று வலி எத்தனை நாட்களாக உள்ளது?</b><small>How many days have you had stomach pain?</small><div class="opt"><span>1 நாள்</span><span class="on">1 வாரம்</span><span>1 மாதம்</span></div></div>
<div class="ai"><b>AI · Provisional diagnosis</b><br>Acid peptic disease<br><small>Why: burning epigastric pain, worse when hungry, NSAID use</small></div>
<div class="q"><b>℞ Tab Pantoprazole 40 mg</b><small>1-0-0 · before food · 14 days · <span style="color:#24734a">In pharmacy</span></small></div>
<div class="mic">${ic('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>', "#fff")}</div>
</div></div></div></div>

<section><div class="in"><h2>Tailored products that fit your needs</h2><div class="prods">
<div class="prod">${art.clinic}<h3>Private practices &amp; clinics</h3><p>AI case sheets and prescriptions for the independent practice.</p></div>
<div class="prod">${art.hospital}<h3>Hospitals</h3><p>OPD, IPD, OT, wards, insurance and billing in one place.</p></div>
<div class="prod">${art.pharmacy}<h3>Pharmacies</h3><p>Stock, MRP, dispensing straight from the prescription, alerts.</p></div>
<div class="prod">${art.lab}<h3>Labs &amp; diagnostics</h3><p>Orders, reports and billing for lab tests, USG, CT, MRI and PET-CT.</p></div>
</div></div></section>

<section class="feat"><div class="in"><h2>Key features</h2><div class="fg">
${feats.map(([i, t, d]) => `<div class="f"><div class="c">${i}</div><div><b>${t}</b><span>${d}</span></div></div>`).join("")}
</div></div></section>

<section class="why"><div class="in"><h2>Why Rx Clinic</h2><div class="wg">
<div class="w"><b>3 languages</b><p>Voice check-in in Tamil, Hindi and English. The case sheet comes out in English for the doctor.</p></div>
<div class="w"><b>AI with reasons</b><p>Every suggestion explains why. The doctor accepts, edits or rejects; nothing goes on the prescription by itself.</p></div>
<div class="w"><b>One Patient ID</b><p>OPD, inpatient, lab, scans, pharmacy and bills under one ID, linked to mobile or Aadhaar.</p></div>
</div></div></section>

<section><div class="in"><h2>Simple pricing</h2><div class="pg">
${plans.map(([n, d, p, f], i) => `<div class="p${i === 2 ? " hl" : ""}"><h3>${n}</h3><small>${d}</small><div class="pr">${p}</div><small>${f}</small></div>`).join("")}
</div><p class="note">Prices per month, plus GST. Pay yearly and get 2 months free. Every plan starts with a 30-day free trial.</p></div></section>

<section class="trialsec" id="trial"><div class="in"><h2>Start a free trial</h2>
<form id="tf" novalidate>
<label>Name <i>*</i><input name="name" required maxlength="80" autocomplete="name"></label>
<div class="two"><label>Email <i>*</i><input name="email" type="email" required maxlength="120" autocomplete="email"></label>
<label>Phone number <i>*</i><input name="phone" required inputmode="tel" maxlength="14" autocomplete="tel"></label></div>
<label>Hospital or clinic name <i>*</i><input name="hospital" required maxlength="120" autocomplete="organization"></label>
<div class="two"><label>City <i>*</i><input name="city" required maxlength="60" autocomplete="address-level2"></label>
<label>Number of doctors<select name="plan"><option value="bronze">1 (Bronze)</option><option value="silver">2–4 (Silver)</option><option value="gold" selected>5–20 (Gold)</option><option value="platinum">21+ (Platinum)</option></select></label></div>
<label>Anything we should know? (optional)<textarea name="message" rows="3" maxlength="500"></textarea></label>
<input class="hp" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
<div class="msg" id="tm" role="status"></div>
<button class="submit" id="ts" type="submit">Submit</button>
</form></div></section>

<section class="contact"><div class="in"><h2>Contact us</h2><p>Get in touch with us for a demo or more information.</p><a class="btn big" style="background:var(--sky);color:#fff" href="#trial">Start a free trial</a></div></section>

<footer><div class="in fgrid">
<div><b>Rx Clinic</b><a href="#trial">Free trial</a><a href="/login">Login</a><a href="/book">Book an appointment</a></div>
<div><b>Product</b><a href="/terms">Terms of use</a><span>Android app and web portal</span></div>
<div><b>ShazVerse Technologies</b><span>Made in India · ${new Date().getFullYear()}</span></div>
</div></footer>
<script>
const f=document.getElementById("tf"),m=document.getElementById("tm"),b=document.getElementById("ts");
f.onsubmit=async(e)=>{e.preventDefault();m.className="msg";m.textContent="";b.disabled=true;
 const d=Object.fromEntries(new FormData(f).entries());
 try{const r=await fetch("/api/trial",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(d)});const j=await r.json();
 if(!r.ok)throw new Error(j.error||"Couldn't send. Please try again.");f.reset();m.className="msg ok";m.textContent="Thank you. We'll call you within one working day to set up your free trial."}
 catch(err){m.className="msg err";m.textContent=err.message}finally{b.disabled=false}};
</script>${publicBot({ mode: "site", title: "SRK Bot · Rx Clinic", button: "Ask SRK Bot", hello: "Hello! I can tell you about Rx Clinic: features, plans and the free trial.", chips: ["What does Rx Clinic do?", "How much does it cost?", "How do I start the free trial?", "Does it work in Tamil?"], placeholder: "Ask about Rx Clinic", note: "AI answers. For anything else, write to contact@shazverse.com" })}</body></html>`;
}

// ---------- HMIS web: doctor's dashboard and patient chart (/hmis) ----------
function hmisPage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${BRAND_HEAD}<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Rx Clinic HMIS</title><style>
:root{--top:#0f5f6b;--top2:#0b4c56;--bg:#f3f6f7;--card:#fff;--fg:#17242a;--muted:#5d6d74;--line:#dbe4e7;--head:#1d6f86;--accent:#0e8a7d;--soft:#e6f2f1;--red:#c0392b;--amber:#b7791f;--green:#23855a;--banner:#f6c343;
--t1:#ece9fb;--t1i:#5b4fcf;--t2:#fbe8f1;--t2i:#c2457f;--t3:#e2f4ec;--t3i:#23855a;--t4:#e0f3f8;--t4i:#1d7f9b;--t5:#fde7e5;--t5i:#c0392b}
*{box-sizing:border-box}html,body{height:100%}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 "Segoe UI",Roboto,system-ui,sans-serif}
button,input,select,textarea{font:inherit;color:inherit}button{cursor:pointer}:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.top{background:var(--top);color:#fff;display:flex;align-items:center;gap:12px;padding:8px max(14px,env(safe-area-inset-left));position:sticky;top:0;z-index:20}
.logo{font:700 21px Georgia,serif;display:flex;gap:6px;align-items:center;white-space:nowrap;cursor:pointer}.logo b{color:#ffb4ab}.logo small{font:600 10px system-ui;letter-spacing:.2em;opacity:.8;margin-left:4px}
.top .sp{flex:1}.top input{border:0;border-radius:6px;padding:7px 10px;width:min(320px,38vw);color:#17242a}.top .u{font-size:13px;text-align:right;line-height:1.2}.top .u span{opacity:.8}
.top button{background:var(--top2);border:1px solid rgba(255,255,255,.25);color:#fff;border-radius:6px;padding:6px 10px}
main{padding:12px max(14px,env(safe-area-inset-left)) 40px}
.bar2{display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap}.bar2 h1{font-size:15px;margin:0;font-weight:700;text-transform:uppercase;letter-spacing:.03em}.bar2 .sp{flex:1}
.chip{border:1px solid var(--line);background:var(--card);border-radius:999px;padding:4px 12px;font-size:13px}.chip.on{background:var(--head);color:#fff;border-color:var(--head)}
.tiles{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px;margin-bottom:12px}
.tile{border-radius:8px;padding:10px 12px;display:grid;grid-template-columns:auto 1fr;gap:2px 10px;align-items:center;cursor:pointer;border:1px solid transparent}.tile:hover{border-color:var(--line)}
.tile svg{width:26px;height:26px;grid-row:span 2}.tile b{font-size:20px;line-height:1}.tile .n{font-size:13px;font-weight:600}.tile .s{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:4px 10px;font-size:12px;color:var(--muted);margin-top:4px}
.tile .s i{font-style:normal;background:rgba(255,255,255,.75);border-radius:4px;padding:0 5px;font-weight:600;color:var(--fg)}
.tbl-wrap{background:var(--card);border:1px solid var(--line);border-radius:6px;overflow:auto}
table{border-collapse:collapse;width:100%;min-width:900px}th{background:var(--head);color:#fff;text-align:left;font-size:12px;text-transform:uppercase;letter-spacing:.03em;padding:8px 10px;white-space:nowrap;font-weight:600}
td{padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:middle}tr.r:hover td{background:#f5fafa;cursor:pointer}
.pn b{display:block}.pn small{color:var(--muted)}.pill{display:inline-block;font-size:11.5px;font-weight:600;border-radius:999px;padding:2px 8px;background:var(--soft);color:var(--accent);white-space:nowrap}
.pill.red{background:#fde7e5;color:var(--red)}.pill.amb{background:#fdf1dc;color:var(--amber)}.pill.grn{background:#e2f4ec;color:var(--green)}.pill.gry{background:#eef1f2;color:var(--muted)}
.prog{width:80px;height:6px;background:#e4ecee;border-radius:3px;overflow:hidden;display:inline-block;vertical-align:middle;margin-right:6px}.prog i{display:block;height:100%;background:var(--accent)}
.btn{border:1px solid var(--line);background:var(--card);border-radius:6px;padding:6px 12px}.btn.p{background:var(--accent);color:#fff;border-color:var(--accent)}.btn.d{color:var(--red)}.btn:disabled{opacity:.55}
.empty{padding:24px;text-align:center;color:var(--muted)}
/* chart */
.chart{display:grid;grid-template-columns:230px minmax(0,1fr);gap:12px;align-items:start}.chart>section,.side{min-width:0}.rx td:nth-child(2){min-width:170px}.rx td:nth-child(8){min-width:150px}
.side{background:var(--card);border:1px solid var(--line);border-radius:6px;overflow:hidden;position:sticky;top:100px}
.nav{background:#fff;border-bottom:1px solid var(--line);display:flex;gap:2px;align-items:center;padding:4px max(14px,env(safe-area-inset-left));overflow-x:auto;position:sticky;top:50px;z-index:19}
.nav a{padding:7px 12px;border-radius:6px;text-decoration:none;color:var(--muted);font-weight:600;white-space:nowrap;font-size:13.5px}.nav a.on{background:var(--soft);color:var(--head)}.nav .sp{flex:1}
#bell{border:0;background:none;font-size:18px;position:relative;padding:4px 8px}#bn{position:absolute;top:0;right:0;background:var(--red);color:#fff;border-radius:999px;font-size:10px;padding:1px 5px;display:none;font-style:normal}
.side .ban{background:var(--banner);font-weight:700;padding:6px 10px;text-transform:uppercase;font-size:13px}
.side .id{display:flex;gap:10px;padding:10px;align-items:center;border-bottom:1px solid var(--line)}.av{width:52px;height:52px;border-radius:8px;background:#dfe7ea;display:grid;place-items:center;font:700 20px Georgia,serif;color:var(--head);flex:none}
.side dl{margin:0;padding:8px 10px;display:grid;gap:6px;border-bottom:1px solid var(--line)}.side dt{font-size:11px;color:var(--muted)}.side dd{margin:0;font-weight:600;font-size:12.5px}
.side h4{margin:0;padding:7px 10px;font-size:12px;display:flex;justify-content:space-between;align-items:center;background:#f6f9fa;border-bottom:1px solid var(--line);text-transform:uppercase;letter-spacing:.04em}
.side h4 button{border:0;background:none;color:var(--accent);font-size:18px;line-height:1;padding:0 2px}
.vit{padding:6px 10px;display:grid;grid-template-columns:1fr auto;gap:3px 8px;font-size:12.5px;border-bottom:1px solid var(--line)}.vit span{color:var(--muted)}.vit b.hi{color:var(--red)}
.side p{margin:0;padding:6px 10px 10px;font-size:12.5px;border-bottom:1px solid var(--line);white-space:pre-wrap}
.tabs{display:flex;gap:2px;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:4px;overflow-x:auto;margin-bottom:10px}
.tabs button{border:0;background:none;padding:7px 12px;border-radius:5px;white-space:nowrap;color:var(--muted);font-weight:600;font-size:13px;display:flex;gap:6px;align-items:center}.tabs button.on{background:var(--head);color:#fff}
.tabs svg{width:15px;height:15px}
.sub{display:flex;gap:4px;border-bottom:1px solid var(--line);margin-bottom:10px;overflow-x:auto}.sub button{border:0;background:none;padding:8px 14px;color:var(--muted);font-weight:600;border-bottom:2px solid transparent;white-space:nowrap}.sub button.on{color:var(--head);border-color:var(--head)}
.grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.panel{background:var(--card);border:1px solid var(--line);border-radius:6px;overflow:hidden;min-width:0}.panel>h3{margin:0;background:var(--head);color:#fff;font-size:12px;text-transform:uppercase;letter-spacing:.04em;padding:7px 10px;display:flex;justify-content:space-between;align-items:center}
.panel>h3 small{text-transform:none;letter-spacing:0;opacity:.85;font-weight:400}.panel table{min-width:0}.panel th{background:#f1f6f7;color:var(--muted);font-size:11px}.panel td{font-size:12.5px}.pb{padding:12px;display:grid;gap:10px}
label.f{display:grid;gap:4px;font-size:12px;color:var(--muted);font-weight:600}label.f input,label.f select,label.f textarea{border:1px solid var(--line);border-radius:5px;padding:7px 9px;background:#fff;color:var(--fg);font-weight:400;font-size:13.5px;width:100%}
.fr{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.aibox{border:1px solid #c9d8f0;background:#eef4fd;border-radius:10px;padding:10px 12px;margin:8px 0}.aibox h4{margin:2px 0 6px;font-size:16px}.aibox small{color:var(--muted)}.aibox ul{margin:4px 0 6px 18px;padding:0}.aibox p{margin:4px 0}
.ccc{border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:10px;background:var(--card)}.cch{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px}.cch small,.ccr small{color:var(--muted)}.ccc .x,.ccr .x{margin-left:auto;border:0;background:none;font-size:18px;color:var(--muted);cursor:pointer}
.ccr{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--line)}.ccr .f{margin:0}.seg{display:inline-flex}.seg button{border:1px solid var(--line);background:var(--card);padding:4px 10px;font-size:12.5px;cursor:pointer}.seg button:first-child{border-radius:6px 0 0 6px}.seg button:last-child{border-radius:0 6px 6px 0}.seg button.on{background:var(--accent);color:#fff;border-color:var(--accent)}
.sysg{display:flex;flex-wrap:wrap;gap:6px;margin:10px 0 4px}.sysg button{border:1px solid var(--line);background:var(--soft);border-radius:8px;padding:6px 10px;font-size:13px;cursor:pointer}.sysg button.on{background:var(--accent);color:#fff;border-color:var(--accent)}.sysg button b{background:#fff;color:var(--accent);border-radius:999px;padding:0 6px;margin-left:4px;font-size:11px}.panel .hint{color:var(--muted);font-size:12.5px;margin-top:6px}
.sug2{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0;max-height:240px;overflow:auto}.sug2 button{border:1px solid var(--line);background:var(--card);border-radius:999px;padding:5px 11px;font-size:13px;cursor:pointer}.sug2 small{color:var(--muted)}.sug2 .hint{color:var(--muted);font-size:12.5px}
#srkb{position:fixed;right:16px;bottom:calc(16px + env(safe-area-inset-bottom));z-index:60;width:58px;height:58px;border-radius:50%;border:0;background:var(--top);color:#fff;font:700 15px system-ui;box-shadow:0 6px 18px rgba(0,0,0,.25)}#srkb b{position:absolute;top:-4px;right:-4px;background:var(--red);color:#fff;border-radius:999px;font-size:11px;min-width:20px;padding:2px 5px;display:none}
#srkp{position:fixed;right:16px;bottom:calc(84px + env(safe-area-inset-bottom));z-index:61;width:380px;max-width:calc(100vw - 24px);height:560px;max-height:calc(100vh - 110px);background:var(--card);border:1px solid var(--line);border-radius:14px;box-shadow:0 12px 40px rgba(0,0,0,.25);display:none;flex-direction:column;overflow:hidden}
#srkp.on{display:flex}#srkp .sh{background:var(--top);color:#fff;padding:10px 12px;display:flex;align-items:center;gap:8px}#srkp .sh b{flex:1;font-size:15px}#srkp .sh button{background:none;border:0;color:#fff;font-size:20px;line-height:1}
#srkp .st{display:flex;border-bottom:1px solid var(--line)}#srkp .st button{flex:1;border:0;background:none;padding:9px;font-weight:600;color:var(--muted);border-bottom:2px solid transparent}#srkp .st button.on{color:var(--accent);border-color:var(--accent)}
#srkp .sm{flex:1;overflow:auto;padding:10px;display:flex;flex-direction:column;gap:8px;background:var(--bg)}#srkp .bm{max-width:85%;padding:8px 10px;border-radius:12px;background:var(--card);border:1px solid var(--line);white-space:pre-wrap;word-wrap:break-word;font-size:13.5px}
#srkp .bm.me{align-self:flex-end;background:var(--soft);border-color:#bfe3dc}#srkp .bm.bot{border-color:#c9d8f0;background:#eef4fd}#srkp .bm small{display:block;color:var(--muted);font-size:11px;margin-bottom:2px}#srkp .bm .x{float:right;border:0;background:none;color:var(--muted);cursor:pointer;margin-left:6px}
#srkp .sf{display:flex;gap:6px;padding:8px;border-top:1px solid var(--line)}#srkp textarea{flex:1;resize:none;border:1px solid var(--line);border-radius:8px;padding:8px;font-size:14px}#srkp .sf .btn{align-self:flex-end}
#srkp .sug{display:flex;flex-wrap:wrap;gap:6px}#srkp .sug button{border:1px solid var(--line);background:var(--card);border-radius:999px;padding:5px 10px;font-size:12.5px}#srkp .hint{font-size:12px;color:var(--muted);text-align:center}
@media (max-width:560px){#srkp{right:0;left:0;bottom:0;width:100vw;max-width:100vw;height:100%;max-height:100%;border-radius:0}}@media print{#srkb,#srkp{display:none!important}}
.ckd{border:1px solid var(--line);border-radius:8px;padding:6px 10px;margin:6px 0;background:var(--card)}.ckd summary{cursor:pointer;font-weight:600;font-size:13.5px;padding:4px 0}.ckd[open] summary{margin-bottom:6px}.ckn{color:var(--accent);font-weight:600;font-size:12px;margin-left:6px}.cks{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:13px}.cks label{display:flex;gap:5px;align-items:center}.cks b{width:100%;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;margin-top:4px}
.acts{display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap}
.note{border:1px solid var(--line);border-radius:6px;padding:10px;font-size:13px}.note h5{margin:0 0 4px;font-size:13px}.note .m{color:var(--muted);font-size:12px}.note dl{margin:6px 0 0;display:grid;grid-template-columns:160px 1fr;gap:3px 10px}.note dt{color:var(--muted)}.note dd{margin:0;white-space:pre-wrap}
.slots{display:flex;flex-wrap:wrap;gap:6px}.slots button{border:1px solid var(--line);background:#fff;border-radius:5px;padding:5px 9px;font-size:12.5px}.slots button.on{background:var(--head);color:#fff;border-color:var(--head)}.slots button:disabled{opacity:.35}
.days{display:flex;gap:6px;overflow-x:auto}.days button{border:1px solid var(--line);background:#fff;border-radius:6px;padding:6px 10px;text-align:center;min-width:64px;font-size:12px}.days button.on{border-color:var(--head);background:var(--soft)}.days b{display:block;font-size:15px}
.cat{max-height:260px;overflow:auto;border:1px solid var(--line);border-radius:6px}.cat label{display:flex;gap:8px;padding:6px 10px;border-bottom:1px solid var(--line);font-size:13px;align-items:center}.cat label span{margin-left:auto;color:var(--muted);font-size:12px}
.rx td input,.rx td select{width:100%;border:1px solid var(--line);border-radius:4px;padding:5px 6px;font-size:12.5px}
.toast{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);background:#17242a;color:#fff;padding:10px 16px;border-radius:8px;z-index:50;font-size:14px;max-width:90vw}
.modal{position:fixed;inset:0;background:rgba(10,25,30,.45);display:grid;place-items:center;z-index:40;padding:16px}.modal>div{background:#fff;border-radius:10px;max-width:760px;width:100%;max-height:88vh;overflow:auto;padding:18px}
.rep h2{margin:0 0 4px;font:700 18px Georgia,serif;color:var(--head)}.rep table{min-width:0}
@media(max-width:1000px){.tiles{grid-template-columns:repeat(3,minmax(0,1fr))}.grid2{grid-template-columns:1fr}}
@media(max-width:760px){.chart{grid-template-columns:1fr}.side{position:static}.side dl{grid-template-columns:1fr 1fr}.vit{grid-template-columns:auto 1fr auto 1fr}.tiles{grid-template-columns:repeat(2,minmax(0,1fr))}.top input{display:none}.logo small{display:none}}
@media print{.top,.tabs,.side,.acts,.btn,.sub{display:none!important}.chart{display:block}body{background:#fff}}

.logo svg{flex:none;border-radius:8px;box-shadow:0 0 0 1px rgba(255,255,255,.25)}
/* dark theme */
html[data-theme=dark]{color-scheme:dark;--top:#0a3a41;--top2:#082f35;--bg:#0e1517;--card:#162124;--fg:#e3ecee;--muted:#9fb2b6;--line:#2a3a3e;--head:#2b8aa3;--accent:#3cc2b2;--soft:#1b3134;--red:#f08a7f;--amber:#e9b25a;--green:#5fcf98;--banner:#8a6d1c;
 --t1:#272347;--t1i:#a99ff2;--t2:#3a2230;--t2i:#f09cc1;--t3:#183327;--t3i:#6fd4a0;--t4:#173039;--t4i:#6cc9e3;--t5:#3b2220;--t5i:#f2928a}
html[data-theme=dark] input,html[data-theme=dark] select,html[data-theme=dark] textarea{background:#0f191b;border-color:var(--line);color:var(--fg)}
html[data-theme=dark] [style*="background:#fff"],html[data-theme=dark] [style*="background:#f"],html[data-theme=dark] [style*="background:#e"]{background:var(--card)!important}
html[data-theme=dark] svg[data-v]{background:#0f191b!important}html[data-theme=dark] svg[data-v] g:first-child{fill:#1d2b2e}
html[data-theme=dark] .aibox{background:#13283a!important;border-color:#24496a!important}html[data-theme=dark] table tr:nth-child(even) td{background:transparent}
html[data-theme=dark] .modal>div{background:var(--card);color:var(--fg)}html[data-theme=dark] img{opacity:.92}
html[data-theme=dark] .nav,html[data-theme=dark] .side h4,html[data-theme=dark] .panel th,html[data-theme=dark] label.f input,html[data-theme=dark] label.f select,html[data-theme=dark] label.f textarea,html[data-theme=dark] .slots button,html[data-theme=dark] .days button,html[data-theme=dark] #srkp .bm.bot,html[data-theme=dark] .btn{background:var(--card);color:var(--fg)}
html[data-theme=dark] .side h4{background:#1b282b}html[data-theme=dark] tr.r:hover td{background:#1b2a2d}html[data-theme=dark] .sysg button b{background:var(--bg)}
html[data-theme=dark] .pill.red{background:#3b2220}html[data-theme=dark] .pill.amb{background:#3a2e16}html[data-theme=dark] .pill.grn{background:#183327}html[data-theme=dark] .pill.gry{background:#24302f}html[data-theme=dark] .prog{background:#2a3a3e}
html[data-theme=dark] .btn.p{background:var(--accent);color:#06201d}html[data-theme=dark] .chip,html[data-theme=dark] .sub button,html[data-theme=dark] .tabs{background:transparent}html[data-theme=dark] .tile{filter:saturate(.9)}
/* large text */
html[data-big] main,html[data-big] .chart,html[data-big] .modal>div{zoom:1.2}html[data-big] .top{font-size:16px}
@media print{html[data-theme=dark]{--bg:#fff;--card:#fff;--fg:#000;--muted:#444;--line:#ccc}}
</style></head><body>
<div class="top"><div class="logo" id="home">${BRAND_MARK}<span>Rx Clinic</span><small>HMIS</small></div><button id="thm" title="Light, dark and large text" aria-label="Display: light, dark, large text" style="background:none;border:0;padding:4px 6px;display:grid;place-items:center"><svg viewBox="0 0 24 24" width="20" height="20"><circle cx="12" cy="12" r="9" fill="none" stroke="#fff" stroke-width="2"/><path d="M12 3a9 9 0 0 1 0 18z" fill="#fff"/></svg></button><input id="q" placeholder="Search patient: name, Patient ID, mobile"><div class="sp"></div>
<div class="u"><b id="me"></b><br><span id="role"></span></div><button id="guard" title="Patient-data guard (OpenMed)">🛡️</button><button id="out">Sign out</button></div>
<main id="app"><div class="empty">Loading…</div></main>
<script type="module" src="/openmed/guard.js"></script>
<script>
const $=(s,r=document)=>r.querySelector(s),$$=(s,r=document)=>[...r.querySelectorAll(s)];
// The Rx Clinic app opens /hmis#s=<session> so the signed-in user doesn't sign in again.
(()=>{const m=location.hash.match(/^#s=([^&]+)(?:&r=(\\w+))?(?:&go=([\\w-]+))?/);if(m){try{sessionStorage.setItem("rx_session",decodeURIComponent(m[1]));if(m[2])sessionStorage.setItem("rx_role",m[2])}catch{}history.replaceState(null,"","/hmis"+(m[3]?"#"+m[3]:""))}})();
const store=(()=>{try{return sessionStorage.getItem("rx_session")?sessionStorage:localStorage.getItem("rx_session")?localStorage:sessionStorage}catch{return null}})();
const session=store&&store.getItem("rx_session");if(!session)location.replace("/login?next=/hmis");
const esc=(s)=>String(s??"").replace(/[&<>"]/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const tm=(ms)=>ms?new Date(ms).toLocaleString("en-IN",{day:"2-digit",month:"2-digit",year:"numeric",hour:"2-digit",minute:"2-digit"}):"";
const dt=(d)=>d?new Date(d+"T00:00").toLocaleDateString("en-GB",{day:"2-digit",month:"short",year:"numeric"}):"";
const today=()=>{const d=new Date();return new Date(d.getTime()-d.getTimezoneOffset()*6e4).toISOString().slice(0,10)};
function toast(m){const t=document.createElement("div");t.className="toast";t.textContent=m;document.body.appendChild(t);setTimeout(()=>t.remove(),3200)}
async function api(p,b={}){const r=await fetch(p,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({session,...b})});const j=await r.json().catch(()=>({}));
 if(r.status===401){try{store.removeItem("rx_session")}catch{};location.replace("/login?next=/hmis");throw new Error("Signed out")}if(!r.ok)throw new Error(j.error||"Something went wrong");return j}
$("#out").onclick=()=>{try{["rx_session","rx_role","rx_name"].forEach(k=>{localStorage.removeItem(k);sessionStorage.removeItem(k)})}catch{};location.replace("/login")};
$("#home").onclick=()=>{location.hash="";route()};
const ROLE={doctor:"Doctor",staff:"Nursing",billing:"Billing",admin:"Admin",pharmacy:"Pharmacy",lab:"Lab",diagnostics:"Diagnostics"};
const IC={cal:'<path d="M3 5h18v16H3zM3 10h18M8 3v4M16 3v4"/>',op:'<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6M18 8v6M15 11h6"/>',ip:'<path d="M3 18V6M3 14h18v4M21 14v-3a3 3 0 0 0-3-3h-7v6"/><circle cx="7" cy="10" r="2"/>',inv:'<path d="M9 3h6M10 3v6L4.5 18.5A2 2 0 0 0 6.2 21h11.6a2 2 0 0 0 1.7-2.5L14 9V3"/>',sx:'<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M8.1 8.1 20 20M8.1 15.9 20 4"/>',
 asmt:'<path d="M9 3h6v3H9zM6 5h3M15 5h3v16H6V5"/><path d="M9 12h6M9 16h4"/>',home:'<path d="m3 11 9-7 9 7M5 10v10h14V10"/>',hist:'<path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 3"/>',mon:'<path d="M3 12h4l3-8 4 16 3-8h4"/>',res:'<path d="M4 20V4M4 20h16M8 16v-5M12 16V8M16 16v-8"/>',ord:'<path d="M6 6h15l-2 9H8L6 3H3"/><circle cx="9" cy="20" r="1.5"/><circle cx="18" cy="20" r="1.5"/>',med:'<rect x="3" y="9" width="18" height="6" rx="3" transform="rotate(-45 12 12)"/>',req:'<path d="M4 12h12M12 6l6 6-6 6M20 4v16"/>'};
const ic=(k,c="currentColor")=>'<svg viewBox="0 0 24 24" fill="none" stroke="'+c+'" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'+IC[k]+'</svg>';
let ME={},DASH=null,FILTER="all";

async function route(){const h=location.hash;let m;if((m=h.match(/^#v-(.+)$/)))return chart(m[1]);if((m=h.match(/^#ip-(.+)$/)))return ipChart(m[1]);if((m=h.match(/^#ot-(.+)$/)))return otRecord(m[1]);if(h==="#ot")return otList();return dashboard()}
window.onhashchange=()=>route();

// ---------- dashboard ----------
async function dashboard(date){
 const app=$("#app");
 try{DASH=await api("/api/hmis/dashboard",{date})}catch(e){app.innerHTML='<div class="empty">'+esc(e.message)+'</div>';return}
 ME=DASH.me;$("#me").textContent=ME.name||"";$("#role").textContent=ROLE[ME.role]||ME.role;
 const t=DASH.tiles;
 const tile=(cls,i,n,label,sub,f)=>'<div class="tile" data-f="'+f+'" style="background:var(--'+cls+')">'+ic(i,"var(--"+cls+"i)")+'<b>'+n+'</b><span class="n">'+label+'</span><div class="s">'+sub.map(([k,v])=>k+' <i>'+v+'</i>').join("")+'</div></div>';
 app.innerHTML='<div class="bar2"><h1>'+esc(ME.name||"")+'</h1><div class="sp"></div><a class="chip" href="#ot" style="text-decoration:none;color:inherit">Theatre list</a><input type="date" id="dd" class="chip" value="'+DASH.date+'"><button class="chip" id="rf">Refresh</button></div>'+
 '<div class="tiles">'+tile("t1","cal",t.appointment.total,"Appointment",[["Phone",t.appointment.phone],["Online",t.appointment.online],["Video",t.appointment.video]],"appt")+
 tile("t2","op",t.outpatient.total,"Outpatient",[["New",t.outpatient.new],["Review",t.outpatient.review],["Emergency",t.outpatient.emergency]],"OP")+
 tile("t3","ip",t.inpatient.total,"Inpatients",[["Today",t.inpatient.today],["Existing",t.inpatient.existing]],"IP")+
 tile("t4","inv",t.investigation.total,"Investigation",[["In progress",t.investigation.inProgress],["Completed",t.investigation.completed]],"inv")+
 tile("t5","sx",t.surgery.total,"Surgery",[["Scheduled",t.surgery.scheduled],["Completed",t.surgery.completed]],"sx")+'</div>'+
 '<div class="bar2"><div id="fl"></div><div class="sp"></div><input id="ps" class="chip" placeholder="My patient search" style="min-width:200px"></div><div class="tbl-wrap" id="tw"></div>';
 $$(".tile").forEach(x=>x.onclick=()=>{const f=x.dataset.f;if(f==="sx"){location.hash="ot";return}FILTER=f==="OP"||f==="IP"?f:f==="inv"?"inv":"all";drawRows()});
 $("#dd").onchange=(e)=>dashboard(e.target.value);$("#rf").onclick=()=>dashboard($("#dd").value);$("#ps").oninput=drawRows;drawRows();
}
function drawRows(){
 const q=($("#ps")?.value||"").toLowerCase();
 $("#fl").innerHTML=[["all","All"],["OP","Outpatient"],["IP","Inpatient"],["urgent","Emergency"],["inv","Investigation"]].map(([k,l])=>'<button class="chip'+(FILTER===k?" on":"")+'" data-k="'+k+'">'+l+'</button>').join(" ");
 $$("#fl button").forEach(b=>b.onclick=()=>{FILTER=b.dataset.k;drawRows()});
 const rows=DASH.rows.filter(r=>(FILTER==="all"||(FILTER==="urgent"?r.urgent:FILTER==="inv"?r.orders.total>0:r.kind===FILTER))&&(!q||(r.patient?.name+" "+r.regNo+" "+(r.patient?.phone||"")).toLowerCase().includes(q)));
 const st=(r)=>r.urgent?'<span class="pill red">Emergency</span>':r.status==="admitted"?'<span class="pill">Admitted</span>':r.status==="sent"?'<span class="pill grn">Seen · Rx sent</span>':r.status==="dispensed"?'<span class="pill grn">Seen · dispensed</span>':r.status==="seen"||r.status==="done"?'<span class="pill grn">Seen</span>':'<span class="pill amb">Not seen</span>';
 $("#tw").innerHTML='<table><thead><tr><th>Reg no</th><th>Token / IP no</th><th>Encounter</th><th>Patient name</th><th>Complaint</th><th>Status</th><th>Ward</th><th>Order status</th><th>Action</th></tr></thead><tbody>'+
 (rows.length?rows.map(r=>'<tr class="r" data-v="'+esc(r.id)+'" data-a="'+esc(r.admissionId||"")+'"><td>'+esc(r.regNo||"—")+' · '+r.kind+'</td><td>'+esc(r.token)+'</td><td>'+tm(r.at)+'</td><td class="pn"><b>'+esc(r.patient?.name)+'</b><small>'+esc([r.patient?.age?r.patient.age+"Y":"",r.patient?.sex].filter(Boolean).join(" / "))+(r.review?" · Review":r.kind==="OP"?" · New":"")+'</small></td><td>'+esc(r.complaint||"")+'</td><td>'+st(r)+'</td><td>'+esc(r.ward||"")+(r.day?' · day '+r.day:"")+'</td><td>'+(r.orders.total?'<span class="prog"><i style="width:'+Math.round(r.orders.done/r.orders.total*100)+'%"></i></span>'+r.orders.done+'/'+r.orders.total:"")+'</td><td><button class="btn">Open</button></td></tr>').join(""):'<tr><td colspan="9" class="empty">No patients'+(DASH.today?" yet today":"")+'.</td></tr>')+'</tbody></table><div style="padding:8px 10px;color:var(--muted);font-size:12px">Showing '+rows.length+' of '+DASH.rows.length+' records</div>';
 $$("#tw tr.r").forEach(tr=>tr.onclick=()=>{location.hash=tr.dataset.v?"v-"+tr.dataset.v:"ip-"+tr.dataset.a});
}
$("#q").onkeydown=async(e)=>{if(e.key!=="Enter")return;const q=e.target.value.trim();if(q.length<2)return;
 try{const r=await api("/api/patients/search",{q});if(!r.patients.length)return toast("No patient found");
 const p=r.patients[0];const g=await api("/api/patients/get",{id:p.id});const last=g.visits[0];if(last)location.hash="v-"+last.id;else toast(p.name+" ("+p.id+") has no visits yet")}catch(err){toast(err.message)}};

// ---------- patient chart ----------
let C=null,TAB="home",SUB="consult";
async function chart(id,keepTab){
 try{C=await api("/api/hmis/chart",{visitId:id});C.vid=id}catch(e){$("#app").innerHTML='<div class="empty">'+esc(e.message)+' <button class="btn" onclick="location.hash=\\'\\'">Back</button></div>';return}
 if(!ME.name){try{const m=await api("/api/me");ME={name:m.user?.name,role:m.role};$("#me").textContent=ME.name||"";$("#role").textContent=ROLE[ME.role]||ME.role}catch{}}
 if(!keepTab)TAB="home";drawChart();
}
function latestVitals(){const v=C.visit;const log=v.vitalsLog||[];return log.length?log[log.length-1].vitals:(v.triage?.vitals||{})}
function hi(k,x){const n=parseFloat(x);if(isNaN(n))return false;return (k==="temp"&&n>=99.5)||(k==="pulse"&&(n>100||n<55))||(k==="spo2"&&n<94)||(k==="rr"&&(n>22||n<10))||(k==="rbs"&&n>200)}
function drawChart(){
 const v=C.visit,p=C.patient||v.patient||{},vit=latestVitals();
 const side='<aside class="side"><div class="ban">'+esc(p.name)+'</div><div class="id"><div class="av">'+esc((p.name||"?").trim()[0]||"?")+'</div><div><b>'+esc(p.id||v.patient?.id||"")+'</b>'+(p.card?'<br><small style="font-family:ui-monospace,monospace">'+esc(p.card)+'</small>':"")+'<br><small>'+esc([p.age?p.age+"Y":"",p.sex].filter(Boolean).join(" / "))+'</small><br><span class="pill">'+(C.admission?"IP":"OP")+'</span></div></div>'+
 '<dl><dt>Registration</dt><dd>'+tm(p.created)+'</dd><dt>Encounter</dt><dd>'+tm(v.createdAt)+' · Token '+esc(v.token)+'</dd><dt>Primary consultant</dt><dd>'+esc(v.doctor?.name||ME.name||"")+'</dd><dt>Patient type</dt><dd>'+(C.admission?"Inpatient · "+esc(C.admission.no+" "+C.admission.ward+" "+C.admission.bed):"Outpatient")+'</dd><dt>Visit type</dt><dd>'+(C.history.length>1?"Review":"New")+'</dd><dt>Mobile</dt><dd>'+esc(p.phone||v.patient?.phone||"")+'</dd></dl>'+
 '<h4>Vitals <button data-go="monitor" title="Add vitals">+</button></h4><div class="vit">'+[["temp","Body temp","°F"],["pulse","Pulse","/min"],["bp","Blood pressure",""],["rr","Resp. rate","/min"],["spo2","SpO₂","%"],["height","Height","cm"],["weight","Weight","kg"],["bmi","BMI",""]].map(([k,l,u])=>'<span>'+l+'</span><b class="'+(hi(k,vit[k])?"hi":"")+'">'+(vit[k]?esc(vit[k])+(u?" "+u:""):"–")+'</b>').join("")+'</div>'+
 '<h4>ABHA <button id="abh" title="Add ABHA">+</button></h4><p style="font-family:ui-monospace,monospace;font-size:12px">'+esc([p.abha,p.abhaAddress].filter(Boolean).join(" · ")||"–")+'</p>'+
 '<h4>Allergy <button data-flag="allergy" title="Edit allergy">+</button></h4><p style="color:'+(C.flags.allergy?"var(--red)":"inherit")+'">'+esc(C.flags.allergy||"–")+'</p>'+(C.allergyAll&&C.allergyAll!==C.flags.allergy?'<p style="color:var(--red);font-size:12px">All notes, with check-in: '+esc(C.allergyAll)+'</p>':"")+
 '<h4>Remarks <button data-flag="remarks" title="Edit remarks">+</button></h4><p>'+esc(C.flags.remarks||"–")+'</p><div style="padding:8px 10px"><button class="btn" onclick="location.hash=\\'\\'">‹ All patients</button></div></aside>';
 const tabs=[["asmt","Assessment"],["cc","Complaints","asmt"],["ai","AI support","asmt"],["voice","Voice note","asmt"],["body","Body diagram","asmt"],["home","Home"],["tl","Timeline","hist"],["hist","Visit History"],["monitor","Monitoring","mon"],["res","Results"],["ord","Orders"],["med","Medicines"],["req","Requests"],["refer","Referral","req"]];
 $("#app").innerHTML='<div class="chart">'+side+'<section><div class="tabs">'+tabs.map(([k,l,i])=>'<button data-t="'+k+'" class="'+(TAB===k?"on":"")+'">'+ic(i||k)+l+'</button>').join("")+'</div><div id="pane"></div></section></div>';
 $$(".tabs button").forEach(b=>b.onclick=()=>{TAB=b.dataset.t;drawChart()});
 $$("[data-go]").forEach(b=>b.onclick=()=>{TAB=b.dataset.go;drawChart()});
 $("#abh")&&($("#abh").onclick=()=>{const pid=p.id||v.patient?.id;if(!pid)return toast("This patient has no Patient ID yet");
  modal('<div class="rep"><h2>ABHA</h2><p class="m">Ayushman Bharat Health Account of the patient (from the ABHA card or the ABHA app).</p><label class="f">ABHA number (14 digits)<input id="abn" value="'+esc(p.abha||"")+'" placeholder="91-1234-5678-9012" inputmode="numeric"></label><label class="f">ABHA address<input id="aba" value="'+esc(p.abhaAddress||"")+'" placeholder="name@abdm"></label><button class="btn p" id="abs">Save</button><p class="m" style="margin-top:10px">No ABHA? The patient can create one free at abha.abdm.gov.in or in the ABHA app with Aadhaar and mobile OTP.</p></div>');
  $("#abs").onclick=async()=>{try{const r=await api("/api/patients/update",{id:pid,patient:{abha:$("#abn").value,abhaAddress:$("#aba").value}});Object.assign(C.patient||{},{abha:r.patient.abha,abhaAddress:r.patient.abhaAddress});$$(".modal").forEach(m=>m.remove());toast("ABHA saved");drawChart()}catch(e){toast(e.message)}}});
 $$("[data-flag]").forEach(b=>b.onclick=async()=>{const k=b.dataset.flag;const pid=p.id||v.patient?.id;if(!pid)return toast("This patient has no Patient ID yet");
  const x=prompt2(k==="allergy"?"Allergies (drugs, food)":"Remarks",C.flags[k],async(val)=>{await api("/api/hmis/flags",{patientId:pid,[k]:val});C.flags[k]=val;if(k==="allergy"){try{const f=await api("/api/hmis/chart",{visitId:C.visit.id});C.allergyAll=f.allergyAll}catch{C.allergyAll=[C.allergyAll,val].filter(Boolean).join("; ")}}drawChart();toast("Saved")})});
 ({asmt:paneAssessment,cc:paneComplaints,ai:paneAI,voice:paneVoice,body:paneBody,home:paneHome,tl:paneTimeline,hist:paneHistory,monitor:paneMonitor,res:paneResults,ord:paneOrders,med:paneMeds,req:paneRequests,refer:paneReferral}[TAB])();
}
/** Asks the doctor why a serious warning is being passed; the reason is kept with the record. Resolves to the text, or null. */
function askReason(list){return new Promise(res=>{const m=document.createElement("div");m.className="modal";m.innerHTML='<div role="alertdialog" aria-modal="true"><h3 style="margin-top:0;color:var(--red)">Serious warning</h3><ul style="padding-left:18px">'+list.map(x=>'<li style="margin:4px 0"><b>'+esc(x)+'</b></li>').join("")+'</ul><label class="f">Reason for continuing (kept in the record)<textarea id="arv" rows="2"></textarea></label><div class="acts" style="margin-top:10px"><button class="btn p" id="arc">Go back and change</button><button class="btn d" id="aro">Continue with this reason</button></div></div>';
 document.body.appendChild(m);$("#arc",m).focus();$("#arc",m).onclick=()=>{m.remove();res(null)};$("#aro",m).onclick=()=>{const t=$("#arv",m).value.trim();if(t.length<3)return toast("Write the reason first");m.remove();res(t)}})}
/** Earlier versions of a prescription, report or discharge summary. */
async function showVersions(kind,id){let L;try{L=(await api("/api/history/get",{kind,id})).versions}catch(e){return toast(e.message)}
 const body=x=>{const d=x.data||{};if(kind==="rx")return '<p>'+esc(d.rx?.dx||"")+'</p>'+rxTable(d.rx?.items||[]);if(kind==="order")return '<div style="white-space:pre-wrap">'+esc([d.result,d.impression&&"Impression: "+d.impression].filter(Boolean).join("\\n"))+'</div>';return Object.entries(d.dischargeSummary?.fields||{}).filter(([,t])=>t).map(([k,t])=>'<h5>'+esc(k)+'</h5><div style="white-space:pre-wrap">'+esc(t)+'</div>').join("")};
 modal('<h3 style="margin-top:0">Earlier versions</h3>'+(L.length?L.map(x=>'<div class="note" style="margin-bottom:10px"><h5>Replaced '+tm(x.at)+' by '+esc(x.by)+'</h5>'+body(x)+'</div>').join(""):'<div class="empty">No earlier versions.</div>'))}
const verBtn=(kind,id,n)=>n?'<button class="btn" type="button" onclick="showVersions(\\''+kind+'\\',\\''+esc(id)+'\\')">Earlier versions ('+n+')</button>':"";
let PASS=null; // reason already given on this screen: {override, warnings}
/** Runs a save. If the server stops it for an allergy, asks for a reason and tries once more. */
async function withReason(run){const p=PASS;PASS=null;try{return await run(p||{})}catch(e){if(!/^Allergy conflict/.test(e.message))throw e;const why=await askReason([e.message.replace(/^Allergy conflict: /,"").replace(/ Change the medicine, or give.*$/,"")]);if(!why)throw new Error("Not saved. Change the medicine.");return run({override:why,warnings:(p&&p.warnings)||[]})}}
function prompt2(title,val,onOk){const m=document.createElement("div");m.className="modal";m.innerHTML='<div><h3 style="margin-top:0">'+esc(title)+'</h3><textarea id="pv" rows="4" style="width:100%;border:1px solid var(--line);border-radius:6px;padding:8px">'+esc(val||"")+'</textarea><div class="acts" style="margin-top:10px"><button class="btn" id="pc">Cancel</button><button class="btn p" id="po">Save</button></div></div>';
 document.body.appendChild(m);$("#pc",m).onclick=()=>m.remove();$("#po",m).onclick=async()=>{try{await onOk($("#pv",m).value);m.remove()}catch(e){toast(e.message)}}}
const panel=(title,head,rows,empty="No data available",extra="")=>'<div class="panel"><h3>'+title+extra+'</h3><table><thead><tr>'+head.map(h=>'<th>'+h+'</th>').join("")+'</tr></thead><tbody>'+(rows.length?rows.join(""):'<tr><td colspan="'+head.length+'" class="empty">'+empty+'</td></tr>')+'</tbody></table></div>';

// ---------- chief complaints: system-wise, per-complaint details, review of systems, HOPI, doctor verification ----------
let CCM=null,CCS=null;
const CCF={onset:["","Sudden","Gradual","Acute"],course:["","Progressive","Regressive","Intermittent","Static"],severity:["","Mild","Moderate","Severe"],durUnit:["days","hours","weeks","months","years"]};
const CCD={hours:1/24,days:1,weeks:7,months:30,years:365};
const ccDays=c=>(parseFloat(c.duration)||0)*(CCD[c.durUnit||"days"]||1);
const ccUid=()=>Date.now().toString(36)+Math.random().toString(36).slice(2,8);
const ccIn=(c,f,l,a)=>'<label class="f">'+l+'<input data-f="'+f+'" value="'+esc(c[f]||"")+'" '+(a||"")+'></label>';
const ccSel=(c,f,l)=>'<label class="f">'+l+'<select data-f="'+f+'">'+CCF[f].map(o=>'<option value="'+o+'"'+((c[f]||CCF[f][0])===o?" selected":"")+'>'+(o||"–")+'</option>').join("")+'</select></label>';
const ccSrc=c=>'<span class="pill '+(c.source==="check-in"?"amb":"gry")+'">'+(c.source==="check-in"?"Patient ticked at check-in":"Added by doctor")+'</span>';
const ccCard=c=>'<div class="ccc" data-id="'+c.id+'"><div class="cch"><b>'+esc(c.complaint)+'</b><small>'+esc(c.system||"Custom")+'</small>'+ccSrc(c)+'<button class="x" data-rm title="Remove">×</button></div>'+
 '<div class="fr">'+ccIn(c,"duration","Duration",'type="number" min="0" step="any" style="max-width:90px"')+ccSel(c,"durUnit","Unit")+ccSel(c,"onset","Onset")+ccSel(c,"course","Course")+ccIn(c,"frequency","Frequency")+ccSel(c,"severity","Severity")+'</div>'+
 '<div class="fr">'+ccIn(c,"site","Site")+ccIn(c,"radiation","Radiation")+ccIn(c,"character","Character")+'</div>'+
 '<div class="fr">'+ccIn(c,"aggravating","Aggravating factors")+ccIn(c,"relieving","Relieving factors")+ccIn(c,"associated","Associated symptoms")+'</div>'+ccIn(c,"notes","Additional notes")+'</div>';
const rosRow=c=>'<div class="ccr" data-id="'+c.id+'"><b>'+esc(c.complaint)+'</b><small>'+esc(c.system||"Custom")+'</small><span class="seg">'+["Present","Absent","Not assessed"].map(s=>'<button data-st="'+s+'" class="'+((c.state||"Not assessed")===s?"on":"")+'">'+s+'</button>').join("")+'</span>'+
 (c.state==="Present"?ccIn(c,"duration","Duration",'type="number" min="0" step="any" style="max-width:80px"')+ccSel(c,"durUnit","Unit")+ccIn(c,"notes","Notes"):"")+'<button class="x" data-rm title="Remove">×</button></div>';
async function paneComplaints(){
 if(!CCM){$("#pane").innerHTML='<div class="empty">Loading the complaints list…</div>';try{CCM=(await api("/api/complaints/master",{lang:"en"})).systems}catch(e){$("#pane").innerHTML='<div class="empty">'+esc(e.message)+'</div>';return}}
 if(!CCS||CCS.vid!==C.vid)CCS={vid:C.vid,list:JSON.parse(JSON.stringify(C.visit.complaints||[])),hopi:C.visit.hopi||"",dirty:false,q:"",sys:"0",kind:"cc"};
 drawCC();
}
function ccSearch(){const q=CCS.q.trim().toLowerCase(),out=[];
 CCM.forEach((s,si)=>{if(!q&&String(si)!==CCS.sys)return;s.items.forEach((it,ii)=>{if(!q||(it.en+" "+it.syn).toLowerCase().includes(q))out.push([si,ii])})});
 return q?out.slice(0,80):out}
function drawCC(){
 const L=CCS.list,cc=L.filter(c=>c.kind!=="ros").sort((a,b)=>ccDays(b)-ccDays(a)),ros=L.filter(c=>c.kind==="ros"),ver=C.visit.complaintsVerified,R=ccSearch();
 $("#pane").innerHTML='<div class="panel"><h3>Add complaints <small>search by name or synonym, or pick a system</small></h3><div class="pb"><div class="fr">'+
  '<label class="f">Search<input id="ccq" value="'+esc(CCS.q)+'" placeholder="e.g. chest pain, PND, loose stools"></label>'+

  '<label class="f">Add as<select id="cck"><option value="cc"'+(CCS.kind==="cc"?" selected":"")+'>Chief complaint</option><option value="ros"'+(CCS.kind==="ros"?" selected":"")+'>Review of systems</option></select></label></div>'+
  '<div class="sysg">'+CCM.map((s,i)=>{const n=L.filter(c=>c.system===s.name).length;return '<button data-sys="'+i+'" class="'+(!CCS.q&&CCS.sys===String(i)?"on":"")+'">'+s.icon+" "+esc(s.name)+(n?' <b>'+n+'</b>':"")+'</button>'}).join("")+'</div>'+
  (CCS.q?'<div class="hint">Search results from all systems</div>':'<div class="hint">'+esc(CCM[+CCS.sys]?.name||"")+' · tap a complaint to add it</div>')+
  '<div class="sug2">'+R.map(([si,ii])=>{const it=CCM[si].items[ii];const have=L.some(c=>c.complaint===it.en&&(c.kind||"cc")===CCS.kind);return '<button data-add="'+si+":"+ii+'"'+(have?' disabled style="opacity:.45"':"")+'>'+esc(it.en)+(CCS.q?' <small>'+esc(CCM[si].name)+'</small>':"")+'</button>'}).join("")+(R.length===0&&CCS.q?'<span class="hint">No match. Add it as a custom complaint below.</span>':"")+'</div>'+
  '<div class="fr"><label class="f">Custom complaint<input id="ccx" placeholder="A complaint not in the list"></label><button class="btn" id="ccxa" style="align-self:end">Add</button></div></div></div>'+
 '<div class="panel"><h3>Chief complaints <small>patient-reported symptoms · arranged oldest first by duration</small></h3><div class="pb">'+(cc.length?cc.map(ccCard).join(""):'<div class="empty">No chief complaints yet</div>')+'</div></div>'+
 '<div class="panel"><h3>Review of systems <small>kept separate from chief complaints · nothing is taken as absent unless marked Absent</small></h3><div class="pb">'+(ros.length?ros.map(rosRow).join(""):'<div class="empty">Nothing reviewed yet. Choose "Add as: Review of systems" above.</div>')+'</div></div>'+
 '<div class="panel"><h3>History of presenting illness (HOPI)</h3><div class="pb"><textarea id="cch" rows="8" style="width:100%">'+esc(CCS.hopi)+'</textarea>'+(isDoc()?'<div class="acts" style="margin-top:8px"><button class="btn" id="ccg">Generate HOPI from the complaints</button></div>':"")+'</div></div>'+
 '<div class="panel"><div class="pb" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">'+(ver&&!CCS.dirty?'<span class="pill grn">Verified by '+esc(ver.by)+' · '+tm(ver.at)+'</span>':'<span class="pill amb">Not verified by a doctor</span>')+'<span style="flex:1"></span><button class="btn" id="ccsave">Save draft</button>'+(isDoc()?'<button class="btn p" id="ccv">Verify and finalise</button>':"")+'</div></div>';
 const find=el=>CCS.list.find(c=>c.id===el.closest("[data-id]").dataset.id);
 const q=$("#ccq");q.oninput=()=>{CCS.q=q.value;const p=q.selectionStart;drawCC();const n=$("#ccq");n.focus();n.setSelectionRange(p,p)};
 $$("[data-sys]").forEach(b=>b.onclick=()=>{CCS.sys=b.dataset.sys;CCS.q="";drawCC()});$("#cck").onchange=e=>{CCS.kind=e.target.value;drawCC()};
 const add=(system,complaint)=>{CCS.list.push({id:ccUid(),kind:CCS.kind,state:CCS.kind==="cc"?"Present":"Not assessed",source:"doctor",system,complaint});CCS.dirty=true;drawCC()};
 $$("[data-add]").forEach(b=>b.onclick=()=>{const [si,ii]=b.dataset.add.split(":").map(Number);add(CCM[si].name,CCM[si].items[ii].en)});
 $("#ccxa").onclick=()=>{const t=$("#ccx").value.trim();if(t)add("Custom",t)};
 $$("#pane [data-f]").forEach(i=>{const upd=()=>{const c=find(i);c[i.dataset.f]=i.value;CCS.dirty=true};i.oninput=upd;i.onchange=()=>{upd();if(i.dataset.f==="duration"||i.dataset.f==="durUnit")drawCC()}});
 $$("[data-st]").forEach(b=>b.onclick=()=>{find(b).state=b.dataset.st;CCS.dirty=true;drawCC()});
 $$("#pane [data-rm]").forEach(b=>b.onclick=()=>{const c=find(b);CCS.list=CCS.list.filter(x=>x!==c);CCS.dirty=true;drawCC()});
 $("#cch").oninput=e=>{CCS.hopi=e.target.value;CCS.dirty=true};
 const save=async(verify)=>{
  if(verify){const cc2=CCS.list.filter(c=>c.kind!=="ros");if(!cc2.length)return toast("Add at least one chief complaint");const nd=cc2.filter(c=>!c.duration);if(nd.length)return toast("Add the duration for: "+nd.map(c=>c.complaint).join(", "));if(!CCS.hopi.trim())return toast("Write or generate the HOPI first")}
  try{const r=await api("/api/hmis/complaints",{visitId:C.vid,complaints:CCS.list,hopi:CCS.hopi,verify:!!verify});C.visit.complaints=JSON.parse(JSON.stringify(CCS.list));C.visit.hopi=CCS.hopi;C.visit.complaintsVerified=r.verified;CCS.dirty=false;toast(verify?"Verified and saved":"Draft saved");drawCC()}catch(e){toast(e.message)}};
 $("#ccsave").onclick=()=>save(false);$("#ccv")&&($("#ccv").onclick=()=>save(true));
 $("#ccg")&&($("#ccg").onclick=async()=>{const cc2=CCS.list.filter(c=>c.kind!=="ros").sort((a,b)=>ccDays(b)-ccDays(a));if(!cc2.length)return toast("Add the chief complaints first");
  const b=$("#ccg");b.disabled=true;b.textContent="Writing…";const p=C.patient||C.visit.patient||{};
  const det=cc2.map(c=>{const o={complaint:c.complaint,system:c.system,duration:c.duration?c.duration+" "+(c.durUnit||"days"):"not recorded"};["onset","course","frequency","severity","site","radiation","character","aggravating","relieving","associated","notes"].forEach(f=>{if(c[f])o[f]=c[f]});return o});
  const ros=CCS.list.filter(c=>c.kind==="ros");
  try{const j=await aiJson("Write the History of Presenting Illness (HOPI) for an Indian hospital case sheet, in English clinical prose. Patient: "+(p.age||"?")+" years, "+(p.sex||"")+". Chief complaints, oldest first, with only the details recorded: "+JSON.stringify(det)+". Review of systems marked Present: "+(ros.filter(c=>c.state==="Present").map(c=>c.complaint).join(", ")||"none")+". Marked Absent: "+(ros.filter(c=>c.state==="Absent").map(c=>c.complaint).join(", ")||"none")+". Rules: tell the story in time order from the oldest complaint; use only the details given and never invent durations, findings or negatives; mention negative history only for items marked Absent; anything not listed was not assessed, so say nothing about it. Reply with ONLY JSON: {\\"hopi\\":\\"...\\"}");
   if(j.hopi){CCS.hopi=j.hopi;CCS.dirty=true;drawCC();toast("HOPI written. Check and edit it before verifying.")}}catch(e){toast(e.message)}
  const b2=$("#ccg");if(b2){b2.disabled=false;b2.textContent="Generate HOPI from the complaints"}});
}

function paneHome(){
 const H=C.history,v=C.visit;
 const notes=[];H.forEach(h=>{});(v.notes||[]).forEach(n=>notes.push('<tr><td>'+tm(n.at).slice(0,10)+'</td><td>'+esc(n.template)+'</td><td>'+esc(n.by)+'</td></tr>'));
 const icd=(v.icd||[]).map(i=>'<tr><td>'+tm(i.at).slice(0,10)+'</td><td>'+esc(i.text)+'</td><td>'+esc(i.by)+'</td></tr>');
 const labs=[];H.forEach(h=>(h.reports||[]).forEach(r=>labs.push('<tr><td>'+dt(r.date)+'</td><td>'+esc(r.test)+'</td><td>'+(r.status==="reported"?'<span class="pill grn">Reported</span>':'<span class="pill amb">'+esc(r.status)+'</span>')+'</td></tr>')));
 const rx=[];H.forEach(h=>((h.rx&&h.rx.items)||[]).forEach(i=>rx.push('<tr><td>'+dt(h.date)+'</td><td>'+esc([i.form,i.generic,i.strength].filter(Boolean).join(" "))+'</td><td>'+esc(i.frequency)+'</td><td>'+esc(i.duration)+'</td></tr>')));
 const dx=H.filter(h=>h.diagnosis).map(h=>'<tr><td>'+dt(h.date)+'</td><td>'+esc(h.diagnosis)+'</td><td>'+esc(h.doctor)+'</td></tr>');
 const svc=C.letters.map(l=>'<tr><td>'+dt(l.date)+'</td><td>'+esc(l.title)+' '+esc(l.no)+'</td><td>'+esc(l.doctor?.name)+'</td></tr>');
 $("#pane").innerHTML='<div class="grid2">'+panel("Visit history",["Date","Visit type","Doctor","Diagnosis"],H.slice(0,8).map(h=>'<tr><td>'+dt(h.date)+'</td><td>OP</td><td>'+esc(h.doctor)+'</td><td>'+esc(h.diagnosis||h.complaint)+'</td></tr>'))+
 panel("Diagnosis",["Date","Diagnosis","Doctor"],dx)+panel("Lab & scan history",["Date","Test","Status"],labs)+panel("ICD history",["Date","ICD / diagnosis","Doctor"],icd)+
 panel("Notes history",["Date","Notes","Doctor"],notes)+panel("Prescription history",["Date","Medicine","Frequency","Days"],rx.slice(0,15))+panel("Certificates & letters",["Date","Document","Doctor"],svc)+'</div>';
}

// ---------- symptoms and signs by system (OPD assessment checklists; tap a heading to open it) ----------
const SYMPTOMS=[
 ["Symptoms · General",["Fever","Chills / rigors","Night sweats","Fatigue","Generalised weakness","Weight loss","Weight gain","Loss of appetite","Body ache"],1],
 ["Symptoms · Cardiovascular",["Chest pain","Palpitations","Breathlessness on exertion","Orthopnoea","PND","Leg swelling","Syncope / fainting","Claudication"],1],
 ["Symptoms · Respiratory",["Cough","Sputum","Haemoptysis","Breathlessness","Wheeze","Pleuritic chest pain","Noisy breathing","Snoring"],1],
 ["Symptoms · Gastrointestinal",["Abdominal pain","Nausea","Vomiting","Haematemesis","Dysphagia","Heartburn","Bloating","Diarrhoea","Constipation","Altered bowel habit","Bleeding per rectum","Malena","Jaundice","Abdominal distension","Lump in abdomen","Pain / swelling at anus"],1],
 ["Symptoms · Genitourinary",["Burning micturition","Frequency","Urgency","Nocturia","Haematuria","Hesitancy / poor stream","Retention of urine","Incontinence","Flank pain","Scrotal swelling","Urethral discharge","Vaginal discharge"],1],
 ["Symptoms · Nervous system",["Headache","Giddiness / vertigo","Seizures","Limb weakness","Numbness / tingling","Altered sensorium","Speech difficulty","Facial deviation","Tremor","Memory loss","Unsteady gait"],1],
 ["Symptoms · Musculoskeletal",["Joint pain","Joint swelling","Morning stiffness","Back pain","Neck pain","Muscle pain","Restricted movement","Deformity"],1],
 ["Symptoms · Skin",["Rash","Itching","Ulcer / non-healing wound","Swelling / lump","Hair loss","Nail changes","Discoloration"],1],
 ["Symptoms · ENT and eye",["Ear pain","Ear discharge","Hearing loss","Tinnitus","Nasal block","Epistaxis","Sore throat","Hoarseness","Red eye","Blurred vision","Eye pain","Watering of eye"],1],
 ["Symptoms · Endocrine",["Polyuria","Polydipsia","Polyphagia","Heat intolerance","Cold intolerance","Neck swelling","Excess sweating"],1],
 ["Symptoms · Breast and women's health",["Breast lump","Breast pain","Nipple discharge","Irregular periods","Heavy periods","Missed period","Post-menopausal bleeding","Pelvic pain","White discharge"],1],
 ["Symptoms · Mental health",["Low mood","Anxiety","Sleep disturbance","Irritability","Hallucinations","Thoughts of self-harm"],1],
];
const SIGNS=[
 ["General examination",["Conscious","Oriented","Well built and nourished","Febrile","Pallor","Icterus","Cyanosis","Clubbing","Koilonychia","Lymphadenopathy","Pedal oedema","Dehydration","Raised JVP","Thyroid enlargement"]],
 ["Signs · Cardiovascular",["S1 S2 heard","Murmur","Irregular rhythm","Tachycardia","Bradycardia","Gallop (S3 / S4)","Pericardial rub","Displaced apex","Weak / absent peripheral pulses","Varicose veins"],1],
 ["Signs · Respiratory",["B/L air entry equal","Decreased air entry","Wheeze / rhonchi","Crepitations","Bronchial breathing","Dull on percussion","Hyper-resonance","Tracheal shift","Accessory muscle use","Chest indrawing"],1],
 ["Signs · Abdomen",["Soft, non-tender","Tenderness","Guarding","Rigidity","Rebound tenderness","Distension","Visible peristalsis","Hepatomegaly","Splenomegaly","Palpable mass","Free fluid / shifting dullness","Bowel sounds present","Bowel sounds absent","Hernial orifices free","Renal angle tenderness","PR: normal"],1],
 ["Signs · Nervous system",["No focal deficit","Altered sensorium","Neck stiffness","Motor weakness","Sensory loss","Brisk reflexes","Plantar extensor","Cranial nerve palsy","Cerebellar signs","Abnormal gait"],1],
 ["Signs · Musculoskeletal",["Joint swelling","Joint tenderness","Local warmth","Deformity","Restricted range of movement","Crepitus","Spinal tenderness","Muscle wasting"],1],
 ["Signs · Skin and wound",["Rash","Ulcer","Cellulitis","Abscess","Healed scar","Petechiae / purpura","Pressure sore","Wound infection"],1],
 ["Signs · Breast and genitalia",["Breast lump","Axillary nodes","Hydrocele","Inguinal hernia","Testes normal","Per speculum normal"],1],
];
// ---------- assessment templates ----------
const TPL={
 "OPD assessment":{f:[["cc","Chief complaints",3],["hpi","History of present illness",4],["past","Past history (medical, surgical)",2],["drug","Drug history",2],["family","Family history",1],["social","Social history",1]],
  ck:[["Individual history",["Smoker","Alcohol","Tobacco chewing","Vegetarian","Mixed diet","Sleep normal","Bowel normal","Bladder normal"]]].concat(SYMPTOMS,SIGNS),
  f2:[["local","Local examination",3],["impression","Clinical impression",2],["plan","Plan",3]]},
 "Doctor's progress note":{f:[["subj","Subjective",2],["obj","Objective / examination",3],["assess","Assessment",2],["plan","Plan",3]],ck:[],f2:[]},
 "Pre-anaesthetic check":{f:[["airway","Airway (Mallampati, mouth opening, neck)",2],["cvsrs","Cardio-respiratory",2],["inv","Investigations reviewed",2]],ck:[["Risk",["ASA I","ASA II","ASA III","ASA IV","Difficult airway","NBM confirmed","Consent taken"]]],f2:[["plan","Anaesthesia plan",2]]},
 "Post-operative note":{f:[["proc","Procedure done",2],["find","Findings",3],["anaes","Anaesthesia",1],["ebl","Blood loss / drains / specimens",2]],ck:[["Status",["Stable","Shifted to ward","Shifted to ICU","Specimen sent for HPE"]]],f2:[["orders","Post-op orders",4]]},
 "Discharge summary":{f:[["dx","Final diagnosis",2],["course","Course in hospital",4],["proc","Procedures done",2],["cond","Condition at discharge",1],["meds","Medicines on discharge",4],["advice","Advice and review",3]],ck:[],f2:[]},
};
let TP="OPD assessment";
function paneAssessment(){
 const v=C.visit,cs=v.caseSheet||{},t=TPL[TP];
 const pre={cc:(cs.chiefComplaints||[]).map(c=>c.complaint+(c.duration?" – "+c.duration:"")).join("; "),hpi:cs.hpi||"",past:[cs.past?.medical,cs.past?.surgical].filter(Boolean).join("; "),drug:cs.past?.drugs||"",family:cs.family||"",social:[cs.habits?.smoking,cs.habits?.alcohol].filter(Boolean).join("; "),dx:v.rx?.dx||"",meds:((v.rx&&v.rx.items)||[]).map(i=>[i.form,i.generic,i.strength,i.dose,i.frequency,i.timing,i.duration].filter(Boolean).join(" ")).join("\\n")};
 const fld=([k,l,r])=>'<label class="f">'+l+'<textarea name="'+k+'" rows="'+r+'">'+esc(pre[k]||"")+'</textarea></label>';
 $("#pane").innerHTML='<div class="panel"><h3>Assessment <small>Choose a template; the check-in answers are filled in.</small></h3><div class="pb"><div class="fr"><label class="f">Template<select id="tp">'+Object.keys(TPL).map(k=>'<option'+(k===TP?" selected":"")+'>'+k+'</option>').join("")+'</select></label><label class="f">Diagnosis / ICD-10 (optional)<input id="icd" placeholder="e.g. K30 Functional dyspepsia"></label></div>'+
 t.f.map(fld).join("")+t.ck.map(([g,items,fold])=>{const box=items.map(x=>'<label><input type="checkbox" data-g="'+esc(g)+'" value="'+esc(x)+'">'+esc(x)+'</label>').join("");return fold?'<details class="ckd"><summary>'+esc(g)+' <span class="ckn"></span></summary><div class="cks">'+box+'</div></details>':'<div class="cks"><b>'+g+'</b>'+box+'</div>'}).join("")+t.f2.map(fld).join("")+
 '<div class="acts"><button class="btn" onclick="window.print()">Print</button><button class="btn p" id="sv">Save note</button></div></div></div><h3 style="margin:16px 0 8px;font-size:14px">Saved notes</h3><div style="display:grid;gap:8px">'+
 ((v.notes||[]).slice().reverse().map(n=>'<div class="note"><h5>'+esc(n.template)+'</h5><div class="m">'+tm(n.at)+' · '+esc(n.by)+(n.icd?" · "+esc(n.icd):"")+'</div><dl>'+Object.entries(n.fields).filter(([,x])=>x&&x.length).map(([k,x])=>'<dt>'+esc(k)+'</dt><dd>'+esc(Array.isArray(x)?x.join(", "):x)+'</dd>').join("")+'</dl></div>').join("")||'<div class="empty">No notes yet.</div>')+'</div>';
 $("#tp").onchange=(e)=>{TP=e.target.value;paneAssessment()};
 $$("#pane details.ckd").forEach(d=>d.onchange=()=>{const n=$$("input:checked",d).length;$(".ckn",d).textContent=n?n+" ticked":""});
 $("#sv").onclick=async()=>{const fields={};const labels={};[...t.f,...t.f2].forEach(([k,l])=>labels[k]=l);
  $$("#pane textarea").forEach(x=>{if(x.value.trim())fields[labels[x.name]||x.name]=x.value.trim()});
  t.ck.forEach(([g])=>{const on=$$('#pane input[data-g="'+g+'"]:checked').map(x=>x.value);if(on.length)fields[g]=on});
  try{await api("/api/hmis/note",{visitId:v.id,template:TP,fields,icd:$("#icd").value});toast("Note saved");chart(v.id,true)}catch(e){toast(e.message)}};
}
function paneHistory(){
 $("#pane").innerHTML=panel("Visit history",["Date","Visit","Doctor","Diagnosis","Prescription","Results"],C.history.map((h,i)=>'<tr><td>'+dt(h.date)+'</td><td>OP · token '+esc(h.token)+'</td><td>'+esc(h.doctor)+'</td><td>'+esc(h.diagnosis||h.complaint)+'</td><td>'+(h.rx&&h.rx.items&&h.rx.items.length?'<button class="btn" data-h="'+i+'">View ('+h.rx.items.length+')</button>':"–")+'</td><td>'+(h.reports||[]).filter(r=>r.status==="reported").length+'/'+(h.reports||[]).length+'</td></tr>'));
 $$("[data-h]").forEach(b=>b.onclick=()=>{const h=C.history[+b.dataset.h];modal('<div class="rep"><h2>Prescription · '+dt(h.date)+'</h2><p>'+esc(h.diagnosis)+'</p>'+rxTable(h.rx.items)+'</div>')});
}
function rxTable(items){return '<table><thead><tr><th>#</th><th>Medicine</th><th>Dose</th><th>Frequency</th><th>Food</th><th>Duration</th></tr></thead><tbody>'+items.map((i,n)=>'<tr><td>'+(n+1)+'</td><td><b>'+esc([i.form,i.generic,i.strength].filter(Boolean).join(" "))+'</b>'+(i.instructions?'<br><small>'+esc(i.instructions)+'</small>':"")+'</td><td>'+esc(i.dose)+'</td><td>'+esc(i.frequency)+'</td><td>'+esc(i.timing)+'</td><td>'+esc(i.duration)+'</td></tr>').join("")+'</tbody></table>'}
function modal(html){const m=document.createElement("div");m.className="modal";m.innerHTML='<div>'+html+'<div class="acts" style="margin-top:12px"><button class="btn" id="mp">Print</button><button class="btn p" id="mc">Close</button></div></div>';document.body.appendChild(m);
 $("#mc",m).onclick=()=>m.remove();m.onclick=(e)=>{if(e.target===m)m.remove()};$("#mp",m).onclick=()=>{const w=window.open("","_blank");if(!w){toast("Allow pop-ups to print");return}w.document.write('<html><head><title>Rx Clinic</title><style>body{font:14px system-ui;padding:20px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:6px;text-align:left}</style></head><body>'+m.firstChild.innerHTML.replace(/<div class="acts"[\\s\\S]*$/,"")+'</body></html>');w.document.close();w.print()}}

// ---------- monitoring ----------
function paneMonitor(){
 const log=(C.visit.vitalsLog||[]).slice().reverse();
 const F=[["temp","Body temp (°F)"],["pulse","Pulse (/min)"],["bp","Blood pressure (mmHg)"],["rr","Resp. rate (/min)"],["spo2","SpO₂ (%)"],["o2","O₂ support (L/min)"],["height","Height (cm)"],["weight","Weight (kg)"],["rbs","RBS (mg/dL)"],["pain","Pain score (0–10)"]];
 $("#pane").innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,.9fr) minmax(0,1.4fr)"><div class="panel"><h3>Add vitals <small>'+tm(Date.now())+'</small></h3><div class="pb"><div class="fr">'+F.map(([k,l])=>'<label class="f">'+l+'<input name="'+k+'" inputmode="'+(k==="bp"?"text":"decimal")+'"></label>').join("")+'</div><label class="f">Note<input name="note"></label><div class="acts"><button class="btn p" id="vs">Save vitals</button></div></div></div>'+
 panel("Vitals chart",["Time","Temp","Pulse","BP","RR","SpO₂","O₂","Wt","BMI","RBS","Pain","By"],log.map(e=>'<tr><td>'+tm(e.at)+'</td>'+["temp","pulse","bp","rr","spo2","o2","weight","bmi","rbs","pain"].map(k=>'<td style="'+(hi(k,e.vitals[k])?"color:var(--red);font-weight:700":"")+'">'+esc(e.vitals[k]||"")+'</td>').join("")+'<td>'+esc(e.by)+'</td></tr>'),"No vitals recorded yet")+'</div>';
 $("#vs").onclick=async()=>{const vit={};$$("#pane .pb input").forEach(x=>{if(x.name!=="note")vit[x.name]=x.value.trim()});if(!Object.values(vit).some(Boolean))return toast("Enter at least one value");
  try{await api("/api/hmis/vitals",{visitId:C.visit.id,vitals:vit,note:$('#pane input[name=note]').value});toast("Vitals saved");chart(C.visit.id,true)}catch(e){toast(e.message)}};
}

// ---------- results ----------
function paneResults(){
 const done=C.orders.filter(o=>o.status==="reported"),pend=C.orders.filter(o=>o.status!=="reported");
 $("#pane").innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,.8fr) minmax(0,1.6fr)">'+panel("Investigations",["Test","Status"],C.orders.map((o,i)=>'<tr class="r" data-o="'+i+'"><td><b>'+esc(o.test)+'</b><br><small>'+esc(o.modality||"Lab")+' · '+dt(o.date)+'</small></td><td>'+(o.status==="reported"?'<span class="pill grn">Reported</span>':'<span class="pill amb">'+esc(o.status)+'</span>')+'</td></tr>'),"No tests ordered for this visit")+'<div id="rv" class="panel"><h3>Result view</h3><div class="empty">'+(done.length?"Choose a report on the left.":pend.length?pend.length+" test(s) waiting for results.":"Order tests from the Orders tab.")+'</div></div></div>';
 $$("[data-o]").forEach(tr=>tr.onclick=()=>{const o=C.orders[+tr.dataset.o],p=C.patient||C.visit.patient||{};
  $("#rv").innerHTML='<h3>Result view <small>'+esc(o.status==="reported"?"Final report":"Pending")+'</small></h3><div class="pb rep" id="rep"><h2>'+esc(o.test)+'</h2><div class="m" style="color:var(--muted)">'+esc(p.name)+' · '+esc(p.id||"")+' · '+esc([p.age?p.age+"Y":"",p.sex].filter(Boolean).join(" / "))+' · ordered '+tm(o.orderedAt)+(o.reportedAt?" · reported "+tm(o.reportedAt):"")+'</div>'+
  (o.status==="reported"?(o.critical&&o.critical.length?'<p style="color:var(--red)"><b>CRITICAL: '+esc(o.critical.join(", "))+'</b></p>':"")+(o.versions?'<p><b>Corrected report.</b> The earlier result is kept.</p>':"")+'<div style="white-space:pre-wrap;border:1px solid var(--line);border-radius:6px;padding:10px">'+esc(o.result||"")+'</div>'+(o.impression?'<p><b>Impression:</b> '+esc(o.impression)+'</p>':""):'<p>Status: '+esc(o.status)+'</p>')+'<div class="acts">'+verBtn("order",o.id,o.versions)+'<button class="btn" id="rp">Print report</button></div></div>';
  $("#rp").onclick=()=>modal($("#rep").innerHTML.replace(/<div class="acts">[\\s\\S]*$/,""))});
}

// ---------- orders ----------
let CAT=null;
async function paneOrders(){
 $("#pane").innerHTML='<div class="empty">Loading price list…</div>';
 if(!CAT){try{const [l,d]=await Promise.all([api("/api/tariff/list",{dept:"lab"}),api("/api/tariff/list",{dept:"diagnostics"})]);CAT=[...l.tariff.map(t=>({...t,k:"Lab"})),...d.tariff.map(t=>({...t,k:"Imaging"}))]}catch{CAT=[]}}
 const have=new Set(C.orders.map(o=>o.test.toLowerCase()));
 $("#pane").innerHTML='<div class="grid2"><div class="panel"><h3>New orders</h3><div class="pb"><input id="os" placeholder="Search tests and scans" style="border:1px solid var(--line);border-radius:5px;padding:7px 9px"><div class="cat" id="oc"></div><label class="f">Other test (type and press Add)<div style="display:flex;gap:6px"><input id="ot" style="flex:1"><button class="btn" id="oa">Add</button></div></label><div id="sel" class="cks"></div><div class="acts"><button class="btn p" id="op">Place orders</button></div></div></div>'+
 panel("Orders for this visit",["Test","Type","Status","Ordered"],C.orders.map(o=>'<tr><td>'+esc(o.test)+'</td><td>'+esc(o.modality||"Lab")+'</td><td>'+(o.status==="reported"?'<span class="pill grn">Reported</span>':'<span class="pill amb">'+esc(o.status)+'</span>')+'</td><td>'+tm(o.orderedAt)+'</td></tr>'),"No orders yet")+'</div>';
 const pick=new Set();
 const drawCat=()=>{const q=$("#os").value.toLowerCase();$("#oc").innerHTML=CAT.filter(t=>!q||t.name.toLowerCase().includes(q)).map(t=>'<label><input type="checkbox" value="'+esc(t.name)+'"'+(pick.has(t.name)?" checked":"")+(have.has(t.name.toLowerCase())?" disabled":"")+'>'+esc(t.name)+'<span>'+t.k+' · ₹'+Math.round(t.price).toLocaleString("en-IN")+'</span></label>').join("")||'<div class="empty">No match. Use "Other test".</div>';
  $$("#oc input").forEach(c=>c.onchange=()=>{c.checked?pick.add(c.value):pick.delete(c.value);drawSel()})};
 const drawSel=()=>{$("#sel").innerHTML=[...pick].map(x=>'<span class="pill">'+esc(x)+'</span>').join(" ")};
 $("#os").oninput=drawCat;drawCat();
 $("#oa").onclick=()=>{const x=$("#ot").value.trim();if(x){pick.add(x);$("#ot").value="";drawSel()}};
 $("#op").onclick=async()=>{if(!pick.size)return toast("Choose at least one test");try{const r=await api("/api/orders/create",{visitId:C.visit.id,tests:[...pick]});toast(r.created+" order(s) sent to lab and diagnostics");chart(C.visit.id,true)}catch(e){toast(e.message)}};
}

// ---------- medicines ----------
let STOCK=null;
// ---------- AI support: investigations, provisional + differential diagnosis, treatment and prescription suggestions ----------
let AIS=null;
function aiCase(full){const v=C.visit,p=C.patient||v.patient||{},cs=v.caseSheet||{},vit=latestVitals(),W=v.work||{};
 const cc=(v.complaints||[]).filter(c=>c.kind!=="ros"),ros=(v.complaints||[]).filter(c=>c.kind==="ros"&&c.state!=="Not assessed");
 const L=["Patient: "+(p.age||"?")+" years, "+(p.sex||"")+". (Name withheld.)"];
 L.push("Chief complaints: "+(cc.length?cc.map(c=>c.complaint+" for "+(c.duration?c.duration+" "+(c.durUnit||"days"):"unknown duration")+["onset","course","severity","site","radiation","character","aggravating","relieving","associated"].filter(f=>c[f]).map(f=>"; "+f+": "+c[f]).join("")).join(" | "):(cs.chiefComplaints||[]).map(c=>c.complaint+" for "+(c.duration||"?")).join("; ")||"not recorded"));
 if(ros.length)L.push("Review of systems: "+ros.map(c=>c.complaint+" "+c.state.toLowerCase()).join("; "));
 L.push("HOPI: "+(v.hopi||cs.hpi||"not written"));
 const past=cs.past||{},h=cs.habits||{};
 L.push("Past medical: "+(past.medical||"")+". Past surgical: "+(past.surgical||"")+". Current drugs: "+(past.drugs||"")+". Drug allergies: "+([past.allergies,C.flags.allergy].filter(Boolean).join("; ")||"none recorded"));
 L.push("Habits: smoking "+(h.smoking||"?")+"; alcohol "+(h.alcohol||"?")+"; tobacco "+(h.tobacco||"?")+". Family: "+(cs.family||"")+". Menstrual/obstetric: "+(cs.menstrualObstetric||""));
 L.push("Vitals: BP "+(vit.bp||"?")+", pulse "+(vit.pulse||"?")+", temp "+(vit.temp||"?")+" F, SpO2 "+(vit.spo2||"?")+"%, RR "+(vit.rr||"?")+", RBS "+(vit.rbs||"?")+", weight "+(vit.weight||"?")+" kg");
 const n=(v.notes||[]).slice(-1)[0];L.push("Examination (latest note): "+(n?Object.entries(n.fields).filter(([,x])=>x&&x.length).map(([k,x])=>k+": "+(Array.isArray(x)?x.join(", "):x)).join("; "):"not entered"));
 if(full){L.push("Provisional diagnosis: "+((AIS&&AIS.vid===v.id&&AIS.dx)||W.finalDx||W.provisional||v.rx?.dx||"not set"));L.push("Investigations ordered: "+(C.orders.map(o=>o.test+" ("+o.status+")").join(", ")||"none"));
  const res=C.orders.filter(o=>o.status==="reported").map(o=>o.test+": "+(o.result||o.impression||o.findings||"reported")).join("; ");L.push("Results: "+(res||"none yet"))}
 return L.join("\\n")}
async function paneAI(){
 if(!STOCK){try{STOCK=(await api("/api/pharmacy/stock")).stock}catch{STOCK=[]}}
 const W=C.visit.work||{};
 if(!AIS||AIS.vid!==C.visit.id)AIS={vid:C.visit.id,a:W.assessment||null,t:W.treatment||null,dx:W.finalDx||W.provisional||C.visit.rx?.dx||"",busy:"",tick:new Set(),med:new Set()};
 drawAI()}
function drawAI(){const a=AIS.a,t=AIS.t,isD=isDoc();
 const li=x=>(x||[]).filter(Boolean).map(s=>'<li>'+esc(s)+'</li>').join("");
 const lk={high:"red",moderate:"amb",low:"gry"};
 let h='<div class="panel"><h3>AI support <small>suggestions for the doctor to check · nothing is ordered or prescribed until you choose it</small></h3><div class="pb"><details><summary style="cursor:pointer;color:var(--muted);font-size:13px">Case the AI will read (from Complaints, HOPI, case sheet, vitals and your latest note)</summary><pre style="white-space:pre-wrap;font-size:12.5px;background:var(--bg);padding:8px;border-radius:6px">'+esc(aiCase(true))+'</pre></details></div></div>';
 h+='<div class="panel"><h3>1 · Investigations and diagnosis</h3><div class="pb">'+(isD?'<button class="btn p" id="ai1"'+(AIS.busy?" disabled":"")+'>'+(AIS.busy==="a"?"Thinking…":a?"Suggest again":"Suggest investigations and diagnosis")+'</button>':'<div class="empty">Only a doctor can ask for AI suggestions.</div>');
 if(a){h+=(a.summary?'<p><b>'+esc(a.summary)+'</b></p>':"")+((a.redFlags||[]).filter(Boolean).length?'<p style="color:var(--red)"><b>Red flags:</b> '+esc(a.redFlags.join("; "))+'</p>':"")+((a.examineFor||[]).filter(Boolean).length?'<p><b>Look for:</b> '+esc(a.examineFor.join("; "))+'</p>':"");
  if(a.provisional)h+='<div class="aibox"><small>Provisional diagnosis</small><h4>'+esc(a.provisional.diagnosis)+'</h4><p>'+esc(a.provisional.justification||"")+'</p>'+(isD?'<button class="btn" data-usedx="'+esc(a.provisional.diagnosis)+'">Use as provisional diagnosis</button>':"")+'</div>';
  h+='<h4 style="margin:12px 0 6px">Differential diagnosis</h4>'+(a.differentials||[]).map((d,i)=>'<div class="aibox"><span class="pill '+(lk[d.likelihood]||"")+'">'+esc(d.likelihood||"")+'</span> <b>'+(i+1)+'. '+esc(d.diagnosis)+'</b>'+((d.for||[]).length?'<div><small>For:</small><ul>'+li(d.for)+'</ul></div>':"")+((d.against||[]).length?'<div><small>Against:</small><ul>'+li(d.against)+'</ul></div>':"")+(isD?'<button class="btn" data-usedx="'+esc(d.diagnosis)+'">Use this</button>':"")+'</div>').join("");
  h+='<h4 style="margin:12px 0 6px">Suggested investigations <small>tick and order</small></h4><table><thead><tr><th></th><th>Test</th><th>Priority</th><th>Why</th></tr></thead><tbody>'+(a.investigations||[]).map((x,i)=>{const done=C.orders.some(o=>o.test.toLowerCase()===String(x.name).toLowerCase());return '<tr><td><input type="checkbox" data-inv="'+i+'"'+(done?" disabled checked":AIS.tick.has(i)?" checked":"")+'></td><td>'+esc(x.name)+(done?' <span class="pill grn">ordered</span>':"")+'</td><td><span class="pill '+(x.priority==="essential"?"amb":"gry")+'">'+esc(x.priority||"")+'</span></td><td>'+esc(x.reason||"")+'</td></tr>'}).join("")+'</tbody></table>'+(isD?'<div class="acts" style="margin-top:8px"><button class="btn p" id="aio">Order ticked tests</button></div>':"")}
 h+='</div></div>';
 h+='<div class="panel"><h3>2 · Treatment and prescription</h3><div class="pb"><label class="f">Working diagnosis for treatment<input id="aidx" value="'+esc(AIS.dx)+'" placeholder="Provisional or final diagnosis"></label>'+(isD?'<button class="btn p" id="ai2"'+(AIS.busy?" disabled":"")+'>'+(AIS.busy==="t"?"Thinking…":t?"Suggest again":"Suggest treatment")+'</button>':"");
 if(t){h+='<p><b>Approach:</b> '+esc(t.approach||"")+'</p>';const s=t.surgical||{};
  if(s.recommended)h+='<div class="aibox"><small>Surgical management · '+esc(s.urgency||"")+'</small><h4>'+esc(s.procedure)+'</h4>'+(s.indication?'<p><b>Indication:</b> '+esc(s.indication)+'</p>':"")+((s.preop||[]).length?'<p><b>Pre-op:</b> '+esc(s.preop.join("; "))+'</p>':"")+'<p>'+esc(s.justification||"")+'</p></div>';
  if((t.cautions||[]).filter(Boolean).length)h+='<p style="color:var(--amber)"><b>Cautions:</b> '+esc(t.cautions.join("; "))+'</p>';
  h+='<h4 style="margin:12px 0 6px">Medicines <small>generic · dose · frequency · food · duration</small></h4><div style="overflow:auto"><table style="min-width:820px"><thead><tr><th></th><th>Medicine</th><th>Dose</th><th>Frequency</th><th>Food</th><th>Duration</th><th>Why</th><th>Stock</th></tr></thead><tbody>'+(t.medicines||[]).map((m,i)=>{const st=STOCK.find(x=>x.generic&&m.generic&&(x.stock||0)>0&&(m.generic.toLowerCase().includes(x.generic.toLowerCase())||x.generic.toLowerCase().includes(m.generic.toLowerCase())));return '<tr><td><input type="checkbox" data-med="'+i+'"'+(AIS.med.has(i)?" checked":"")+'></td><td><b>'+esc([m.form,m.generic,m.strength].filter(Boolean).join(" "))+'</b>'+(m.instructions?'<br><small>'+esc(m.instructions)+'</small>':"")+'</td><td>'+esc(m.dose||"")+'</td><td>'+esc(m.frequency||"")+'</td><td>'+esc(m.timing||"")+'</td><td>'+esc(m.duration||"")+'</td><td><small>'+esc(m.reason||"")+'</small></td><td>'+(st?'<span class="pill grn">In stock</span>':'<span class="pill gry">Not in stock</span>')+'</td></tr>'}).join("")+'</tbody></table></div>';
  if((t.advice||[]).length)h+='<h4 style="margin:12px 0 6px">Advice</h4><ul>'+t.advice.map(x=>'<li>'+esc(x.text||x)+(x.why?' <small>('+esc(x.why)+')</small>':"")+'</li>').join("")+'</ul>';
  if(t.physio?.needed)h+='<p><b>Physiotherapy:</b> '+esc(t.physio.reason||"")+'</p>';if(t.psych?.needed)h+='<p><b>Psychologist:</b> '+esc(t.psych.reason||"")+'</p>';
  if(t.reviewInDays)h+='<p><b>Review in '+esc(t.reviewInDays)+' days</b> '+esc(t.reviewReason||"")+'</p>';
  if(isD)h+='<div class="acts"><button class="btn p" id="aim">Add ticked medicines, advice and review to the prescription</button></div>'}
 h+='</div></div><p style="color:var(--muted);font-size:12px">AI suggestions are for a qualified doctor to verify. Check doses against the patient\\'s age, weight, kidney and liver function, pregnancy and allergies.</p>';
 $("#pane").innerHTML=h;
 const W=()=>Object.assign({},C.visit.work||{});
 const saveWork=async(w)=>{C.visit.work=w;try{await api("/api/doctor/visit/save",{id:C.visit.id,patch:{work:w}})}catch(e){toast(e.message)}};
 $("#ai1")&&($("#ai1").onclick=async()=>{AIS.busy="a";drawAI();
  try{const r=await aiJson("You are a clinical decision-support assistant for a qualified doctor (general surgery / general medicine OPD in India). The doctor makes every decision; give reasoning they can check.\\n"+aiCase(false)+"\\nSuggest focused investigations, a ranked differential diagnosis and a provisional diagnosis, based on this case; say when a key fact is missing. Prefer investigations available in a typical Indian clinic or district hospital.\\nReply with ONLY this JSON: {\\"summary\\":\\"one-line clinical summary\\",\\"redFlags\\":[\\"\\"],\\"examineFor\\":[\\"signs to check\\"],\\"differentials\\":[{\\"diagnosis\\":\\"\\",\\"likelihood\\":\\"high|moderate|low\\",\\"for\\":[\\"\\"],\\"against\\":[\\"\\"]}],\\"provisional\\":{\\"diagnosis\\":\\"\\",\\"justification\\":\\"\\"},\\"investigations\\":[{\\"name\\":\\"\\",\\"priority\\":\\"essential|optional\\",\\"reason\\":\\"\\"}]}\\nGive 3-5 differentials, most likely first.");
   AIS.a=r;AIS.tick=new Set((r.investigations||[]).map((x,i)=>x.priority==="essential"?i:-1).filter(i=>i>=0));if(!AIS.dx&&r.provisional)AIS.dx=r.provisional.diagnosis;const w=W();w.assessment=r;await saveWork(w)}catch(e){toast(e.message)}
  AIS.busy="";drawAI()});
 $$("[data-usedx]").forEach(b=>b.onclick=async()=>{AIS.dx=b.dataset.usedx;const w=W();w.provisional=AIS.dx;await saveWork(w);toast("Provisional diagnosis: "+AIS.dx);drawAI()});
 $$("[data-inv]").forEach(c=>c.onchange=()=>{const i=+c.dataset.inv;c.checked?AIS.tick.add(i):AIS.tick.delete(i)});
 $$("[data-med]").forEach(c=>c.onchange=()=>{const i=+c.dataset.med;c.checked?AIS.med.add(i):AIS.med.delete(i)});
 $("#aidx")&&($("#aidx").oninput=e=>{AIS.dx=e.target.value});
 $("#aio")&&($("#aio").onclick=async()=>{const tests=[...AIS.tick].map(i=>a.investigations[i]?.name).filter(n=>n&&!C.orders.some(o=>o.test.toLowerCase()===n.toLowerCase()));if(!tests.length)return toast("Tick at least one test");
  try{const r=await api("/api/orders/create",{visitId:C.visit.id,tests});toast(r.created+" test(s) sent to lab and diagnostics");AIS.tick.clear();await chart(C.visit.id,true)}catch(e){toast(e.message)}});
 $("#ai2")&&($("#ai2").onclick=async()=>{if(!AIS.dx.trim())return toast("Enter the working diagnosis first");AIS.busy="t";drawAI();
  const stock=STOCK.filter(s=>(s.stock||0)>0).slice(0,150).map(s=>[s.generic,s.strength,s.form?"("+s.form+")":""].filter(Boolean).join(" ")+" | "+s.stock).join("; ")||"not available";
  try{const r=await aiJson("You are a clinical decision-support assistant for a qualified doctor in an Indian OPD (general surgery and general medicine). Suggest management for the doctor to review, edit or reject.\\n"+aiCase(true)+"\\nWorking diagnosis: "+AIS.dx+"\\nInstructions:\\n- Decide whether management is medical, surgical, or both. For surgery give the procedure, indication, urgency and pre-op work-up.\\n- Prescribe by generic name with adult doses used in India (adjust for age, weight, kidney or liver disease and pregnancy). Check allergies and current drugs; list interactions or contraindications under cautions.\\n- Frequency in Indian notation (1-0-1 = morning-afternoon-night). timing is one of: After food, Before food, With food, Empty stomach, At bedtime, As needed.\\n- Advice must fit THIS patient's history. Include warning signs to return early.\\n- Suggest physiotherapy or a psychologist only when there is a reason. Give a review interval in days.\\n- Prefer medicines in the clinic pharmacy stock below when clinically appropriate; you may suggest others when better.\\nClinic pharmacy stock (generic strength (form) | units): "+stock+"\\nReply with ONLY this JSON: {\\"approach\\":\\"medical|surgical|both\\",\\"surgical\\":{\\"recommended\\":false,\\"procedure\\":\\"\\",\\"indication\\":\\"\\",\\"urgency\\":\\"emergency|urgent|elective\\",\\"preop\\":[\\"\\"],\\"justification\\":\\"\\"},\\"medicines\\":[{\\"generic\\":\\"\\",\\"form\\":\\"Tab\\",\\"strength\\":\\"\\",\\"dose\\":\\"1 tab\\",\\"frequency\\":\\"1-0-1\\",\\"timing\\":\\"After food\\",\\"duration\\":\\"5 days\\",\\"instructions\\":\\"\\",\\"reason\\":\\"\\"}],\\"cautions\\":[\\"\\"],\\"advice\\":[{\\"text\\":\\"\\",\\"why\\":\\"\\"}],\\"physio\\":{\\"needed\\":false,\\"reason\\":\\"\\"},\\"psych\\":{\\"needed\\":false,\\"reason\\":\\"\\"},\\"reviewInDays\\":7,\\"reviewReason\\":\\"\\"}");
   AIS.t=r;AIS.med=new Set((r.medicines||[]).map((x,i)=>i));const w=W();w.treatment=r;w.finalDx=AIS.dx;await saveWork(w)}catch(e){toast(e.message)}
  AIS.busy="";drawAI()});
 $("#aim")&&($("#aim").onclick=async()=>{const v=C.visit,rx=JSON.parse(JSON.stringify(v.rx||{items:[]}));rx.items=rx.items||[];
  const add=[...AIS.med].sort((x,y)=>x-y).map(i=>t.medicines[i]).filter(Boolean).map(m=>({form:m.form||"",generic:m.generic||"",strength:m.strength||"",dose:m.dose||"",frequency:m.frequency||"",timing:m.timing||"After food",duration:m.duration||"",instructions:m.instructions||""}));
  add.forEach(m=>{if(!rx.items.some(x=>(x.generic||"").toLowerCase()===m.generic.toLowerCase()))rx.items.push(m)});
  rx.dx=rx.dx||AIS.dx;const adv=(t.advice||[]).map(x=>x.text||x).filter(Boolean);rx.advice=[...new Set([...(rx.advice||[]),...adv])];
  if(t.reviewInDays&&!rx.review){const d=new Date(Date.now()+t.reviewInDays*864e5);rx.review=d.toISOString().slice(0,10);rx.reviewNote=rx.reviewNote||t.reviewReason||""}
  try{await api("/api/doctor/visit/save",{id:v.id,patch:{rx}});v.rx=rx;toast(add.length+" medicine(s) added. Check them in Medicines, then send to the pharmacy.");TAB="med";drawChart()}catch(e){toast(e.message)}});
}

async function paneMeds(){
 if(!STOCK){try{STOCK=(await api("/api/pharmacy/stock")).stock}catch{STOCK=[]}}
 const v=C.visit,rx=JSON.parse(JSON.stringify(v.rx||{items:[]}));rx.items=rx.items||[];
 const inStock=(g)=>{g=(g||"").toLowerCase();return STOCK.some(s=>s.generic.length>=4&&(s.stock||0)>0&&(g.includes(s.generic.toLowerCase())||s.generic.toLowerCase().includes(g)))};
 const row=(i,n)=>'<tr data-n="'+n+'">'+["form","generic","strength","dose","frequency","timing","duration","instructions"].map(k=>k==="timing"?'<td><select data-k="timing">'+["After food","Before food","With food","Empty stomach","At bedtime","As needed"].map(o=>'<option'+(i.timing===o?" selected":"")+'>'+o+'</option>').join("")+'</select></td>':'<td><input data-k="'+k+'" value="'+esc(i[k]||"")+'"'+(k==="generic"?' list="stk"':"")+'></td>').join("")+'<td>'+(i.generic?(inStock(i.generic)?'<span class="pill grn">In pharmacy</span>':'<span class="pill red">Not in pharmacy</span>'):"")+'</td><td><button class="btn d" data-del="'+n+'">✕</button></td></tr>';
 $("#pane").innerHTML='<div class="panel"><h3>Prescription <small>'+(v.status==="sent"||v.status==="dispensed"?"Sent to pharmacy":"Draft")+'</small></h3><div class="pb"><label class="f">Diagnosis<input id="dx" value="'+esc(rx.dx||"")+'"></label><div style="overflow:auto"><table class="rx" style="min-width:980px"><thead><tr><th>Form</th><th>Generic</th><th>Strength</th><th>Dose</th><th>Frequency</th><th>Food</th><th>Duration</th><th>Instructions</th><th>Stock</th><th></th></tr></thead><tbody id="rb">'+rx.items.map(row).join("")+'</tbody></table></div>'+
 '<datalist id="stk">'+STOCK.map(s=>'<option value="'+esc(s.generic)+'">'+esc([s.strength,s.form,(s.stock||0)+" in stock"].filter(Boolean).join(" · "))+'</option>').join("")+'</datalist><div><button class="btn" id="add">+ Add medicine</button></div>'+
 '<label class="f">Advice (one per line)<textarea id="adv" rows="3">'+esc((rx.advice||[]).join("\\n"))+'</textarea></label><div class="fr"><label class="f">Review date<input type="date" id="rvd" value="'+esc(rx.review||"")+'"></label><label class="f">Review note<input id="rvn" value="'+esc(rx.reviewNote||"")+'"></label></div>'+
 '<div class="acts">'+verBtn("rx",v.id,v.rxVersions)+'<button class="btn" id="pr">Print</button><button class="btn" id="dr">Save draft</button><button class="btn p" id="snd">Finish & send to pharmacy</button></div></div></div>';
 const read=()=>{rx.items=$$("#rb tr").map(tr=>{const o={};$$("[data-k]",tr).forEach(x=>o[x.dataset.k]=x.value.trim());return o}).filter(i=>i.generic);rx.dx=$("#dx").value.trim();rx.advice=$("#adv").value.split("\\n").map(x=>x.trim()).filter(Boolean);rx.review=$("#rvd").value;rx.reviewNote=$("#rvn").value.trim();return rx};
 const redraw=()=>{$("#rb").innerHTML=rx.items.map(row).join("");$$("[data-del]").forEach(b=>b.onclick=()=>{read();rx.items.splice(+b.dataset.del,1);redraw()});$$('#rb input[data-k=generic]').forEach(x=>x.onchange=()=>setTimeout(()=>{const f=document.activeElement,k=f&&f.dataset&&f.dataset.k,n=f&&f.closest&&f.closest("#rb tr")?.dataset.n;read();redraw();if(k&&n!=null){const y=$('#rb tr[data-n="'+n+'"] [data-k="'+k+'"]');if(y){y.focus();try{y.select()}catch{}}}}))};
 redraw();
 $("#add").onclick=()=>{read();rx.items.push({form:"Tab",dose:"1 tab",frequency:"1-0-1",timing:"After food",duration:"5 days"});redraw();$$('#rb input[data-k=generic]').slice(-1)[0].focus()};
 const save=async(send)=>{read();if(send&&!rx.items.length)return toast("Add at least one medicine");
  try{await withReason((o)=>api("/api/doctor/visit/save",Object.assign({id:v.id,patch:Object.assign({rx},send?{status:"sent"}:{})},o)));toast(send?"Prescription saved and sent to the pharmacy":"Draft saved");chart(v.id,true)}catch(e){toast(e.message)}};
 $("#dr").onclick=()=>save(false);$("#snd").onclick=()=>save(true);
 $("#pr").onclick=()=>{read();const p=C.patient||v.patient||{};modal('<div class="rep"><h2>℞ Prescription</h2><p><b>'+esc(p.name)+'</b> · '+esc(p.id||"")+' · '+esc([p.age?p.age+"Y":"",p.sex].filter(Boolean).join(" / "))+' · '+new Date().toLocaleDateString("en-GB")+'</p>'+(rx.dx?'<p><b>Diagnosis:</b> '+esc(rx.dx)+'</p>':"")+rxTable(rx.items)+(rx.advice.length?'<p><b>Advice</b></p><ul>'+rx.advice.map(a=>'<li>'+esc(a)+'</li>').join("")+'</ul>':"")+(rx.review?'<p><b>Review:</b> '+dt(rx.review)+' '+esc(rx.reviewNote)+'</p>':"")+'<p style="text-align:right;margin-top:30px">'+esc(ME.name||"")+'</p></div>')};
}

// ---------- requests ----------
let DOCS=null;
async function paneRequests(){
 const subs=[["consult","Cross consultation"],["admit","Admission"],["surgery","Surgery"],["appt","Appointment"],["diet","Diet advice"]];
 $("#pane").innerHTML='<div class="sub">'+subs.map(([k,l])=>'<button data-s="'+k+'" class="'+(SUB===k?"on":"")+'">'+l+'</button>').join("")+'</div><div class="grid2" style="grid-template-columns:minmax(0,1fr) minmax(0,1.2fr)"><div class="panel"><div class="pb" id="rf"></div></div>'+
 panel("History",["Date","Request","Details","Status"],C.requests.map(r=>'<tr><td>'+tm(r.created)+'</td><td>'+esc({consult:"Cross consultation",surgery:"Surgery",diet:"Diet advice"}[r.type])+'</td><td>'+esc(r.toDoctor||r.fields.procedure||r.fields.diet||r.fields.remarks||"")+(r.reply?'<br><small>Reply: '+esc(r.reply.text)+'</small>':"")+'</td><td><span class="pill '+(r.status==="open"?"amb":"grn")+'">'+esc(r.status)+'</span></td></tr>'),"No requests yet")+'</div>';
 $$(".sub button").forEach(b=>b.onclick=()=>{SUB=b.dataset.s;paneRequests()});
 const f=$("#rf"),v=C.visit,p=C.patient||v.patient||{};
 const send=async(type,fields,toDoctor)=>{try{await api("/api/hmis/request",{visitId:v.id,type,fields,toDoctor});toast("Request sent");chart(v.id,true)}catch(e){toast(e.message)}};
 if(SUB==="consult"){if(!DOCS){try{DOCS=(await api("/api/hmis/doctors")).doctors}catch{DOCS=[]}}
  f.innerHTML='<label class="f">Doctor<select id="cd"><option value="">Choose a doctor</option>'+DOCS.filter(d=>d.name!==ME.name).map(d=>'<option>'+esc(d.name)+'</option>').join("")+'</select></label><label class="f">Department / unit (optional)<input id="cu" placeholder="e.g. Cardiology"></label><label class="f">Reason and remarks<textarea id="cr" rows="4"></textarea></label><div class="acts"><button class="btn p" id="cs">Send request</button></div>';
  $("#cs").onclick=()=>{if(!$("#cd").value&&!$("#cu").value)return toast("Choose a doctor or a unit");send("consult",{unit:$("#cu").value,remarks:$("#cr").value},$("#cd").value)}}
 else if(SUB==="admit"){
  if(C.admission){f.innerHTML='<p>Already admitted: <b>'+esc(C.admission.no)+'</b> · '+esc(C.admission.ward+" "+C.admission.bed)+'</p>';return}
  let wards=[];try{wards=(await api("/api/tariff/list",{dept:"ip"})).tariff.filter(t=>t.unit==="per day"&&!/nursing|oxygen/i.test(t.name))}catch{}
  f.innerHTML='<label class="f">Ward / room<select id="aw">'+wards.map(w=>'<option value="'+esc(w.name)+'">'+esc(w.name)+' · ₹'+Math.round(w.price).toLocaleString("en-IN")+'/day</option>').join("")+'</select></label><div class="fr"><label class="f">Bed<input id="ab"></label><label class="f">Expected stay (days)<input id="ad" inputmode="numeric"></label></div><label class="f">Reason / diagnosis<textarea id="ar" rows="3">'+esc(v.rx?.dx||"")+'</textarea></label><div class="acts"><button class="btn p" id="as">Admit</button></div>';
  $("#as").onclick=async()=>{if(!p.id)return toast("Register the patient first");try{await api("/api/ip/admit",{patientId:p.id,ward:$("#aw").value,bed:$("#ab").value,doctor:ME.name,reason:$("#ar").value+($("#ad").value?" · expected "+$("#ad").value+" days":"")});toast("Patient admitted");chart(v.id,true)}catch(e){toast(e.message)}}}
 else if(SUB==="surgery"){
  f.innerHTML='<div class="fr"><label class="f">Surgery date<input type="date" id="sd" value="'+today()+'"></label><label class="f">Time<input type="time" id="st"></label></div><label class="f">Procedure<input id="sp" placeholder="e.g. Laparoscopic cholecystectomy"></label><div class="fr"><label class="f">Surgeon<input id="ss" value="'+esc(ME.name||"")+'"></label><label class="f">Anaesthetist<input id="sa"></label></div><div class="fr"><label class="f">Anaesthesia<select id="sn"><option>General</option><option>Spinal</option><option>Regional block</option><option>Local</option><option>Sedation</option></select></label><label class="f">Urgency<select id="su"><option>Elective</option><option>Urgent</option><option>Emergency</option></select></label></div><label class="f">Remarks / special equipment<textarea id="sr" rows="2"></textarea></label><div class="acts"><button class="btn p" id="sb">Book surgery</button></div>';
  $("#sb").onclick=()=>{if(!$("#sp").value.trim())return toast("Enter the procedure");send("surgery",{date:$("#sd").value,time:$("#st").value,procedure:$("#sp").value,surgeon:$("#ss").value,anaesthetist:$("#sa").value,anaesthesia:$("#sn").value,urgency:$("#su").value,remarks:$("#sr").value})}}
 else if(SUB==="appt"){
  let day=today(),slot="",part="all";
  const draw=async()=>{const days=[...Array(7)].map((_,i)=>{const d=new Date();d.setDate(d.getDate()+i+1);return new Date(d.getTime()-d.getTimezoneOffset()*6e4).toISOString().slice(0,10)});if(day===today())day=days[0];
   let sl=[];try{sl=(await (await fetch("/api/slots?date="+day)).json()).slots||[]}catch{}
   const inPart=(t)=>{const h=+t.slice(0,2);return part==="all"||(part==="m"&&h<12)||(part==="a"&&h>=12&&h<16)||(part==="e"&&h>=16)};
   f.innerHTML='<b>Review appointment for '+esc(p.name)+'</b><div class="days">'+days.map(d=>{const x=new Date(d+"T00:00");return '<button data-d="'+d+'" class="'+(d===day?"on":"")+'">'+x.toLocaleDateString("en-GB",{weekday:"short"})+'<b>'+x.getDate()+'</b>'+x.toLocaleDateString("en-GB",{month:"short"})+'</button>'}).join("")+'</div><div class="sub">'+[["all","All"],["m","Morning"],["a","Afternoon"],["e","Evening"]].map(([k,l])=>'<button data-p="'+k+'" class="'+(part===k?"on":"")+'">'+l+'</button>').join("")+'</div><div class="slots">'+(sl.filter(s=>inPart(s.t)).map(s=>'<button data-t="'+s.t+'" '+(s.free?"":"disabled")+' class="'+(slot===s.t?"on":"")+'">'+s.t+'</button>').join("")||'<span style="color:var(--muted)">No slots</span>')+'</div><label class="f">Mode<select id="am"><option value="clinic">At the clinic</option><option value="tele">Video consultation</option></select></label><div class="acts"><button class="btn p" id="ab2">Save appointment</button></div>';
   $$("[data-d]",f).forEach(b=>b.onclick=()=>{day=b.dataset.d;slot="";draw()});$$("[data-p]",f).forEach(b=>b.onclick=()=>{part=b.dataset.p;draw()});$$("[data-t]",f).forEach(b=>b.onclick=()=>{slot=b.dataset.t;$$("[data-t]",f).forEach(x=>x.classList.toggle("on",x===b))});
   $("#ab2").onclick=async()=>{if(!slot)return toast("Choose a time");if(!(p.phone||v.patient?.phone))return toast("This patient has no mobile number");
    try{const r=await fetch("/api/book",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:p.name,age:p.age,sex:p.sex,phone:p.phone||v.patient.phone,date:day,time:slot,mode:$("#am").value,reason:"Review",lang:v.lang||"en"})});const j=await r.json();if(!r.ok)throw new Error(j.error);toast("Booked "+dt(day)+" "+slot+" · code "+j.appointment.code)}catch(e){toast(e.message)}}};
  draw()}
 else{const T={"Diabetic":"Avoid sugar, sweets and fruit juices. Small meals every 3–4 hours. Whole grains, vegetables, dal. Walk 30 minutes daily.","Low salt (BP / heart)":"Less than 5 g salt a day. Avoid pickles, papad, chips and processed food. More fruits and vegetables.","Acid peptic":"Avoid spicy, sour and oily food, tea and coffee on an empty stomach. Eat on time. No smoking or alcohol. Do not lie down for 2 hours after food.","Soft / liquid diet":"Soft, easily digestible food: idli, kanji, curd rice, soups. Plenty of fluids.","High protein":"Eggs, dal, paneer, milk, fish or chicken daily. Helps healing after surgery and illness.","Renal":"Limit salt, potassium-rich fruits and protein as advised. Measure fluid intake."};
  f.innerHTML='<label class="f">Quick templates</label><div class="cks">'+Object.keys(T).map(k=>'<button class="chip" data-tp="'+esc(k)+'">'+esc(k)+'</button>').join("")+'</div><label class="f">Diet advice<textarea id="dt" rows="6"></textarea></label><div class="acts"><button class="btn p" id="ds">Save diet advice</button></div>';
  $$("[data-tp]",f).forEach(b=>b.onclick=()=>{$("#dt").value=($("#dt").value?$("#dt").value+"\\n":"")+T[b.dataset.tp]});
  $("#ds").onclick=()=>{if(!$("#dt").value.trim())return toast("Write the advice");send("diet",{diet:$("#dt").value})}}
}
// ---------- shared form helpers ----------
const fld=(k,l,o={})=>o.rows?'<label class="f">'+l+'<textarea name="'+k+'" rows="'+o.rows+'">'+esc(o.v||"")+'</textarea></label>'
 :o.opts?'<label class="f">'+l+'<select name="'+k+'">'+o.opts.map(x=>'<option'+(x===o.v?" selected":"")+'>'+esc(x)+'</option>').join("")+'</select></label>'
 :'<label class="f">'+l+'<input name="'+k+'" type="'+(o.type||"text")+'" value="'+esc(o.v||"")+'"'+(o.list?' list="'+o.list+'"':"")+(o.ph?' placeholder="'+esc(o.ph)+'"':"")+'></label>';
const ckl=(k,items,val={})=>'<div class="cks" style="flex-direction:column;gap:8px">'+items.map(([n,l])=>'<label><input type="checkbox" name="'+k+"."+n+'"'+(val[n]===true||val[n]==="true"?" checked":"")+'>'+esc(l)+'</label>').join("")+'</div>';
function readForm(root){const o={};$$("input,select,textarea",root).forEach(x=>{if(!x.name)return;if(x.type==="checkbox"){const [g,n]=x.name.split(".");if(n){(o[g]=o[g]||{})[n]=x.checked}else o[x.name]=x.checked}else o[x.name]=x.value.trim()});return o}
const isDoc=()=>ME.role==="doctor"||ME.role==="admin";
const isBill=()=>ME.role==="billing"||ME.role==="admin";
const inr=(x)=>"₹"+Math.round(x||0).toLocaleString("en-IN");
// Patient-data guard: OpenMed runs on this device and swaps names, numbers and places for [NAME_1]-style
// placeholders before the prompt leaves; the answer comes back with the real values put in again.
async function guardIn(text){const G=window.RxGuard;if(!G)return{text,map:{}};try{const known=[C?.visit?.patient?.name,IPD?.patient?.name].filter(Boolean);return await G.protect(text,{known})}catch{return{text,map:{}}}}
const guardOut=(v,g)=>window.RxGuard&&g.map?RxGuard.restore(v,g.map):v;
async function aiJson(prompt){const g=await guardIn(prompt);const r=await api("/api/ai",{prompt:g.text,json:true});if(!r.json)throw new Error("The AI gave no answer. Try again.");return guardOut(r.json,g)}
function guardUi(){const b=$("#guard");if(!b||!window.RxGuard)return;
 RxGuard.onChange((st)=>{b.textContent=!st.enabled?"🛡️ Off":st.state==="ready"?"🛡️ On":st.state==="downloading"?"🛡️ "+st.progress+"%":st.state==="error"?"🛡️ !":"🛡️";});
 b.onclick=()=>{const st=RxGuard.state();modal('<div class="rep"><h2>Patient-data guard</h2><p>Before anything is sent to the AI, <b>OpenMed</b> runs on this device and replaces names, places, phone, Aadhaar, Patient ID and hospital numbers with placeholders such as [NAME_1]. The AI answer comes back with the real details put in again. The note is never sent anywhere to be checked.</p>'+
  '<p>Status: <b>'+esc(!st.enabled?"switched off (number check only)":st.state==="ready"?"ready on this device":st.state==="downloading"?"downloading the model ("+st.progress+"%) — one time, about 70 MB":st.state==="error"?"could not load the model — number check only ("+st.error+")":"loading")+'</b></p>'+
  '<p><small>The server also removes phone, Aadhaar, Patient ID, e-mail and "Mr./Mrs. Name" from every AI call. Report photos and PDFs are read by the AI as images, so names printed on them are not hidden.</small></p>'+
  '<p><button class="btn" id="gtog">'+(st.enabled?"Switch the on-device guard off":"Switch the on-device guard on")+'</button></p></div>');
  $("#gtog").onclick=()=>{RxGuard.setEnabled(!RxGuard.enabled());$(".modal")?.remove()}}}
function guardStart(){guardUi();const go=()=>{if((ME.role||sessionStorage.getItem("rx_role"))==="doctor")RxGuard.warm()};go();setTimeout(go,4000)}
if(window.RxGuard)guardStart();else window.addEventListener("rxguard-ready",guardStart,{once:true});

// ---------- inpatient chart ----------
let IPD=null,ITAB="over";
async function ipChart(id,keep){
 try{IPD=await api("/api/hmis/ip/chart",{admissionId:id})}catch(e){$("#app").innerHTML='<div class="empty">'+esc(e.message)+'</div>';return}
 ME=IPD.me;$("#me").textContent=ME.name||"";$("#role").textContent=ROLE[ME.role]||ME.role;
 if(!keep)ITAB="over";drawIp();
}
function ipVitals(){const l=IPD.admission.vitalsLog||[];return l.length?l[l.length-1].vitals:{}}
function drawIp(){
 const a=IPD.admission,p=IPD.patient||a.patient||{},vit=ipVitals(),day=Math.max(1,Math.ceil(((a.dischargedAt||Date.now())-a.admittedAt)/864e5));
 const side='<aside class="side"><div class="ban" style="background:#9fd8cf">'+esc(p.name)+'</div><div class="id"><div class="av">'+esc((p.name||"?").trim()[0])+'</div><div><b>'+esc(p.id||"")+'</b><br><small>'+esc([p.age?p.age+"Y":"",p.sex].filter(Boolean).join(" / "))+'</small><br><span class="pill '+(a.status==="admitted"?"":"grn")+'">'+(a.status==="admitted"?"IP · day "+day:"Discharged")+'</span></div></div>'+
 '<dl><dt>IP number</dt><dd>'+esc(a.no)+'</dd><dt>Ward / bed</dt><dd>'+esc(a.ward)+' · '+esc(a.bed||"–")+'</dd><dt>Admitted</dt><dd>'+tm(a.admittedAt)+'</dd>'+(a.dischargedAt?'<dt>Discharged</dt><dd>'+tm(a.dischargedAt)+'</dd>':"")+'<dt>Consultant</dt><dd>'+esc(a.doctor||"")+'</dd><dt>Reason</dt><dd>'+esc(a.reason||"")+'</dd></dl>'+
 '<h4>Latest vitals <button data-it="nurse" title="Add vitals">+</button></h4><div class="vit">'+[["temp","Temp","°F"],["pulse","Pulse",""],["bp","BP",""],["rr","RR",""],["spo2","SpO₂","%"],["rbs","RBS",""],["pain","Pain",""]].map(([k,l,u])=>'<span>'+l+'</span><b class="'+(hi(k,vit[k])?"hi":"")+'">'+(vit[k]?esc(vit[k])+(u?" "+u:""):"–")+'</b>').join("")+'</div>'+
 '<h4>Allergy</h4><p style="color:'+(IPD.allergyAll||IPD.flags.allergy?"var(--red)":"inherit")+'">'+esc(IPD.allergyAll||IPD.flags.allergy||"–")+'</p><div style="padding:8px 10px"><button class="btn" onclick="location.hash=\\'\\'">‹ All patients</button></div></aside>';
 const tabs=[["over","Overview","home"],["round","Ward rounds","asmt"],["nurse","Nursing","mon"],["meds","Medicines","med"],["ord","Orders & results","res"],["sx","Surgery","req"],["bill","Billing","ord"],["dis","Discharge","hist"],["refer","Referral","req"]];
 $("#app").innerHTML='<div class="chart">'+side+'<section><div class="tabs">'+tabs.map(([k,l,i])=>'<button data-t="'+k+'" class="'+(ITAB===k?"on":"")+'">'+ic(i)+l+'</button>').join("")+'</div><div id="pane"></div></section></div>';
 $$(".tabs button").forEach(b=>b.onclick=()=>{ITAB=b.dataset.t;drawIp()});$$("[data-it]").forEach(b=>b.onclick=()=>{ITAB=b.dataset.it;drawIp()});
 ({over:ipOver,round:ipRounds,nurse:ipNursing,meds:ipMeds,ord:ipOrders,sx:ipSurgery,bill:ipBill,dis:ipDischarge,refer:ipReferral}[ITAB])();
}
async function ipRec(kind,b){const a=IPD.admission;try{await api("/api/hmis/ip/record",Object.assign({admissionId:a.id,kind},b));toast("Saved");ipChart(a.id,true)}catch(e){toast(e.message)}}
const noteHtml=(n)=>'<div class="note"><h5>'+esc({round:"Ward round",progress:"Progress note",nursing:"Nursing note",procedure:"Procedure note"}[n.type]||n.type)+'</h5><div class="m">'+tm(n.at)+' · '+esc(n.by)+'</div><dl>'+Object.entries(n.fields).filter(([,x])=>x).map(([k,x])=>'<dt>'+esc(k)+'</dt><dd>'+esc(x)+'</dd>').join("")+'</dl></div>';
function ipOver(){
 const a=IPD.admission,acc=IPD.account,act=(a.drugs||[]).filter(d=>d.active);
 const notes=(a.notes||[]).filter(n=>n.type!=="nursing").slice(-3).reverse();
 $("#pane").innerHTML='<div class="grid2">'+
 '<div class="panel"><h3>Latest rounds</h3><div class="pb">'+(notes.map(noteHtml).join("")||'<div class="empty">No ward round notes yet.</div>')+'</div></div>'+
 panel("Active medicines",["Medicine","Route","Frequency","Since"],act.map(d=>'<tr><td><b>'+esc(d.name)+'</b> '+esc(d.dose)+'</td><td>'+esc(d.route)+'</td><td>'+esc(d.freq)+'</td><td>'+tm(d.start).slice(0,10)+'</td></tr>'),"No medicines ordered")+
 panel("Investigations",["Test","Status","Ordered"],IPD.orders.map(o=>'<tr><td>'+esc(o.test)+'</td><td>'+(o.status==="reported"?'<span class="pill grn">Reported</span>':'<span class="pill amb">'+esc(o.status)+'</span>')+'</td><td>'+tm(o.orderedAt)+'</td></tr>'),"No investigations")+
 panel("Surgery",["Date","Procedure","Status"],IPD.surgeries.map(r=>'<tr class="r" onclick="location.hash=\\'ot-'+r.id+'\\'"><td>'+dt(r.date)+'</td><td>'+esc(r.fields.procedure)+'</td><td><span class="pill">'+esc(r.ot?.status||"scheduled")+'</span></td></tr>'),"No surgery booked")+
 '<div class="panel"><h3>Bill so far</h3><div class="pb"><div style="display:flex;justify-content:space-between"><span>Total</span><b>'+inr(acc.total)+'</b></div><div style="display:flex;justify-content:space-between"><span>Advance</span><b style="color:var(--green)">'+inr(acc.advance)+'</b></div><div style="display:flex;justify-content:space-between"><span>'+(acc.due>=0?"Balance":"Refund")+'</span><b style="color:var(--red)">'+inr(Math.abs(acc.due))+'</b></div></div></div></div>';
}
function ipCase(){const a=IPD.admission,p=IPD.patient||{};
 return "Patient: "+p.name+", "+(p.age||"?")+" y "+(p.sex||"")+". Admitted "+tm(a.admittedAt)+" (day "+Math.max(1,Math.ceil((Date.now()-a.admittedAt)/864e5))+") to "+a.ward+" for: "+(a.reason||"not stated")+". Allergy: "+(IPD.flags.allergy||"none recorded")+".\\n"+
 "Vitals (latest first): "+(a.vitalsLog||[]).slice(-6).reverse().map(e=>tm(e.at)+" "+Object.entries(e.vitals).filter(([,x])=>x).map(([k,x])=>k+" "+x).join(", ")).join(" | ")+"\\n"+
 "Medicines: "+(a.drugs||[]).map(d=>d.name+" "+d.dose+" "+d.route+" "+d.freq+(d.active?"":" (stopped)")).join("; ")+"\\n"+
 "Investigations: "+IPD.orders.map(o=>o.test+": "+(o.status==="reported"?(o.impression||o.result||"").slice(0,300):o.status)).join("; ")+"\\n"+
 "Surgery: "+IPD.surgeries.map(r=>r.fields.procedure+" on "+r.date+" ("+(r.ot?.status||"scheduled")+")"+(r.ot?.opnote?". Findings: "+(r.ot.opnote.findings||""):"")).join("; ")+"\\n"+
 "Notes (latest last): "+(a.notes||[]).slice(-8).map(n=>n.type+" "+tm(n.at)+": "+Object.entries(n.fields).map(([k,x])=>k+": "+x).join("; ")).join("\\n")}
function ipRounds(){
 const a=IPD.admission,list=(a.notes||[]).filter(n=>n.type!=="nursing").slice().reverse();
 $("#pane").innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,1.1fr) minmax(0,1fr)"><div class="panel"><h3>Ward round <small>'+tm(Date.now())+'</small></h3><div class="pb" id="rf">'+
 (isDoc()?fld("Subjective","Subjective (patient\\'s complaints today)",{rows:2})+fld("Objective","Objective (examination, drains, wound)",{rows:3})+fld("Assessment","Assessment",{rows:2})+fld("Plan","Plan",{rows:3})+
 '<div class="acts"><button class="btn" id="ai">AI suggestions</button><button class="btn p" id="sr">Save round</button></div><div id="aib"></div>':'<div class="empty">Doctors write ward rounds. Add nursing notes in the Nursing tab.</div>')+
 '</div></div><div class="panel"><h3>Round notes</h3><div class="pb">'+(list.map(noteHtml).join("")||'<div class="empty">No notes yet.</div>')+'</div></div></div>';
 if(!isDoc())return;
 $("#sr").onclick=()=>{const f=readForm($("#rf"));if(!Object.values(f).some(Boolean))return toast("Write the round note");ipRec("note",{type:"round",fields:f})};
 $("#ai").onclick=async()=>{const b=$("#aib");b.innerHTML='<div class="empty">Asking the AI…</div>';const f=readForm($("#rf"));
  try{const j=await aiJson("You assist a qualified doctor on a ward round in an Indian hospital. Suggest, do not decide. Be brief and specific.\\n"+ipCase()+"\\nToday's round so far: "+JSON.stringify(f)+
   '\\nReply with ONLY JSON: {"summary":"one line","concerns":["red flags or worsening trends"],"investigations":["tests to consider, with reason"],"medication":["changes to consider: add/stop/adjust, with reason"],"nursing":["instructions"],"discharge":{"ready":false,"why":""}}');
   const L=(t,a)=>a&&a.length?'<b>'+t+'</b><ul style="margin:4px 0 8px;padding-left:18px">'+a.map(x=>'<li>'+esc(typeof x==="string"?x:JSON.stringify(x))+'</li>').join("")+'</ul>':"";
   b.innerHTML='<div class="note" style="background:#eef0fb;border-color:#c9cbf0"><h5 style="color:#4447a3">AI suggestion box</h5><p style="margin:4px 0 8px">'+esc(j.summary||"")+'</p>'+L("Concerns",j.concerns)+L("Investigations to consider",j.investigations)+L("Medication to consider",j.medication)+L("Nursing",j.nursing)+
   (j.discharge?'<b>Discharge:</b> '+(j.discharge.ready?"May be ready":"Not yet")+' · '+esc(j.discharge.why||""):"")+'<div class="acts"><button class="btn" id="cp">Copy into plan</button></div><div class="m">For the doctor to check. Nothing is applied automatically.</div></div>';
   $("#cp").onclick=()=>{const t=$('#rf textarea[name="Plan"]');t.value=(t.value?t.value+"\\n":"")+[...(j.investigations||[]),...(j.medication||[]),...(j.nursing||[])].map(x=>"- "+(typeof x==="string"?x:JSON.stringify(x))).join("\\n")}}
  catch(e){b.innerHTML='<div class="empty">'+esc(e.message)+'</div>'}};
}
function ipNursing(){
 const a=IPD.admission,log=(a.vitalsLog||[]).slice().reverse(),nn=(a.notes||[]).filter(n=>n.type==="nursing").slice().reverse();
 const F=[["temp","Temp °F"],["pulse","Pulse"],["bp","BP"],["rr","Resp. rate"],["spo2","SpO₂ %"],["o2","O₂ L/min"],["rbs","RBS"],["pain","Pain 0–10"],["intake","Intake ml"],["output","Output ml"],["gcs","GCS"]];
 $("#pane").innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,.9fr) minmax(0,1.4fr)"><div style="display:grid;gap:12px"><div class="panel"><h3>Record vitals</h3><div class="pb" id="vf"><div class="fr">'+F.map(([k,l])=>fld(k,l)).join("")+'</div><div class="acts"><button class="btn p" id="vs">Save vitals</button></div></div></div>'+
 '<div class="panel"><h3>Nursing note</h3><div class="pb" id="nf">'+fld("Note","Note (care given, wound, drain, position change, patient complaints)",{rows:3})+'<div class="acts"><button class="btn p" id="ns">Save note</button></div></div></div></div>'+
 '<div style="display:grid;gap:12px;min-width:0">'+panel("Vitals chart",["Time","Temp","Pulse","BP","RR","SpO₂","RBS","Pain","I/O","By"],log.map(e=>{const v=e.vitals;return '<tr><td>'+tm(e.at)+'</td>'+["temp","pulse","bp","rr","spo2","rbs","pain"].map(k=>'<td style="'+(hi(k,v[k])?"color:var(--red);font-weight:700":"")+'">'+esc(v[k]||"")+'</td>').join("")+'<td>'+esc((v.intake||"")+(v.output?"/"+v.output:""))+'</td><td>'+esc(e.by)+'</td></tr>'}),"No vitals yet")+
 '<div class="panel"><h3>Nursing notes</h3><div class="pb">'+(nn.map(noteHtml).join("")||'<div class="empty">No nursing notes yet.</div>')+'</div></div></div></div>';
 $("#vs").onclick=()=>{const v=readForm($("#vf"));if(!Object.values(v).some(Boolean))return toast("Enter at least one value");ipRec("vitals",{vitals:v})};
 $("#ns").onclick=()=>{const f=readForm($("#nf"));if(!f.Note)return toast("Write the note");ipRec("note",{type:"nursing",fields:f})};
}
let IPSTOCK=null;
/** Patient details for the inpatient drug check. */
function ipCtx(){const p=IPD.patient||{},a=IPD.admission,txt=JSON.stringify([a.reason,a.dischargeSummary?.fields?.["Final diagnosis"],p.notes]).toLowerCase();let cr=null,k=null,egfr=null;
 const num=re=>{for(const o of (IPD.orders||[]).slice().reverse())if(o.status==="reported"){const m=String(o.result||"").match(re);if(m)return parseFloat(m[1])}return null};
 cr=num(/creatinine[^\\d\\n]{0,25}([\\d.]+)/i);k=num(/potassium[^\\d\\n]{0,25}([\\d.]+)/i);if(cr&&cr>25)cr=cr/88.4;egfr=cr?egfrCalc(cr,p.age,p.sex):null;
 return {age:p.age,sex:p.sex,allergy:IPD.allergyAll??IPD.flags.allergy??"",weight:"",cr,k,egfr,liver:/cirrho|hepatic failure|liver failure|chronic liver|hepatitis/.test(txt),pregnant:/^f/i.test(p.sex||"")&&/pregnan|antenatal|gravida|lscs|labour/.test(txt)}}
const ipItems=()=>(IPD.admission.drugs||[]).filter(d=>d.active).map(d=>({generic:d.name,dose:d.dose,frequency:d.freq}));
async function ipOrder(d){const ctx=ipCtx(),cur=ipItems(),old=new Set(drugCheck(cur,ctx).map(x=>x.msg)),m=drugCheck(cur.concat([{generic:d.name,dose:d.dose,frequency:d.freq}]),ctx).filter(x=>x.sev==="Major"&&!old.has(x.msg));
 if(m.length){const why=await askReason(m.map(x=>x.msg));if(!why)return;PASS={override:why,warnings:m.map(x=>x.msg)}}
 try{await withReason(o=>api("/api/hmis/ip/record",Object.assign({admissionId:IPD.admission.id,kind:"drug",drug:d},o)));toast("Saved");ipChart(IPD.admission.id,true)}catch(e){toast(e.message)}}
function ipSafety(){const ctx=ipCtx(),L=drugCheck(ipItems(),ctx).filter(x=>x.sev!=="Info");return '<div style="border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:12px;background:var(--card)"><b>Drug safety</b> <span style="font-size:12px;color:var(--muted)">'+esc(["Medicines now on the chart",ctx.allergy?"Allergy: "+ctx.allergy:"No allergy recorded: ask the patient",ctx.egfr!=null?"eGFR "+ctx.egfr:""].filter(Boolean).join(" · "))+'</span>'+(L.length?'<ul style="margin:6px 0 0;padding-left:18px">'+L.map(x=>'<li><b style="color:'+(x.sev==="Major"?"var(--red)":"inherit")+'">'+esc(x.sev+" · "+x.kind)+'</b> '+esc(x.msg)+'</li>').join("")+'</ul>':'<p style="margin:6px 0 0">No problems found by the built-in checks.</p>')+'</div>'}
async function ipMeds(){
 const a=IPD.admission,drugs=a.drugs||[],mar=a.mar||[],td=today();
 if(isDoc()&&!IPSTOCK){try{IPSTOCK=(await api("/api/pharmacy/stock")).stock}catch{IPSTOCK=[]}}
 const given=(d)=>mar.filter(m=>m.drugId===d.id&&new Date(m.at-new Date().getTimezoneOffset()*6e4).toISOString().slice(0,10)===td);
 $("#pane").innerHTML=(isDoc()&&a.status==="admitted"?'<div class="panel" style="margin-bottom:12px"><h3>Order a medicine</h3><div class="pb" id="df"><div class="fr">'+fld("name","Medicine",{list:"ipstk",ph:"e.g. Inj Ceftriaxone"})+fld("dose","Dose",{ph:"1 g"})+fld("route","Route",{opts:["IV","IM","Oral","SC","Nebulisation","Topical","PR","SL","Infusion"]})+fld("freq","Frequency",{opts:["OD","BD","TDS","QID","Q6H","Q8H","HS","SOS","STAT","Continuous"]})+fld("times","Times",{ph:"8 am, 8 pm"})+fld("notes","Notes",{ph:"Infuse over 30 min"})+
 '</div><datalist id="ipstk">'+(IPSTOCK||[]).map(s=>'<option value="'+esc((s.form?s.form+" ":"")+s.generic+(s.strength?" "+s.strength:""))+'">').join("")+'</datalist><div class="acts"><button class="btn p" id="da">Add to chart</button></div></div></div>':"")+
 ''+ipSafety()+'<div class="panel"><h3>Medication chart <small>Today\\'s doses · tap Given or Held after each dose</small></h3><table><thead><tr><th>Medicine</th><th>Route</th><th>Frequency</th><th>Times</th><th>Given today</th><th></th></tr></thead><tbody>'+
 (drugs.length?drugs.slice().reverse().map(d=>{const g=given(d);return '<tr style="'+(d.active?"":"opacity:.55")+'"><td><b>'+esc(d.name)+'</b> '+esc(d.dose)+(d.notes?'<br><small>'+esc(d.notes)+'</small>':"")+(d.override?'<br><small style="color:var(--red)">Warning passed: '+esc(d.override.reason)+'</small>':"")+(d.active?"":'<br><small>Stopped '+tm(d.stoppedAt)+'</small>')+'</td><td>'+esc(d.route)+'</td><td>'+esc(d.freq)+'</td><td>'+esc(d.times||"")+'</td><td>'+(g.map(m=>'<span class="pill '+(m.status==="given"?"grn":"red")+'" title="'+esc(m.by)+'">'+new Date(m.at).toLocaleTimeString("en-IN",{hour:"2-digit",minute:"2-digit"})+(m.status==="given"?"":" "+m.status)+'</span>').join(" ")||"–")+'</td><td style="white-space:nowrap">'+
  (d.active&&a.status==="admitted"?'<button class="btn p" data-g="'+d.id+'">Given</button> <button class="btn" data-h="'+d.id+'">Held</button>'+(isDoc()?' <button class="btn d" data-s="'+d.id+'">Stop</button>':""):"")+'</td></tr>'}).join(""):'<tr><td colspan="6" class="empty">No medicines on the chart.</td></tr>')+'</tbody></table></div>';
 $("#da")&&($("#da").onclick=()=>{const d=readForm($("#df"));if(!d.name)return toast("Enter the medicine");ipOrder(d)});
 $$("[data-g]").forEach(b=>b.onclick=()=>ipRec("dose",{drugId:b.dataset.g,status:"given"}));
 $$("[data-h]").forEach(b=>b.onclick=()=>prompt2("Why was the dose held?","",(n)=>ipRec("dose",{drugId:b.dataset.h,status:"held",note:n})));
 $$("[data-s]").forEach(b=>b.onclick=()=>prompt2("Stop this medicine? Add a reason (optional)","",()=>ipRec("drugStop",{drugId:b.dataset.s})));
}
async function ipOrders(){
 const a=IPD.admission;if(!CAT){try{const [l,d]=await Promise.all([api("/api/tariff/list",{dept:"lab"}),api("/api/tariff/list",{dept:"diagnostics"})]);CAT=[...l.tariff.map(t=>({...t,k:"Lab"})),...d.tariff.map(t=>({...t,k:"Imaging"}))]}catch{CAT=[]}}
 const pick=new Set();
 $("#pane").innerHTML='<div class="grid2">'+(isDoc()&&a.status==="admitted"?'<div class="panel"><h3>New orders</h3><div class="pb"><input id="os" placeholder="Search tests and scans" style="border:1px solid var(--line);border-radius:5px;padding:7px 9px"><div class="cat" id="oc"></div><div id="sel" class="cks"></div><div class="acts"><button class="btn p" id="op">Place orders</button></div></div></div>':"")+
 '<div class="panel"><h3>Orders and results</h3><table><thead><tr><th>Test</th><th>Status</th><th>Result</th></tr></thead><tbody>'+(IPD.orders.length?IPD.orders.slice().reverse().map(o=>'<tr><td><b>'+esc(o.test)+'</b><br><small>'+tm(o.orderedAt)+'</small></td><td>'+(o.status==="reported"?'<span class="pill grn">Reported</span>':'<span class="pill amb">'+esc(o.status)+'</span>')+'</td><td style="white-space:pre-wrap;font-size:12.5px">'+esc(o.status==="reported"?(o.result||"")+(o.impression?"\\nImpression: "+o.impression:""):"")+'</td></tr>').join(""):'<tr><td colspan="3" class="empty">No orders yet</td></tr>')+'</tbody></table></div></div>';
 if(!$("#oc"))return;
 const drawCat=()=>{const q=$("#os").value.toLowerCase();$("#oc").innerHTML=CAT.filter(t=>!q||t.name.toLowerCase().includes(q)).map(t=>'<label><input type="checkbox" value="'+esc(t.name)+'"'+(pick.has(t.name)?" checked":"")+'>'+esc(t.name)+'<span>'+t.k+' · '+inr(t.price)+'</span></label>').join("");
  $$("#oc input").forEach(c=>c.onchange=()=>{c.checked?pick.add(c.value):pick.delete(c.value);$("#sel").innerHTML=[...pick].map(x=>'<span class="pill">'+esc(x)+'</span>').join(" ")})};
 $("#os").oninput=drawCat;drawCat();
 $("#op").onclick=async()=>{if(!pick.size)return toast("Choose at least one test");try{const r=await api("/api/orders/create",{admissionId:a.id,tests:[...pick]});toast(r.created+" order(s) sent");ipChart(a.id,true)}catch(e){toast(e.message)}};
}
function ipSurgery(){
 const a=IPD.admission;
 $("#pane").innerHTML='<div class="grid2">'+(isDoc()&&a.status==="admitted"?'<div class="panel"><h3>Book surgery</h3><div class="pb" id="sf"><div class="fr">'+fld("date","Date",{type:"date",v:today()})+fld("time","Time",{type:"time"})+'</div>'+fld("procedure","Procedure",{ph:"e.g. Laparoscopic cholecystectomy"})+'<div class="fr">'+fld("surgeon","Surgeon",{v:ME.name})+fld("anaesthetist","Anaesthetist")+fld("anaesthesia","Anaesthesia",{opts:["General","Spinal","Regional block","Local","Sedation"]})+fld("urgency","Urgency",{opts:["Elective","Urgent","Emergency"]})+'</div>'+fld("remarks","Remarks, implants, special equipment",{rows:2})+'<div class="acts"><button class="btn p" id="sb">Book</button></div></div></div>':"")+
 panel("Surgeries",["Date","Procedure","Surgeon","Status",""],IPD.surgeries.map(r=>'<tr><td>'+dt(r.date)+' '+esc(r.ot?.time||r.fields.time||"")+'</td><td>'+esc(r.fields.procedure)+'</td><td>'+esc(r.ot?.team?.surgeon||r.fields.surgeon||"")+'</td><td><span class="pill">'+esc(r.ot?.status||"scheduled")+'</span></td><td><button class="btn" onclick="location.hash=\\'ot-'+r.id+'\\'">Open OT record</button></td></tr>'),"No surgery booked")+'</div>';
 $("#sb")&&($("#sb").onclick=async()=>{const f=readForm($("#sf"));if(!f.procedure)return toast("Enter the procedure");try{await api("/api/hmis/request",{admissionId:a.id,type:"surgery",fields:f});toast("Surgery booked on the theatre list");ipChart(a.id,true)}catch(e){toast(e.message)}});
}
let IPT=null;
async function ipBill(){
 const a=IPD.admission,acc=IPD.account,open=a.status==="admitted",canEdit=open&&(isBill()||ME.role==="staff");
 if(canEdit&&!IPT){try{IPT=(await api("/api/tariff/list",{dept:"ip"})).tariff}catch{IPT=[]}}
 $("#pane").innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,1.3fr) minmax(0,1fr)">'+
 '<div class="panel"><h3>Inpatient bill '+(open?"(running)":"(final)")+'</h3><table><thead><tr><th>Item</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead><tbody>'+acc.lines.map(l=>'<tr><td>'+esc(l.desc)+'</td><td>'+esc(l.qty)+'</td><td>'+inr(l.rate)+'</td><td>'+inr(l.amount)+'</td></tr>').join("")+
 '<tr><td colspan="3"><b>Total</b></td><td><b>'+inr(acc.total)+'</b></td></tr><tr><td colspan="3">Advance received</td><td style="color:var(--green)">'+inr(acc.advance)+'</td></tr><tr><td colspan="3"><b>'+(acc.due>=0?"Balance":"Refund")+'</b></td><td style="color:var(--red)"><b>'+inr(Math.abs(acc.due))+'</b></td></tr></tbody></table>'+
 (IPD.finalBill?'<div class="pb"><button class="btn p" id="fb">View final bill '+esc(IPD.finalBill.no)+'</button></div>':"")+'</div><div style="display:grid;gap:12px;align-content:start">'+
 (canEdit?'<div class="panel"><h3>Add charge</h3><div class="pb" id="cf"><div class="cks">'+(IPT||[]).filter(t=>t.unit!=="per day"||/nursing|oxygen/i.test(t.name)).map(t=>'<button class="chip" data-c="'+esc(t.name)+'" data-r="'+t.price+'">'+esc(t.name)+'</button>').join("")+'</div><div class="fr">'+fld("desc","Charge for")+fld("qty","Qty / days",{v:"1"})+fld("rate","Rate ₹")+'</div><div class="acts"><button class="btn p" id="ca">Add</button></div></div></div>':"")+
 (open&&isBill()?'<div class="panel"><h3>Advance</h3><div class="pb" id="af"><div class="fr">'+fld("amount","Amount ₹")+fld("mode","Mode",{opts:["Cash","UPI","Card","Insurance"]})+'</div><div class="acts"><button class="btn p" id="aa">Save advance</button></div></div></div>'+
 '<div class="panel"><h3>Discharge and final bill</h3><div class="pb" id="xf"><div class="fr">'+fld("discount","Discount ₹",{v:"0"})+fld("amount","Received now ₹",{v:String(Math.max(0,Math.round(acc.due)))})+fld("mode","Mode",{opts:["Cash","UPI","Card","Insurance"]})+'</div><div class="acts"><button class="btn p" id="xd">Discharge & make final bill</button></div></div></div>':"")+
 panel("Department bills on this account",["Bill","Department","Amount"],IPD.deptBills.map(b=>'<tr><td>'+esc(b.no)+'</td><td>'+esc(b.deptName)+'</td><td>'+inr(b.total)+'</td></tr>'),"None")+'</div></div>';
 $$("[data-c]").forEach(b=>b.onclick=()=>{$('#cf input[name=desc]').value=b.dataset.c;$('#cf input[name=rate]').value=b.dataset.r});
 const up=async(body,msg)=>{try{await api("/api/ip/update",Object.assign({id:a.id},body));toast(msg);ipChart(a.id,true)}catch(e){toast(e.message)}};
 $("#ca")&&($("#ca").onclick=()=>{const f=readForm($("#cf"));if(!f.desc)return toast("Enter the charge");up({charge:{desc:f.desc,qty:+f.qty||1,rate:+f.rate||0}},"Charge added")});
 $("#aa")&&($("#aa").onclick=()=>{const f=readForm($("#af"));if(!(+f.amount>0))return toast("Enter the amount");up({deposit:{amount:+f.amount,mode:f.mode}},"Advance saved")});
 $("#xd")&&($("#xd").onclick=async()=>{const f=readForm($("#xf"));try{const r=await api("/api/ip/discharge",{id:a.id,discount:+f.discount||0,pay:+f.amount>0?{amount:+f.amount,mode:f.mode}:undefined});toast("Discharged · final bill "+r.bill.no);ipChart(a.id,true)}catch(e){toast(e.message)}});
 $("#fb")&&($("#fb").onclick=()=>{const b=IPD.finalBill;modal('<div class="rep"><h2>Inpatient final bill '+esc(b.no)+'</h2><p>'+esc(b.patient.name)+' · '+esc(b.patient.id)+' · '+esc(a.no)+' · '+tm(b.admittedAt)+' to '+tm(b.dischargedAt)+'</p><table><thead><tr><th>Item</th><th>Qty</th><th>Rate</th><th>Amount</th></tr></thead><tbody>'+b.items.map(i=>'<tr><td>'+esc(i.desc)+'</td><td>'+i.qty+'</td><td>'+inr(i.rate)+'</td><td>'+inr(i.amount)+'</td></tr>').join("")+'<tr><td colspan="3">Discount</td><td>'+inr(b.discount)+'</td></tr><tr><td colspan="3"><b>Total</b></td><td><b>'+inr(b.total)+'</b></td></tr>'+b.payments.map(p=>'<tr><td colspan="3">Paid · '+esc(p.mode)+'</td><td>'+inr(p.amount)+'</td></tr>').join("")+'<tr><td colspan="3"><b>'+(b.balance>=0?"Balance":"Refund")+'</b></td><td><b>'+inr(Math.abs(b.balance))+'</b></td></tr></tbody></table></div>')});
}
const DIS=[["Final diagnosis",2],["Presenting complaints",2],["Course in hospital",5],["Procedures done",2],["Key investigations",3],["Condition at discharge",1],["Medicines on discharge",4],["Advice",3],["Review",1]];
function ipDischarge(){
 const a=IPD.admission,ds=a.dischargeSummary?.fields||{};
 $("#pane").innerHTML='<div class="panel"><h3>Discharge summary '+(a.dischargeSummary?'<small>Saved '+tm(a.dischargeSummary.at)+' by '+esc(a.dischargeSummary.by)+(a.dischargeSummary.final?" · final":" · draft")+'</small>':"")+'</h3><div class="pb" id="ds">'+
 DIS.map(([k,r])=>fld(k,k,{rows:r,v:ds[k]||(k==="Final diagnosis"?a.reason:"")})).join("")+
 '<div class="acts">'+(isDoc()?verBtn("discharge",a.id,a.dischargeSummary?.versions)+'<button class="btn" id="ad">Draft with AI</button><button class="btn" id="ad2" title="Replace every section with a fresh AI draft">Redraft all</button><button class="btn" id="sd">Save draft</button><button class="btn p" id="sf">Save final</button>':"")+'<button class="btn" id="pd">Print</button></div></div></div>';
 if(isDoc()){
  $("#sd").onclick=()=>ipRec("discharge",{fields:readForm($("#ds")),final:false});$("#sf").onclick=()=>ipRec("discharge",{fields:readForm($("#ds")),final:true});
  $("#ad").onclick=async()=>{$("#ad").disabled=true;$("#ad").textContent="Writing…";
   try{const j=await aiJson("Write a discharge summary for an Indian hospital from this record. Use only facts given; write 'not recorded' where missing. Plain clinical English, no markdown.\\n"+ipCase()+'\\nReply with ONLY JSON whose keys are exactly: '+JSON.stringify(DIS.map(d=>d[0]))+' and values are strings.');
    DIS.forEach(([k])=>{const t=$('#ds textarea[name="'+k+'"]');if(j[k]&&(!t.value.trim()||window.__redraft))t.value=j[k]});toast("Draft filled in. Please check every section.")}catch(e){toast(e.message)}
   window.__redraft=false;$("#ad").disabled=false;$("#ad").textContent="Draft with AI"};
  $("#ad2").onclick=()=>{if(!confirm("Replace every section with a fresh AI draft?"))return;window.__redraft=true;$("#ad").click()}}
 $("#pd").onclick=()=>{const f=readForm($("#ds")),p=IPD.patient||{};modal('<div class="rep"><h2>Discharge summary</h2><p><b>'+esc(p.name)+'</b> · '+esc(p.id||"")+' · '+esc([p.age?p.age+"Y":"",p.sex].filter(Boolean).join(" / "))+'<br>'+esc(a.no)+' · '+esc(a.ward)+' · admitted '+tm(a.admittedAt)+(a.dischargedAt?' · discharged '+tm(a.dischargedAt):"")+' · '+esc(a.doctor||"")+'</p>'+DIS.filter(([k])=>f[k]).map(([k])=>'<h4 style="margin:10px 0 2px">'+esc(k)+'</h4><div style="white-space:pre-wrap">'+esc(f[k])+'</div>').join("")+'<p style="text-align:right;margin-top:30px">'+esc(a.doctor||ME.name||"")+'</p></div>')};
}

// ---------- operation theatre ----------
let OTF=today();
async function otList(){
 let d;try{d=await api("/api/ot/list",{from:OTF,to:new Date(new Date(OTF+"T00:00:00Z").getTime()+6*864e5).toISOString().slice(0,10)})}catch(e){$("#app").innerHTML='<div class="empty">'+esc(e.message)+'</div>';return}
 if(!ME.name){try{const m=await api("/api/me");ME={name:m.user?.name,role:m.role};$("#me").textContent=ME.name||"";$("#role").textContent=ROLE[ME.role]||ME.role}catch{}}
 const S=d.surgeries,st=(r)=>r.ot?.status||(r.status==="done"?"done":r.status==="cancelled"?"cancelled":"scheduled");
 const pill=(x)=>'<span class="pill '+({done:"grn","in-theatre":"red",cancelled:"gry",postponed:"amb"}[x]||"")+'">'+esc({"in-theatre":"In theatre"}[x]||x)+'</span>';
 const days={};S.forEach(r=>(days[r.date]=days[r.date]||[]).push(r));
 $("#app").innerHTML='<div class="bar2"><button class="btn" onclick="location.hash=\\'\\'">‹ Dashboard</button><h1>Operation theatre list</h1><div class="sp"></div>From <input type="date" id="of" class="chip" value="'+OTF+'"> · 7 days</div>'+
 '<div class="tiles" style="grid-template-columns:repeat(4,minmax(0,1fr))">'+[["Scheduled","scheduled","t1"],["In theatre","in-theatre","t5"],["Done","done","t3"],["Cancelled / postponed","x","t2"]].map(([l,k,c])=>'<div class="tile" style="background:var(--'+c+')">'+ic("sx","var(--"+c+"i)")+'<b>'+S.filter(r=>k==="x"?["cancelled","postponed"].includes(st(r)):st(r)===k).length+'</b><span class="n">'+l+'</span></div>').join("")+'</div>'+
 (Object.keys(days).length?Object.keys(days).sort().map(dd=>'<h3 style="margin:14px 0 6px;font-size:14px">'+dt(dd)+'</h3><div class="tbl-wrap"><table><thead><tr><th>Time</th><th>Theatre</th><th>Patient</th><th>Procedure</th><th>Surgeon</th><th>Anaesthesia</th><th>Urgency</th><th>Status</th></tr></thead><tbody>'+
  days[dd].map(r=>'<tr class="r" data-id="'+r.id+'"><td>'+esc(r.ot?.time||r.fields.time||"–")+'</td><td>'+esc(r.ot?.theatre||"–")+'</td><td class="pn"><b>'+esc(r.patient.name)+'</b><small>'+esc(r.patient.id)+(r.admissionNo?" · "+esc(r.admissionNo):"")+'</small></td><td>'+esc(r.fields.procedure)+'</td><td>'+esc(r.ot?.team?.surgeon||r.fields.surgeon||"")+'</td><td>'+esc(r.fields.anaesthesia||"")+'</td><td>'+(r.fields.urgency==="Emergency"?'<span class="pill red">Emergency</span>':esc(r.fields.urgency||""))+'</td><td>'+pill(st(r))+'</td></tr>').join("")+'</tbody></table></div>').join(""):'<div class="empty">No surgeries in these 7 days. Book one from a patient chart (Requests → Surgery, or Surgery in the inpatient chart).</div>');
 $("#of").onchange=(e)=>{OTF=e.target.value;otList()};$$("tr[data-id]").forEach(t=>t.onclick=()=>location.hash="ot-"+t.dataset.id);
}
let OT=null,OTAB="sched";
async function otRecord(id,keep){
 try{OT=await api("/api/ot/get",{id})}catch(e){$("#app").innerHTML='<div class="empty">'+esc(e.message)+'</div>';return}
 if(!ME.name){try{const m=await api("/api/me");ME={name:m.user?.name,role:m.role};$("#me").textContent=ME.name||"";$("#role").textContent=ROLE[ME.role]||ME.role}catch{}}
 if(!keep)OTAB="sched";drawOt();
}
async function otSave(b,msg){try{await api("/api/ot/update",Object.assign({id:OT.surgery.id},b));toast(msg||"Saved");otRecord(OT.surgery.id,true)}catch(e){toast(e.message)}}
const PREOP=[["consent","Consent signed"],["highrisk","High-risk consent (if needed)"],["nbm","Nil by mouth confirmed"],["site","Operation site marked"],["pac","Pre-anaesthetic check: fit"],["inv","Investigations reviewed"],["blood","Blood arranged / cross-matched"],["abx","Antibiotic prophylaxis given"],["jewel","Jewellery, dentures, nail polish removed"],["bladder","Bladder emptied / catheter"],["prep","Part prepared"],["iv","IV line secured"]];
const WHO={signin:["Sign in (before anaesthesia)",[["id","Patient identity, site, procedure and consent confirmed"],["mark","Site marked"],["machine","Anaesthesia machine and medicines checked"],["oxi","Pulse oximeter on and working"],["allergy","Known allergy checked"],["airway","Difficult airway / aspiration risk assessed"],["bloodloss","Risk of >500 ml blood loss assessed"]]],
 timeout:["Time out (before skin incision)",[["team","Team introduced by name and role"],["confirm","Patient, site and procedure confirmed"],["abx","Antibiotic given within the last 60 minutes"],["critical","Anticipated critical events reviewed"],["imaging","Essential imaging displayed"],["sterile","Sterility confirmed, equipment ready"]]],
 signout:["Sign out (before the patient leaves theatre)",[["recorded","Name of the procedure recorded"],["counts","Instrument, sponge and needle counts correct"],["specimen","Specimen labelled"],["equipment","Equipment problems addressed"],["recovery","Key concerns for recovery reviewed"]]]};
const OPN=[["procedure","Procedure performed",1],["indication","Indication",1],["incision","Position and incision",1],["findings","Operative findings",4],["steps","Procedure steps",6],["implants","Implants / mesh / prosthesis",1],["ebl","Estimated blood loss",1],["drains","Drains",1],["specimen","Specimens sent (HPE / culture)",1],["closure","Closure",1],["complications","Complications",1]];
const POSTOP=[["shift","Shift to",["Ward","ICU","HDU","Recovery then ward"]],["position","Position",["Propped up 30°","Supine","Lateral","As comfortable"]],["nbm","Nil by mouth until",null],["fluids","IV fluids",null],["abx","Antibiotics",null],["analgesia","Analgesia",null],["monitor","Monitoring",["Pulse, BP, SpO₂ every 15 min × 1 h, then hourly","Hourly for 6 h, then 4-hourly","4-hourly"]],["drain","Drain / catheter care",null],["mobil","Mobilisation",null],["diet","Diet plan",null],["inv","Investigations",null],["special","Special instructions",null]];
function drawOt(){
 const r=OT.surgery,o=r.ot||{},st=o.status||"scheduled",p=r.patient;
 const tabs=[["sched","Schedule & team"],["preop","Pre-op checklist"],["who","WHO safety checklist"],["opn","Operation notes"],["post","Post-op orders"],["obs","Post-op monitoring"],["chg","OT charges"]];
 $("#app").innerHTML='<div class="bar2"><button class="btn" onclick="location.hash=\\'ot\\'">‹ Theatre list</button><h1>'+esc(r.fields.procedure||"Surgery")+'</h1><div class="sp"></div>'+
 [["scheduled","Scheduled"],["in-theatre","In theatre"],["done","Done"],["postponed","Postpone"],["cancelled","Cancel"]].map(([k,l])=>'<button class="chip'+(st===k?" on":"")+'" data-st="'+k+'">'+l+'</button>').join(" ")+'</div>'+
 '<div class="panel" style="margin-bottom:10px"><div class="pb" style="display:flex;flex-wrap:wrap;gap:6px 22px"><span><b>'+esc(p.name)+'</b> · '+esc(p.id)+' · '+esc([p.age?p.age+"Y":"",p.sex].filter(Boolean).join(" / "))+'</span><span>'+dt(r.date)+' '+esc(o.time||r.fields.time||"")+(o.theatre?" · "+esc(o.theatre):"")+'</span><span>Surgeon: '+esc(o.team?.surgeon||r.fields.surgeon||"")+'</span><span>'+esc(r.fields.anaesthesia||"")+' · '+esc(r.fields.urgency||"")+'</span>'+
 (OT.admission?'<span><a href="#ip-'+esc(OT.admission.id)+'">'+esc(OT.admission.no)+'</a> · '+esc(OT.admission.ward+" "+OT.admission.bed)+'</span>':'<span class="pill amb">Not admitted</span>')+(OT.allergy?'<span class="pill red">Allergy: '+esc(OT.allergy)+'</span>':"")+'</div></div>'+
 '<div class="tabs">'+tabs.map(([k,l])=>'<button data-t="'+k+'" class="'+(OTAB===k?"on":"")+'">'+l+'</button>').join("")+'</div><div id="pane"></div>';
 $$("[data-st]").forEach(b=>b.onclick=()=>otSave({status:b.dataset.st},"Status updated"));
 $$(".tabs button").forEach(b=>b.onclick=()=>{OTAB=b.dataset.t;drawOt()});
 const pane=$("#pane"),by=(x)=>x?'<div class="m" style="color:var(--muted);font-size:12px">Last saved '+tm(x.at)+' by '+esc(x.by)+'</div>':"";
 if(OTAB==="sched"){const t=o.team||{};pane.innerHTML='<div class="panel"><div class="pb" id="f"><div class="fr">'+fld("date","Date",{type:"date",v:r.date})+fld("time","Time",{type:"time",v:o.time||r.fields.time||""})+fld("theatre","Theatre",{opts:["OT 1","OT 2","OT 3","Minor OT","Labour OT","Cath lab"],v:o.theatre})+'</div><div class="fr">'+fld("surgeon","Surgeon",{v:t.surgeon||r.fields.surgeon})+fld("assistant","Assistant")+fld("anaesthetist","Anaesthetist",{v:t.anaesthetist||r.fields.anaesthetist})+fld("scrub","Scrub nurse",{v:t.scrub})+fld("circulating","Circulating nurse",{v:t.circulating})+'</div><div class="acts"><button class="btn p" id="sv">Save schedule</button></div></div></div>';
  if(t.assistant)$('#f input[name=assistant]').value=t.assistant;
  $("#sv").onclick=()=>{const f=readForm($("#f"));otSave({schedule:{date:f.date,time:f.time,theatre:f.theatre,team:{surgeon:f.surgeon,assistant:f.assistant,anaesthetist:f.anaesthetist,scrub:f.scrub,circulating:f.circulating}}},"Schedule saved")}}
 else if(OTAB==="preop"){const v=o.preop||{};pane.innerHTML='<div class="panel"><div class="pb" id="f">'+ckl("c",PREOP,v.c?JSON.parse(v.c):{})+'<div class="fr">'+fld("nbmFrom","Nil by mouth since",{v:v.nbmFrom,ph:"10 pm"})+fld("bloodUnits","Blood units reserved",{v:v.bloodUnits})+fld("asa","ASA grade",{opts:["","I","II","III","IV","V","E"],v:v.asa})+'</div>'+fld("notes","Notes",{rows:2,v:v.notes})+by(v)+'<div class="acts"><button class="btn p" id="sv">Save checklist</button></div></div></div>';
  $("#sv").onclick=()=>{const f=readForm($("#f"));const c=f.c||{};delete f.c;f.c=JSON.stringify(c);otSave({preop:f},"Checklist saved")}}
 else if(OTAB==="who"){const v=o.who||{};pane.innerHTML='<div class="grid2" style="grid-template-columns:repeat(3,minmax(0,1fr))">'+Object.entries(WHO).map(([k,[t,items]])=>'<div class="panel"><h3>'+t+'</h3><div class="pb" data-w="'+k+'">'+ckl(k,items,v[k]?JSON.parse(v[k]):{})+'</div></div>').join("")+'</div>'+by(o.who)+'<div class="acts" style="margin-top:10px"><button class="btn p" id="sv">Save WHO checklist</button></div>';
  $("#sv").onclick=()=>{const w={};Object.keys(WHO).forEach(k=>w[k]=JSON.stringify(readForm($('[data-w="'+k+'"]'))[k]||{}));otSave({who:w},"WHO checklist saved")}}
 else if(OTAB==="opn"){const v=o.opnote||{};pane.innerHTML='<div class="panel"><div class="pb" id="f"><div class="fr">'+fld("start","Start time",{type:"time",v:v.start})+fld("end","End time",{type:"time",v:v.end})+fld("anaesthesia","Anaesthesia",{v:v.anaesthesia||r.fields.anaesthesia})+'</div>'+OPN.map(([k,l,rw])=>fld(k,l,{rows:rw,v:v[k]||(k==="procedure"?r.fields.procedure:"")})).join("")+by(o.opnote)+
  '<div class="acts">'+(isDoc()?'<button class="btn" id="ai">Draft steps with AI</button><button class="btn p" id="sv">Save operation notes</button>':"")+'<button class="btn" id="pr">Print</button></div></div></div>';
  if(isDoc()){$("#sv").onclick=()=>otSave({opnote:readForm($("#f"))},"Operation notes saved");
   $("#ai").onclick=async()=>{const f=readForm($("#f"));$("#ai").disabled=true;try{const j=await aiJson("Draft the standard operative steps for: "+f.procedure+". Findings noted by the surgeon: "+(f.findings||"none yet")+". Anaesthesia: "+f.anaesthesia+". Write numbered steps as one string, in the style of an Indian operation theatre register. The surgeon will edit. Reply ONLY JSON {\\"steps\\":\\"\\",\\"closure\\":\\"\\",\\"specimen\\":\\"\\"}");
    [["steps",j.steps],["closure",j.closure],["specimen",j.specimen]].forEach(([k,x])=>{const t=$('#f textarea[name="'+k+'"]');if(x&&!t.value.trim())t.value=x});toast("Draft filled in. Edit to match what was done.")}catch(e){toast(e.message)}$("#ai").disabled=false}}
  $("#pr").onclick=()=>{const f=readForm($("#f"));modal('<div class="rep"><h2>Operation notes</h2><p><b>'+esc(p.name)+'</b> · '+esc(p.id)+' · '+dt(r.date)+' · '+esc(f.start||"")+'–'+esc(f.end||"")+'<br>Surgeon: '+esc(o.team?.surgeon||r.fields.surgeon||"")+(o.team?.assistant?" · Assistant: "+esc(o.team.assistant):"")+' · Anaesthetist: '+esc(o.team?.anaesthetist||r.fields.anaesthetist||"")+' · '+esc(f.anaesthesia)+'</p>'+OPN.filter(([k])=>f[k]).map(([k,l])=>'<h4 style="margin:10px 0 2px">'+l+'</h4><div style="white-space:pre-wrap">'+esc(f[k])+'</div>').join("")+'<p style="text-align:right;margin-top:30px">'+esc(o.team?.surgeon||r.fields.surgeon||"")+'</p></div>')}}
 else if(OTAB==="post"){const v=o.postop||{};pane.innerHTML='<div class="panel"><div class="pb" id="f"><div class="fr">'+POSTOP.map(([k,l,opts])=>opts?fld(k,l,{opts:[""].concat(opts),v:v[k]}):fld(k,l,{v:v[k]})).join("")+'</div>'+by(o.postop)+(isDoc()?'<div class="acts"><button class="btn" id="ai">Suggest with AI</button><button class="btn p" id="sv">Save post-op orders</button></div><div id="aiw"></div>':"")+'</div></div>';
  $("#sv")&&($("#sv").onclick=()=>otSave({postop:readForm($("#f"))},"Post-op orders saved"));
  $("#ai")&&($("#ai").onclick=async()=>{const n=o.opnote||{};$("#ai").disabled=true;
   try{const j=await aiJson("You assist a qualified surgeon in an Indian hospital writing post-operative orders. Suggest; the surgeon decides. Adult doses by generic name, Indian notation (1-0-1). Patient: "+(p.age||"")+" years, "+(p.sex||"")+". Known drug allergy: "+(OT.allergy||"none recorded")+". Procedure: "+(n.procedure||r.fields.procedure||"")+". Anaesthesia: "+(n.anaesthesia||r.fields.anaesthesia||"")+". Findings: "+(n.findings||"not written")+". Drains: "+(n.drains||"none")+". Implants: "+(n.implants||"none")+". Blood loss: "+(n.ebl||"")+". Complications: "+(n.complications||"none")+". Reply ONLY JSON {\\"nbm\\":\\"\\",\\"fluids\\":\\"\\",\\"abx\\":\\"\\",\\"analgesia\\":\\"\\",\\"drain\\":\\"\\",\\"mobil\\":\\"\\",\\"diet\\":\\"\\",\\"inv\\":\\"\\",\\"special\\":\\"\\",\\"why\\":\\"short justification, including allergy and interaction checks\\"}");
    let filled=0;["nbm","fluids","abx","analgesia","drain","mobil","diet","inv","special"].forEach(k=>{const t=$('#f [name="'+k+'"]');if(t&&j[k]&&!t.value.trim()){t.value=j[k];filled++}});
    $("#aiw").innerHTML='<div class="note" style="margin-top:10px"><h5>AI suggestion</h5><div>'+esc(j.why||"")+'</div><div class="m">Filled '+filled+' empty box(es). Check doses and allergies, edit, then save.</div></div>'}catch(e){toast(e.message)}$("#ai").disabled=false})}
 else if(OTAB==="obs"){const L=(o.obs||[]).slice().reverse();pane.innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,.8fr) minmax(0,1.5fr)"><div class="panel"><h3>Record observation</h3><div class="pb" id="f"><div class="fr">'+[["pulse","Pulse"],["bp","BP"],["spo2","SpO₂ %"],["rr","Resp. rate"],["pain","Pain 0–10"],["sedation","Sedation score"],["drain","Drain output ml"],["urine","Urine output ml"]].map(([k,l])=>fld(k,l)).join("")+'</div>'+fld("note","Note")+'<div class="acts"><button class="btn p" id="sv">Save</button></div></div></div>'+
  panel("Observations",["Time","Pulse","BP","SpO₂","RR","Pain","Drain","Urine","Note","By"],L.map(x=>'<tr><td>'+tm(x.at)+'</td>'+["pulse","bp","spo2","rr","pain","drain","urine","note"].map(k=>'<td style="'+(hi(k,x[k])?"color:var(--red);font-weight:700":"")+'">'+esc(x[k]||"")+'</td>').join("")+'<td>'+esc(x.by)+'</td></tr>'),"No observations yet")+'</div>';
  $("#sv").onclick=()=>{const f=readForm($("#f"));if(!Object.values(f).some(Boolean))return toast("Enter at least one value");otSave({obs:f},"Observation saved")}}
 else{const T=OT.tariff||[],pick=(n)=>T.find(t=>t.name.toLowerCase()===n.toLowerCase());
  const rows=o.charged?[]:[["OT charges",1],["Surgeon fee",1],["Anaesthetist fee",1],["Consumables",1]].map(([n,q])=>({desc:n,qty:q,rate:pick(n)?.price||0}));
  pane.innerHTML=o.charged?'<div class="panel"><div class="pb">OT charges of <b>'+inr(o.charged.total)+'</b> were added to the inpatient bill on '+tm(o.charged.at)+' by '+esc(o.charged.by)+'.</div></div>':
  '<div class="panel"><h3>Charges for this surgery <small>Added to the inpatient bill</small></h3><div class="pb"><table class="rx"><thead><tr><th>Item</th><th>Qty</th><th>Rate ₹</th><th></th></tr></thead><tbody id="cb">'+rows.map(c=>'<tr><td><input data-k="desc" value="'+esc(c.desc)+'"></td><td><input data-k="qty" value="'+c.qty+'"></td><td><input data-k="rate" value="'+c.rate+'"></td><td><button class="btn d" data-x>✕</button></td></tr>').join("")+'</tbody></table><div><button class="btn" id="ad">+ Implant or other item</button></div>'+
  (OT.admission?'':'<div class="pill amb">Admit the patient first: OT charges go on the inpatient bill.</div>')+'<div class="acts"><button class="btn p" id="sv"'+(OT.admission?"":" disabled")+'>Add to inpatient bill</button></div></div></div>';
  const bind=()=>$$("[data-x]").forEach(b=>b.onclick=()=>b.closest("tr").remove());bind();
  $("#ad")&&($("#ad").onclick=()=>{$("#cb").insertAdjacentHTML("beforeend",'<tr><td><input data-k="desc" placeholder="e.g. Mesh 15×15 cm"></td><td><input data-k="qty" value="1"></td><td><input data-k="rate"></td><td><button class="btn d" data-x>✕</button></td></tr>');bind()});
  $("#sv")&&($("#sv").onclick=()=>{const c=$$("#cb tr").map(tr=>{const x={};$$("[data-k]",tr).forEach(i=>x[i.dataset.k]=i.value);return {desc:x.desc,qty:+x.qty||1,rate:+x.rate||0}}).filter(x=>x.desc&&x.rate>0);if(!c.length)return toast("Enter at least one charge with a rate");otSave({charges:c},"Charges added to the inpatient bill")})}
}

// ---------- surgical extras: pre-op fitness (ASA, Mallampati, RCRI, investigations), operation templates, post-op day tracker ----------
const ASA_HELP={I:"Healthy",II:"Mild systemic disease",III:"Severe systemic disease",IV:"Severe disease, constant threat to life",V:"Moribund, not expected to survive without the operation",VI:"Brain-dead organ donor",E:"Add for emergency"};
const RCRI=[["hrs","High-risk surgery (intraperitoneal, intrathoracic, suprainguinal vascular)"],["ihd","Ischaemic heart disease"],["hf","Heart failure"],["cvd","Stroke or TIA"],["ins","Diabetes on insulin"],["cr","Creatinine above 2 mg/dL"]];
const RCRI_RISK=["3.9%","6.0%","10.1%","15% or more"];
const PREINV=[["hb","Haemoglobin, TLC, platelets"],["sugar","Blood sugar (HbA1c if diabetic)"],["rft","Urea, creatinine, electrolytes"],["lft","Liver function"],["coag","PT / INR, aPTT"],["group","Blood group and cross-match"],["viral","HIV, HBsAg, HCV"],["urine","Urine routine"],["ecg","ECG"],["cxr","Chest X-ray"],["echo","Echo (if indicated)"],["thyroid","Thyroid function (if indicated)"]];
const FIT=["","Fit","Fit with high risk","Not fit: optimise first","Deferred"];
const OPTPL={
 "Laparoscopic cholecystectomy":{incision:"Supine, reverse Trendelenburg, left tilt. Pneumoperitoneum by open (Hasson) technique at umbilicus; 10 mm umbilical, 10 mm epigastric and two 5 mm right subcostal ports.",steps:"1. Diagnostic laparoscopy.\\n2. Fundus retracted cephalad, Hartmann's pouch laterally.\\n3. Peritoneum over Calot's triangle opened anteriorly and posteriorly.\\n4. Critical view of safety achieved: cystic duct and cystic artery the only two structures entering the gallbladder, lower third of gallbladder off the cystic plate.\\n5. Cystic artery and cystic duct clipped (two proximal, one distal) and divided.\\n6. Gallbladder dissected off the liver bed with hook diathermy; haemostasis.\\n7. Gallbladder retrieved in an endobag through the epigastric port.\\n8. Irrigation and suction; port sites inspected; pneumoperitoneum released.",closure:"Umbilical fascia closed with 1-0 polyglactin; skin with 3-0 nylon / skin staples.",specimen:"Gallbladder for histopathology.",drains:"None (subhepatic drain if needed)."},
 "Open appendicectomy":{incision:"Supine. Grid-iron (McBurney) / Lanz incision in the right iliac fossa.",steps:"1. Skin and subcutaneous tissue incised; external oblique aponeurosis split along its fibres.\\n2. Internal oblique and transversus split; peritoneum opened.\\n3. Caecum delivered; appendix traced along the taenia and delivered.\\n4. Mesoappendix serially clamped, divided and ligated.\\n5. Appendix crushed, ligated at the base with 2-0 polyglactin and excised; stump buried / cauterised.\\n6. Peritoneal toilet; haemostasis checked.",closure:"Peritoneum 2-0 polyglactin, muscles approximated, external oblique 1-0 polyglactin, skin 3-0 nylon.",specimen:"Appendix for histopathology.",drains:"None (drain if perforated with collection)."},
 "Laparoscopic appendicectomy":{incision:"Supine, Trendelenburg, left tilt. 10 mm umbilical, 5 mm suprapubic and 5 mm left iliac fossa ports.",steps:"1. Diagnostic laparoscopy; appendix identified.\\n2. Mesoappendix divided with bipolar / harmonic.\\n3. Base secured with two endoloops, appendix divided between loops.\\n4. Retrieved in endobag; peritoneal toilet; haemostasis.",closure:"Umbilical fascia 1-0 polyglactin; skin 3-0 nylon.",specimen:"Appendix for histopathology.",drains:"None."},
 "Open inguinal hernia mesh repair (Lichtenstein)":{incision:"Supine. Inguinal skin crease incision 2 cm above and parallel to the inguinal ligament.",steps:"1. External oblique aponeurosis opened in line with its fibres; ilioinguinal nerve preserved.\\n2. Cord structures mobilised and slung.\\n3. Sac identified (indirect / direct), dissected to the deep ring; indirect sac transfixed and excised / reduced.\\n4. Polypropylene mesh (15 × 7.5 cm) shaped and placed over the posterior wall.\\n5. Mesh fixed inferiorly to the inguinal ligament with continuous 2-0 polypropylene from the pubic tubercle, superiorly to the conjoint tendon with interrupted sutures; tails crossed around the cord to form a new deep ring.",closure:"External oblique 2-0 polyglactin, Scarpa's fascia 3-0 polyglactin, skin 3-0 nylon / staples.",specimen:"Hernial sac (if excised).",implants:"Polypropylene mesh 15 × 7.5 cm.",drains:"None."},
 "Laparoscopic TEP / TAPP hernia repair":{incision:"Supine, Trendelenburg. Infraumbilical 10 mm port with two 5 mm midline ports.",steps:"1. Preperitoneal space created (TEP: balloon / telescope dissection; TAPP: peritoneal flap raised).\\n2. Myopectineal orifice cleared: pubic symphysis, Cooper's ligament, inferior epigastric vessels.\\n3. Sac reduced; cord structures parietalised.\\n4. 15 × 15 cm polypropylene mesh placed covering direct, indirect and femoral spaces; fixed / not fixed.\\n5. Desufflation under vision (TAPP: peritoneal flap closed).",closure:"Port sites closed; fascia 1-0 polyglactin at 10 mm port.",implants:"Polypropylene mesh 15 × 15 cm.",drains:"None."},
 "Umbilical / paraumbilical hernia mesh repair":{incision:"Supine. Curved infraumbilical / transverse incision.",steps:"1. Sac dissected from the umbilicus and defect delineated.\\n2. Sac opened, contents checked and reduced; excess sac excised.\\n3. Defect size measured; onlay / sublay polypropylene mesh placed with 5 cm overlap and fixed with 2-0 polypropylene.\\n4. Umbilicus refixed to the sheath.",closure:"Subcutaneous 3-0 polyglactin, skin 3-0 nylon.",implants:"Polypropylene mesh.",drains:"Suction drain if large dissection."},
 "Exploratory laparotomy":{incision:"Supine. Midline incision.",steps:"1. Peritoneum opened; findings noted (fluid, contamination).\\n2. Systematic exploration: stomach, duodenum, small bowel from DJ flexure to ileocaecal junction, colon, appendix, liver, gallbladder, spleen, pelvis.\\n3. Definitive procedure as per findings.\\n4. Thorough peritoneal lavage with warm saline.",closure:"Mass closure of linea alba with looped 1 polydioxanone / polypropylene (small bites); skin staples / interrupted nylon.",drains:"Pelvic / subhepatic drains as required.",specimen:"As per procedure."},
 "Haemorrhoidectomy (Milligan-Morgan)":{incision:"Lithotomy. Anal canal examined under anaesthesia.",steps:"1. Haemorrhoidal masses identified at 3, 7 and 11 o'clock.\\n2. V-shaped skin incision at the base, pile dissected off the internal sphincter.\\n3. Pedicle transfixed with 2-0 polyglactin and excised.\\n4. Skin bridges preserved between wounds; haemostasis.",closure:"Wounds left open.",specimen:"Haemorrhoids for histopathology.",drains:"Anal pack placed."},
 "Lateral internal sphincterotomy":{incision:"Lithotomy. Small radial incision lateral to the anal verge (3 o'clock).",steps:"1. Intersphincteric groove identified.\\n2. Distal internal sphincter divided up to the dentate line / length of the fissure.\\n3. Haemostasis by pressure.",closure:"Wound left open / single absorbable suture.",drains:"None."},
 "Fistulectomy / fistulotomy":{incision:"Lithotomy / prone jack-knife.",steps:"1. External opening identified; probe passed to the internal opening (Goodsall's rule).\\n2. Relation to the sphincters assessed.\\n3. Tract laid open (fistulotomy) / cored out (fistulectomy); granulation curetted.\\n4. Seton placed if high tract.",closure:"Wound left open; marsupialised edges.",specimen:"Fistula tract for histopathology.",drains:"Seton if placed."},
 "Incision and drainage of abscess":{incision:"Position as per site. Incision over the point of maximum fluctuation along skin lines.",steps:"1. Pus drained and sent for culture and sensitivity.\\n2. Loculi broken with a finger / artery forceps.\\n3. Cavity irrigated with saline; necrotic tissue debrided.",closure:"Wound left open, packed with povidone-iodine / saline gauze.",specimen:"Pus for culture and sensitivity; wall for histopathology if indicated.",drains:"Corrugated drain / pack."},
 "Excision of lipoma / sebaceous cyst":{incision:"Elliptical / linear incision over the swelling along skin lines (ellipse including punctum for a sebaceous cyst).",steps:"1. Swelling dissected free from surrounding tissue, keeping the capsule / cyst wall intact.\\n2. Excised in toto; haemostasis.",closure:"Subcutaneous 3-0 polyglactin, skin 3-0 nylon.",specimen:"Specimen for histopathology.",drains:"None."},
 "Hydrocele (eversion / Jaboulay)":{incision:"Supine. Vertical scrotal incision.",steps:"1. Dartos divided; tunica vaginalis delivered.\\n2. Sac opened, fluid drained (volume noted); testis and epididymis inspected.\\n3. Excess tunica excised and edges everted behind the cord (Jaboulay) / plicated (Lord's).\\n4. Meticulous haemostasis.",closure:"Dartos 3-0 polyglactin, skin 3-0 polyglactin / nylon.",drains:"Corrugated drain if large.",specimen:"Excised tunica (optional)."},
 "Circumcision":{incision:"Supine. Dorsal slit / sleeve / guillotine technique.",steps:"1. Adhesions released; foreskin retracted.\\n2. Outer and inner preputial layers incised 0.5 cm from the corona.\\n3. Foreskin excised; frenular artery ligated; haemostasis with bipolar.",closure:"Interrupted 4-0 polyglactin (rapid absorbable).",drains:"None."},
 "Hemithyroidectomy / total thyroidectomy":{incision:"Supine, neck extended (sandbag under shoulders). Kocher's collar incision 2 cm above the sternal notch.",steps:"1. Subplatysmal flaps raised; strap muscles separated in the midline.\\n2. Middle thyroid vein ligated; superior pole vessels ligated close to the gland (external laryngeal nerve preserved).\\n3. Recurrent laryngeal nerve identified and preserved; parathyroids identified and preserved on their blood supply.\\n4. Inferior thyroid artery branches ligated close to the gland; lobe dissected off the trachea (Berry's ligament).\\n5. Isthmus divided / contralateral lobe removed for total thyroidectomy; haemostasis (Valsalva check).",closure:"Straps 3-0 polyglactin, platysma 3-0 polyglactin, skin subcuticular 4-0.",drains:"Suction drain (optional).",specimen:"Thyroid lobe(s) for histopathology."},
 "Modified radical mastectomy":{incision:"Supine, arm abducted. Elliptical (Stewart) incision including the nipple-areola and the biopsy scar.",steps:"1. Skin flaps raised superiorly to the clavicle, medially to the sternum, inferiorly to the inframammary fold, laterally to latissimus dorsi.\\n2. Breast dissected off the pectoralis major with the fascia.\\n3. Axillary dissection levels I and II (III if involved); axillary vein, long thoracic and thoracodorsal nerves preserved; intercostobrachial nerve preserved where possible.\\n4. Specimen removed en bloc and oriented; haemostasis.",closure:"Skin 3-0 nylon / staples.",drains:"Two suction drains (flap and axilla).",specimen:"MRM specimen with axillary nodes for histopathology (oriented)."},
 "Wide local excision / lumpectomy":{incision:"Curvilinear incision over the lump along Langer's lines.",steps:"1. Lump excised with a margin of normal tissue.\\n2. Specimen oriented with sutures (short superior, long lateral); cavity marked with clips.\\n3. Haemostasis.",closure:"Subcutaneous 3-0 polyglactin, subcuticular 4-0.",specimen:"Specimen for histopathology (oriented, margins).",drains:"None."},
 "Debridement":{incision:"Position as per site.",steps:"1. Wound washed with saline and povidone-iodine.\\n2. Necrotic and devitalised tissue excised to bleeding healthy tissue; slough removed.\\n3. Pus pockets drained; tissue sent for culture.\\n4. Haemostasis.",closure:"Wound left open with moist dressing / NPWT.",specimen:"Tissue for culture and sensitivity.",drains:"As needed."},
 "Varicose veins: Trendelenburg ligation and stripping":{incision:"Supine. Groin crease incision over the saphenofemoral junction.",steps:"1. Great saphenous vein identified at the SFJ; tributaries ligated and divided.\\n2. Flush ligation of the GSV at the SFJ.\\n3. Stripper passed and the GSV stripped to just below the knee; incompetent perforators / tributaries avulsed through stab incisions.",closure:"Groin 3-0 polyglactin and 3-0 nylon; stab incisions with steristrips.",drains:"None; crepe bandage from toes to groin."},
 "Lower segment caesarean section":{incision:"Supine with left lateral tilt. Pfannenstiel incision.",steps:"1. Rectus sheath opened transversely; recti separated; peritoneum opened.\\n2. Uterovesical fold opened; bladder pushed down.\\n3. Transverse lower segment incision; baby delivered (sex, time, Apgar noted).\\n4. Placenta and membranes delivered completely; uterus massaged; oxytocin given.\\n5. Uterine incision closed in two layers with 1-0 polyglactin; haemostasis; tubes and ovaries checked.",closure:"Rectus sheath 1-0 polyglactin, skin subcuticular / interrupted.",drains:"None."},
};
const _drawOt=drawOt;
drawOt=function(){
 _drawOt();
 const r=OT.surgery,o=r.ot||{},p=r.patient,pane=$("#pane");
 // extra tab
 const tb=$(".tabs");if(tb&&!$('[data-t="pod"]',tb)){const b=document.createElement("button");b.dataset.t="pod";b.textContent="Post-op days";tb.insertBefore(b,$('[data-t="chg"]',tb));b.onclick=()=>{OTAB="pod";drawOt()}}
 if(OTAB==="preop"){const v=o.preop||{},rc=v.rcri?JSON.parse(v.rcri):{},iv=v.invs?JSON.parse(v.invs):{};
  const f=$("#f");const box=document.createElement("div");
  box.innerHTML='<h4 style="margin:14px 0 6px">Pre-anaesthetic and fitness assessment</h4><div class="fr">'+fld("mallampati","Mallampati",{opts:["","I","II","III","IV"],v:v.mallampati})+fld("airway","Airway / neck / teeth",{v:v.airway,ph:"mouth opening, neck movement, loose teeth"})+fld("weight","Weight (kg)",{v:v.weight})+fld("caprini","DVT risk (Caprini)",{opts:["","Low","Moderate","High","Highest"],v:v.caprini})+'</div>'+
  fld("comorbid","Comorbidities and current medicines",{rows:2,v:v.comorbid,ph:"e.g. T2DM on metformin, HTN on amlodipine, on aspirin"})+
  '<div class="fr" style="align-items:flex-start"><div style="flex:1;min-width:280px"><b style="font-size:13px">Cardiac risk (RCRI)</b>'+ckl("rcri",RCRI,rc)+'<div id="rcs" class="pill amb" style="margin-top:4px"></div></div><div style="flex:1;min-width:280px"><b style="font-size:13px">Pre-op investigations done</b>'+ckl("invs",PREINV,iv)+'</div></div>'+
  '<div class="fr">'+fld("physFit","Physician fitness",{opts:FIT,v:v.physFit})+fld("cardFit","Cardiology fitness",{opts:FIT,v:v.cardFit})+fld("anaesFit","Anaesthesia fitness",{opts:FIT,v:v.anaesFit})+fld("fitBy","Fitness given by",{v:v.fitBy})+'</div>'+
  fld("fitConditions","Conditions for fitness (stop drugs, optimise sugar, units of blood)",{rows:2,v:v.fitConditions})+
  '<p style="font-size:12px;color:var(--muted)">ASA: '+Object.entries(ASA_HELP).map(([k,t])=>"<b>"+k+"</b> "+t).join(" · ")+'</p>'+(isDoc()?'<div class="acts"><button class="btn" id="paai">Pre-op risk review with AI</button></div><div id="paw"></div>':"");
  const acts=$(".acts",f);f.insertBefore(box,acts);
  const score=()=>{const c=readForm(f).rcri||{};const n=Object.values(c).filter(Boolean).length;$("#rcs").textContent="RCRI "+n+" · risk of major cardiac event about "+RCRI_RISK[Math.min(3,n)]};score();$$('[name^="rcri"]',f).forEach(i=>i.onchange=score);$$("input[type=checkbox]",box).forEach(i=>i.addEventListener("change",score));
  $("#sv").onclick=()=>{const x=readForm(f);const c=x.c||{},rr=x.rcri||{},ii=x.invs||{};delete x.c;delete x.rcri;delete x.invs;x.c=JSON.stringify(c);x.rcri=JSON.stringify(rr);x.invs=JSON.stringify(ii);x.rcriScore=String(Object.values(rr).filter(Boolean).length);otSave({preop:x},"Pre-op assessment saved")};
  $("#paai")&&($("#paai").onclick=async()=>{const x=readForm(f),b=$("#paai");b.disabled=true;b.textContent="Reviewing…";
   const tick=(set,list)=>list.filter(([k])=>(x[set]||{})[k]).map(([,l])=>l).join("; ")||"none";
   try{const j=await aiJson("You assist a surgeon and anaesthetist in an Indian hospital with a pre-operative risk review. Suggest; they decide.\\nPatient: "+(p.age||"?")+" years, "+(p.sex||"")+", weight "+(x.weight||"?")+" kg. Procedure: "+(r.fields.procedure||"")+". Urgency: "+(r.fields.urgency||"")+". Anaesthesia planned: "+(r.fields.anaesthesia||"")+". Allergy: "+(OT.allergy||"none recorded")+".\\nComorbidities and medicines: "+(x.comorbid||"none recorded")+". ASA chosen: "+(x.asa||"not chosen")+". Mallampati: "+(x.mallampati||"?")+". Airway: "+(x.airway||"")+".\\nRCRI factors present: "+tick("rcri",RCRI)+". Investigations done: "+tick("invs",PREINV)+". Notes: "+(x.notes||"")+"\\nReply with ONLY JSON: {\\"asa\\":\\"I-VI with E if emergency\\",\\"asaWhy\\":\\"\\",\\"rcri\\":0,\\"cardiacRisk\\":\\"\\",\\"concerns\\":[\\"\\"],\\"optimise\\":[\\"what to do before surgery, including which drugs to stop or continue and when\\"],\\"missingInvestigations\\":[\\"\\"],\\"fitness\\":\\"Fit|Fit with high risk|Not fit: optimise first\\",\\"anaesthesia\\":[\\"airway, regional vs general, special precautions\\"],\\"dvt\\":\\"Caprini category and prophylaxis\\",\\"antibiotic\\":\\"prophylaxis drug, dose, timing\\",\\"blood\\":\\"units to reserve\\"}");
    const li=a=>(a||[]).filter(Boolean).map(s=>'<li>'+esc(s)+'</li>').join("");
    $("#paw").innerHTML='<div class="aibox"><small>AI pre-op review · for the surgeon and anaesthetist to check</small><h4>ASA '+esc(j.asa||"")+' · '+esc(j.fitness||"")+'</h4><p>'+esc(j.asaWhy||"")+'</p><p><b>Cardiac:</b> RCRI '+esc(j.rcri)+' · '+esc(j.cardiacRisk||"")+'</p>'+(li(j.concerns)?'<p><b>Concerns</b></p><ul>'+li(j.concerns)+'</ul>':"")+(li(j.optimise)?'<p><b>Optimise before surgery</b></p><ul>'+li(j.optimise)+'</ul>':"")+(li(j.missingInvestigations)?'<p><b>Investigations still needed</b></p><ul>'+li(j.missingInvestigations)+'</ul>':"")+(li(j.anaesthesia)?'<p><b>Anaesthesia</b></p><ul>'+li(j.anaesthesia)+'</ul>':"")+'<p><b>DVT:</b> '+esc(j.dvt||"")+'<br><b>Antibiotic prophylaxis:</b> '+esc(j.antibiotic||"")+'<br><b>Blood:</b> '+esc(j.blood||"")+'</p><button class="btn" id="paus">Fill ASA and fitness from this</button></div>';
    $("#paus").onclick=()=>{const s=$('select[name=asa]',f),a=String(j.asa||"").replace(/[^IVE]/g,"").replace(/E$/,"");if(s&&a)s.value=a;const pf=$('select[name=anaesFit]',f);if(pf&&FIT.includes(j.fitness))pf.value=j.fitness;const fc=$('textarea[name=fitConditions]',f);if(fc&&!fc.value.trim())fc.value=(j.optimise||[]).join("\\n");const cp=$('select[name=caprini]',f),cv=String(j.dvt||"").match(/Low|Moderate|Highest|High/);if(cp&&cv)cp.value=cv[0];toast("Filled in. Check, then save.")}}catch(e){toast(e.message)}
   b.disabled=false;b.textContent="Pre-op risk review with AI"})}
 if(OTAB==="opn"&&isDoc()){const f=$("#f");const bar=document.createElement("div");bar.className="fr";bar.style.marginBottom="8px";
  bar.innerHTML='<label class="f">Operation template<select id="optp"><option value="">Choose a template…</option>'+Object.keys(OPTPL).map(k=>'<option>'+esc(k)+'</option>').join("")+'</select></label><label class="f" style="flex:0 0 auto"><span>&nbsp;</span><span style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="opall"> Replace what is typed</span></label><button class="btn" id="opld" style="align-self:end">Load template</button>';
  f.insertBefore(bar,f.firstChild);
  const pre=Object.keys(OPTPL).find(k=>(r.fields.procedure||"").toLowerCase().includes(k.toLowerCase().split(" (")[0].split(" /")[0]));if(pre)$("#optp").value=pre;
  $("#opld").onclick=()=>{const t=OPTPL[$("#optp").value];if(!t)return toast("Choose a template");const all=$("#opall").checked;let n=0;
   Object.entries(t).forEach(([k,x])=>{const el=$('#f [name="'+k+'"]');if(el&&(all||!el.value.trim())){el.value=x;n++}});const pr=$('#f [name="procedure"]');if(pr&&!pr.value.trim())pr.value=$("#optp").value;toast(n+" section(s) filled from the template. Edit to match what was done.")}}
};
function drawPod(){const r=OT.surgery,o=r.ot||{},L=(o.pod||[]).slice().sort((a,b)=>a.day-b.day),pane=$("#pane");
 const opDay=o.outAt?new Date(o.outAt):new Date(r.date),next=L.length?Math.max(...L.map(x=>x.day))+1:0;
 const F=[["temp","Temp °F"],["pain","Pain 0-10"],["drain","Drain ml / 24 h"],["drainType","Drain fluid",["","Serous","Serosanguinous","Haemorrhagic","Bilious","Purulent","Chylous","Feculent"]],["urine","Urine ml / 24 h"],["catheter","Catheter",["","In situ","Removed","Not applicable"]],["wound","Wound",["","Not inspected","Healthy, dry","Soakage","Erythema","Discharge","Gaping","Seroma"]],["dressing","Dressing",["","Not changed","Changed","Removed"]],["mobil","Mobilisation",["","Bed","Sitting up","Walking with help","Walking alone"]],["diet","Diet",["","Nil by mouth","Sips","Clear liquids","Full liquids","Soft","Normal"]],["bowel","Bowels",["","Not yet","Flatus passed","Motion passed"]],["spiro","Incentive spirometry / chest physio",["","Done","Not done"]]];
 const maxD=Math.max(1,...L.map(x=>+x.drain||0));
 pane.innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,.9fr) minmax(0,1.6fr)"><div class="panel"><h3>Record a post-op day</h3><div class="pb" id="pf"><div class="fr">'+fld("day","Post-op day (POD)",{v:String(next)})+'</div><div class="fr">'+F.map(([k,l,op])=>op?fld(k,l,{opts:op}):fld(k,l)).join("")+'</div>'+fld("complications","Complications / concerns",{rows:2})+fld("plan","Plan for the day",{rows:2})+'<div class="acts"><button class="btn p" id="ps">Save day</button></div></div></div>'+
 '<div class="panel"><h3>Post-op course <small>operated '+dt(opDay.toISOString().slice(0,10))+'</small></h3><div class="pb">'+(L.length?'<div style="overflow:auto"><table style="min-width:720px"><thead><tr><th>POD</th><th>Temp</th><th>Pain</th><th>Drain</th><th>Wound</th><th>Mobilisation</th><th>Diet</th><th>Bowels</th><th>Notes</th></tr></thead><tbody>'+L.map(x=>'<tr><td><b>'+x.day+'</b><br><small>'+tm(x.at)+'</small></td><td style="'+(+x.temp>=100.4?"color:var(--red);font-weight:700":"")+'">'+esc(x.temp||"")+'</td><td>'+esc(x.pain||"")+'</td><td>'+(x.drain?'<div style="display:flex;gap:6px;align-items:center"><span style="display:inline-block;height:8px;width:'+Math.round(60*(+x.drain||0)/maxD)+'px;background:'+(/Haemorrhagic|Bilious|Purulent|Feculent/.test(x.drainType||"")?"var(--red)":"var(--accent)")+';border-radius:3px"></span>'+esc(x.drain)+'</div><small>'+esc(x.drainType||"")+'</small>':"")+'</td><td style="'+(/Gaping|Discharge|Erythema/.test(x.wound||"")?"color:var(--red)":"")+'">'+esc(x.wound||"")+'</td><td>'+esc(x.mobil||"")+'</td><td>'+esc(x.diet||"")+'</td><td>'+esc(x.bowel||"")+'</td><td><small>'+esc([x.complications,x.plan].filter(Boolean).join(" · "))+'</small></td></tr>').join("")+'</tbody></table></div>'+(isDoc()?'<div class="acts"><button class="btn" id="pai">Is recovery on track? (AI)</button></div><div id="paiw"></div>':""):'<div class="empty">No post-op days recorded yet.</div>')+'</div></div></div>';
 $("#ps").onclick=()=>{const f=readForm($("#pf"));if(f.day===""||isNaN(+f.day))return toast("Enter the post-op day number");otSave({pod:f},"POD "+f.day+" saved")};
 $("#pai")&&($("#pai").onclick=async()=>{const b=$("#pai");b.disabled=true;b.textContent="Reviewing…";const n=o.opnote||{};
  try{const j=await aiJson("You assist a surgeon in an Indian hospital reviewing post-operative recovery. Procedure: "+(n.procedure||r.fields.procedure||"")+". Findings: "+(n.findings||"")+". Drains: "+(n.drains||"")+". Patient "+((r.patient||{}).age||"?")+" y "+((r.patient||{}).sex||"")+".\\nDay-by-day course: "+L.map(x=>"POD "+x.day+": "+F.map(([k,l])=>x[k]?l+" "+x[k]:"").filter(Boolean).join(", ")+(x.complications?"; concerns: "+x.complications:"")).join(" | ")+"\\nCompare with the expected recovery for this operation. Reply ONLY JSON {\\"onTrack\\":true,\\"summary\\":\\"\\",\\"warnings\\":[\\"\\"],\\"checkFor\\":[\\"complications to look for, e.g. bile leak, anastomotic leak, SSI, ileus\\"],\\"nextSteps\\":[\\"drain removal, diet, catheter, discharge readiness\\"],\\"dischargeReady\\":\\"\\"}");
   const li=a=>(a||[]).filter(Boolean).map(s=>'<li>'+esc(s)+'</li>').join("");
   $("#paiw").innerHTML='<div class="aibox"><small>AI review · for the surgeon to check</small><h4>'+(j.onTrack?"On track":"Not on track")+'</h4><p>'+esc(j.summary||"")+'</p>'+(li(j.warnings)?'<p style="color:var(--red)"><b>Warnings</b></p><ul>'+li(j.warnings)+'</ul>':"")+(li(j.checkFor)?'<p><b>Look for</b></p><ul>'+li(j.checkFor)+'</ul>':"")+(li(j.nextSteps)?'<p><b>Next steps</b></p><ul>'+li(j.nextSteps)+'</ul>':"")+(j.dischargeReady?'<p><b>Discharge:</b> '+esc(j.dischargeReady)+'</p>':"")+'</div>'}catch(e){toast(e.message)}
  b.disabled=false;b.textContent="Is recovery on track? (AI)"})}
const _drawOt2=drawOt;
drawOt=function(){_drawOt2();if(OTAB==="pod"){$$(".tabs button").forEach(b=>b.classList.toggle("on",b.dataset.t==="pod"));drawPod()}};
// discharge summary reads the whole admission, including operation notes and the post-op course
ipCase=(function(orig){return function(){let t=orig();
 const sx=(IPD.surgeries||[]).filter(r=>r.ot).map(r=>{const o=r.ot,n=o.opnote||{},pr=o.preop||{};return "Operation "+(n.procedure||r.fields.procedure)+" on "+r.date+" under "+(n.anaesthesia||r.fields.anaesthesia||"")+(pr.asa?" (ASA "+pr.asa+")":"")+". Findings: "+(n.findings||"not written")+". Implants: "+(n.implants||"none")+". Drains: "+(n.drains||"none")+". Specimen: "+(n.specimen||"none")+". Blood loss: "+(n.ebl||"")+". Complications: "+(n.complications||"none")+". Post-op orders: "+Object.entries(o.postop||{}).filter(([k,x])=>x&&k!=="by"&&k!=="at").map(([k,x])=>k+" "+x).join("; ")+".\\nPost-op course: "+(o.pod||[]).slice().sort((a,b)=>a.day-b.day).map(x=>"POD "+x.day+": "+["temp","pain","drain","drainType","wound","mobil","diet","bowel","catheter","complications"].filter(k=>x[k]).map(k=>k+" "+x[k]).join(", ")).join(" | ")}).join("\\n");
 return t+(sx?"\\n"+sx:"")}})(ipCase);

// ---------- drug safety layer: interactions, allergy, duplicates, kidney, liver, pregnancy, children, elderly ----------
const DCLS={nsaid:/ibuprofen|diclofenac|aceclofenac|naproxen|ketorolac|piroxicam|etoricoxib|celecoxib|mefenamic|indomethacin|nimesulide|aspirin/,
 aspirin:/aspirin|acetylsalicylic/,clop:/clopidogrel|ticagrelor|prasugrel/,anticoag:/warfarin|acenocoumarol|heparin|enoxaparin|apixaban|rivaroxaban|dabigatran|fondaparinux/,warf:/warfarin|acenocoumarol/,
 acei:/pril\\b|enalapril|ramipril|lisinopril|captopril|perindopril/,arb:/sartan\\b|telmisartan|losartan|olmesartan|valsartan|irbesartan/,ksp:/spironolactone|eplerenone|amiloride|triamterene/,kcl:/potassium chloride|\\bkcl\\b/,
 loop:/furosemide|torsemide|bumetanide/,thz:/hydrochlorothiazide|chlorthalidone|indapamide/,
 statin:/statin\\b|atorvastatin|rosuvastatin|simvastatin/,simva:/simvastatin|lovastatin/,macro:/clarithromycin|erythromycin/,azole:/fluconazole|ketoconazole|itraconazole|voriconazole/,
 qt:/azithromycin|clarithromycin|erythromycin|levofloxacin|moxifloxacin|ciprofloxacin|ondansetron|domperidone|haloperidol|amiodarone|hydroxychloroquine|chloroquine|citalopram|escitalopram|quetiapine|methadone/,
 ssri:/fluoxetine|sertraline|paroxetine|escitalopram|citalopram|fluvoxamine/,serot:/tramadol|tapentadol|linezolid|ondansetron|amitriptyline|venlafaxine|duloxetine|sumatriptan|fentanyl/,
 maoi:/linezolid|selegiline|rasagiline/,opioid:/morphine|tramadol|tapentadol|fentanyl|pentazocine|buprenorphine|codeine|oxycodone/,benzo:/azepam\\b|diazepam|lorazepam|alprazolam|clonazepam|midazolam|chlordiazepoxide/,
 metf:/metformin/,su:/glimepiride|gliclazide|glibenclamide|glipizide/,insulin:/insulin/,quin:/ciprofloxacin|levofloxacin|ofloxacin|moxifloxacin|norfloxacin/,
 metro:/metronidazole|tinidazole|ornidazole/,ppi:/prazole\\b|omeprazole|pantoprazole|esomeprazole|rabeprazole|lansoprazole/,dig:/digoxin/,amio:/amiodarone/,bb:/olol\\b|metoprolol|atenolol|propranolol|bisoprolol|carvedilol|nebivolol/,
 ccbnd:/verapamil|diltiazem/,steroid:/prednisolone|methylprednisolone|dexamethasone|hydrocortisone|deflazacort/,theo:/theophylline|doxofylline|aminophylline/,rif:/rifampicin|rifampin/,ocp:/ethinyl|levonorgestrel|desogestrel|oral contraceptive/,
 sild:/sildenafil|tadalafil/,nitrate:/nitroglycerin|isosorbide|glyceryl trinitrate/,mtx:/methotrexate/,tmp:/cotrimoxazole|trimethoprim|sulfamethoxazole/,allop:/allopurinol|febuxostat/,aza:/azathioprine|mercaptopurine/,lith:/lithium/,
 pen:/cillin\\b|amoxicillin|ampicillin|piperacillin|cloxacillin|penicillin|benzathine/,ceph:/cef[a-z]+|cephalexin/,sulfa:/sulfa|cotrimoxazole|sulfamethoxazole/,carba:/penem\\b|meropenem|imipenem|ertapenem/,valp:/valproate|valproic|divalproex/,
 tetra:/doxycycline|tetracycline|minocycline/,aminog:/gentamicin|amikacin|tobramycin|streptomycin/,vanc:/vancomycin/,paracet:/paracetamol|acetaminophen/,
 teratogen:/isotretinoin|warfarin|valproate|valproic|methotrexate|misoprostol|thalidomide|phenytoin|carbamazepine|lisinopril|enalapril|ramipril|telmisartan|losartan|olmesartan|statin|doxycycline|tetracycline|mycophenolate|leflunomide|finasteride|danazol/};
const DDI=[
 ["nsaid","anticoag","Major","Bleeding risk is much higher. Avoid; use paracetamol for pain, or add a PPI and monitor."],
 ["aspirin","clop","Moderate","Dual antiplatelet: more bleeding. Use only if intended (stent, ACS); add a PPI (pantoprazole)."],
 ["clop","anticoag","Major","Antiplatelet with anticoagulant: high bleeding risk. Confirm the indication and duration."],
 ["nsaid","acei","Moderate","NSAID with ACE inhibitor: kidney injury and high potassium, less BP control. Worse with a diuretic as well (\\"triple whammy\\")."],
 ["nsaid","arb","Moderate","NSAID with ARB: kidney injury and high potassium, less BP control."],
 ["acei","ksp","Major","High potassium. Check potassium and creatinine."],["arb","ksp","Major","High potassium. Check potassium and creatinine."],["acei","kcl","Major","High potassium."],["arb","kcl","Major","High potassium."],["acei","arb","Major","ACE inhibitor with ARB: avoid; kidney injury and hyperkalaemia."],
 ["nsaid","steroid","Moderate","GI bleeding and ulcer. Add a PPI."],["nsaid","ssri","Moderate","GI bleeding. Add a PPI."],["ssri","anticoag","Moderate","More bleeding."],
 ["simva","macro","Major","Rhabdomyolysis. Avoid; hold the statin during the course."],["statin","azole","Moderate","Myopathy risk (atorvastatin, simvastatin). Hold or use rosuvastatin."],
 ["qt","qt","Major","Two drugs that prolong QT. Check ECG and potassium/magnesium; avoid if possible."],
 ["ssri","serot","Major","Serotonin syndrome risk."],["serot","maoi","Major","Serotonin syndrome risk."],["serot","serot","Moderate","Serotonin syndrome risk with two serotonergic drugs."],
 ["opioid","benzo","Major","Breathing depression and sedation. Lowest doses, monitor."],["opioid","opioid","Major","Two opioids together."],
 ["warf","metro","Major","INR rises sharply. Check INR or avoid."],["warf","quin","Moderate","INR rises. Check INR."],["warf","macro","Moderate","INR rises. Check INR."],["warf","azole","Major","INR rises sharply."],["warf","tmp","Major","INR rises sharply."],["warf","rif","Major","INR falls; warfarin fails."],
 ["su","quin","Moderate","Low blood sugar (and dysglycaemia with fluoroquinolones)."],["insulin","quin","Moderate","Dysglycaemia."],
 ["dig","amio","Major","Digoxin level doubles. Halve the digoxin dose."],["dig","ccbnd","Moderate","Digoxin level rises; bradycardia."],["dig","loop","Moderate","Low potassium makes digoxin toxicity likely."],
 ["bb","ccbnd","Major","Verapamil/diltiazem with a beta-blocker: heart block, bradycardia."],["amio","bb","Moderate","Bradycardia."],
 ["theo","quin","Moderate","Theophylline toxicity (ciprofloxacin)."],["theo","macro","Moderate","Theophylline toxicity."],
 ["rif","ocp","Major","Contraceptive fails. Advise another method."],["sild","nitrate","Major","Severe low BP. Contraindicated."],
 ["mtx","tmp","Major","Bone-marrow suppression with methotrexate."],["mtx","nsaid","Moderate","Methotrexate toxicity (more at high doses)."],["aza","allop","Major","Azathioprine toxicity. Reduce azathioprine to a quarter or avoid."],
 ["lith","nsaid","Major","Lithium toxicity."],["lith","acei","Major","Lithium toxicity."],["lith","thz","Major","Lithium toxicity."],
 ["valp","carba","Major","Valproate level falls; seizures."],["metf","contrast","Moderate","Hold metformin around iodinated contrast if eGFR is low."],
 ["aminog","loop","Moderate","Ototoxicity and nephrotoxicity."],["aminog","vanc","Moderate","Nephrotoxicity."],["ppi","clop","Minor","Omeprazole/esomeprazole reduce clopidogrel effect; prefer pantoprazole."],["tetra","ppi","Minor","Take doxycycline 2 h apart from antacids/iron/calcium."]];
const BRANDS=${JSON.stringify(BRANDS)},ALG=${JSON.stringify(ALLERGY_GROUPS)}; // from server/safety.js
const canonDrug=t=>String(t||"").toLowerCase().replace(/[a-z]+/g,w=>Object.prototype.hasOwnProperty.call(BRANDS,w)?w+" "+BRANDS[w]:w);
// The notes were already cleaned by the server ("nil" and the like removed).
const DWORD=/^(tablets?|capsules?|syrup|injection|suspension|cream|ointment|drops|sodium|potassium|chloride|hydrochloride|phosphate|sulphate|sulfate|maleate|acid|forte|allerg(y|ic|ies)|drugs|medicine|reaction|severe)$/;
function allergyOf(name,notes){const al=canonDrug(notes),g=canonDrug(name);if(!al||!g.trim())return null;
 for(const x of ALG)if(new RegExp(x[1]).test(al)&&new RegExp(x[2]).test(g))return ["Major",name+': patient has a recorded allergy: "'+notes+'" ('+x[4]+" group). Avoid."];
 const w=(g.match(/[a-z]{5,}/g)||[]).find(w=>!DWORD.test(w)&&new RegExp("\\b"+w+"\\b").test(al));if(w)return ["Major",name+': patient has a recorded allergy: "'+notes+'". Avoid.'];
 for(const x of ALG)if(x[3]&&new RegExp(x[1]).test(al)&&new RegExp(x[3]).test(g))return ["Major",name+": possible cross-reaction with the recorded "+x[4].toLowerCase()+' allergy ("'+notes+'").'];return null}
const RENAL={metf:[30,45,"Metformin: stop if eGFR below 30; max 1 g a day if 30-45."],nsaid:[30,60,"NSAIDs: avoid in reduced kidney function."],su:[30,60,"Sulfonylurea: hypoglycaemia risk; prefer gliclazide in low dose."],aminog:[60,90,"Aminoglycoside: dose by level / extend the interval."],vanc:[50,90,"Vancomycin: dose by level."],ksp:[30,45,"Spironolactone: high potassium; avoid if eGFR below 30."],dig:[30,60,"Digoxin: reduce the dose."],tmp:[15,30,"Cotrimoxazole: halve the dose if eGFR 15-30."],allop:[30,60,"Allopurinol: lower dose."],lith:[30,60,"Lithium: avoid or reduce."],
 gaba:[30,60,"Gabapentin/pregabalin: reduce the dose."],enox:[30,30,"Enoxaparin: 1 mg/kg once daily if CrCl below 30."],nitro:[45,45,"Nitrofurantoin: avoid if eGFR below 45."],tram:[30,30,"Tramadol: 12-hourly, max 200 mg a day if CrCl below 30."],acyc:[25,50,"Acyclovir / valacyclovir: reduce the dose."],levo:[50,50,"Levofloxacin / ciprofloxacin: reduce the dose."],dabi:[30,50,"Dabigatran / rivaroxaban / apixaban: check dose for kidney function."]};
Object.assign(DCLS,{gaba:/gabapentin|pregabalin/,enox:/enoxaparin/,nitro:/nitrofurantoin/,tram:/tramadol/,acyc:/acyclovir|valacyclovir|aciclovir/,levo:/levofloxacin|ciprofloxacin/,dabi:/dabigatran|rivaroxaban|apixaban/,contrast:/iohexol|iopamidol|contrast/});
// [usual mg/kg per dose, text, most mg/kg in one dose, most mg/kg in a day, most mg in one dose]
const PAED={paracet:[15,"mg/kg/dose 6-hourly (max 60 mg/kg/day)",15,60,1000],ibu:[10,"mg/kg/dose 8-hourly (max 40 mg/kg/day)",10,40,400],amox:[25,"mg/kg/dose 12-hourly (40-90 mg/kg/day)",45,90,1000],azith:[10,"mg/kg once daily",10,12,500],cefix:[8,"mg/kg/day in 1-2 doses",8,8,400],ondan:[0.15,"mg/kg/dose (max 4 mg)",0.15,0.6,4],cetir:[0.25,"mg/kg/day",0.25,0.25,10],dom:[0.25,"mg/kg/dose (max 3 doses a day)",0.25,0.75,10]};
/** Milligrams in one dose, from "650 mg", or the strength and "1 tab" / "½ tab" / "5 ml". null = can't be read. */
function mgPerDose(i){const num=t=>{t=String(t||"").replace(/(\\d)\\s*½/g,"$1.5").replace(/½/g,"0.5").replace(/¼/g,"0.25").replace(/(\\d+)\\s*\\/\\s*(\\d+)(?=\\s*(tab|cap|$))/i,(m,a,b)=>a/b);const m=t.match(/[\\d.]+/);return m?parseFloat(m[0]):NaN};
 const mg=t=>{const m=String(t||"").match(/([\\d.]+)\\s*(mg|g|gm|mcg)\\b/i);return m?parseFloat(m[1])*({mg:1,g:1000,gm:1000,mcg:0.001})[m[2].toLowerCase()]:NaN};
 const d=String(i.dose||""),st=[i.strength,i.generic].map(x=>String(x||"")).find(x=>mg(x)>0)||"";
 const one=mg(d);if(one>0)return one;const s1=mg(st);if(!(s1>0))return null;
 const ml=/([\\d.½¼]+)\\s*ml\\b/i.exec(d);if(ml){const per=/\\/\\s*([\\d.]*)\\s*ml/i.exec(st);return per?s1/(parseFloat(per[1])||1)*num(ml[1]):null}
 if(/tsp|drop|puff|sachet/i.test(d)||/\\/\\s*[\\d.]*\\s*ml/i.test(st))return null;
 const n=d.trim()?num(d):1;return n>0?s1*n:null}
/** Doses in a day from "1-0-1", "TDS", "Q6H"; null = can't be read or as needed. */
function dosesPerDay(f){f=String(f||"").toUpperCase().replace(/\\./g,"").trim();if(/^[\\d½¼\\s.-]+$/.test(f)&&f.includes("-"))return f.split("-").filter(x=>x.trim()&&x.trim()!=="0").length;
 const q=f.match(/(?:Q|EVERY)\\s*(\\d+)\\s*H/)||f.match(/^(\\d+)\\s*(?:TH|HRLY|HOURLY|-HOURLY)/);if(q)return Math.round(24/q[1]);return {OD:1,HS:1,STAT:1,BD:2,BID:2,TDS:3,TID:3,QID:4,QDS:4}[f.split(" ")[0]]||null}
const PAEDRE={paracet:/paracetamol/,ibu:/ibuprofen/,amox:/amoxicillin/,azith:/azithromycin/,cefix:/cefixime/,ondan:/ondansetron/,cetir:/cetirizine/,dom:/domperidone/};
const PAED_AVOID=[[/aspirin/,16,"Aspirin under 16 years: Reye's syndrome."],[/quinolone|ciprofloxacin|levofloxacin|ofloxacin|norfloxacin/,18,"Fluoroquinolones in children: use only if no alternative."],[/doxycycline|tetracycline/,8,"Tetracyclines under 8 years: teeth staining."],[/codeine|tramadol/,12,"Codeine / tramadol under 12 years: breathing depression."],[/promethazine/,2,"Promethazine under 2 years: fatal breathing depression."],[/loperamide/,6,"Loperamide in young children: avoid."],[/nimesulide/,12,"Nimesulide is banned under 12 years in India."],[/metoclopramide/,1,"Metoclopramide in infants: avoid."]];
const OLD_AVOID=[[DCLS.benzo,"Benzodiazepines in the elderly: falls, confusion (Beers)."],[/amitriptyline|chlorpheniramine|promethazine|hydroxyzine|diphenhydramine|dicyclomine/,"Strongly anticholinergic: confusion, retention, falls (Beers)."],[/glibenclamide/,"Glibenclamide in the elderly: prolonged hypoglycaemia; prefer gliclazide."],[DCLS.nsaid,"NSAIDs in the elderly: GI bleed and kidney injury; add PPI or avoid."]];
const HEP={/* drugs to avoid or reduce in liver disease */ metf:"Metformin: lactic acidosis in liver failure.",nsaid:"NSAIDs: bleeding and kidney injury in cirrhosis.",paracet:"Paracetamol: keep at 2 g a day or less in liver disease.",statin:"Statins: avoid in active liver disease.",benzo:"Benzodiazepines: can precipitate encephalopathy.",opioid:"Opioids: lower dose, encephalopathy risk.",mtx:"Methotrexate: hepatotoxic.",azole:"Azole antifungals: hepatotoxic.",valp:"Valproate: hepatotoxic."};
function classesOf(g){g=String(g||"").toLowerCase();if(DCLS.nsaid.test(g))g+=" nsaid";return Object.keys(DCLS).filter(k=>DCLS[k].test(g))}
function egfrCalc(cr,age,sex){cr=+cr;age=+age;if(!cr||!age)return null;const f=/^f/i.test(sex||""),k=f?0.7:0.9,a=f?-0.241:-0.302;return Math.round(142*Math.pow(Math.min(cr/k,1),a)*Math.pow(Math.max(cr/k,1),-1.2)*Math.pow(0.9938,age)*(f?1.012:1))}
function drugCheck(items,ctx){const out=[],add=(sev,kind,msg)=>{if(!out.some(o=>o.msg===msg))out.push({sev,kind,msg})};
 const L=items.map(i=>({name:[i.generic,i.strength].filter(Boolean).join(" "),g:canonDrug(i.generic).replace(/^(tab|tablet|cap|capsule|syp|syrup|inj|injection|susp|drops?)\\.?\\s+/,""),c:classesOf(canonDrug(i.generic)),i}));
 // duplicates
 const seen={};L.forEach(x=>{const k=x.g.replace(/\\s+\\d.*$/,"");if(k&&seen[k])add("Moderate","Duplicate",x.i.generic+" is prescribed twice.");seen[k]=1});
 ["ppi","nsaid","statin","acei","arb","bb","benzo","opioid","su"].forEach(c=>{const h=L.filter(x=>x.c.includes(c));if(h.length>1&&!(c==="nsaid"&&h.every(x=>DCLS.aspirin.test(x.g))))add("Moderate","Duplicate","Two drugs of the same group: "+h.map(x=>x.i.generic).join(" + "))});
 // interactions
 for(let a=0;a<L.length;a++)for(let b=a+1;b<L.length;b++)for(const [p,q,sev,msg] of DDI){if(p==="nsaid"&&q==="anticoag"&&DCLS.aspirin.test(L[a].g+L[b].g)&&!/warfarin|apixaban|rivaroxaban|dabigatran|heparin|enoxaparin|acenocoumarol/.test(L[a].g+L[b].g))continue;
  if((L[a].c.includes(p)&&L[b].c.includes(q))||(L[a].c.includes(q)&&L[b].c.includes(p))){if(p==="nsaid"&&(q==="nsaid")) continue;add(sev,"Interaction",L[a].i.generic+" + "+L[b].i.generic+": "+msg)}}
 const tw=L.some(x=>x.c.includes("nsaid")&&!DCLS.aspirin.test(x.g))&&L.some(x=>x.c.includes("acei")||x.c.includes("arb"))&&L.some(x=>x.c.includes("loop")||x.c.includes("thz"));if(tw)add("Major","Interaction","Triple whammy: NSAID + ACE inhibitor/ARB + diuretic. High risk of acute kidney injury.");
 // allergy
 L.forEach(x=>{const h=allergyOf(x.i.generic||"",ctx.allergy||"");if(h)add(h[0],"Allergy",h[1])});
 // kidney
 const e=ctx.egfr;if(e!=null){L.forEach(x=>Object.entries(RENAL).forEach(([c,[hard,soft,msg]])=>{if(x.c.includes(c)&&e<soft)add(e<hard?"Major":"Moderate","Kidney","eGFR "+e+": "+msg)}))}
 if(ctx.k>5.5)L.forEach(x=>{if(["acei","arb","ksp","kcl"].some(c=>x.c.includes(c)))add("Major","Kidney","Potassium "+ctx.k+": "+x.i.generic+" raises potassium further.")});
 // liver
 if(ctx.liver)L.forEach(x=>Object.entries(HEP).forEach(([c,msg])=>{if(x.c.includes(c))add("Moderate","Liver",msg)}));
 // pregnancy
 if(ctx.pregnant)L.forEach(x=>{if(x.c.includes("teratogen"))add("Major","Pregnancy",x.i.generic+": avoid in pregnancy (harm to the baby).");if(x.c.includes("nsaid")&&!DCLS.aspirin.test(x.g))add("Major","Pregnancy",x.i.generic+": NSAIDs are avoided in pregnancy, especially after 20 weeks.");if(x.c.includes("quin")||x.c.includes("tetra")||x.c.includes("aminog"))add("Moderate","Pregnancy",x.i.generic+": avoid in pregnancy if there is an alternative.")});
 // age
 const age=parseFloat(ctx.age);if(age<18){PAED_AVOID.forEach(([re,lim,msg])=>{L.forEach(x=>{if(re.test(x.g)&&age<lim)add("Major","Child",msg)})});
  if(ctx.weight)L.forEach(x=>Object.entries(PAEDRE).forEach(([k,re])=>{if(re.test(x.g)){const [mgkg,txt,hi1,hiDay,cap]=PAED[k],w=+ctx.weight,R=n=>Math.round(n*10)/10,want=R(Math.min(mgkg*w,cap)),most=Math.min(hi1*w,cap),got=mgPerDose(x.i),n=dosesPerDay(x.i.frequency),adv=x.i.generic+": "+txt+" → about "+want+" mg per dose for "+w+" kg";
   if(got==null)add("Moderate","Child dose",adv+". The dose written could not be read in mg, so it was NOT checked. Write the strength and dose.");
   else if(got>most*1.1)add("Major","Child dose","TOO HIGH: "+adv+". Written: "+R(got)+" mg per dose, "+R(got/most)+" times the most allowed ("+R(most)+" mg).");
   else if(n&&got*n>hiDay*w*1.1)add("Major","Child dose","TOO MUCH IN A DAY: "+x.i.generic+" "+R(got)+" mg × "+n+" = "+R(got*n)+" mg a day. The most for "+w+" kg is "+R(hiDay*w)+" mg a day.");
   else add("Info","Child dose",adv+" (written: "+R(got)+" mg)")}}));
  else if(L.length)add("Moderate","Child dose","Child doses were NOT checked. Enter the child's weight in vitals for weight-based dose checks.")}
 if(age>=65)OLD_AVOID.forEach(([re,msg])=>L.forEach(x=>{if(re.test(x.g)||x.c.some(c=>DCLS[c]===re))add("Moderate","Elderly",msg)}));
 const rank={Major:0,Moderate:1,Minor:2,Info:3};return out.sort((a,b)=>rank[a.sev]-rank[b.sev])}
let DSCTX=null;
async function drugCtx(){const v=C.visit,p=C.patient||v.patient||{};const allergy=C.allergyAll??C.flags?.allergy??"";if(DSCTX&&DSCTX.vid===v.id&&!DSCTX.failed)return Object.assign(DSCTX,{allergy,age:p.age,sex:p.sex,weight:latestVitals().weight||((v.triage||{}).vitals||{}).weight||""});
 const vit=Object.assign({},(v.triage||{}).vitals||{});let vals=[],failed=false;try{vals=(await api("/api/hmis/labvalues",{visitId:v.id})).values||[]}catch{failed=true}
 const val=id=>{const r=vals.find(x=>x.ref===id);return r?parseFloat(r.value):null};
 const cr=val("creat");let egfr=val("egfr");if(egfr==null&&cr)egfr=egfrCalc(cr,p.age,p.sex);
 const txt=JSON.stringify([v.rx&&v.rx.dx,(v.work||{}).finalDx,(v.work||{}).provisional,v.complaints,p.notes]).toLowerCase();
 DSCTX={vid:v.id,failed,age:p.age,sex:p.sex,allergy,weight:latestVitals().weight||vit.weight||"",egfr,cr,k:val("k"),liver:/cirrho|hepatic failure|liver failure|chronic liver|hepatitis/.test(txt)||(val("alt")>200),pregnant:/^f/i.test(p.sex||"")&&/pregnan|antenatal|gravida|\\bpog\\b|\\bg\\d+p\\d/.test(txt)};return DSCTX}
const _paneMeds=paneMeds;
paneMeds=async function(){await _paneMeds();const pane=$("#pane"),pb=$(".panel .pb",pane);if(!pb)return;const ctx=await drugCtx();
 const box=document.createElement("div");box.id="dsafe";box.style.cssText="margin:10px 0";pb.insertBefore(box,$(".acts",pb));
 const items=()=>$$("#rb tr").map(tr=>{const o={};$$("[data-k]",tr).forEach(x=>o[x.dataset.k]=x.value.trim());return o}).filter(i=>i.generic);
 const draw=()=>{const L=drugCheck(items(),ctx),col={Major:"var(--red)",Moderate:"#b26a00",Minor:"var(--muted)",Info:"var(--accent)"};
  box.innerHTML='<div style="border:1px solid var(--line);border-radius:10px;padding:10px 12px;background:'+(L.some(x=>x.sev==="Major")?"#fff4f3":"#f6fbfa")+'"><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><b>Drug safety</b><span style="font-size:12px;color:var(--muted)">'+esc(["Age "+(ctx.age||"?"),ctx.sex,ctx.weight?ctx.weight+" kg":"",ctx.allergy?"Allergy: "+ctx.allergy:"No allergy recorded",ctx.egfr!=null?"eGFR "+ctx.egfr:"",ctx.pregnant?"Pregnant":"",ctx.liver?"Liver disease":""].filter(Boolean).join(" · "))+'</span><span style="flex:1"></span>'+(isDoc()?'<label style="font-size:12px;display:flex;gap:4px;align-items:center"><input type="checkbox" id="dspg"'+(ctx.pregnant?" checked":"")+'> Pregnant / breastfeeding</label><button class="btn" id="dsai" style="padding:4px 10px">Full check with AI</button>':"")+'</div>'+
  (L.length?'<ul style="margin:6px 0 0;padding-left:18px">'+L.map(x=>'<li style="margin:3px 0"><b style="color:'+col[x.sev]+'">'+esc(x.sev)+' · '+esc(x.kind)+'</b> '+esc(x.msg)+'</li>').join("")+'</ul>':'<p style="margin:6px 0 0;color:var(--green,#1a7f4b)">✓ No problems found by the built-in checks.</p>')+'<div id="dsaw"></div></div>';
  const pg=$("#dspg");pg&&(pg.onchange=()=>{ctx.pregnant=pg.checked;draw()});
  $("#dsai")&&($("#dsai").onclick=async()=>{const b=$("#dsai");b.disabled=true;b.textContent="Checking…";
   try{const j=await aiJson("You are a clinical pharmacist in an Indian hospital checking a prescription for safety. Patient: age "+(ctx.age||"?")+", "+(ctx.sex||"")+", weight "+(ctx.weight||"?")+" kg, allergy: "+(ctx.allergy||"none recorded")+", eGFR "+(ctx.egfr==null?"unknown":ctx.egfr)+", potassium "+(ctx.k==null?"unknown":ctx.k)+", pregnant: "+(ctx.pregnant?"yes":"no")+", liver disease: "+(ctx.liver?"yes":"no")+". Diagnosis: "+($("#dx")&&$("#dx").value||"")+".\\nPrescription: "+items().map(i=>[i.form,i.generic,i.strength,i.dose,i.frequency,i.duration].filter(Boolean).join(" ")).join("; ")+"\\nCheck interactions, allergy and cross-reactions, dose for age/weight/kidney/liver, duplicates, pregnancy, contraindications for the diagnosis, and Indian brand-generic confusion. Reply ONLY JSON {\\"safe\\":true,\\"problems\\":[{\\"severity\\":\\"Major|Moderate|Minor\\",\\"drug\\":\\"\\",\\"problem\\":\\"\\",\\"fix\\":\\"\\"}],\\"monitoring\\":[\\"\\"]}");
    $("#dsaw").innerHTML='<div class="aibox" style="margin-top:8px"><small>AI pharmacist check · for the doctor to decide</small>'+((j.problems||[]).length?'<ul>'+j.problems.map(x=>'<li><b>'+esc(x.severity||"")+' · '+esc(x.drug||"")+'</b>: '+esc(x.problem||"")+(x.fix?'<br><i>Fix:</i> '+esc(x.fix):"")+'</li>').join("")+'</ul>':'<p>No further problems found.</p>')+((j.monitoring||[]).length?'<p><b>Monitor:</b> '+esc(j.monitoring.join("; "))+'</p>':"")+'</div>'}catch(e){toast(e.message)}b.disabled=false;b.textContent="Full check with AI"})};
 draw();$("#rb").addEventListener("change",draw);$("#rb").addEventListener("input",()=>{clearTimeout(box._t);box._t=setTimeout(draw,600)});
 const add=$("#add");add&&add.addEventListener("click",()=>setTimeout(draw,50));
 // warn before sending a prescription with a major problem
 const snd=$("#snd");if(snd){const orig=snd.onclick;snd.onclick=async()=>{const m=drugCheck(items(),await drugCtx()).filter(x=>x.sev==="Major");if(m.length){const why=await askReason(m.map(x=>x.msg));if(!why)return;PASS={override:why,warnings:m.map(x=>x.msg)}}orig()}}};

// ---------- body diagram: tap to mark pain, swelling, wound, scar and more ----------
const BMT=[["Pain / tenderness","#d93025","●"],["Swelling / mass","#7b1fa2","◆"],["Wound / ulcer","#e65100","■"],["Scar","#455a64","✕"],["Rash / skin lesion","#c2185b","✱"],["Burn","#ff6f00","▲"],["Fracture / deformity","#1565c0","⬟"],["Incision / drain site","#00796b","✚"],["Numbness","#6d4c41","○"],["Other","#37474f","★"]];
const BODY_SVG=(view)=>'<g fill="#eef4f5" stroke="#7a9599" stroke-width="1.6"><circle cx="100" cy="34" r="24"/><rect x="90" y="56" width="20" height="16" rx="4"/><path d="M58 74 Q100 64 142 74 L146 150 Q140 200 136 236 L140 266 Q100 280 60 266 L64 236 Q60 200 54 150 Z"/><path d="M58 76 L36 120 L28 186 L20 248 L32 252 L44 190 L56 140 Z"/><path d="M142 76 L164 120 L172 186 L180 248 L168 252 L156 190 L144 140 Z"/><path d="M62 268 L98 274 L96 340 L92 400 L76 414 L70 400 L68 340 Z"/><path d="M138 268 L102 274 L104 340 L108 400 L124 414 L130 400 L132 340 Z"/></g>'+
 (view==="front"?'<g stroke="#b6c8cb" stroke-dasharray="3 3" fill="none"><path d="M62 150 H138 M62 185 H138 M62 220 H138 M83 150 V262 M117 150 V262"/><circle cx="100" cy="203" r="2.5" fill="#b6c8cb"/><path d="M84 100 Q92 112 100 100 Q108 112 116 100"/></g><text x="34" y="96" font-size="10" fill="#7a9599">R</text><text x="160" y="96" font-size="10" fill="#7a9599">L</text>':'<g stroke="#b6c8cb" stroke-dasharray="3 3" fill="none"><path d="M100 74 V262 M70 110 Q84 130 96 110 M130 110 Q116 130 104 110 M70 268 Q100 300 130 268"/></g><text x="34" y="96" font-size="10" fill="#7a9599">L</text><text x="160" y="96" font-size="10" fill="#7a9599">R</text>')+
 '<text x="100" y="428" text-anchor="middle" font-size="12" fill="#45595c" font-weight="600">'+(view==="front"?"Front":"Back")+'</text>';
function bodyRegion(view,x,y){const front=view==="front",right=front?x<100:x>100,S=right?"Right ":"Left ";
 if(y<58)return front?"Head / face":"Back of head";if(y<74)return front?"Neck (front)":"Back of neck";
 const inTorso=x>=56&&x<=144&&y<268;
 if(!inTorso&&y<258)return S+(y<150?"upper arm":y<195?"forearm":"hand / wrist");
 if(y>=268||(!inTorso&&y>=258)){if(y<300&&front&&x>=62&&x<=138)return S+"groin / inguinal region";if(y<300&&!front)return S+"gluteal region";return S+(y<345?"thigh":y<365?"knee":y<400?"leg":"ankle / foot")}
 if(front){if(y<150)return (S+"chest")+(y<92?" (infraclavicular)":"");const c=x<83?0:x<=117?1:2,r=y<185?0:y<220?1:2;const N=[["Right hypochondrium","Epigastrium","Left hypochondrium"],["Right lumbar","Umbilical region","Left lumbar"],["Right iliac fossa","Hypogastrium (suprapubic)","Left iliac fossa"]];return N[r][c]+(y>=250&&c!==1?" / inguinal":"")}
 if(y<150)return S+(Math.abs(x-100)<12?"upper back (spine)":"scapular region");if(y<220)return S+(Math.abs(x-100)<12?"lower thoracic spine":"loin / renal angle");return Math.abs(x-100)<14?"Lumbosacral spine":S+"lumbar region"}
let BMK=null,BMP=null;
function paneBody(){const v=C.visit;if(!BMK||BMK.vid!==v.id)BMK={vid:v.id,L:JSON.parse(JSON.stringify(v.bodyMap||[]))};BMP=null;
 $("#pane").innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,1.2fr) minmax(0,1fr)"><div class="panel"><h3>Body diagram <small>Tap where the finding is</small></h3><div class="pb"><div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px" id="bmt">'+BMT.map(([n,c,s],i)=>'<button class="btn" data-i="'+i+'" style="padding:4px 9px;font-size:12px'+(i===0?";outline:2px solid "+c:"")+'"><span style="color:'+c+'">'+s+'</span> '+esc(n)+'</button>').join("")+'</div><div style="display:flex;gap:8px;justify-content:center">'+["front","back"].map(w=>'<svg data-v="'+w+'" viewBox="0 0 200 436" style="width:48%;max-width:260px;cursor:crosshair;touch-action:manipulation;background:#fff;border:1px solid var(--line);border-radius:10px">'+BODY_SVG(w)+'<g class="mk"></g></svg>').join("")+'</div><div id="bmf"></div></div></div>'+
 '<div class="panel"><h3>Marked findings <small id="bmn"></small></h3><div class="pb"><div id="bml"></div><div class="acts"><button class="btn" id="bmpr">Print</button><button class="btn p" id="bmsv">Save diagram</button></div></div></div></div>';
 let type=0;$$("#bmt button").forEach(b=>b.onclick=()=>{type=+b.dataset.i;$$("#bmt button").forEach(x=>x.style.outline="");b.style.outline="2px solid "+BMT[type][1]});
 const draw=()=>{$$("svg[data-v]").forEach(s=>{const w=s.dataset.v;$(".mk",s).innerHTML=BMK.L.map((m,i)=>m.view!==w?"":'<g><circle cx="'+m.x+'" cy="'+m.y+'" r="'+(m.size==="Large"?11:m.size==="Small"?5:8)+'" fill="'+BMT[m.t][1]+'" fill-opacity=".28" stroke="'+BMT[m.t][1]+'" stroke-width="2"/><text x="'+m.x+'" y="'+(m.y+3.5)+'" text-anchor="middle" font-size="10" font-weight="700" fill="'+BMT[m.t][1]+'">'+(i+1)+'</text></g>').join("")+(BMP&&BMP.view===w?'<circle cx="'+BMP.x+'" cy="'+BMP.y+'" r="9" fill="none" stroke="#000" stroke-dasharray="3 2"/>':"")});
  $("#bmn").textContent=BMK.L.length?BMK.L.length+" marked":"";
  $("#bml").innerHTML=BMK.L.length?'<table><tbody>'+BMK.L.map((m,i)=>'<tr><td><b style="color:'+BMT[m.t][1]+'">'+(i+1)+'</b></td><td><b>'+esc(BMT[m.t][0])+'</b> · '+esc(m.region)+(m.size?' · '+esc(m.size):"")+(m.note?'<br><small>'+esc(m.note)+'</small>':"")+'</td><td><button class="btn" data-del="'+i+'" style="padding:2px 8px">✕</button></td></tr>').join("")+'</tbody></table>':'<div class="empty">Nothing marked yet.</div>';
  $$("#bml [data-del]").forEach(b=>b.onclick=()=>{BMK.L.splice(+b.dataset.del,1);draw()})};
 $$("svg[data-v]").forEach(s=>s.onclick=(e)=>{const pt=s.createSVGPoint();pt.x=e.clientX;pt.y=e.clientY;const q=pt.matrixTransform(s.getScreenCTM().inverse());const x=Math.round(q.x),y=Math.round(q.y);if(y>420)return;
  BMP={view:s.dataset.v,x,y};const reg=bodyRegion(BMP.view,x,y);draw();
  $("#bmf").innerHTML='<div style="border:1px solid var(--line);border-radius:10px;padding:10px;margin-top:10px"><b style="color:'+BMT[type][1]+'">'+esc(BMT[type][0])+'</b><div class="fr">'+fld("region","Site",{v:reg})+fld("size","Size",{opts:["","Small","Medium","Large"]})+'</div>'+fld("note","Details (size in cm, character, tenderness, discharge…)",{rows:2})+'<div class="acts"><button class="btn" id="bmx">Cancel</button><button class="btn p" id="bma">Add mark</button></div></div>';
  $("#bmx").onclick=()=>{BMP=null;$("#bmf").innerHTML="";draw()};
  $("#bma").onclick=()=>{const f=readForm($("#bmf"));BMK.L.push({view:BMP.view,x:BMP.x,y:BMP.y,t:type,region:f.region||reg,size:f.size||"",note:f.note||""});BMP=null;$("#bmf").innerHTML="";draw()}});
 draw();
 $("#bmsv").onclick=async()=>{try{await api("/api/doctor/visit/save",{id:v.id,patch:{bodyMap:BMK.L}});v.bodyMap=JSON.parse(JSON.stringify(BMK.L));toast("Body diagram saved")}catch(e){toast(e.message)}};
 $("#bmpr").onclick=()=>{const p=C.patient||v.patient||{};const svgs=$$("svg[data-v]").map(s=>s.outerHTML.replace(/style="[^"]*"/,'style="width:48%"')).join("");modal('<div class="rep"><h2>Body diagram</h2><p><b>'+esc(p.name||"")+'</b> · '+esc(p.id||"")+' · '+new Date().toLocaleDateString("en-GB")+'</p><div style="display:flex;gap:8px">'+svgs+'</div><ol>'+BMK.L.map(m=>'<li><b>'+esc(BMT[m.t][0])+'</b>: '+esc(m.region)+(m.size?", "+esc(m.size):"")+(m.note?" · "+esc(m.note):"")+'</li>').join("")+'</ol></div>')}}
function bodyText(v){return (v.bodyMap||[]).map((m,i)=>(i+1)+". "+BMT[m.t][0]+" at "+m.region+(m.size?" ("+m.size+")":"")+(m.note?": "+m.note:"")).join("; ")}

// ---------- voice to case sheet: speak, transcribe (Tamil, English and more), AI structures the note ----------
let VREC=null,VFILL=null;
function paneVoice(){const v=C.visit,t=TPL[TP],keys=[...t.f,...t.f2];
 $("#pane").innerHTML='<div class="panel"><h3>Voice to case sheet <small>Speak the history and examination; AI writes the note</small></h3><div class="pb"><div class="fr"><label class="f">Language spoken<select id="vl"><option value="">Auto (Tamil / English mixed)</option><option value="ta">Tamil</option><option value="en">English</option><option value="hi">Hindi</option><option value="te">Telugu</option><option value="ml">Malayalam</option><option value="kn">Kannada</option></select></label><label class="f">Note template<select id="vt">'+Object.keys(TPL).map(k=>'<option'+(k===TP?" selected":"")+'>'+esc(k)+'</option>').join("")+'</select></label></div>'+
 '<div style="display:flex;gap:10px;align-items:center;margin:8px 0"><button class="btn p" id="vr" style="font-size:16px;padding:10px 18px">🎙 Start recording</button><span id="vtm" style="font-variant-numeric:tabular-nums;color:var(--muted)"></span><span style="flex:1"></span><label class="btn" style="cursor:pointer">Upload audio<input type="file" id="vu" accept="audio/*" style="display:none"></label></div>'+
 '<p style="font-size:12px;color:var(--muted);margin:0 0 8px">Tip: say the patient\\'s complaints, history, examination findings, diagnosis and plan in any order. Up to 10 minutes. The recording is sent to the AI service for transcription; it is not stored.</p>'+
 '<label class="f">Transcript (you can correct it)<textarea id="vtx" rows="7" placeholder="The transcript appears here. You can also type or paste dictation.">'+esc(v.voice&&v.voice.text||"")+'</textarea></label><div class="acts"><button class="btn p" id="vs">Make case sheet with AI</button></div><div id="vo"></div></div></div>';
 $("#vt").onchange=e=>{TP=e.target.value};
 const tick=()=>{if(!VREC)return;const s=Math.round((Date.now()-VREC.t0)/1000);$("#vtm")&&($("#vtm").textContent="● "+Math.floor(s/60)+":"+String(s%60).padStart(2,"0"));if(s>=600)stop();else VREC.tm=setTimeout(tick,500)};
 const send=async(blob)=>{$("#vtm").textContent="Transcribing…";try{const b64=await new Promise((ok,no)=>{const r=new FileReader();r.onload=()=>ok(String(r.result).split(",")[1]||"");r.onerror=()=>no(new Error("Could not read the audio"));r.readAsDataURL(blob)});const j=await api("/api/ai/transcribe",{audio:b64,mime:blob.type||"audio/webm",lang:$("#vl").value,visitId:v.id});const tx=$("#vtx");tx.value=(tx.value.trim()?tx.value.trim()+"\\n":"")+j.text;$("#vtm").textContent="Done · "+j.text.split(/\\s+/).length+" words"}catch(e){$("#vtm").textContent="";toast(e.message)}};
 const stop=()=>{if(!VREC)return;clearTimeout(VREC.tm);VREC.mr.stop();VREC.stream.getTracks().forEach(x=>x.stop());$("#vr").textContent="🎙 Start recording"};
 $("#vr").onclick=async()=>{if(VREC){stop();return}
  if(!navigator.mediaDevices||!window.MediaRecorder)return toast("Recording is not supported here. Upload an audio file instead.");
  try{const stream=await navigator.mediaDevices.getUserMedia({audio:true});const mime=["audio/webm;codecs=opus","audio/webm","audio/mp4","audio/ogg"].find(m=>MediaRecorder.isTypeSupported&&MediaRecorder.isTypeSupported(m))||"";const mr=new MediaRecorder(stream,mime?{mimeType:mime,audioBitsPerSecond:24000}:{}),ch=[];
   mr.ondataavailable=e=>e.data.size&&ch.push(e.data);mr.onstop=()=>{const blob=new Blob(ch,{type:mr.mimeType||"audio/webm"});VREC=null;send(blob)};mr.start(1000);VREC={mr,stream,t0:Date.now()};$("#vr").textContent="■ Stop and transcribe";tick()}catch(e){toast("Microphone permission is needed: "+e.message)}};
 $("#vu").onchange=e=>{const f=e.target.files[0];if(!f)return;if(f.size>20e6)return toast("Audio file is too large (max 20 MB)");send(f)};
 $("#vs").onclick=async()=>{const tx=$("#vtx").value.trim();if(tx.length<20)return toast("Record or type the dictation first");const b=$("#vs");b.disabled=true;b.textContent="Writing the case sheet…";const t=TPL[TP],ks=[...t.f,...t.f2],p=C.patient||v.patient||{};
  try{const j=await aiJson("You are a medical scribe for a doctor in India. Turn the doctor's dictation (may mix Tamil and English, may be out of order) into a clean case sheet in English. Do not invent anything that was not said; leave a field empty if not mentioned. Patient: "+(p.age||"?")+" y "+(p.sex||"")+".\\nDictation:\\n"+tx.slice(0,12000)+"\\n\\nReply ONLY JSON: {\\"fields\\":{"+ks.map(([k,l])=>JSON.stringify(k)+":\\"\\"").join(",")+"},\\"fieldLabels\\":"+JSON.stringify(Object.fromEntries(ks.map(([k,l])=>[k,l])))+",\\"checks\\":[\\"exact checklist items that were said, from: "+t.ck.map(([g,it])=>it.join("|")).join("|").slice(0,1500)+"\\"],\\"vitals\\":{\\"temp\\":\\"\\",\\"pulse\\":\\"\\",\\"bp\\":\\"\\",\\"rr\\":\\"\\",\\"spo2\\":\\"\\",\\"weight\\":\\"\\",\\"rbs\\":\\"\\"},\\"diagnosis\\":\\"\\",\\"medicines\\":[{\\"form\\":\\"Tab\\",\\"generic\\":\\"\\",\\"strength\\":\\"\\",\\"dose\\":\\"\\",\\"frequency\\":\\"1-0-1\\",\\"timing\\":\\"After food\\",\\"duration\\":\\"5 days\\"}],\\"investigations\\":[\\"\\"],\\"advice\\":[\\"\\"],\\"reviewInDays\\":0}");
   delete j.fieldLabels;VFILL=j;await api("/api/doctor/visit/save",{id:v.id,patch:{voice:{text:tx,at:Date.now()}}}).catch(()=>{});v.voice={text:tx};
   const vit=Object.entries(j.vitals||{}).filter(([,x])=>x),meds=(j.medicines||[]).filter(m=>m.generic);
   $("#vo").innerHTML='<div class="aibox"><small>AI case sheet · check before saving</small>'+ks.filter(([k])=>j.fields&&j.fields[k]).map(([k,l])=>'<p><b>'+esc(l)+':</b> '+esc(j.fields[k])+'</p>').join("")+(vit.length?'<p><b>Vitals:</b> '+esc(vit.map(([k,x])=>k+" "+x).join(", "))+'</p>':"")+(j.diagnosis?'<p><b>Diagnosis:</b> '+esc(j.diagnosis)+'</p>':"")+(meds.length?'<p><b>Medicines:</b> '+esc(meds.map(m=>[m.form,m.generic,m.strength,m.dose,m.frequency,m.duration].filter(Boolean).join(" ")).join("; "))+'</p>':"")+((j.investigations||[]).filter(Boolean).length?'<p><b>Investigations said:</b> '+esc(j.investigations.filter(Boolean).join(", "))+'</p>':"")+
    '<div class="acts"><button class="btn p" id="vfa">Put into Assessment</button>'+(vit.length?'<button class="btn" id="vfv">Save vitals</button>':"")+(meds.length||j.diagnosis?'<button class="btn" id="vfm">Add to prescription</button>':"")+'</div></div>';
   $("#vfa").onclick=()=>{TAB="asmt";drawChart()};
   $("#vfv")&&($("#vfv").onclick=async()=>{try{await api("/api/hmis/vitals",{visitId:v.id,vitals:Object.fromEntries(vit),note:"From voice dictation"});toast("Vitals saved")}catch(e){toast(e.message)}});
   $("#vfm")&&($("#vfm").onclick=()=>addToRx(meds,(j.advice||[]).filter(Boolean),+j.reviewInDays||0,"",j.diagnosis||""))}catch(e){toast(e.message)}
  b.disabled=false;b.textContent="Make case sheet with AI"}}
const _paneAssessment=paneAssessment;
paneAssessment=function(){_paneAssessment();if(!VFILL)return;const j=VFILL;VFILL=null;let n=0;
 Object.entries(j.fields||{}).forEach(([k,x])=>{const t=$('#pane textarea[name="'+k+'"]');if(t&&x){t.value=t.value.trim()&&!t.value.includes(x)?t.value.trim()+"\\n"+x:x;n++}});
 (j.checks||[]).forEach(c=>{const i=$$('#pane input[data-g]').find(x=>x.value.toLowerCase()===String(c).toLowerCase());if(i){i.checked=true;const d=i.closest("details");d&&d.dispatchEvent(new Event("change"))}});
 const icd=$("#icd");if(icd&&j.diagnosis&&!icd.value)icd.value=j.diagnosis;toast(n+" section(s) filled from dictation. Check, then Save note.")};

// ---------- WhatsApp to patients: prescription, reports ready, discharge summary, health card ----------
async function clinicName(){return (CLIN&&CLIN.name)||"Rx Clinic"}
function portalLine(p){return "See your reports and prescriptions securely: "+location.origin+"/me (sign in with "+(p.card?"Health card ID "+p.card:"Patient ID "+(p.id||""))+" and a one-time code)."}
function waBtn(id,label){const b=document.createElement("button");b.className="btn";b.id=id;b.innerHTML='<span style="color:#25d366">●</span> '+label;return b}
const _paneMeds2=paneMeds;
paneMeds=async function(){await _paneMeds2();const acts=$("#pane .acts:last-of-type")||$("#pane .acts");if(!acts||$("#wrx"))return;const b=waBtn("wrx","WhatsApp");acts.insertBefore(b,acts.firstChild);
 b.onclick=async()=>{const v=C.visit,p=C.patient||v.patient||{},rx=v.rx||{},it=$$("#rb tr").map(tr=>{const o={};$$("[data-k]",tr).forEach(x=>o[x.dataset.k]=x.value.trim());return o}).filter(i=>i.generic);if(!it.length)return toast("Add medicines first");const cn=await clinicName();
  waSend(p.phone||v.patient?.phone,"*"+cn+"* · Prescription\\n"+p.name+" · "+new Date().toLocaleDateString("en-GB")+"\\n"+(($("#dx")||{}).value?"Diagnosis: "+$("#dx").value+"\\n":"")+"\\n"+it.map((i,n)=>(n+1)+". "+[i.form,i.generic,i.strength].filter(Boolean).join(" ")+" — "+[i.dose,i.frequency,i.timing,i.duration].filter(Boolean).join(", ")+(i.instructions?" ("+i.instructions+")":"")).join("\\n")+(($("#adv")||{}).value?"\\n\\nAdvice:\\n"+$("#adv").value:"")+(($("#rvd")||{}).value?"\\n\\nReview on "+dt($("#rvd").value):"")+"\\n\\n"+portalLine(p))}};
const _paneResultsWa=paneResults;
paneResults=function(){_paneResultsWa();const pane=$("#pane");if($("#wrs"))return;const p=C.patient||C.visit.patient||{},done=(C.orders||[]).filter(o=>o.status==="reported");if(!done.length)return;
 const bar=document.createElement("div");bar.className="acts";bar.style.margin="0 0 10px";const b=waBtn("wrs","Tell patient reports are ready");bar.appendChild(b);pane.insertBefore(bar,pane.firstChild);
 b.onclick=async()=>{const cn=await clinicName();waSend(p.phone||C.visit.patient?.phone,"*"+cn+"*\\nDear "+p.name+", your reports are ready: "+done.map(o=>o.test).join(", ")+".\\n"+portalLine(p)+"\\nPlease show them to your doctor.")}};
const _ipDischarge=ipDischarge;
ipDischarge=function(){_ipDischarge();const a=IPD.admission,acts=$("#pane .acts");if(!acts||$("#wds")||!a.dischargeSummary)return;const b=waBtn("wds","WhatsApp summary");acts.insertBefore(b,acts.firstChild);
 b.onclick=async()=>{const f=readForm($("#ds")),p=IPD.patient||a.patient||{},cn=await clinicName();waSend(p.phone,"*"+cn+"* · Discharge summary\\n"+p.name+" · "+a.no+"\\n\\nDiagnosis: "+(f["Final diagnosis"]||"")+(f["Procedures done"]?"\\nProcedure: "+f["Procedures done"]:"")+"\\n\\nMedicines:\\n"+(f["Medicines on discharge"]||"")+"\\n\\nAdvice:\\n"+(f["Advice"]||"")+(f["Review"]?"\\n\\nReview: "+f["Review"]:"")+"\\n\\n"+portalLine(p))}};

// ---------- insurance: CMCHIS, PM-JAY, TN elderly scheme and private insurers / TPAs ----------
// Scheme rules change often; these are a guide (checked Dec 2026). The desk must confirm on the official portal.
const ELIG_SCHEMES=[
 {id:"cmchis",name:"CMCHIS (Tamil Nadu)",cover:"₹5 lakh per family per year, floater (an increase to ₹25 lakh was announced in Aug 2026; follow the official order)",check:"https://www.cmchistn.com",help:"1800 425 3993",
  docs:["CMCHIS card / e-card or family ration card","Aadhaar of the patient","Income certificate from VAO (₹1.2 lakh or less), if no card","Photo of the patient at admission (for pre-auth)","Doctor's notes, investigation reports supporting the diagnosis"],
  rule:a=>a.tn!=="no"?(a.refugee==="yes"?["yes","Sri Lankan Tamil refugee in a camp: no income limit."]:a.disabled==="yes"?["yes","A differently-abled family member: no income limit."]:a.cmcCard==="yes"?["yes","Has a CMCHIS card / is enrolled."]:a.income!==""&&+a.income<=120000?["likely","Family income ₹"+(+a.income).toLocaleString("en-IN")+" is within ₹1.2 lakh. Needs enrolment (VAO income certificate, ration card) if not enrolled."]:a.income!==""?["no","Family income is above ₹1.2 lakh."]:["check","Ask the family income, ration card and CMCHIS card."]):["no","Only for Tamil Nadu residents (and SL refugees in TN camps)."]},
 {id:"pmjay",name:"PM-JAY (Ayushman Bharat)",cover:"₹5 lakh per family per year; every person 70+ gets a separate ₹5 lakh (Ayushman Vay Vandana card). In Tamil Nadu PM-JAY runs together with CMCHIS.",check:"https://beneficiary.nha.gov.in",help:"14555",
  docs:["Ayushman card / Ayushman Vay Vandana card (70+)","Aadhaar (eKYC at the Arogya Mitra desk)","Ration card if asked","Clinical notes and reports for pre-auth"],
  rule:a=>+a.age>=70?["yes","Age "+a.age+": every citizen 70+ is eligible regardless of income (Vay Vandana card, Aadhaar eKYC)."]:a.pmjayCard==="yes"?["yes","Has an Ayushman card."]:a.secc==="yes"?["likely","Family is in the SECC / PM-JAY list; make the card with Aadhaar eKYC."]:["check","Check the family on the beneficiary portal (Aadhaar / ration card / mobile)."]},
 {id:"tnelder",name:"CM's Elderly Health Insurance (Tamil Nadu)",cover:"For TN residents 70+ without an income limit: ₹5 lakh per family per year, more for high-cost procedures (announced Aug 2026; confirm the official order)",check:"https://www.cmchistn.com",help:"1800 425 3993",
  docs:["Aadhaar showing age 70+","Proof of Tamil Nadu residence (ration card / voter ID)","Clinical notes and reports"],
  rule:a=>a.tn==="no"?["no","Only for Tamil Nadu residents."]:+a.age>=70?["likely","Age "+a.age+", TN resident: check enrolment under the elderly scheme."]:a.age?["no","Only for 70 years and above."]:["check","Enter the age."]},
 {id:"cghs",name:"CGHS / ECHS / ESI",cover:"Central government staff and pensioners (CGHS), ex-servicemen (ECHS), insured workers (ESI). Only at hospitals empanelled with them.",check:"https://cghs.mohfw.gov.in",help:"1800 208 8900",docs:["CGHS / ECHS card or ESI e-pehchan card","Referral letter from the dispensary / polyclinic (non-emergency)"],
  rule:a=>a.govt==="yes"?["likely","Check the card and referral; the hospital must be empanelled."]:["no",""]}];
const INSURERS=["Star Health","Niva Bupa","Care Health","HDFC ERGO","ICICI Lombard","Bajaj General","Tata AIG","Aditya Birla Health","ManipalCigna","SBI General","New India Assurance","United India","Oriental","National Insurance","Reliance General","Universal Sompo","Generali Central","IFFCO Tokio","Cholamandalam MS","Royal Sundaram","Zurich Kotak","Go Digit","Acko","Galaxy Health","Narayana Health Insurance"];
const TPAS=["Medi Assist","MDIndia","Paramount","FHPL (Family Health Plan)","Health India","Vidal Health","Raksha","Ericson","Heritage Health","Safeway","Genins India","Park Mediclaim","Vision Digital","Good Health","East West","Anyuta","Health Insurance TPA of India"];
const PRIV_DOCS=["Insurance card / e-card and policy number","Photo ID (Aadhaar / PAN) of the patient and of the proposer","Pre-authorisation form (Part C) signed by the treating doctor and the patient","Doctor's admission notes: complaints with duration, findings, provisional diagnosis, planned treatment, expected stay and cost","Investigation reports supporting the diagnosis","Past history of related illness (for waiting periods and pre-existing disease)","For accidents: MLC / FIR copy if registered","Estimate as per the hospital tariff"];
function eligibilityUI(mb){mb.innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,1fr) minmax(0,1.3fr)"><div class="panel"><h3>Check eligibility</h3><div class="pb" id="ef"><div class="fr">'+fld("pid","Patient ID, health card or mobile")+'<button class="btn" id="el" style="align-self:end">Find</button></div><div id="ep" class="m" style="margin-bottom:6px"></div><div class="fr">'+fld("age","Age")+fld("tn","Tamil Nadu resident",{opts:["yes","no"]})+'</div><div class="fr">'+fld("income","Family income per year (₹)")+fld("cmcCard","Has CMCHIS card",{opts:["","yes","no"]})+'</div><div class="fr">'+fld("pmjayCard","Has Ayushman card",{opts:["","yes","no"]})+fld("secc","In PM-JAY (SECC) list",{opts:["","yes","no","not known"]})+'</div><div class="fr">'+fld("disabled","Differently-abled family member",{opts:["","yes","no"]})+fld("refugee","SL Tamil refugee in a TN camp",{opts:["","yes","no"]})+'</div><div class="fr">'+fld("govt","CGHS / ECHS / ESI member",{opts:["","yes","no"]})+fld("insurer","Private insurer",{opts:[""].concat(INSURERS)})+'</div><div class="fr">'+fld("tpa","TPA",{opts:[""].concat(TPAS)})+fld("policyNo","Policy / card number")+'</div>'+fld("procedure","Planned treatment / procedure",{ph:"e.g. Laparoscopic cholecystectomy"})+
 '<div class="acts"><button class="btn p" id="ec">Check</button></div></div></div><div class="panel"><h3>Result <small>confirm on the official portal before admission</small></h3><div class="pb" id="er"><div class="empty">Fill in and press Check.</div></div></div></div>';
 let P=null;
 $("#el").onclick=async()=>{try{const f=readForm($("#ef"));P=await findPatient(f.pid);$("#ep").innerHTML='<b>'+esc(P.name)+'</b> · '+esc(P.id)+(P.card?' · '+esc(P.card):"")+' · '+esc([P.age?P.age+" y":"",P.sex].filter(Boolean).join(" "))+(P.aadhaar?' · Aadhaar '+esc(P.aadhaar):' · <span style="color:var(--red)">no Aadhaar on file</span>');$('#ef [name=age]').value=P.age||"";
  try{const pol=(await api("/api/rec/list",{coll:"policies",where:{patientId:P.id}})).items[0];if(pol){if(pol.insurer)$('#ef [name=insurer]').value=pol.insurer;if(pol.tpa)$('#ef [name=tpa]').value=pol.tpa;$('#ef [name=policyNo]').value=pol.policyNo||"";if(/cmchis/i.test(pol.scheme||""))$('#ef [name=cmcCard]').value="yes";if(/pm-?jay|ayushman/i.test(pol.scheme||""))$('#ef [name=pmjayCard]').value="yes"}}catch{}}catch(e){toast(e.message)}};
 $("#ec").onclick=()=>{const a=readForm($("#ef"));const col={yes:"var(--green,#1a7f4b)",likely:"#0f5f6b",check:"#b26a00",no:"var(--muted)"},lab={yes:"Eligible",likely:"Likely eligible",check:"Needs checking",no:"Not eligible"};
  const rows=ELIG_SCHEMES.map(s=>{const [st,why]=s.rule(a);return {s,st,why}}).filter(x=>!(x.s.id==="cghs"&&x.st==="no"));
  const priv=a.insurer?'<div class="note" style="margin-top:8px"><h5>'+esc(a.insurer)+(a.tpa?' · via '+esc(a.tpa):"")+(a.policyNo?' · '+esc(a.policyNo):"")+'</h5><p>Cashless: send the pre-authorisation through the TPA / insurer portal. Under IRDAI\\'s 2024 master circular insurers should decide cashless requests within 1 hour and the final discharge within 3 hours.</p><p><b>Documents</b></p><ul>'+PRIV_DOCS.map(d=>'<li>'+esc(d)+'</li>').join("")+'</ul><p class="m">Check waiting periods, room-rent limit, co-pay, sub-limits and exclusions in the policy before admission.</p></div>':"";
  $("#er").innerHTML=rows.map(({s,st,why})=>'<div class="note" style="margin-bottom:8px;border-left:4px solid '+col[st]+'"><h5>'+esc(s.name)+' · <span style="color:'+col[st]+'">'+lab[st]+'</span></h5><p>'+esc(why)+'</p><p class="m">'+esc(s.cover)+'</p>'+(st!=="no"?'<p><b>Bring</b></p><ul>'+s.docs.map(d=>'<li>'+esc(d)+'</li>').join("")+'</ul><p class="m">Confirm at <a href="'+s.check+'" target="_blank" rel="noopener">'+s.check.replace("https://","")+'</a> · helpline '+esc(s.help)+'</p>':"")+'</div>').join("")+priv+
  '<div class="acts"><button class="btn" id="epa">Draft pre-auth notes with AI</button><button class="btn p" id="esv">Save as patient policy</button></div><div id="epw"></div>';
  $("#esv").onclick=async()=>{if(!P)return toast("Find the patient first");const best=rows.find(r=>r.st==="yes"||r.st==="likely");const scheme=a.insurer?"Private":best?best.s.name:"";try{await api("/api/rec/save",{coll:"policies",item:{patientId:P.id,patientName:P.name,phone:P.phone,scheme,insurer:a.insurer||(best?best.s.name:""),tpa:a.tpa,policyNo:a.policyNo,sumInsured:0}});toast("Saved to patient policies")}catch(e){toast(e.message)}};
  $("#epa").onclick=async()=>{if(!P)return toast("Find the patient first");const b=$("#epa");b.disabled=true;b.textContent="Writing…";
   try{const g=await api("/api/patients/get",{id:P.id});const h=(g.visits||[]).slice(0,3).map(v=>v.date+": "+(v.diagnosis||v.complaint||"")+"; tests: "+(v.reports||[]).filter(r=>r.result).map(r=>r.test+" "+r.result+(r.impression?" ("+r.impression+")":"")).join("; ")).join("\\n");
    const j=await aiJson("You help a hospital in Tamil Nadu write the clinical part of a cashless pre-authorisation request for "+(a.insurer||rows.filter(r=>r.st!=="no").map(r=>r.s.name).join(" / ")||"insurance")+". Write only what the records support; mark anything missing as [to fill]. Patient "+(a.age||P.age||"?")+" y "+(P.sex||"")+". Planned: "+(a.procedure||"[to fill]")+".\\nRecent records:\\n"+h+"\\nReply ONLY JSON {\\"presentingComplaints\\":\\"\\",\\"duration\\":\\"\\",\\"findings\\":\\"\\",\\"provisionalDiagnosis\\":\\"\\",\\"icd10\\":\\"\\",\\"proposedTreatment\\":\\"\\",\\"justification\\":\\"why admission / surgery is needed now\\",\\"investigationsAttached\\":[\\"\\"],\\"expectedStayDays\\":0,\\"packageHint\\":\\"the likely scheme package name to search for in the package list, not a code or rate\\",\\"missing\\":[\\"\\"]}");
    const rowsH=[["Presenting complaints",j.presentingComplaints],["Duration",j.duration],["Findings",j.findings],["Provisional diagnosis",j.provisionalDiagnosis+(j.icd10?" ("+j.icd10+")":"")],["Proposed treatment",j.proposedTreatment],["Justification",j.justification],["Investigations attached",(j.investigationsAttached||[]).filter(Boolean).join(", ")],["Expected stay",j.expectedStayDays?j.expectedStayDays+" days":""],["Package to look for",j.packageHint]];
    $("#epw").innerHTML='<div class="aibox"><small>AI draft · the treating doctor must check and sign</small>'+rowsH.filter(([,x])=>x).map(([k,x])=>'<p><b>'+esc(k)+':</b> '+esc(x)+'</p>').join("")+((j.missing||[]).filter(Boolean).length?'<p style="color:var(--red)"><b>Missing:</b> '+esc(j.missing.filter(Boolean).join("; "))+'</p>':"")+'<button class="btn" id="epc">Copy</button></div>';
    $("#epc").onclick=()=>{navigator.clipboard&&navigator.clipboard.writeText(rowsH.filter(([,x])=>x).map(([k,x])=>k+": "+x).join("\\n"));toast("Copied")}}catch(e){toast(e.message)}b.disabled=false;b.textContent="Draft pre-auth notes with AI"}}}
const _pageInsurance=pageInsurance;
pageInsurance=async function(){const T=[["claims","Claims"],["elig","Eligibility check"],["policies","Patient policies"],["corporates","Corporates"]];
 if(ITB==="elig"){$("#app").innerHTML=shell("Insurance desk",T,ITB);bindTabs(t=>{ITB=t;pageInsurance()});eligibilityUI($("#mb"));return}
 await _pageInsurance();const sub=$(".sub");if(sub&&!$('[data-tb="elig"]',sub)){const b=document.createElement("button");b.dataset.tb="elig";b.textContent="Eligibility check";const c=$('[data-tb="claims"]',sub);c?c.after(b):sub.appendChild(b);b.onclick=()=>{ITB="elig";pageInsurance()}}};

// ---------- printed prescription and reports: letterhead, Tamil dosing line, QR to the patient's reports ----------
const TA_TIME={"After food":"சாப்பிட்ட பின்","Before food":"சாப்பிடும் முன்","With food":"சாப்பாட்டுடன்","Empty stomach":"வெறும் வயிற்றில்","At bedtime":"தூங்கும் முன்","As needed":"தேவைப்படும் போது"};
function taFreq(f){const m=String(f||"").match(/^(\\d+(?:\\.\\d+)?|½)\\s*-\\s*(\\d+(?:\\.\\d+)?|½)\\s*-\\s*(\\d+(?:\\.\\d+)?|½)(?:\\s*-\\s*(\\d+(?:\\.\\d+)?|½))?$/);if(!m)return "";const L=["காலை","மதியம்","இரவு"];const parts=[m[1],m[2],m[3]].map((x,i)=>x!=="0"?L[i]+" "+x:"").filter(Boolean);if(m[4]&&m[4]!=="0")parts.push("இரவு (தூங்கும் முன்) "+m[4]);return parts.join(" · ")}
function letterhead(o){const c=CLIN||{},d=o.doctor||{},p=o.patient||{};const card=p.card||"",url=location.origin+"/me";
 return '<!doctype html><html><head><meta charset="utf-8">${BRAND_HEAD}<title>'+esc(o.title)+' · '+esc(p.name||"")+'</title><style>@page{size:A4;margin:12mm 12mm 14mm}*{box-sizing:border-box}body{font:13px/1.45 "Segoe UI",system-ui,sans-serif;color:#13282b;margin:0}'+
 '.lh{display:flex;gap:14px;align-items:center;border-bottom:3px solid #0f5f6b;padding-bottom:10px}.lg{width:54px;height:54px;border-radius:14px;background:#0f5f6b;color:#fff;display:grid;place-items:center;font:700 30px Georgia,serif}.cn{flex:1}.cn b{font:700 21px Georgia,serif;color:#0f5f6b;display:block}.cn small{color:#4a6366}.dr{text-align:right;font-size:12px}.dr b{font-size:14px}'+
 '.pt{display:grid;grid-template-columns:repeat(4,auto);gap:4px 18px;background:#f1f7f7;border-radius:8px;padding:8px 12px;margin:10px 0;font-size:12px}.pt span{color:#4a6366}.pt b{color:#13282b}'+
 'h2{font:700 15px system-ui;color:#0f5f6b;margin:12px 0 6px;text-transform:uppercase;letter-spacing:.06em}.rx{font:700 28px Georgia,serif;color:#0f5f6b;margin:4px 0}table{border-collapse:collapse;width:100%}th{background:#0f5f6b;color:#fff;font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.04em;padding:6px 8px;text-align:left}td{border-bottom:1px solid #d6e2e4;padding:7px 8px;vertical-align:top}tr:nth-child(even) td{background:#fafcfc}.ta{color:#4a6366;font-size:11.5px}'+
 '.flag{color:#c62828;font-weight:700}.ft{display:flex;gap:14px;align-items:flex-end;margin-top:22px;border-top:1px solid #d6e2e4;padding-top:10px}.qr svg{width:84px;height:84px}.ft .t{flex:1;font-size:11px;color:#4a6366}.sig{text-align:center;min-width:180px}.sig div{border-top:1px solid #13282b;margin-top:42px;padding-top:4px;font-size:12px}'+
 '.note{font-size:11px;color:#4a6366;margin-top:8px}@media print{.np{display:none}}@media screen{body{padding:18px;max-width:840px;margin:0 auto;background:#fff}}</style></head><body>'+
 '<div class="lh"><div class="lg">'+esc((c.name||"Rx")[0])+'</div><div class="cn"><b>'+esc(c.name||"Rx Clinic")+'</b><small>'+esc([c.address,c.phone&&"☎ "+c.phone].filter(Boolean).join(" · "))+'</small></div><div class="dr"><b>'+esc(d.name||"")+'</b><br>'+esc(d.qual||"")+(d.reg?'<br>Reg. No. '+esc(d.reg):"")+'</div></div>'+
 '<div class="pt"><span>Patient</span><b>'+esc(p.name||"")+'</b><span>Age / Sex</span><b>'+esc([p.age?p.age+" y":"",p.sex].filter(Boolean).join(" / "))+'</b><span>Patient ID</span><b>'+esc(p.id||"")+'</b><span>Date</span><b>'+new Date().toLocaleDateString("en-GB")+'</b>'+(card?'<span>Health card</span><b>'+esc(card)+'</b>':"")+(p.abha?'<span>ABHA</span><b>'+esc(p.abha)+'</b>':"")+(o.extra||"")+'</div>'+o.body+
 '<div class="ft"><div class="qr" id="qr"></div><div class="t">Scan to see your reports and prescriptions on your phone ('+esc(url.replace(/^https?:\\/\\//,""))+'). Sign in with '+(card?"your health card ID "+esc(card):"your Patient ID")+' and a one-time code.<br>'+esc(o.foot||"")+'</div>'+(o.sign===false?"":'<div class="sig"><div>'+esc(d.name||"Doctor")+'<br>Signature</div></div>')+'</div>'+
 '<div class="np" style="text-align:center;margin:18px"><button onclick="print()" style="padding:10px 22px;font-size:15px">Print</button></div>'+
 '<script src="/qr.js"><\\/script><script>try{var q=qrcode(0,"M");q.addData('+JSON.stringify(url+(card?"#c="+card:""))+');q.make();document.getElementById("qr").innerHTML=q.createSvgTag({cellSize:3,margin:0,scalable:true})}catch(e){}setTimeout(function(){print()},400)<\\/script></body></html>'}
function printDoc(html){const w=window.open("","_blank");if(!w)return toast("Allow pop-ups to print");w.document.open();w.document.write(html);w.document.close()}
function printRx(rx,p,v){const vit=(v&&v.triage&&v.triage.vitals)||{};const vt=[["bp","BP"],["pulse","Pulse"],["temp","Temp"],["spo2","SpO₂"],["weight","Wt"]].filter(([k])=>vit[k]).map(([k,l])=>l+" "+vit[k]).join(" · ");
 const body=(vt?'<p style="margin:0 0 4px"><b>Vitals:</b> '+esc(vt)+'</p>':"")+(rx.dx?'<p style="margin:0"><b>Diagnosis:</b> '+esc(rx.dx)+'</p>':"")+(C.flags&&C.flags.allergy?'<p class="flag" style="margin:4px 0 0">Allergy: '+esc(C.flags.allergy)+'</p>':"")+
 '<div class="rx">℞</div><table><thead><tr><th>#</th><th>Medicine</th><th>Dose</th><th>When</th><th>Days</th></tr></thead><tbody>'+(rx.items||[]).map((i,n)=>'<tr><td>'+(n+1)+'</td><td><b>'+esc([i.form,i.generic,i.strength].filter(Boolean).join(" "))+'</b>'+(i.instructions?'<br><span class="ta">'+esc(i.instructions)+'</span>':"")+'</td><td>'+esc(i.dose||"")+'</td><td>'+esc([i.frequency,i.timing].filter(Boolean).join(", "))+((taFreq(i.frequency)||TA_TIME[i.timing])?'<br><span class="ta">'+esc([taFreq(i.frequency),TA_TIME[i.timing]].filter(Boolean).join(" · "))+'</span>':"")+'</td><td>'+esc(i.duration||"")+'</td></tr>').join("")+'</tbody></table>'+
 ((rx.advice||[]).length?'<h2>Advice</h2><ul style="margin:0;padding-left:18px">'+rx.advice.map(a=>'<li>'+esc(a)+'</li>').join("")+'</ul>':"")+(rx.review?'<h2>Review</h2><p style="margin:0"><b>'+dt(rx.review)+'</b>'+(rx.reviewNote?' · '+esc(rx.reviewNote):"")+'</p>':"");
 printDoc(letterhead({title:"Prescription",patient:p,doctor:(v&&v.doctor&&v.doctor.name)?v.doctor:{name:ME.name,qual:ME.qual,reg:ME.reg},body,foot:"Take medicines only as written. Bring this prescription at your next visit."}))}
// ---- SRK Agents for Rx Clinic: second-opinion check and patient leaflet (AI support tab) ----
const _drawAIso=drawAI;
drawAI=function(){_drawAIso();const pane=$("#pane");if(!pane||!AIS)return;const isD=isDoc(),a=AIS.a,W=C.visit.work||{};
 if(AIS.so===undefined)AIS.so=W.secondOpinion||null;if(AIS.lf===undefined)AIS.lf=W.leaflet||null;if(!AIS.lfLang)AIS.lfLang=(W.leaflet&&W.leaflet.lang)||"English + Tamil";
 const li=x=>(x||[]).filter(Boolean).map(s=>'<li>'+esc(s)+'</li>').join("");
 const so=AIS.so,vk={keep:"grn",revise:"red",uncertain:"amb"},vt={keep:"Keep the diagnosis",revise:"Revise the diagnosis",uncertain:"Not settled yet"};
 let h='<div class="panel" id="sop"><h3>1b · Second opinion <small>a second AI argues against the diagnosis, a third weighs both · catches anchoring and can\\'t-miss diagnoses</small></h3><div class="pb">';
 if(!isD)h+='<div class="empty">Only a doctor can ask for a second opinion.</div>';
 else h+=(!a&&!AIS.dx?'<p class="m" style="margin:0 0 8px">Uses the provisional diagnosis from section 1, or the working diagnosis typed in section 2.</p>':"")+'<button class="btn p" id="ais"'+(AIS.busy?" disabled":"")+'>'+(AIS.busy==="s1"?"Challenger is reviewing…":AIS.busy==="s2"?"Judge is weighing…":so?"Check again":"Challenge this diagnosis")+'</button>';
 if(so){const j=so.judge||{},c=so.challenge||{};
  h+='<div class="aibox" style="margin-top:10px"><small>Verdict on "'+esc(so.dx||"")+'"</small><h4><span class="pill '+(vk[j.verdict]||"gry")+'">'+esc(vt[j.verdict]||j.verdict||"")+'</span> '+esc(j.diagnosis||"")+(j.confidence?' <small>· '+esc(j.confidence)+' confidence</small>':"")+'</h4><p>'+esc(j.reasoning||"")+'</p>'+(isD&&j.diagnosis&&j.verdict==="revise"?'<button class="btn" data-usedx="'+esc(j.diagnosis)+'">Use this diagnosis</button>':"")+'</div>';
  if((c.cantMiss||[]).length)h+='<h4 style="margin:12px 0 6px;color:var(--red)">Can\\'t-miss diagnoses to rule out</h4>'+c.cantMiss.map(d=>'<div class="aibox"><b>'+esc(d.diagnosis||"")+'</b><p style="margin:4px 0">'+esc(d.why||"")+'</p>'+(d.ruleOutWith?'<small>Rule out with: '+esc(d.ruleOutWith)+'</small>':"")+'</div>').join("");
  if((c.against||[]).length)h+='<h4 style="margin:12px 0 6px">Points against the diagnosis</h4><ul>'+li(c.against)+'</ul>';
  if((c.doesntFit||[]).length)h+='<h4 style="margin:12px 0 6px">Findings that don\\'t fit</h4><ul>'+li(c.doesntFit)+'</ul>';
  if((c.missing||[]).length)h+='<h4 style="margin:12px 0 6px">Missing history or examination</h4><ul>'+li(c.missing)+'</ul>';
  const kt=(j.keyTests||[]).filter(x=>x&&x.name);
  if(kt.length)h+='<h4 style="margin:12px 0 6px">Tests that would settle it</h4><table><thead><tr><th></th><th>Test</th><th>Why</th></tr></thead><tbody>'+kt.map((x,i)=>{const done=(C.orders||[]).some(o=>o.test.toLowerCase()===String(x.name).toLowerCase());return '<tr><td><input type="checkbox" data-sot="'+i+'"'+(done?" disabled checked":"")+'></td><td>'+esc(x.name)+(done?' <span class="pill grn">ordered</span>':"")+'</td><td>'+esc(x.why||"")+'</td></tr>'}).join("")+'</tbody></table>'+(isD?'<div class="acts" style="margin-top:8px"><button class="btn" id="soo">Order ticked tests</button></div>':"");
  if((j.safetyNet||[]).length)h+='<p style="color:var(--amber)"><b>Safety net:</b> '+esc(j.safetyNet.join("; "))+'</p>'}
 h+='</div></div>';
 const lf=AIS.lf,langs=["English + Tamil","Tamil","English"];
 h+='<div class="panel" id="lfp"><h3>4 · Patient leaflet <small>simple advice for this patient\\'s condition, to print or send on WhatsApp</small></h3><div class="pb">';
 if(isD)h+='<div class="fr"><label class="f">Language<select id="lfl">'+langs.map(l=>'<option'+(l===AIS.lfLang?" selected":"")+'>'+l+'</option>').join("")+'</select></label><button class="btn p" id="ail" style="align-self:end"'+(AIS.busy?" disabled":"")+'>'+(AIS.busy==="l"?"Writing…":lf?"Write again":"Write leaflet")+'</button></div>';
 else h+='<div class="empty">Only a doctor can write a leaflet.</div>';
 if(lf){h+='<div id="lfv" style="margin-top:10px">'+lfHtml(lf)+'</div><div class="acts" style="margin-top:8px"><button class="btn" id="lfpr">Print on letterhead</button><button class="btn" id="lfwa"><span style="color:#25d366">●</span> WhatsApp</button></div>'}
 h+='</div></div>';
 const box=document.createElement("div");box.innerHTML=h;
 const p2=[...pane.querySelectorAll(".panel")].find(x=>/2 · Treatment/.test(x.textContent));
 const sp=box.querySelector("#sop"),lp=box.querySelector("#lfp");
 const pl=[...pane.querySelectorAll(".panel")].pop();if(p2)pane.insertBefore(sp,p2);else pane.appendChild(sp);if(pl)pl.after(lp);else pane.appendChild(lp);setTimeout(()=>{const last=[...pane.querySelectorAll(".panel")].pop();if(last&&last!==lp&&lp.isConnected)last.after(lp)},0);
 const saveW=async(k,val)=>{const w=Object.assign({},C.visit.work||{});w[k]=val;C.visit.work=w;try{await api("/api/doctor/visit/save",{id:C.visit.id,patch:{work:w}})}catch(e){toast(e.message)}};
 $$("#sop [data-usedx]").forEach(b=>b.onclick=async()=>{AIS.dx=b.dataset.usedx;const w=Object.assign({},C.visit.work||{});w.provisional=AIS.dx;C.visit.work=w;try{await api("/api/doctor/visit/save",{id:C.visit.id,patch:{work:w}})}catch(e){toast(e.message)}toast("Provisional diagnosis: "+AIS.dx);drawAI()});
 $("#ais")&&($("#ais").onclick=async()=>{const dx=(($("#aidx")||{}).value||AIS.dx||(a&&a.provisional&&a.provisional.diagnosis)||"").trim();if(!dx)return toast("Type a working diagnosis in section 2 first");AIS.dx=dx;
  const ddx=a?(a.differentials||[]).map(d=>d.diagnosis+" ("+(d.likelihood||"")+")").join("; "):"";
  AIS.busy="s1";drawAI();
  try{const ch=await aiJson("You are a sceptical senior consultant giving a second opinion to a qualified doctor in an Indian OPD. Your job is to CHALLENGE the working diagnosis, not to agree with it. Use only the facts in the case; do not invent findings.\\n"+aiCase(true)+"\\nWorking diagnosis: "+dx+(ddx?"\\nDifferentials already considered: "+ddx:"")+"\\nList: the strongest points against the working diagnosis; dangerous can't-miss diagnoses that fit and must be ruled out (only ones that genuinely fit this case), each with the quickest test to rule it out; findings in the case that don't fit the working diagnosis; important history or examination that is missing.\\nReply with ONLY this JSON: {\\"against\\":[\\"\\"],\\"cantMiss\\":[{\\"diagnosis\\":\\"\\",\\"why\\":\\"\\",\\"ruleOutWith\\":\\"\\"}],\\"doesntFit\\":[\\"\\"],\\"missing\\":[\\"\\"]}");
   AIS.busy="s2";drawAI();
   const jd=await aiJson("You are an impartial senior physician-surgeon judging a disagreement about a diagnosis, for a qualified doctor who makes the final decision. Weigh the case, the working diagnosis and the challenge fairly: keep the diagnosis if the challenge is weak, revise it if the evidence points elsewhere, and say uncertain if tests are needed to decide.\\n"+aiCase(true)+"\\nWorking diagnosis: "+dx+"\\nChallenge from a second reviewer: "+JSON.stringify(ch)+"\\nGive: verdict, the diagnosis you would now work with, your confidence, short reasoning, the 1-4 tests that would settle it (available in a typical Indian clinic or district hospital), and safety-net advice (when to escalate or refer).\\nReply with ONLY this JSON: {\\"verdict\\":\\"keep|revise|uncertain\\",\\"diagnosis\\":\\"\\",\\"confidence\\":\\"high|moderate|low\\",\\"reasoning\\":\\"\\",\\"keyTests\\":[{\\"name\\":\\"\\",\\"why\\":\\"\\"}],\\"safetyNet\\":[\\"\\"]}");
   AIS.so={dx,challenge:ch,judge:jd,at:Date.now()};await saveW("secondOpinion",AIS.so)}catch(e){toast(e.message)}
  AIS.busy="";drawAI()});
 $("#soo")&&($("#soo").onclick=async()=>{const kt=(AIS.so.judge.keyTests||[]).filter(x=>x&&x.name);const tests=$$("[data-sot]").filter(c=>c.checked&&!c.disabled).map(c=>kt[+c.dataset.sot]?.name).filter(Boolean);if(!tests.length)return toast("Tick at least one test");
  try{const r=await api("/api/orders/create",{visitId:C.visit.id,tests});toast(r.created+" test(s) sent to lab and diagnostics");await chart(C.visit.id,true)}catch(e){toast(e.message)}});
 $("#lfl")&&($("#lfl").onchange=e=>{AIS.lfLang=e.target.value});
 $("#ail")&&($("#ail").onclick=async()=>{const v=C.visit,p=C.patient||v.patient||{},rx=v.rx||{};const dx=(($("#aidx")||{}).value||AIS.dx||rx.dx||"").trim();if(!dx)return toast("Enter the working diagnosis in section 2 first");AIS.dx=dx;
  const lang=AIS.lfLang,meds=(rx.items||[]).map(i=>i.generic).filter(Boolean).join(", "),proc=(AIS.t&&AIS.t.surgical&&AIS.t.surgical.recommended)?AIS.t.surgical.procedure:"";
  const want=lang==="English"?"en":lang==="Tamil"?"ta":"en and ta";
  AIS.busy="l";drawAI();
  try{const r=await aiJson("Write a patient education leaflet for a patient in Tamil Nadu, India, for the doctor to check before giving it.\\nPatient: "+(p.age?p.age+" years, ":"")+(p.sex||"")+"\\nDiagnosis: "+dx+(proc?"\\nPlanned surgery: "+proc:"")+(meds?"\\nMedicines prescribed (names only): "+meds:"")+(C.flags&&C.flags.allergy?"\\nAllergy: "+C.flags.allergy:"")+(rx.advice&&rx.advice.length?"\\nDoctor's advice already given: "+rx.advice.join("; "):"")+(rx.review?"\\nReview date: "+rx.review:"")+"\\nRules: plain words a patient with school education understands; short sentences; no jargon. Standard, conservative advice only. Never give medicine doses: say to take medicines exactly as written on the prescription and not to stop them without asking the doctor. Do not contradict the doctor's advice. Include warning signs that mean come to hospital at once, and say to call 108 in an emergency.\\nSections in this order: What is this condition; How it is treated; Diet; Activity and daily life; Medicines; Warning signs - come at once; Follow-up.\\nWrite it in: "+want+" (Tamil in Tamil script, natural spoken Tamil, not word-for-word translation).\\nReply with ONLY this JSON: {\\"title\\":{\\"en\\":\\"\\",\\"ta\\":\\"\\"},\\"en\\":[{\\"h\\":\\"heading\\",\\"p\\":[\\"point\\"]}],\\"ta\\":[{\\"h\\":\\"\\",\\"p\\":[\\"\\"]}]} and leave out any language not asked for.");
   r.lang=lang;r.dx=dx;AIS.lf=r;await saveW("leaflet",r)}catch(e){toast(e.message)}
  AIS.busy="";drawAI()});
 $("#lfpr")&&($("#lfpr").onclick=()=>{const v=C.visit,p=C.patient||v.patient||{};
  printDoc(letterhead({title:"Patient information",patient:p,doctor:(v.doctor&&v.doctor.name)?v.doctor:{name:ME.name,qual:ME.qual,reg:ME.reg},body:'<style>.lf h3{font:700 16px system-ui;color:#0f5f6b;margin:12px 0 4px}.lf li{font-size:14.5px;margin:3px 0}.lf h1{font:700 21px system-ui;margin:8px 0}</style><div class="lf">'+lfHtml(AIS.lf,true)+'</div>',foot:"This leaflet is general advice for your condition. Follow your doctor's instructions. Emergency: call 108."}))});
 $("#lfwa")&&($("#lfwa").onclick=async()=>{const v=C.visit,p=C.patient||v.patient||{},L=AIS.lf,cn=await clinicName();
  const txt=["ta","en"].filter(k=>L[k]&&L[k].length).map(k=>"*"+((L.title||{})[k]||"")+"*\\n"+L[k].map(s=>"\\n*"+s.h+"*\\n"+(s.p||[]).map(x=>"• "+x).join("\\n")).join("\\n")).join("\\n\\n────────\\n\\n");
  waSend(p.phone||v.patient?.phone,"*"+cn+"*\\n"+txt+"\\n\\n"+portalLine(p))});
};
function lfHtml(L,print){const part=k=>(L[k]&&L[k].length)?'<div'+(k==="ta"?' lang="ta"':"")+'>'+((L.title||{})[k]?(print?'<h1>':'<h4>')+esc(L.title[k])+(print?'</h1>':'</h4>'):"")+L[k].map(s=>(print?'<h3>':'<p style="margin:10px 0 2px"><b>')+esc(s.h||"")+(print?'</h3>':'</b></p>')+'<ul style="margin:0;padding-left:20px">'+(s.p||[]).map(x=>'<li>'+esc(x)+'</li>').join("")+'</ul>').join("")+'</div>':"";
 return part("ta")+(L.ta&&L.ta.length&&L.en&&L.en.length?'<hr style="border:0;border-top:1px solid #d6e2e4;margin:14px 0">':"")+part("en")}
const _paneMeds3=paneMeds;
paneMeds=async function(){await _paneMeds3();const b=$("#pr");if(!b)return;b.onclick=()=>{const it=$$("#rb tr").map(tr=>{const o={};$$("[data-k]",tr).forEach(x=>o[x.dataset.k]=x.value.trim());return o}).filter(i=>i.generic);
 const rx={items:it,dx:($("#dx")||{}).value||"",advice:(($("#adv")||{}).value||"").split("\\n").map(x=>x.trim()).filter(Boolean),review:($("#rvd")||{}).value||"",reviewNote:($("#rvn")||{}).value||""};printRx(rx,C.patient||C.visit.patient||{},C.visit)}};
const _ipDischarge2=ipDischarge;
ipDischarge=function(){_ipDischarge2();const b=$("#pd");if(!b)return;b.onclick=()=>{const f=readForm($("#ds")),a=IPD.admission,p=IPD.patient||a.patient||{};
 const body='<p style="margin:0 0 6px"><b>'+esc(a.no)+'</b> · '+esc(a.ward||"")+' '+esc(a.bed||"")+' · admitted '+tm(a.admittedAt)+(a.dischargedAt?' · discharged '+tm(a.dischargedAt):"")+'</p>'+DIS.map(([k])=>f[k]?'<h2>'+esc(k)+'</h2><div style="white-space:pre-wrap">'+esc(f[k])+'</div>':"").join("")+'<p class="note">In an emergency (fever, bleeding, severe pain, breathlessness, wound discharge) come to the hospital at once.</p>';
 printDoc(letterhead({title:"Discharge summary",patient:p,doctor:{name:a.doctor||ME.name},body:'<h2 style="font-size:18px;margin-top:4px">Discharge summary</h2>'+body}))}};
function printResults(orders,p){const rows=orders.filter(o=>o.status==="reported");if(!rows.length)return toast("No reported results yet");
 const body='<h2 style="font-size:18px;margin-top:4px">Investigation report</h2>'+rows.map(o=>'<h2>'+esc(o.test)+'</h2><div style="white-space:pre-wrap">'+esc(o.result||"")+'</div>'+(o.impression?'<p style="margin:4px 0 0"><b>Impression:</b> '+esc(o.impression)+'</p>':"")+'<p class="note">Reported '+(o.reportedAt?tm(o.reportedAt):esc(o.date||""))+(o.reportedBy?' by '+esc(o.reportedBy):"")+'</p>').join("");
 printDoc(letterhead({title:"Report",patient:p,doctor:{name:ME.name,qual:ME.qual,reg:ME.reg},body,sign:true,foot:"Results must be interpreted by your doctor with your symptoms."}))}
const _paneResultsPr=paneResults;
paneResults=function(){_paneResultsPr();const bar=$("#wrs")&&$("#wrs").parentNode;const host=bar||(()=>{const d=document.createElement("div");d.className="acts";d.style.margin="0 0 10px";$("#pane").insertBefore(d,$("#pane").firstChild);return d})();if($("#prr"))return;const b=document.createElement("button");b.className="btn";b.id="prr";b.textContent="Print reports";host.appendChild(b);b.onclick=()=>printResults(C.orders||[],C.patient||C.visit.patient||{})};

// ---------- light / dark / large text ----------
(function(){const H=document.documentElement;let T={};try{T=JSON.parse(localStorage.getItem("rx_theme")||"{}")}catch{}
 const apply=()=>{const dark=T.mode==="dark"||(T.mode!=="light"&&matchMedia("(prefers-color-scheme: dark)").matches);H.dataset.theme=dark?"dark":"light";if(T.big)H.dataset.big="1";else delete H.dataset.big};
 apply();try{matchMedia("(prefers-color-scheme: dark)").addEventListener("change",apply)}catch{}
 const b=document.getElementById("thm");if(!b)return;
 b.onclick=()=>{const m=document.createElement("div");m.className="modal";m.innerHTML='<div style="max-width:340px"><h3 style="margin-top:0">Display</h3>'+[["auto","Follow the phone"],["light","Light"],["dark","Dark"]].map(([k,l])=>'<label style="display:flex;gap:8px;padding:6px 0"><input type="radio" name="tm" value="'+k+'"'+((T.mode||"auto")===k?" checked":"")+'> '+l+'</label>').join("")+'<hr style="border:0;border-top:1px solid var(--line)"><label style="display:flex;gap:8px;padding:6px 0"><input type="checkbox" id="tbg"'+(T.big?" checked":"")+'> Large text</label><div class="acts"><button class="btn p" id="tok">Done</button></div></div>';document.body.appendChild(m);
  m.querySelectorAll("input").forEach(i=>i.onchange=()=>{T.mode=(m.querySelector("input[name=tm]:checked")||{}).value||"auto";T.big=m.querySelector("#tbg").checked;try{localStorage.setItem("rx_theme",JSON.stringify(T))}catch{}apply()});
  m.querySelector("#tok").onclick=()=>m.remove();m.onclick=e=>{if(e.target===m)m.remove()}}})();

// ---------- the doctor's "Today" home screen ----------
async function drawToday(box){let T;try{T=await api("/api/hmis/today")}catch(e){box.innerHTML="";return}
 const h=new Date().getHours(),greet=h<12?"Good morning":h<17?"Good afternoon":"Good evening",pn=p=>esc((p&&p.name)||"")+'<small style="color:var(--muted)"> '+esc((p&&p.id)||"")+'</small>';
 const card=(title,n,col,body,empty)=>'<div class="panel" style="border-top:3px solid '+col+'"><h3 style="display:flex;gap:8px;align-items:center">'+title+'<span class="pill" style="margin-left:auto;background:'+col+';color:#fff">'+n+'</span></h3><div class="pb" style="max-height:260px;overflow:auto;padding-top:6px">'+(n?body:'<div class="empty" style="padding:10px">'+empty+'</div>')+'</div></div>';
 const li=(go,html)=>'<div class="tdr" data-go="'+esc(go)+'" style="padding:7px 4px;border-bottom:1px solid var(--line);cursor:pointer">'+html+'</div>';
 box.innerHTML='<div style="display:flex;align-items:flex-end;gap:12px;flex-wrap:wrap;margin:2px 0 10px"><div><div style="font:700 22px Georgia,serif;color:var(--accent)">'+greet+', '+esc(T.me||"")+'</div><div style="color:var(--muted)">'+new Date().toLocaleDateString("en-IN",{weekday:"long",day:"numeric",month:"long"})+' · '+T.waiting.length+' waiting · '+T.seen+' seen'+(T.ot.length?' · '+T.ot.length+' in theatre':"")+'</div></div><div class="sp" style="flex:1"></div>'+(T.waiting.length?'<button class="btn p" id="tnext">Call next patient ›</button>':"")+'</div>'+
 '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;margin-bottom:14px">'+
 card("Needs attention now",T.critical.length+T.ip.filter(x=>x.why.length).length,"var(--red)",T.critical.map(c=>li("v-"+c.visitId,'<b style="color:var(--red)">⚠ '+esc(c.test)+'</b> · '+pn(c.patient)+'<br><small>'+esc(c.items.join("; "))+'</small>')).join("")+T.ip.filter(x=>x.why.length).map(x=>li("ip-"+x.id,'<b style="color:var(--red)">⚠ '+esc(x.bed||x.no)+'</b> · '+pn(x.patient)+'<br><small>'+esc(x.why.join("; "))+'</small>')).join(""),"Nothing critical. 👍")+
 card("Waiting",T.waiting.length,"var(--accent)",T.waiting.map(w=>li("v-"+w.visitId,(w.urgent?'<span class="pill red">Emergency</span> ':"")+'<b>#'+esc(w.token)+'</b> '+pn(w.patient)+'<br><small>'+esc(w.complaint||"")+' · '+tm(w.at)+'</small>')).join(""),"No one is waiting.")+
 card("Theatre today",T.ot.length,"#7b5cd6",T.ot.map(o=>li("ot-"+o.id,'<b>'+esc(o.time||"--:--")+'</b> '+esc(o.procedure)+'<br><small>'+pn(o.patient)+' · '+esc(o.status)+'</small>')).join(""),"No operations today.")+
 card("Reviews due today",T.reviews.length,"#c98a14",T.reviews.map(r=>li("v-"+r.visitId,(r.came?'<span class="pill grn">came</span> ':'<span class="pill amb">not yet</span> ')+pn(r.patient)+'<br><small>'+esc([r.dx,r.note].filter(Boolean).join(" · "))+'</small>')).join(""),"No reviews due.")+
 card("Reports pending",T.pending.length,"var(--head)",T.pending.map(o=>li("v-"+o.visitId,'<b>'+esc(o.test)+'</b> · '+pn(o.patient)+'<br><small>ordered '+tm(o.at)+'</small>')).join(""),"All reports are in.")+
 card("Inpatients",T.ip.length,"var(--green)",T.ip.map(x=>li("ip-"+x.id,'<b>'+esc(x.bed||x.no)+'</b> · '+pn(x.patient)+' <small>day '+x.day+'</small>'+(x.why.length?'<br><small style="color:var(--red)">'+esc(x.why.join("; "))+'</small>':""))).join(""),"No inpatients.")+'</div>';
 $$(".tdr",box).forEach(r=>r.onclick=()=>{location.hash=r.dataset.go});
 $("#tnext",box)&&($("#tnext",box).onclick=()=>{location.hash="v-"+T.waiting[0].visitId})}
const _dashboard=dashboard;
dashboard=async function(date){await _dashboard(date);if(date&&date!==today())return;const app=$("#app");if(!app||$("#today"))return;const box=document.createElement("div");box.id="today";app.insertBefore(box,app.firstChild);drawToday(box)};

// ---------- patient timeline: every visit, test, scan, prescription, admission and operation on one line, with trends ----------
async function paneTimeline(){const v=C.visit,p=C.patient||v.patient||{},pid=p.id||v.patient?.id;const pane=$("#pane");if(!pid){pane.innerHTML='<div class="empty">No Patient ID yet.</div>';return}
 pane.innerHTML='<div class="empty">Loading the timeline…</div>';let T;try{T=await api("/api/hmis/timeline",{patientId:pid})}catch(e){pane.innerHTML='<div class="empty">'+esc(e.message)+'</div>';return}
 const K={visit:["OPD visit","var(--accent)","🩺"],ip:["Admission","var(--green)","🛏️"],ot:["Operation","#7b5cd6","🔪"],lab:["Lab","var(--head)","🧪"],img:["Imaging","#c98a14","🩻"],file:["Report file","#6d7f84","📄"],rx:["Prescription","#e35d4f","℞"]};
 let F="all";const series=T.series||{};
 const spark=(k,label,unit)=>{const s=series[k]||[];if(s.length<2)return "";const W=220,H=56,vals=s.map(x=>x.v),mn=Math.min(...vals),mx=Math.max(...vals),r=mx-mn||1,t0=s[0].t,t1=s[s.length-1].t||t0+1;
  const pts=s.map(x=>[8+(W-16)*((x.t-t0)/((t1-t0)||1)),H-8-(H-16)*((x.v-mn)/r)]);const last=s[s.length-1];
  return '<div style="border:1px solid var(--line);border-radius:10px;padding:8px 10px;background:var(--card)"><div style="display:flex;gap:6px;align-items:baseline"><b style="font-size:13px">'+label+'</b><span style="margin-left:auto;font:700 16px system-ui;color:'+(last.f?"var(--red)":"var(--fg)")+'">'+last.v+'</span><small style="color:var(--muted)">'+unit+'</small></div><svg viewBox="0 0 '+W+' '+H+'" style="width:100%;height:56px"><polyline fill="none" stroke="var(--accent)" stroke-width="2" points="'+pts.map(q=>q.map(n=>n.toFixed(1)).join(",")).join(" ")+'"/>'+pts.map((q,i)=>'<circle cx="'+q[0].toFixed(1)+'" cy="'+q[1].toFixed(1)+'" r="3" fill="'+(s[i].f?"var(--red)":"var(--accent)")+'"><title>'+esc(new Date(s[i].t).toLocaleDateString("en-GB")+": "+s[i].v)+'</title></circle>').join("")+'</svg><small style="color:var(--muted)">'+s.length+' values · '+new Date(t0).toLocaleDateString("en-GB",{month:"short",year:"2-digit"})+' – '+new Date(t1).toLocaleDateString("en-GB",{month:"short",year:"2-digit"})+'</small></div>'};
 const draw=()=>{const L=T.events.filter(e=>F==="all"||e.kind===F);let lastY="";
  const sp=[["hb","Haemoglobin","g/dL"],["sugar","Blood sugar","mg/dL"],["hba1c","HbA1c","%"],["creat","Creatinine","mg/dL"],["weight","Weight","kg"],["sbp","Systolic BP","mmHg"],["tsh","TSH","mIU/L"],["platelet","Platelets","/cumm"]].map(([k,l,u])=>spark(k,l,u)).filter(Boolean);
  pane.innerHTML=(sp.length?'<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:8px;margin-bottom:12px">'+sp.join("")+'</div>':"")+
  '<div class="sub" style="margin-bottom:8px">'+[["all","Everything"]].concat(Object.entries(K).map(([k,[l]])=>[k,l])).map(([k,l])=>'<button data-k="'+k+'" class="'+(F===k?"on":"")+'">'+l+' <small>'+(k==="all"?T.events.length:T.events.filter(e=>e.kind===k).length)+'</small></button>').join("")+'</div>'+
  '<div style="position:relative;padding-left:26px">'+(L.length?'<div style="position:absolute;left:10px;top:4px;bottom:4px;width:2px;background:var(--line)"></div>':"")+L.map(e=>{const y=new Date(e.t).getFullYear();const yh=y!==lastY?(lastY=y,'<div style="margin:12px 0 6px -26px;font:700 13px system-ui;color:var(--muted)">'+y+'</div>'):"";const [l,c,i]=K[e.kind]||["",""];
   return yh+'<div class="tle" data-go="'+esc(e.go||"")+'" style="position:relative;margin:0 0 8px;padding:8px 10px;border:1px solid var(--line);border-radius:10px;background:var(--card);'+(e.go?"cursor:pointer":"")+'"><span style="position:absolute;left:-23px;top:10px;width:16px;height:16px;border-radius:50%;background:'+c+';display:grid;place-items:center;font-size:9px;color:#fff">'+(e.kind==="rx"?"℞":"")+'</span><div style="display:flex;gap:8px;align-items:baseline;flex-wrap:wrap"><b>'+esc(e.title)+'</b><small style="color:'+c+';font-weight:600">'+i+' '+l+'</small><small style="margin-left:auto;color:var(--muted)">'+new Date(e.t).toLocaleDateString("en-GB",{day:"2-digit",month:"short",year:"numeric"})+'</small></div>'+(e.text?'<div style="font-size:13px;margin-top:3px;white-space:pre-wrap;'+(e.flag?"color:var(--red)":"")+'">'+esc(e.text)+'</div>':"")+'</div>'}).join("")+(L.length?"":'<div class="empty">Nothing here yet.</div>')+'</div>';
  $$(".sub button",pane).forEach(b=>b.onclick=()=>{F=b.dataset.k;draw()});$$(".tle[data-go]",pane).forEach(x=>x.dataset.go&&(x.onclick=()=>{location.hash=x.dataset.go}))};draw()}

// ---------- drug formulary and calculators: pharmacy drug list, monographs, child doses, IV fluids and IV infusions ----------
let DRG=null,DTB="list",DQ="",DF="all";
const r1=(x,d)=>{if(!isFinite(x))return "–";const p=Math.pow(10,d==null?(x<1?2:x<10?1:0):d);return String(Math.round(x*p)/p)};
async function pageDrugs(){if(!DRG){try{DRG=await api("/api/drugs/list")}catch(e){$("#app").innerHTML='<div class="empty">'+esc(e.message)+'</div>';return}}
 $("#app").innerHTML=shell("Drugs",[["list","Drug list"],["paed","Child dose"],["fluids","IV fluids"],["inf","IV drug infusion"]],DTB);bindTabs(t=>{DTB=t;pageDrugs()});const mb=$("#mb");
 const CORE={};DRG.core.forEach(c=>CORE[c.id]=c);
 if(DTB==="list"){mb.innerHTML='<div class="bar2"><input id="dq" class="chip" placeholder="Search a medicine" style="min-width:240px" value="'+esc(DQ)+'">'+[["all","All"],["ph","In pharmacy"],["ref","Reference only"]].map(([k,l])=>'<button class="chip'+(DF===k?" on":"")+'" data-f="'+k+'">'+l+'</button>').join("")+'<div class="sp"></div><small style="color:var(--muted)">Tap a medicine for dose, maximum, interactions, contraindications, side effects and overdose</small></div><div class="tbl-wrap" id="dl"></div>';
  const draw=()=>{const q=DQ.toLowerCase(),L=DRG.items.filter(d=>(DF==="all"||(DF==="ph"?d.inPharmacy:!d.inPharmacy))&&(!q||(d.generic+" "+d.form+" "+d.strength).toLowerCase().includes(q)));
   $("#dl").innerHTML='<table><thead><tr><th>Medicine</th><th>Form / strength</th><th>Stock</th><th>Adult dose</th><th>Adult maximum</th><th>Child</th></tr></thead><tbody>'+(L.map((d,i)=>{const c=CORE[d.core];return '<tr class="r" data-i="'+DRG.items.indexOf(d)+'"><td><b>'+esc(d.generic)+'</b>'+(c?'<br><small style="color:var(--muted)">'+esc(c.cls)+'</small>':"")+'</td><td>'+esc([d.form,d.strength].filter(Boolean).join(" ")||"–")+'</td><td>'+(d.inPharmacy?'<span class="pill '+(d.stock>0?"grn":"red")+'">'+d.stock+'</span>':'<span class="pill gry">not stocked</span>')+'</td><td><small>'+esc(c?c.adult:"Tap for monograph")+'</small></td><td><small>'+esc(c?c.adultMax:"")+'</small></td><td><small>'+esc(c&&c.paed?(c.paed.fixed||c.paed.mgkg.join("–")+" mg/kg/"+(c.paed.per==="day"?"day":"dose")):"")+'</small></td></tr>'}).join("")||'<tr><td colspan="6"><div class="empty">No medicine found.</div></td></tr>')+'</tbody></table>';
   $$("#dl tr.r").forEach(tr=>tr.onclick=()=>drugMono(DRG.items[+tr.dataset.i]))};
  draw();$("#dq").oninput=e=>{DQ=e.target.value;draw()};$$("[data-f]",mb).forEach(b=>b.onclick=()=>{DF=b.dataset.f;pageDrugs()});return}
 if(DTB==="paed")return paedCalc(mb,DRG.core.filter(c=>c.paed));
 if(DTB==="fluids")return fluidCalc(mb);
 if(DTB==="inf")return infCalc(mb)}
async function drugMono(d,refresh){const m=document.createElement("div");m.className="modal";m.innerHTML='<div style="max-width:860px;width:96vw;max-height:90vh;overflow:auto"><div style="display:flex;gap:10px;align-items:center"><h2 style="margin:0;flex:1">'+esc(d.generic)+'</h2><button class="btn" id="mx">Close</button></div><div id="mm"><div class="empty">Loading the monograph… (first time takes about 15 seconds)</div></div></div>';document.body.appendChild(m);
 m.onclick=e=>{if(e.target===m)m.remove()};$("#mx",m).onclick=()=>m.remove();
 let r;try{r=await api("/api/drugs/monograph",{generic:d.generic,refresh:!!refresh})}catch(e){$("#mm",m).innerHTML='<div class="empty">'+esc(e.message)+'</div>';return}
 const c=r.core,o=r.mono||{},li=a=>(a||[]).filter(Boolean).map(x=>'<li>'+esc(x)+'</li>').join(""),sec=(t,h,col)=>h?'<div class="note" style="margin:8px 0;'+(col?"border-left:4px solid "+col:"")+'"><h5>'+t+'</h5>'+h+'</div>':"";
 const ov=o.overdose||{},se=o.sideEffects||{};
 $("#mm",m).innerHTML=(d.inPharmacy?'<p style="margin:6px 0">'+esc([d.form,d.strength].filter(Boolean).join(" "))+' · stock <b>'+d.stock+'</b></p>':'<p style="margin:6px 0;color:var(--muted)">Not stocked in the pharmacy</p>')+
  (c?'<div class="note" style="border-left:4px solid var(--green);background:var(--soft)"><h5>Rx Clinic reference · '+esc(c.cls)+'</h5><p><b>Adult dose:</b> '+esc(c.adult)+'<br><b>Maximum:</b> '+esc(c.adultMax)+'</p>'+(c.paed?'<p><b>Child:</b> '+esc(c.paed.fixed||(c.paed.mgkg[0]===c.paed.mgkg[1]?c.paed.mgkg[0]:c.paed.mgkg.join("–"))+" mg/kg/"+(c.paed.per==="day"?"day":"dose")+", "+(c.paed.freq||""))+(c.paed.maxDose?" · max "+c.paed.maxDose+" mg per dose":"")+(c.paed.maxDayKg?" · max "+c.paed.maxDayKg+" mg/kg/day":"")+(c.paed.note?" · "+esc(c.paed.note):"")+'</p>':"")+
  (c.preps?'<p><b>Preparations:</b> '+c.preps.map(p=>esc(p[0])).join(" · ")+'</p>':"")+'<p><b>Contraindications:</b> '+esc(c.contra||"")+'<br><b>Side effects:</b> '+esc(c.side||"")+'<br><b>Interactions:</b> '+esc(c.inter||"")+'</p><p style="color:var(--red)"><b>Toxic dose:</b> '+esc(c.toxic||"")+'<br><b>Antidote / treatment:</b> '+esc(c.antidote||"")+'</p>'+(c.paed&&!c.paed.fixed?'<button class="btn" id="mpc">Calculate child dose</button>':"")+'</div>':"")+
  '<h3 style="margin:14px 0 4px">Full monograph <small style="color:var(--muted);font-weight:400">AI summary of the '+(r.label&&r.label.length?"US FDA label":"standard references (no FDA label: Indian product)")+' · check before use</small></h3>'+
  sec("Uses",o.uses&&o.uses.length?'<ul>'+li(o.uses)+'</ul>':"")+sec("Adult dose",'<ul>'+li(o.adultDose)+'</ul>'+(o.maxDose?'<p><b>Maximum:</b> '+esc(o.maxDose)+'</p>':""))+sec("Children",o.paediatric?'<p>'+esc(o.paediatric)+'</p>':"")+
  sec("Kidney and liver",(o.renal||o.hepatic)?'<p><b>Kidney:</b> '+esc(o.renal||"–")+'<br><b>Liver:</b> '+esc(o.hepatic||"–")+'</p>':"")+
  sec("Contraindications",(o.contraindications||[]).length?'<ul>'+li(o.contraindications)+'</ul>':"","var(--red)")+
  sec("Drug interactions",(o.interactions||[]).length?'<table><thead><tr><th>With</th><th>Effect</th><th>What to do</th></tr></thead><tbody>'+o.interactions.map(x=>'<tr><td><b style="color:'+(x.severity==="Major"?"var(--red)":x.severity==="Moderate"?"var(--amber)":"inherit")+'">'+esc(x.with||"")+'</b><br><small>'+esc(x.severity||"")+'</small></td><td>'+esc(x.effect||"")+'</td><td>'+esc(x.action||"")+'</td></tr>').join("")+'</tbody></table>':"")+
  sec("Side effects",(se.common||se.serious)?'<p><b>Common:</b> '+esc((se.common||[]).join(", "))+'</p><p style="color:var(--red)"><b>Serious:</b> '+esc((se.serious||[]).join(", "))+'</p>':"")+
  sec("Overdose and toxic dose",(ov.toxicDose||ov.features)?'<p><b>Toxic dose:</b> '+esc(ov.toxicDose||"–")+'</p><p><b>Features:</b> '+esc(ov.features||"–")+'</p><p><b>Management:</b> '+esc(ov.management||"–")+'</p><p><b>Antidote:</b> '+esc(ov.antidote||"–")+'</p><p class="m" style="font-size:12px">Poison information: AIIMS National Poisons Information Centre 1800-116-117.</p>':"","var(--red)")+
  sec("Pregnancy and breastfeeding",(o.pregnancy||o.lactation)?'<p><b>Pregnancy:</b> '+esc(o.pregnancy||"–")+'<br><b>Breastfeeding:</b> '+esc(o.lactation||"–")+'</p>':"")+
  sec("IV administration",o.ivAdministration?'<p>'+esc(o.ivAdministration)+'</p>':"")+sec("Monitoring",(o.monitoring||[]).length?'<ul>'+li(o.monitoring)+'</ul>':"")+sec("Tell the patient",(o.counselling||[]).length?'<ul>'+li(o.counselling)+'</ul>':"")+
  '<p class="m" style="font-size:12px">'+(r.cached?"Saved "+tm(r.at)+" · ":"")+'Doses differ by indication, age, weight, kidney and liver function. Check the product leaflet. <a href="#" id="mrf">Refresh</a></p>';
 $("#mrf",m).onclick=e=>{e.preventDefault();m.remove();drugMono(d,true)};$("#mpc",m)&&($("#mpc",m).onclick=()=>{m.remove();DTB="paed";window.__pc=c.id;location.hash="drugs";pageDrugs()})}
function paedCalc(mb,list){const pick=window.__pc||"paracetamol";window.__pc=null;
 mb.innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,1fr) minmax(0,1.2fr)"><div class="panel"><h3>Child dose by weight</h3><div class="pb" id="pc"><label class="f">Medicine<select name="drug">'+list.map(c=>'<option value="'+c.id+'"'+(c.id===pick?" selected":"")+'>'+esc(c.name)+'</option>').join("")+'<option value="custom">Other (enter mg/kg yourself)</option></select></label><div class="fr">'+fld("wt","Weight (kg)",{v:""})+fld("age","Age (years, optional)")+'</div><div id="pcx"></div></div></div><div class="panel"><h3>Result</h3><div class="pb" id="pr"><div class="empty">Enter the weight.</div></div></div></div>';
 const C2={};list.forEach(c=>C2[c.id]=c);
 const opts=()=>{const id=$('#pc [name=drug]').value,c=C2[id];
  if(id==="custom"){$("#pcx").innerHTML='<div class="fr">'+fld("mgkg","mg/kg per dose")+fld("perDay","Doses a day",{v:"3"})+'</div><div class="fr">'+fld("maxDose","Max mg per dose (optional)")+fld("conc","Strength: mg per ml")+'</div><div class="fr">'+fld("dpm","Dropper: drops per ml",{v:"20"})+'</div>'}
  else if(c.paed.fixed){$("#pcx").innerHTML='<p class="m">'+esc(c.paed.fixed)+'</p>'}
  else{const lo=c.paed.mgkg[0],hi=c.paed.mgkg[1],typ=({paracetamol:15,ibuprofen:10,amoxicillin:45,coamox:45})[id]||lo;
   $("#pcx").innerHTML='<div class="fr">'+fld("mgkg","mg/kg per "+(c.paed.per==="day"?"day":"dose")+" ("+(lo===hi?lo:lo+"–"+hi)+")",{v:String(typ)})+(c.paed.per==="day"?fld("perDay","Divide into doses a day",{v:String(c.paed.perDay||2)}):"")+'</div><label class="f">Preparation<select name="prep">'+(c.preps||[]).map((p,i)=>'<option value="'+i+'">'+esc(p[0])+'</option>').join("")+'<option value="x">Other strength…</option></select></label><div class="fr" id="pox"></div><div class="fr">'+fld("dpm","Dropper: drops per ml",{v:"20"})+'</div>'}
  $$("#pc input,#pc select").forEach(x=>x.oninput=x.onchange=calc);calc()};
 const calc=()=>{const f=readForm($("#pc")),w=parseFloat(f.wt),id=f.drug,c=C2[id],out=$("#pr");if(!(w>0)){out.innerHTML='<div class="empty">Enter the weight.</div>';return}
  if(c&&c.paed.fixed){out.innerHTML='<div class="note"><h5>'+esc(c.name)+'</h5><p style="font-size:16px">'+esc(c.paed.fixed)+'</p></div>';return}
  const pox=$("#pox");if(pox){if(f.prep==="x"&&!$('#pox [name=conc]'))pox.innerHTML=fld("conc","Strength: mg per ml")+fld("isdrop","Is it drops?",{opts:["no","yes"]});else if(f.prep!=="x")pox.innerHTML="";$$("#pox input,#pox select").forEach(x=>x.oninput=x.onchange=calc)}
  const g=readForm($("#pc"));
  let mgkg=parseFloat(g.mgkg),per=c?c.paed.per:"dose",perDay=parseInt(g.perDay)||(c?c.paed.perDay:3)||1,maxDose=c?c.paed.maxDose:parseFloat(g.maxDose),maxDayKg=c?c.paed.maxDayKg:0;
  let doseMg=per==="day"?mgkg*w/perDay:mgkg*w,dayMg=per==="day"?mgkg*w:mgkg*w*perDay;const warn=[];
  if(c&&(mgkg<c.paed.mgkg[0]||mgkg>c.paed.mgkg[1]))warn.push("The mg/kg you entered is outside the usual "+c.paed.mgkg.join("–")+" mg/kg/"+(per==="day"?"day":"dose")+".");
  if(maxDose&&doseMg>maxDose){warn.push("Capped at the maximum of "+maxDose+" mg per dose (adult dose reached).");doseMg=maxDose;dayMg=Math.min(dayMg,maxDose*perDay)}
  if(maxDayKg&&dayMg>maxDayKg*w)warn.push("Over the daily maximum of "+maxDayKg+" mg/kg/day ("+r1(maxDayKg*w)+" mg). Reduce the dose or the number of doses.");
  let conc,isDrop=false,prepName="";if(c&&g.prep!=="x"&&c.preps&&c.preps[+g.prep]){const p=c.preps[+g.prep];conc=p[1];isDrop=!!p[2];prepName=p[0]}else{conc=parseFloat(g.conc);isDrop=g.isdrop==="yes";prepName=conc?conc+" mg/ml":""}
  const ml=conc?doseMg/conc:NaN,dpm=parseFloat(g.dpm)||20,drops=ml*dpm;
  out.innerHTML='<div style="font-size:13px;color:var(--muted)">'+esc(c?c.name:"Custom")+' · '+w+' kg'+(g.age?" · "+esc(g.age)+" y":"")+'</div>'+
  '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin:8px 0">'+
  [["Each dose",r1(doseMg)+" mg"],["Doses a day",perDay+(c&&c.paed.freq?" ("+c.paed.freq+")":"")],["Total a day",r1(dayMg)+" mg"]].concat(conc?[[isDrop?"Drops each dose":"Volume each dose",isDrop?Math.round(drops)+" drops ("+r1(ml,2)+" ml)":r1(ml,1)+" ml"]]:[]).map(([k,v])=>'<div style="border:1px solid var(--line);border-radius:10px;padding:10px;background:var(--card)"><small style="color:var(--muted)">'+k+'</small><div style="font:700 20px system-ui">'+esc(v)+'</div></div>').join("")+'</div>'+
  (conc&&!isDrop?'<p class="m">With '+esc(prepName)+': '+r1(ml,1)+' ml = '+r1(ml/5,2)+' teaspoon (5 ml) per dose'+(ml<1?' · use a 1 ml syringe':"")+'.</p>':"")+
  (isDrop?'<p class="m">'+esc(prepName)+' · calculated at '+dpm+' drops per ml. Check the dropper on the bottle: drop size differs between brands; the ml dose is what matters.</p>':"")+
  (warn.length?'<div class="note" style="border-left:4px solid var(--red)"><ul style="margin:0">'+warn.map(x=>'<li>'+esc(x)+'</li>').join("")+'</ul></div>':"")+
  (c?'<p class="m" style="font-size:12px">'+esc(c.paed.note||"")+' Toxic dose: '+esc(c.toxic||"")+'</p>':"")+'<p class="m" style="font-size:12px">Check the indication, age limits and kidney function. The calculation does not replace clinical judgement.</p>'};
 $('#pc [name=drug]').onchange=opts;$('#pc [name=wt]').oninput=calc;$('#pc [name=age]').oninput=calc;opts()}
function fluidCalc(mb){mb.innerHTML='<div class="grid2" style="grid-template-columns:repeat(auto-fit,minmax(340px,1fr))">'+
 '<div class="panel"><h3>Drip rate (drops per minute)</h3><div class="pb" id="fa"><div class="fr">'+fld("vol","Volume (ml)",{v:"500"})+fld("hrs","Over hours",{v:"8"})+fld("min","+ minutes",{v:"0"})+'</div><label class="f">Drip set<select name="df"><option value="20">Macro set, 20 drops/ml (most Indian sets)</option><option value="15">Macro set, 15 drops/ml</option><option value="10">Blood set, 10 drops/ml</option><option value="60">Micro set (paediatric), 60 drops/ml</option></select></label><div id="far"></div></div></div>'+
 '<div class="panel"><h3>Child maintenance fluid (Holliday–Segar)</h3><div class="pb" id="fb"><div class="fr">'+fld("wt","Weight (kg)")+fld("deh","Dehydration %",{opts:["0","3","5","7","10"]})+'</div><div id="fbr"></div></div></div>'+
 '<div class="panel"><h3>Severe dehydration: WHO Plan C</h3><div class="pb" id="fc"><div class="fr">'+fld("wt","Weight (kg)")+fld("age","Age",{opts:["Under 12 months","12 months and over"]})+'</div><div id="fcr"></div></div></div>'+
 '<div class="panel"><h3>Burns: Parkland formula</h3><div class="pb" id="fd"><div class="fr">'+fld("wt","Weight (kg)")+fld("tbsa","Burn % TBSA")+fld("since","Hours since burn",{v:"0"})+'</div><div id="fdr"></div></div></div></div>';
 const box=(L)=>'<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin-top:8px">'+L.map(([k,v,s])=>'<div style="border:1px solid var(--line);border-radius:10px;padding:10px;background:var(--card)"><small style="color:var(--muted)">'+k+'</small><div style="font:700 19px system-ui">'+esc(v)+'</div>'+(s?'<small>'+esc(s)+'</small>':"")+'</div>').join("")+'</div>';
 const rate=(ml,minutes,df)=>({mlh:ml/minutes*60,dpm:ml*df/minutes});
 const A=()=>{const f=readForm($("#fa")),v=+f.vol,t=(+f.hrs||0)*60+(+f.min||0),df=+f.df;if(!(v>0&&t>0)){$("#far").innerHTML="";return}const x=rate(v,t,df),end=new Date(Date.now()+t*60000);
  $("#far").innerHTML=box([["Drops per minute",Math.round(x.dpm),"1 drop every "+r1(60/x.dpm,1)+" s"],["Rate",r1(x.mlh,0)+" ml/hour",df===60?"micro: drops/min = ml/hour":""],["Drops in 15 s",Math.round(x.dpm/4),"count for 15 s"],["Finishes",end.toLocaleTimeString("en-IN",{hour:"2-digit",minute:"2-digit"}),""]])+'<p class="m" style="font-size:12px">Drops/min = volume (ml) × drop factor ÷ time (minutes).</p>'};
 const B=()=>{const f=readForm($("#fb")),w=+f.wt;if(!(w>0)){$("#fbr").innerHTML="";return}const day=w<=10?100*w:w<=20?1000+50*(w-10):1500+20*(w-20),hr=w<=10?4*w:w<=20?40+2*(w-10):60+(w-20),def=(+f.deh||0)*w*10;
  $("#fbr").innerHTML=box([["Maintenance a day",r1(day,0)+" ml",""],["Maintenance per hour",r1(hr,0)+" ml/h",Math.round(hr)+" micro drops/min"]].concat(def?[["Deficit",r1(def,0)+" ml",f.deh+"% of "+w+" kg"],["Deficit + maintenance over 24 h",r1((def+day)/24,0)+" ml/h",Math.round((def+day)/24)+" micro drops/min"]]:[]))+'<p class="m" style="font-size:12px">100 ml/kg for the first 10 kg, 50 ml/kg for the next 10, 20 ml/kg after that (4-2-1 ml/kg/hour). Use isotonic fluid (e.g. 0.9% saline with 5% dextrose or Ringer lactate) in sick children; adjust in heart, kidney or brain disease. Adult maintenance is usually 2–2.5 L a day.</p>'};
 const Cc=()=>{const f=readForm($("#fc")),w=+f.wt;if(!(w>0)){$("#fcr").innerHTML="";return}const inf=/Under/.test(f.age),a=30*w,b=70*w,ta=inf?60:30,tb=inf?300:150;
  $("#fcr").innerHTML=box([["First "+(inf?"1 hour":"30 minutes"),r1(a,0)+" ml",r1(a/ta*60,0)+" ml/h · "+Math.round(a*20/ta)+" drops/min (20/ml)"],["Then "+(inf?"5 hours":"2½ hours"),r1(b,0)+" ml",r1(b/tb*60,0)+" ml/h · "+Math.round(b*20/tb)+" drops/min (20/ml)"]])+'<p class="m" style="font-size:12px">Ringer lactate (or normal saline) 100 ml/kg. Repeat the first part once if the radial pulse is still weak. Reassess every 15–30 minutes. Not for severe malnutrition.</p>'};
 const D2=()=>{const f=readForm($("#fd")),w=+f.wt,t=+f.tbsa,h=+f.since||0;if(!(w>0&&t>0)){$("#fdr").innerHTML="";return}const tot=4*w*t,first=tot/2,left8=Math.max(0.5,8-h);
  $("#fdr").innerHTML=box([["Total in 24 h",r1(tot,0)+" ml","Ringer lactate"],["First 8 h (from burn)",r1(first,0)+" ml",r1(first/left8,0)+" ml/h now · "+Math.round(first/left8*20/60)+" drops/min"],["Next 16 h",r1(first,0)+" ml",r1(first/16,0)+" ml/h · "+Math.round(first/16*20/60)+" drops/min"]])+'<p class="m" style="font-size:12px">4 ml × kg × %TBSA (2nd and 3rd degree only). Titrate to urine output 0.5 ml/kg/h in adults (1 ml/kg/h in children). Children also need maintenance fluid.</p>'};
 $$("#fa input,#fa select").forEach(x=>x.oninput=x.onchange=A);$$("#fb input,#fb select").forEach(x=>x.oninput=x.onchange=B);$$("#fc input,#fc select").forEach(x=>x.oninput=x.onchange=Cc);$$("#fd input,#fd select").forEach(x=>x.oninput=x.onchange=D2);A()}
const INF=[["","Custom",""],["dopamine","Dopamine","mcg/kg/min",200,50,[2,20]],["dobutamine","Dobutamine","mcg/kg/min",250,50,[2,20]],["noradrenaline","Noradrenaline","mcg/kg/min",4,50,[0.05,1]],["adrenaline","Adrenaline","mcg/kg/min",4,50,[0.05,1]],["ntg","Nitroglycerin","mcg/min",50,50,[5,200]],["insulin","Insulin (regular)","units/kg/hr",50,50,[0.05,0.1]],["heparin","Heparin","units/kg/hr",25000,50,[12,25]],["midazolam","Midazolam","mg/kg/hr",50,50,[0.02,0.2]],["furosemide","Furosemide","mg/kg/hr",100,50,[0.1,0.4]],["morphine","Morphine","mg/kg/hr",10,50,[0.01,0.04]],["labetalol","Labetalol","mg/hr",100,100,[30,120]],["esmolol","Esmolol","mcg/kg/min",2500,250,[50,300]]];
function infCalc(mb){mb.innerHTML='<div class="grid2" style="grid-template-columns:repeat(auto-fit,minmax(340px,1fr))"><div class="panel"><h3>Continuous infusion</h3><div class="pb" id="ia"><label class="f">Drug<select name="d">'+INF.map((x,i)=>'<option value="'+i+'">'+esc(x[1])+'</option>').join("")+'</select></label><div class="fr">'+fld("dose","Dose")+fld("unit","Unit",{opts:["mcg/kg/min","mg/kg/hr","mcg/min","mg/hr","units/hr","units/kg/hr"]})+fld("wt","Weight (kg)")+'</div><div class="fr">'+fld("amt","Drug in the bag / syringe")+fld("au","",{opts:["mg","units","mcg"]})+fld("vol","Total volume (ml)")+'</div><label class="f">Drip set (if no pump)<select name="df"><option value="60">Micro set, 60 drops/ml</option><option value="20">Macro set, 20 drops/ml</option><option value="15">Macro set, 15 drops/ml</option></select></label><div id="iar"></div></div></div>'+
 '<div class="panel"><h3>Intermittent IV dose (in a small bag)</h3><div class="pb" id="ib"><div class="fr">'+fld("mg","Dose (mg)")+fld("ml","Diluted in (ml)",{v:"100"})+fld("min","Over (minutes)",{v:"30"})+'</div><label class="f">Drip set<select name="df"><option value="20">Macro set, 20 drops/ml</option><option value="15">Macro set, 15 drops/ml</option><option value="60">Micro set, 60 drops/ml</option></select></label><div id="ibr"></div><p class="m" style="font-size:12px">Example: paracetamol 1 g in 100 ml over 15 minutes; metronidazole 500 mg/100 ml over 30–60 minutes; vancomycin over at least 60 minutes.</p></div></div></div>';
 const box=(L)=>'<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px;margin-top:8px">'+L.map(([k,v,s])=>'<div style="border:1px solid var(--line);border-radius:10px;padding:10px;background:var(--card)"><small style="color:var(--muted)">'+k+'</small><div style="font:700 19px system-ui">'+esc(v)+'</div>'+(s?'<small>'+esc(s)+'</small>':"")+'</div>').join("")+'</div>';
 const pre=()=>{const x=INF[+$('#ia [name=d]').value];if(!x[0])return;const f=$("#ia");$('[name=unit]',f).value=x[2];$('[name=amt]',f).value=x[3];$('[name=au]',f).value=/units/.test(x[2])?"units":"mg";$('[name=vol]',f).value=x[4];$('[name=dose]',f).value=x[5][0];A()};
 const A=()=>{const f=readForm($("#ia")),x=INF[+f.d],w=+f.wt,dose=+f.dose,amt=+f.amt,vol=+f.vol,u=f.unit,df=+f.df;const out=$("#iar");
  if(!(dose>0&&amt>0&&vol>0)){out.innerHTML='<div class="empty">Enter dose, drug amount and volume.</div>';return}
  const perKg=/kg/.test(u);if(perKg&&!(w>0)){out.innerHTML='<div class="empty">Enter the weight.</div>';return}
  const amtBase=f.au==="mcg"?amt/1000:amt,conc=amtBase/vol; // mg (or units) per ml
  let perHour=u==="mcg/kg/min"?dose*w*60/1000:u==="mg/kg/hr"?dose*w:u==="mcg/min"?dose*60/1000:u==="mg/hr"?dose:u==="units/hr"?dose:dose*w;
  const mlh=perHour/conc,dpm=mlh*df/60;const unitName=f.au==="units"?"units":"mg";
  const warn=x&&x[5]&&x[2]===u&&(dose<x[5][0]||dose>x[5][1])?'<div class="note" style="border-left:4px solid var(--red)">'+esc(x[1])+' usual range is '+x[5][0]+'–'+x[5][1]+' '+esc(u)+'.</div>':"";
  out.innerHTML=box([["Concentration",(unitName==="units"?r1(conc,1)+" units/ml":r1(conc,3)+" mg/ml"),unitName==="mg"?r1(conc*1000,1)+" mcg/ml":""],["Pump rate",r1(mlh,1)+" ml/hour",""],["Drops per minute",r1(dpm,1),df===60?"micro set: same as ml/hour":df+" drops/ml set"],["Drug per hour",r1(perHour,3)+" "+unitName,""]])+warn+'<p class="m" style="font-size:12px">ml/hour = dose per hour ÷ concentration. Use a syringe pump for vasoactive drugs, insulin and heparin whenever possible; a gravity drip is not accurate enough at low rates. Label the syringe with the drug, amount and volume.</p>'};
 const B=()=>{const f=readForm($("#ib")),mg=+f.mg,ml=+f.ml,mn=+f.min,df=+f.df;if(!(ml>0&&mn>0)){$("#ibr").innerHTML="";return}$("#ibr").innerHTML=box([["Rate",r1(ml/mn*60,0)+" ml/hour",""],["Drops per minute",Math.round(ml*df/mn),"1 drop every "+r1(60/(ml*df/mn),1)+" s"]].concat(mg>0?[["Concentration",r1(mg/ml,2)+" mg/ml",r1(mg/mn,1)+" mg per minute"]]:[]))};
 $('#ia [name=d]').onchange=pre;$$("#ia input,#ia select").forEach(x=>{if(x.name!=="d")x.oninput=x.onchange=A});$$("#ib input,#ib select").forEach(x=>x.oninput=x.onchange=B);A()}

// ---------- referral letter: from the history, examination and investigations, for OPD and inpatients ----------
const RF_FIELDS=[["reason","Reason for referral",3],["history","History (complaints and history of present illness)",4],["past","Past history, medicines and allergy",2],["exam","Examination findings",4],["vitals","Vitals at referral",1],["invest","Investigations done",4],["dx","Provisional diagnosis",2],["treat","Treatment given",3],["condition","Condition at referral",1]];
function refDefaults(){if(C&&C.visit&&!(location.hash||"").startsWith("#ip-")){const v=C.visit,p=C.patient||v.patient||{},cs=v.caseSheet||{},W=v.work||{},vit=latestVitals();
  const cc=(v.complaints||[]).filter(c=>c.kind!=="ros");const n=(v.notes||[]).slice(-1)[0];const past=cs.past||{};
  return {p,doctor:v.doctor&&v.doctor.name?v.doctor:{name:ME.name,qual:ME.qual,reg:ME.reg},list:v.referrals||[],target:{visitId:v.id},
   f:{history:(cc.length?cc.map(c=>c.complaint+(c.duration?" for "+c.duration+" "+(c.durUnit||"days"):"")).join(", "):(cs.chiefComplaints||[]).map(c=>c.complaint+(c.duration?" – "+c.duration:"")).join(", "))+((v.hopi||cs.hpi)?". "+(v.hopi||cs.hpi):""),
    past:[past.medical&&"Medical: "+past.medical,past.surgical&&"Surgical: "+past.surgical,past.drugs&&"Medicines: "+past.drugs,"Allergy: "+([past.allergies,C.flags&&C.flags.allergy].filter(Boolean).join("; ")||"none known")].filter(Boolean).join(". "),
    exam:[n?Object.entries(n.fields).filter(([,x])=>x&&x.length).map(([k,x])=>k+": "+(Array.isArray(x)?x.join(", "):x)).join("\\n"):"",typeof bodyText==="function"?bodyText(v):""].filter(Boolean).join("\\n"),
    vitals:[["bp","BP"],["pulse","Pulse"],["rr","RR"],["temp","Temp"],["spo2","SpO₂"],["rbs","RBS"],["weight","Wt"]].filter(([k])=>vit[k]).map(([k,l])=>l+" "+vit[k]).join(", "),
    invest:(C.orders||[]).map(o=>o.test+": "+(o.status==="reported"?[o.result,o.impression&&"Impression: "+o.impression].filter(Boolean).join(" ").replace(/\\s+/g," ").slice(0,400):"pending")).join("\\n"),
    dx:W.finalDx||W.provisional||(v.rx&&v.rx.dx)||"",treat:((v.rx&&v.rx.items)||[]).map(i=>[i.form,i.generic,i.strength,i.dose,i.frequency].filter(Boolean).join(" ")).join("\\n")},case:()=>aiCase(true)}}
 const a=IPD.admission,p=IPD.patient||a.patient||{},ds=(a.dischargeSummary&&a.dischargeSummary.fields)||{},vl=(a.vitalsLog||[]).slice(-1)[0],nn=(a.notes||[]).filter(x=>x.type!=="nursing").slice(-1)[0];
 return {p,doctor:{name:a.doctor||ME.name,qual:ME.qual,reg:ME.reg},list:a.referrals||[],target:{admissionId:a.id},
  f:{history:"Admitted on "+tm(a.admittedAt)+" ("+(a.ward||"")+" "+(a.bed||"")+") for "+(a.reason||"")+(ds["Presenting complaints"]?". "+ds["Presenting complaints"]:""),past:"Allergy: "+((IPD.flags&&IPD.flags.allergy)||"none known"),
   exam:nn?Object.entries(nn.fields).filter(([,x])=>x).map(([k,x])=>k+": "+x).join("\\n"):"",vitals:vl?Object.entries(vl.vitals).filter(([,x])=>x).map(([k,x])=>k+" "+x).join(", "):"",
   invest:(IPD.orders||[]).map(o=>o.test+": "+(o.status==="reported"?[o.result,o.impression&&"Impression: "+o.impression].filter(Boolean).join(" ").replace(/\\s+/g," ").slice(0,400):"pending")).join("\\n"),
   dx:ds["Final diagnosis"]||a.reason||"",treat:[(a.drugs||[]).filter(d=>d.active!==false).map(d=>[d.name,d.dose,d.route,d.freq].filter(Boolean).join(" ")).join("\\n"),(IPD.surgeries||[]).map(r=>"Operation: "+((r.ot&&r.ot.opnote&&r.ot.opnote.procedure)||r.fields.procedure)+" on "+r.date).join("\\n")].filter(Boolean).join("\\n")},case:()=>ipCase()}}
async function paneReferral(){const D=refDefaults(),pane=$("#pane");let centres=[];try{centres=(await api("/api/referral/centres")).centres||[]}catch{}
 const last=D.list.slice(-1)[0];
 pane.innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,1.6fr) minmax(0,.8fr)"><div class="panel"><h3>Referral letter</h3><div class="pb" id="rff"><div class="fr">'+fld("date","Referral date",{v:today()})+fld("urgency","Urgency",{opts:["Routine","Urgent","Emergency"]})+'</div>'+
 '<datalist id="rcl">'+centres.map(c=>'<option value="'+esc(c.name)+'">'+esc([c.dept,c.city].filter(Boolean).join(" · "))+'</option>').join("")+'</datalist><div class="fr"><label class="f">Referral centre (hospital)<input name="centre" list="rcl" placeholder="e.g. Government Rajaji Hospital, Madurai"></label>'+fld("dept","Department / speciality",{ph:"e.g. Neurosurgery"})+'</div><div class="fr">'+fld("toDoctor","To doctor (optional)")+fld("centrePhone","Centre phone")+fld("centreAddress","Centre address / city")+'</div>'+
 RF_FIELDS.map(([k,l,r])=>fld(k,l,{rows:r,v:D.f[k]||""})).join("")+
 '<div class="fr">'+fld("transport","Mode of transport",{opts:["","Own vehicle","Hospital ambulance","108 ambulance","Ambulance with doctor","Ambulance with nurse"]})+fld("escort","Escort / attender")+fld("docs","Documents sent",{v:"Reports, films/CD, prescription"})+'</div>'+
 '<div class="fr">'+fld("refDoctor","Referring doctor",{v:D.doctor.name||""})+fld("refQual","Qualification",{v:D.doctor.qual||""})+fld("refReg","Reg. No.",{v:D.doctor.reg||""})+fld("refPhone","Contact number",{v:(CLIN&&CLIN.phone)||""})+'</div>'+
 '<div class="acts">'+(isDoc()?'<button class="btn" id="rai">Write with AI</button>':"")+'<button class="btn" id="rpr">Print</button><button class="btn" id="rwa"><span style="color:#25d366">●</span> WhatsApp</button><button class="btn p" id="rsv">Save referral</button></div><div id="raiw"></div></div></div>'+
 '<div class="panel"><h3>Referrals of this '+(D.target.visitId?"visit":"admission")+'</h3><div class="pb">'+(D.list.length?D.list.slice().reverse().map((r,i)=>'<div class="note" style="margin-bottom:8px"><h5>'+esc(r.centre)+(r.dept?" · "+esc(r.dept):"")+'</h5><div class="m">'+esc(r.date)+' · '+esc(r.urgency||"")+' · '+esc(r.refDoctor||"")+'</div><p>'+esc(r.reason||"")+'</p><button class="btn" data-rp="'+(D.list.length-1-i)+'">Print</button></div>').join(""):'<div class="empty">No referral yet.</div>')+'</div></div></div>';
 const F=$("#rff");$('[name=centre]',F).onchange=e=>{const c=centres.find(x=>x.name===e.target.value);if(c){["dept","centrePhone","centreAddress"].forEach(k=>{const x=$('[name='+k+']',F);if(x&&!x.value)x.value=c[k==="centreAddress"?"address":k==="centrePhone"?"phone":"dept"]||""})}};
 const read=()=>readForm(F),need=r=>{if(!r.centre)return "Enter the referral centre";if(!r.reason)return "Enter the reason for referral";return ""};
 $("#rsv").onclick=async()=>{const r=read(),e=need(r);if(e)return toast(e);try{await api("/api/referral/save",Object.assign({referral:r},D.target));toast("Referral saved");D.target.visitId?chart(C.visit.id,true):ipChart(IPD.admission.id,true)}catch(x){toast(x.message)}};
 $("#rpr").onclick=()=>{const r=read(),e=need(r);if(e)return toast(e);printReferral(r,D.p)};
 $$("[data-rp]").forEach(b=>b.onclick=()=>printReferral(D.list[+b.dataset.rp],D.p));
 $("#rwa").onclick=()=>{const r=read(),e=need(r);if(e)return toast(e);const to=String(r.centrePhone||"").replace(/\\D/g,"").slice(-10);const txt="*Referral* from "+((CLIN&&CLIN.name)||"Rx Clinic")+"\\nTo: "+[r.toDoctor,r.dept,r.centre].filter(Boolean).join(", ")+"\\nPatient: "+D.p.name+", "+[D.p.age?D.p.age+" y":"",D.p.sex].filter(Boolean).join(" ")+" ("+(D.p.card||D.p.id||"")+")\\nUrgency: "+r.urgency+"\\n\\nReason: "+r.reason+"\\nDiagnosis: "+r.dx+"\\nVitals: "+r.vitals+"\\nCondition: "+r.condition+"\\n\\nReferring doctor: "+r.refDoctor+(r.refPhone?" ("+r.refPhone+")":"");if(to.length===10)waSend(to,txt);else{navigator.clipboard&&navigator.clipboard.writeText(txt);toast("No 10-digit centre number: message copied")}};
 $("#rai")&&($("#rai").onclick=async()=>{const b=$("#rai");b.disabled=true;b.textContent="Writing…";const r=read();
  try{const j=await aiJson("You are a doctor in India writing a referral letter to another hospital. Use only the facts below; do not invent findings or results. Be concise and clinical. Referral to: "+[r.dept,r.centre].filter(Boolean).join(", ")+". Reason given by the doctor: "+(r.reason||"not yet written")+". Urgency: "+r.urgency+".\\nCase:\\n"+D.case()+"\\nCurrent form (may be edited by the doctor):\\n"+RF_FIELDS.map(([k,l])=>l+": "+(r[k]||"")).join("\\n")+"\\nReply ONLY JSON {\\"reason\\":\\"clear reason, e.g. needs neurosurgical evaluation and CT-guided management not available here\\",\\"history\\":\\"\\",\\"past\\":\\"\\",\\"exam\\":\\"\\",\\"invest\\":\\"key results with abnormal values first\\",\\"dx\\":\\"\\",\\"treat\\":\\"treatment given here with doses and times\\",\\"condition\\":\\"\\",\\"questions\\":[\\"what we would like the receiving team to do\\"]}");
   const before={};RF_FIELDS.forEach(([k])=>{before[k]=$('[name='+k+']',F).value});
   RF_FIELDS.forEach(([k])=>{if(j[k]){const x=$('[name='+k+']',F);x.value=j[k]}});if((j.questions||[]).filter(Boolean).length){const x=$('[name=reason]',F);x.value=x.value.trim()+"\\nRequest: "+j.questions.filter(Boolean).join("; ")}
   $("#raiw").innerHTML='<div class="aibox"><small>AI rewrote the form from the case. Check every section.</small> <button class="btn" id="rund">Undo</button></div>';$("#rund").onclick=()=>{RF_FIELDS.forEach(([k])=>{$('[name='+k+']',F).value=before[k]});$("#raiw").innerHTML=""}}catch(e){toast(e.message)}
  b.disabled=false;b.textContent="Write with AI"})}
function printReferral(r,p){const row=(l,x)=>x?'<h2>'+esc(l)+'</h2><div style="white-space:pre-wrap">'+esc(x)+'</div>':"";
 const body='<div style="display:flex;justify-content:space-between;align-items:baseline;gap:10px"><h2 style="font-size:18px;margin:4px 0">Referral letter</h2><b style="color:'+(r.urgency==="Emergency"?"#c62828":r.urgency==="Urgent"?"#b26a00":"#0f5f6b")+'">'+esc(r.urgency||"")+'</b></div>'+
 '<p style="margin:2px 0"><b>To:</b> '+esc([r.toDoctor,r.dept].filter(Boolean).join(", "))+'<br><b>'+esc(r.centre||"")+'</b>'+(r.centreAddress?", "+esc(r.centreAddress):"")+(r.centrePhone?" · ☎ "+esc(r.centrePhone):"")+'</p><p style="margin:6px 0">Respected Sir / Madam, I am referring the above patient for your expert opinion and further management.</p>'+
 RF_FIELDS.map(([k,l])=>row(l,r[k])).join("")+'<h2>Transfer</h2><p style="margin:0">'+esc([r.transport&&"Transport: "+r.transport,r.escort&&"Escort: "+r.escort,r.docs&&"Documents sent: "+r.docs].filter(Boolean).join(" · "))+'</p>'+
 '<p class="note">Kindly send your findings and advice back with the patient. Contact: '+esc(r.refDoctor||"")+(r.refPhone?", "+esc(r.refPhone):"")+'.</p>';
 printDoc(letterhead({title:"Referral",patient:p,doctor:{name:r.refDoctor,qual:r.refQual,reg:r.refReg},extra:'<span>Referral date</span><b>'+esc(dt(r.date||today()))+'</b>',body}))}
function ipReferral(){return paneReferral()}

// ================= menu, notifications, modules =================
let PLANF=null;
const has=(f)=>!PLANF||PLANF[f]!==false;
const MENU=[["","Dashboard",["doctor","staff","billing"],null],["beds","Beds",["doctor","staff","billing"],"ip"],["ot","Theatre",["doctor","staff","billing"],"ot"],["followups","Follow-ups",["doctor","staff","billing"],null],
 ["pharmacy","Pharmacy",["pharmacy"],null],["lab","Lab & scans",["lab","diagnostics"],null],["insurance","Insurance",["billing"],"insurance"],["homecare","Home care",["doctor","staff","billing"],"homecare"],
 ["camps","Camps",["doctor","staff","billing"],"mobileunit"],["accounts","Accounts",["billing"],"reports"],["messages","Messages",["doctor","staff","billing"],"chat"],
 ["bot","SRK Bot",["doctor","staff","billing","pharmacy","lab","diagnostics"],null],["er","Emergency",["doctor","staff","billing"],"er"],["store","Store",["doctor","staff","billing","pharmacy","lab","diagnostics"],"store"],["mrd","Records",["doctor","staff","billing"],"mrd"],["drugs","Drugs",["doctor","staff","pharmacy"],null]];
const canSee=(roles)=>ME.role==="admin"||roles.includes(ME.role);
async function ensureMe(){
 if(!ME.role){const m=await api("/api/me");CLIN=m.clinic||{};ME={name:m.user?.name,role:m.role,branch:m.user?.branch||""};$("#me").textContent=ME.name||"";$("#role").textContent=ROLE[ME.role]||ME.role}
 if(!PLANF){try{PLANF=(await api("/api/plan")).plan.features}catch{PLANF={}}}
 drawMenu();
}
function drawMenu(){
 let nav=$("#nav");if(!nav){nav=document.createElement("nav");nav.id="nav";nav.className="nav";$(".top").after(nav)}
 const cur=(location.hash.replace("#","").split("-")[0])||"";
 nav.innerHTML=MENU.filter(([,,r,f])=>canSee(r)&&(!f||has(f))).map(([h,l])=>'<a href="#'+h+'" class="'+(cur===h||(h===""&&["v","ip"].includes(cur))||(h==="ot"&&cur==="ot")?"on":"")+'">'+l+'</a>').join("")+'<span class="sp"></span><button id="bell" title="Notifications">🔔<b id="bn"></b></button>';
 $("#bell").onclick=showBell;bellCount();
}
async function bellCount(){try{const r=await api("/api/notify/list");$("#bn").textContent=r.unread||"";$("#bn").style.display=r.unread?"inline-block":"none";window._notes=r.items;critBar()}catch{}}
/** Critical results stay on top of every screen until a doctor confirms seeing them. */
function critBar(){let b=$("#crit");const L=ME.role==="doctor"||ME.role==="admin"?(window._notes||[]).filter(n=>n.critical&&!n.ack):[];if(!L.length){b&&b.remove();return}
 if(!b){b=document.createElement("div");b.id="crit";b.setAttribute("role","alert");b.style.cssText="position:sticky;top:0;z-index:60;background:#9b1c1c;color:#fff;padding:8px 14px;max-height:40vh;overflow:auto";document.body.insertBefore(b,document.body.firstChild)}
 b.innerHTML=L.map(n=>'<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:4px 0"><b style="flex:1;min-width:220px">'+esc(n.title)+'<br><span style="font-weight:400">'+esc(n.body)+' · '+tm(n.at)+'</span></b><button class="btn" style="background:#fff;color:#7a1212" data-co="'+esc(n.link)+'">Open chart</button><button class="btn" style="background:#fff;color:#7a1212" data-ca="'+esc(n.id)+'">Seen, I will act on it</button></div>').join("");
 $$("[data-co]",b).forEach(x=>x.onclick=()=>{location.hash=x.dataset.co});$$("[data-ca]",b).forEach(x=>x.onclick=async()=>{x.disabled=true;try{await api("/api/critical/ack",{id:x.dataset.ca});bellCount()}catch(e){x.disabled=false;toast(e.message)}})}
setInterval(()=>{if(document.visibilityState==="visible"&&ME.role)bellCount()},60000);
function showBell(){const items=window._notes||[];const m=document.createElement("div");m.className="modal";
 m.innerHTML='<div><h3 style="margin-top:0">Notifications</h3>'+(items.length?items.map(n=>'<div class="note" style="margin-bottom:6px;cursor:pointer;'+(n.read?"opacity:.6":"")+'" data-l="'+esc(n.link)+'"><h5>'+esc(n.title)+'</h5><div>'+esc(n.body)+'</div><div class="m">'+tm(n.at)+'</div></div>').join(""):'<div class="empty">Nothing new.</div>')+'<div class="acts"><button class="btn p" id="nc">Close</button></div></div>';
 document.body.appendChild(m);$("#nc",m).onclick=()=>m.remove();
 $$("[data-l]",m).forEach(d=>d.onclick=()=>{m.remove();if(d.dataset.l)location.hash=d.dataset.l});
 const ids=items.filter(n=>!n.read).map(n=>n.id);if(ids.length)api("/api/notify/read",{ids}).then(bellCount).catch(()=>{});}
const shell=(title,tabs,cur,cb)=>'<div class="bar2"><h1>'+esc(title)+'</h1><div class="sp"></div></div>'+(tabs?'<div class="sub">'+tabs.map(([k,l])=>'<button data-tb="'+k+'" class="'+(cur===k?"on":"")+'">'+l+'</button>').join("")+'</div>':"")+'<div id="mb"></div>';
function bindTabs(set){$$("[data-tb]").forEach(b=>b.onclick=()=>set(b.dataset.tb))}
const tiles=(arr)=>'<div class="tiles" style="grid-template-columns:repeat('+Math.min(arr.length,5)+',minmax(0,1fr))">'+arr.map(([l,v,c,s])=>'<div class="tile" style="background:var(--'+(c||"t4")+');cursor:default"><b style="grid-column:1/-1">'+esc(v)+'</b><span class="n" style="grid-column:1/-1">'+esc(l)+'</span>'+(s?'<div class="s">'+esc(s)+'</div>':"")+'</div>').join("")+'</div>';
const bars=(rows,max)=>'<div style="display:grid;gap:6px">'+rows.map(([l,v,t])=>'<div style="display:grid;grid-template-columns:120px 1fr 110px;gap:8px;align-items:center;font-size:12.5px"><span>'+esc(l)+'</span><span style="background:#e4ecee;border-radius:4px;height:12px;overflow:hidden"><i style="display:block;height:100%;background:var(--accent);width:'+(max?Math.round(v/max*100):0)+'%"></i></span><b style="text-align:right">'+esc(t??v)+'</b></div>').join("")+'</div>';
async function findPatient(q){const r=await api("/api/patients/search",{q});if(!r.patients.length)throw new Error("No patient found");return r.patients[0]}
async function waSend(phone,text){if(!phone)return toast("No mobile number");try{const r=await api("/api/wa/send",{phone,text});if(r.sent)toast("WhatsApp message sent");else window.open(r.link,"_blank")}catch(e){toast(e.message)}}

// ---------- pharmacy ----------
let PTAB="alerts";
async function pagePharmacy(){
 $("#app").innerHTML=shell("Pharmacy",[["alerts","Alerts"],["purchase","Purchases"],["stock","Stock"]],PTAB);bindTabs(t=>{PTAB=t;pagePharmacy()});const mb=$("#mb");
 if(PTAB==="alerts"){const a=await api("/api/pharmacy/alerts");
  mb.innerHTML=tiles([["Low stock",a.low.length,"t2"],["Expiring in 90 days",a.expiring.length,"t5"],["Expired",a.expired.length,"t5"],["Items in stock list",a.stock,"t3"]])+'<div class="grid2">'+
  panel("Low stock (at or below reorder level)",["Item","Stock","Reorder at","Type"],a.low.map(x=>'<tr><td>'+esc(x.name)+'</td><td style="color:var(--red);font-weight:700">'+x.stock+'</td><td>'+x.reorder+'</td><td>'+esc(x.category)+'</td></tr>'),"All items are above their reorder level")+
  panel("Expiring soon",["Item","Batch","Expiry","Qty"],a.expiring.map(x=>'<tr><td>'+esc(x.name)+'</td><td>'+esc(x.batch)+'</td><td style="color:var(--amber);font-weight:600">'+esc(x.expiry)+'</td><td>'+x.qty+'</td></tr>'),"Nothing expires in the next 90 days")+
  panel("Expired: remove from shelves",["Item","Batch","Expiry","Qty"],a.expired.map(x=>'<tr><td>'+esc(x.name)+'</td><td>'+esc(x.batch)+'</td><td style="color:var(--red);font-weight:700">'+esc(x.expiry)+'</td><td>'+x.qty+'</td></tr>'),"No expired stock")+'</div>'}
 else if(PTAB==="purchase"){let sup=[];try{sup=(await api("/api/rec/list",{coll:"suppliers"})).items}catch{}const pu=(await api("/api/pharmacy/purchases")).purchases;
  const row='<tr><td><select data-k="category"><option value="drug">Drug</option><option value="non-drug">Non-drug</option></select></td><td><input data-k="generic" placeholder="Generic / item"></td><td><input data-k="strength"></td><td><input data-k="form" value="Tab"></td><td><input data-k="brand"></td><td><input data-k="batch"></td><td><input data-k="expiry" type="month"></td><td><input data-k="qty" inputmode="numeric"></td><td><input data-k="cost" inputmode="decimal"></td><td><input data-k="mrp" inputmode="decimal"></td><td><button class="btn d" data-x>✕</button></td></tr>';
  mb.innerHTML='<div class="panel" style="margin-bottom:12px"><h3>New purchase (stock in)</h3><div class="pb" id="pf"><div class="fr">'+fld("supplier","Supplier",{list:"sups"})+fld("invoice","Invoice no")+fld("date","Invoice date",{type:"date",v:today()})+fld("paid","Paid?",{opts:["Not paid","Paid"]})+'</div><datalist id="sups">'+sup.map(x=>'<option value="'+esc(x.name)+'">').join("")+'</datalist>'+
  '<div style="overflow:auto"><table class="rx" style="min-width:1100px"><thead><tr><th>Type</th><th>Item</th><th>Strength</th><th>Form</th><th>Brand</th><th>Batch</th><th>Expiry</th><th>Qty</th><th>Cost/unit</th><th>MRP/unit</th><th></th></tr></thead><tbody id="pb">'+row+row+'</tbody></table></div><div><button class="btn" id="pa">+ Row</button></div><div class="acts"><button class="btn p" id="ps">Save purchase and add to stock</button></div></div></div>'+
  '<div class="grid2" style="grid-template-columns:minmax(0,1.6fr) minmax(0,1fr)">'+panel("Purchases",["No","Date","Supplier","Invoice","Items","Total"],pu.map(x=>'<tr><td>'+esc(x.no)+'</td><td>'+dt(x.date)+'</td><td>'+esc(x.supplier)+'</td><td>'+esc(x.invoice)+'</td><td>'+x.lines.length+'</td><td>'+inr(x.total)+(x.paid?"":' <span class="pill amb">Unpaid</span>')+'</td></tr>'),"No purchases yet")+
  '<div class="panel"><h3>Suppliers</h3><div class="pb" id="sf"><div class="fr">'+fld("name","Name")+fld("phone","Phone")+fld("gstin","GSTIN")+'</div><div class="acts"><button class="btn p" id="ss">Add supplier</button></div>'+sup.map(x=>'<div>'+esc(x.name)+' · '+esc(x.phone||"")+' '+esc(x.gstin||"")+'</div>').join("")+'</div></div></div>';
  const bindX=()=>$$("[data-x]").forEach(b=>b.onclick=()=>b.closest("tr").remove());bindX();
  $("#pa").onclick=()=>{$("#pb").insertAdjacentHTML("beforeend",row);bindX()};
  $("#ps").onclick=async()=>{const f=readForm($("#pf"));const items=$$("#pb tr").map(tr=>{const o={};$$("[data-k]",tr).forEach(x=>o[x.dataset.k]=x.value.trim());return o}).filter(x=>x.generic&&+x.qty>0);
   if(!items.length)return toast("Enter at least one item with quantity");try{const r=await api("/api/pharmacy/purchase",{supplier:f.supplier,invoice:f.invoice,date:f.date,paid:f.paid==="Paid",items});toast("Purchase "+r.purchase.no+" saved: "+r.purchase.lines.length+" items added to stock");pagePharmacy()}catch(e){toast(e.message)}};
  $("#ss").onclick=async()=>{const f=readForm($("#sf"));if(!f.name)return toast("Enter the supplier name");try{await api("/api/rec/save",{coll:"suppliers",item:f});pagePharmacy()}catch(e){toast(e.message)}}}
 else{const st=(await api("/api/pharmacy/stock")).stock;let q="",cat="all";
  const draw=()=>{const L=st.filter(s=>(cat==="all"||(s.category||"drug")===cat)&&(!q||(s.generic+" "+(s.brand||"")).toLowerCase().includes(q)));
   $("#sl").innerHTML='<table><thead><tr><th>Item</th><th>Type</th><th>Stock</th><th>Reorder at</th><th>MRP</th><th>Batches (expiry · qty)</th><th></th></tr></thead><tbody>'+L.map(s=>'<tr data-id="'+s.id+'"><td><b>'+esc([s.form,s.generic,s.strength].filter(Boolean).join(" "))+'</b><br><small>'+esc(s.brand||"")+'</small></td><td><select data-k="category"><option value="drug"'+((s.category||"drug")==="drug"?" selected":"")+'>Drug</option><option value="non-drug"'+(s.category==="non-drug"?" selected":"")+'>Non-drug</option></select></td><td><input data-k="stock" value="'+(s.stock||0)+'" style="width:70px"></td><td><input data-k="reorder" value="'+(s.reorder??10)+'" style="width:60px"></td><td><input data-k="price" value="'+(s.price||0)+'" style="width:70px"></td><td style="font-size:12px">'+(s.batches||[]).map(b=>esc((b.batch||"–")+" · "+(b.expiry||"–")+" · "+b.qty)).join("<br>")+'</td><td><button class="btn" data-sv>Save</button></td></tr>').join("")+'</tbody></table>';
   $$("[data-sv]").forEach(b=>b.onclick=async()=>{const tr=b.closest("tr"),s=st.find(x=>x.id===tr.dataset.id),o={};$$("[data-k]",tr).forEach(x=>o[x.dataset.k]=x.value);
    try{await api("/api/pharmacy/stock/save",{item:Object.assign({},s,{stock:+o.stock,reorder:+o.reorder,price:+o.price,category:o.category})});toast("Saved")}catch(e){toast(e.message)}})};
  mb.innerHTML='<div class="bar2"><input id="sq" class="chip" placeholder="Search"><button class="chip on" data-c="all">All</button><button class="chip" data-c="drug">Drugs</button><button class="chip" data-c="non-drug">Non-drug</button></div><div class="tbl-wrap" id="sl"></div>';
  $("#sq").oninput=(e)=>{q=e.target.value.toLowerCase();draw()};$$("[data-c]").forEach(b=>b.onclick=()=>{cat=b.dataset.c;$$("[data-c]").forEach(x=>x.classList.toggle("on",x===b));draw()});draw()}
}

// ---------- files ----------
function pickFile(){return new Promise(res=>{const i=document.createElement("input");i.type="file";i.accept="image/*,application/pdf";i.onchange=()=>res(i.files[0]);i.click()})}
async function toB64(file){
 if(file.type.startsWith("image/")){const img=await createImageBitmap(file);const s=Math.min(1,1600/Math.max(img.width,img.height));const c=document.createElement("canvas");c.width=Math.round(img.width*s);c.height=Math.round(img.height*s);c.getContext("2d").drawImage(img,0,0,c.width,c.height);return {type:"image/jpeg",data:c.toDataURL("image/jpeg",.75).split(",")[1]}}
 if(file.size>5000000)throw new Error("PDF is too large. Keep it under 5 MB.");
 const u=new Uint8Array(await file.arrayBuffer());let bin="";for(let i=0;i<u.length;i+=8192)bin+=String.fromCharCode(...u.subarray(i,i+8192));return {type:"application/pdf",data:btoa(bin)}}
async function uploadFor(meta){const f=await pickFile();if(!f)return false;try{const b=await toB64(f);await api("/api/files/upload",Object.assign({name:f.name,type:b.type,data:b.data},meta));toast("Uploaded");return true}catch(e){toast(e.message);return false}}
async function viewFile(id){try{const f=await api("/api/files/get",{id});const url="data:"+f.type+";base64,"+f.data;
 const m=document.createElement("div");m.className="modal";m.innerHTML='<div style="max-width:900px"><h3 style="margin-top:0">'+esc(f.name)+'</h3>'+(f.type==="application/pdf"?'<iframe src="'+url+'" style="width:100%;height:70vh;border:1px solid var(--line)"></iframe>':'<img src="'+url+'" style="max-width:100%">')+'<div class="acts"><a class="btn" download="'+esc(f.name)+'" href="'+url+'">Download</a><button class="btn p" id="fc">Close</button></div></div>';
 document.body.appendChild(m);$("#fc",m).onclick=()=>m.remove()}catch(e){toast(e.message)}}

// ---------- lab and diagnostics ----------
async function pageLab(){
 const kind=ME.role==="diagnostics"?"imaging":"lab";const o=(await api("/api/orders/list",{kind})).orders;
 $("#app").innerHTML=shell(ME.role==="diagnostics"?"Diagnostics":"Lab")+'';
 $("#mb").innerHTML='<div class="tbl-wrap"><table><thead><tr><th>Test</th><th>Patient</th><th>Ordered</th><th>Status</th><th>Files</th><th></th></tr></thead><tbody>'+(o.length?o.map(x=>'<tr data-id="'+x.id+'"><td><b>'+esc(x.test)+'</b><br><small>'+esc(x.modality||"Lab")+'</small></td><td>'+esc(x.patient?.name)+'<br><small>'+esc(x.patient?.id||"")+' · token '+esc(x.token)+'</small></td><td>'+tm(x.orderedAt)+'</td><td>'+(x.status==="reported"?'<span class="pill grn">Reported</span>':'<span class="pill amb">'+esc(x.status)+'</span>')+'</td><td>'+(x.files||[]).map((f,i)=>'<button class="btn" data-f="'+f+'">File '+(i+1)+'</button>').join(" ")+'</td><td style="white-space:nowrap"><button class="btn" data-up>Upload photo/PDF</button> '+(x.status!=="reported"?'<button class="btn p" data-rep>Enter report</button>':'<button class="btn" data-rep>Correct report</button>'+(x.versions?" "+verBtn("order",x.id,x.versions):""))+'</td></tr>').join(""):'<tr><td colspan="6" class="empty">No orders.</td></tr>')+'</tbody></table></div>';
 $$("[data-f]").forEach(b=>b.onclick=()=>viewFile(b.dataset.f));
 $$("[data-up]").forEach(b=>b.onclick=async()=>{const x=o.find(y=>y.id===b.closest("tr").dataset.id);if(await uploadFor({orderId:x.id,patientId:x.patient?.id,visitId:x.visitId}))pageLab()});
 $$("[data-rep]").forEach(b=>b.onclick=()=>{const x=o.find(y=>y.id===b.closest("tr").dataset.id);const m=document.createElement("div");m.className="modal";
  m.innerHTML='<div><h3 style="margin-top:0">'+esc(x.test)+' · '+esc(x.patient?.name)+'</h3><div id="rf">'+fld("result",kind==="imaging"?"Findings":"Results (values with units and ranges)",{rows:8,v:x.result||""})+fld("impression",kind==="imaging"?"Impression":"Comment",{rows:2,v:x.impression||""})+'<label style="display:flex;gap:8px;align-items:center;padding:6px 0"><input type="checkbox" id="rcr"> Critical: alert the doctor now</label><p style="font-size:12px;color:var(--muted);margin:0">Critical blood values are found automatically.</p></div><div class="acts"><button class="btn" id="rc">Cancel</button><button class="btn p" id="rs">Send report</button></div></div>';
  document.body.appendChild(m);$("#rc",m).onclick=()=>m.remove();$("#rs",m).onclick=async()=>{const f=readForm($("#rf",m));try{await api("/api/orders/update",{id:x.id,status:"reported",result:f.result,impression:f.impression,critical:$("#rcr",m).checked});m.remove();toast("Report sent to the doctor");pageLab()}catch(e){toast(e.message)}}});
}

// ---------- accounts ----------
let ATAB="sales",AF={from:today().slice(0,8)+"01",to:today(),g:"day"};
const EXPCAT=["Salary","Rent","Electricity","Water","Internet & phone","Consumables","Medicines purchase","Equipment","Maintenance","Marketing","Bank charges","Taxes","Other"];
async function pageAccounts(){
 const tabs=[["sales","Sales"],["doctors","Doctor revenue"],["dues","Dues"],["expenses","Expenses"],["goals","Goals"],["appts","Appointments"],["branches","Branches"]];
 $("#app").innerHTML=shell("Accounts",tabs,ATAB);bindTabs(t=>{ATAB=t;pageAccounts()});const mb=$("#mb");
 const range='<div class="bar2">From <input type="date" id="af" class="chip" value="'+AF.from+'"> to <input type="date" id="at" class="chip" value="'+AF.to+'">'+(ATAB==="sales"?' <select id="ag" class="chip"><option value="day"'+(AF.g==="day"?" selected":"")+'>By day</option><option value="month"'+(AF.g==="month"?" selected":"")+'>By month</option></select>':"")+' <button class="chip" data-q="m">This month</button><button class="chip" data-q="y">This year</button><button class="chip" data-q="l">Last month</button></div>';
 const bindRange=()=>{$("#af")&&($("#af").onchange=e=>{AF.from=e.target.value;pageAccounts()});$("#at")&&($("#at").onchange=e=>{AF.to=e.target.value;pageAccounts()});$("#ag")&&($("#ag").onchange=e=>{AF.g=e.target.value;pageAccounts()});
  $$("[data-q]").forEach(b=>b.onclick=()=>{const t=today();if(b.dataset.q==="m"){AF.from=t.slice(0,8)+"01";AF.to=t;AF.g="day"}else if(b.dataset.q==="y"){AF.from=t.slice(0,5)+"01-01";AF.to=t;AF.g="month"}else{const d=new Date(t.slice(0,8)+"01T00:00:00Z");d.setUTCDate(0);AF.to=d.toISOString().slice(0,10);AF.from=AF.to.slice(0,8)+"01";AF.g="day"}pageAccounts()})};
 if(["sales","doctors","branches","goals"].includes(ATAB)){
  const r=await api("/api/reports/sales",{from:AF.from,to:AF.to,groupBy:AF.g});
  if(ATAB==="sales"){const mx=Math.max(1,...r.byPeriod.map(p=>p.billed));
   mb.innerHTML=range+tiles([["Billed",inr(r.billed),"t4"],["Collected",inr(r.collected),"t3"],["Expenses",inr(r.expenses),"t2"],["Net (collected − expenses)",inr(r.net),r.net>=0?"t3":"t5"],["Bills",r.bills,"t1"]])+
   '<div class="grid2"><div class="panel"><h3>Billed by '+(AF.g==="month"?"month":"day")+'</h3><div class="pb">'+(r.byPeriod.length?bars(r.byPeriod.map(p=>[p.period,p.billed,inr(p.billed)]),mx):'<div class="empty">No bills in this period</div>')+'</div></div>'+
   '<div class="panel"><h3>By department</h3><div class="pb">'+bars(Object.entries(r.byDept).map(([k,v])=>[{opd:"OPD",pharmacy:"Pharmacy",lab:"Lab",diagnostics:"Diagnostics",ip:"Inpatient"}[k]||k,v,inr(v)]),Math.max(1,...Object.values(r.byDept)))+'</div></div></div>'+
   '<div class="tbl-wrap" style="margin-top:12px"><table><thead><tr><th>Period</th><th>OPD</th><th>Pharmacy</th><th>Lab</th><th>Diagnostics</th><th>Inpatient</th><th>Billed</th><th>Collected</th></tr></thead><tbody>'+r.byPeriod.map(p=>'<tr><td>'+esc(p.period)+'</td>'+["opd","pharmacy","lab","diagnostics","ip","billed","collected"].map(k=>'<td>'+inr(p[k])+'</td>').join("")+'</tr>').join("")+'</tbody></table></div>'+
   (Object.keys(r.expByCat).length?'<div class="panel" style="margin-top:12px"><h3>Expenses by category</h3><div class="pb">'+bars(Object.entries(r.expByCat).map(([k,v])=>[k,v,inr(v)]),Math.max(...Object.values(r.expByCat)))+'</div></div>':"")}
  else if(ATAB==="doctors"){const mx=Math.max(1,...r.byDoctor.map(d=>d.revenue));mb.innerHTML=range+'<div class="panel"><h3>Doctor-wise revenue</h3><div class="pb">'+(r.byDoctor.length?bars(r.byDoctor.map(d=>[d.doctor,d.revenue,inr(d.revenue)+" · "+d.patients+" pts"]),mx):'<div class="empty">No data</div>')+'</div></div><p class="m" style="color:var(--muted)">Revenue counts bills linked to each doctor\\'s OPD visits and inpatient final bills.</p>'}
  else if(ATAB==="branches"){let br=[];try{br=(await api("/api/rec/list",{coll:"branches"})).items}catch{}
   mb.innerHTML=range+'<div class="grid2"><div class="panel"><h3>Revenue by branch</h3><div class="pb">'+bars(Object.entries(r.byBranch).map(([k,v])=>[k,v,inr(v)]),Math.max(1,...Object.values(r.byBranch)))+'</div></div>'+
   '<div class="panel"><h3>Branches</h3><div class="pb">'+br.map(b=>'<div>'+esc(b.name)+' · '+esc(b.address||"")+'</div>').join("")+(ME.role==="admin"?'<div id="bf" class="fr">'+fld("name","Branch name")+fld("address","Address")+'</div><div class="acts"><button class="btn p" id="ba">Add branch</button></div><p class="m" style="color:var(--muted)">Set each person\\'s branch in the app: Admin → Staff logins. Their bills are counted under that branch.</p>':"")+'</div></div></div>';
   $("#ba")&&($("#ba").onclick=async()=>{const f=readForm($("#bf"));if(!f.name)return toast("Enter the name");try{await api("/api/rec/save",{coll:"branches",item:f});pageAccounts()}catch(e){toast(e.message)}})}
  else{let G=[];try{G=(await api("/api/rec/list",{coll:"goals"})).items}catch{}
   const mth=AF.to.slice(0,7);const g=G.find(x=>x.month===mth)||{};const m=await api("/api/reports/sales",{from:mth+"-01",to:AF.to,groupBy:"month"});
   const prog=(l,t,v)=>t>0?'<div style="margin-bottom:10px"><div style="display:flex;justify-content:space-between"><b>'+l+'</b><span>'+inr(v)+' of '+inr(t)+' · '+Math.round(v/t*100)+'%</span></div><div style="background:#e4ecee;border-radius:6px;height:14px;overflow:hidden"><i style="display:block;height:100%;width:'+Math.min(100,Math.round(v/t*100))+'%;background:'+(v>=t?"var(--green)":"var(--accent)")+'"></i></div></div>':"";
   mb.innerHTML='<div class="bar2">Month <input type="month" id="gm" class="chip" value="'+mth+'"></div><div class="grid2"><div class="panel"><h3>Progress · '+mth+'</h3><div class="pb">'+(g.total?prog("Total",+g.total,m.billed)+["opd","pharmacy","lab","diagnostics","ip"].map(k=>prog({opd:"OPD",pharmacy:"Pharmacy",lab:"Lab",diagnostics:"Diagnostics",ip:"Inpatient"}[k],+g[k]||0,m.byDept[k]||0)).join(""):'<div class="empty">No goal set for this month.</div>')+'</div></div>'+
   (ME.role==="admin"?'<div class="panel"><h3>Set goals for '+mth+'</h3><div class="pb" id="gf"><div class="fr">'+[["total","Total ₹"],["opd","OPD ₹"],["pharmacy","Pharmacy ₹"],["lab","Lab ₹"],["diagnostics","Diagnostics ₹"],["ip","Inpatient ₹"]].map(([k,l])=>fld(k,l,{v:g[k]||""})).join("")+'</div><div class="acts"><button class="btn p" id="gs">Save goals</button></div></div></div>':"")+'</div>';
   $("#gm").onchange=e=>{AF.to=e.target.value+"-28";AF.from=e.target.value+"-01";pageAccounts()};
   $("#gs")&&($("#gs").onclick=async()=>{const f=readForm($("#gf"));Object.keys(f).forEach(k=>f[k]=+f[k]||0);f.month=mth;try{await api("/api/rec/save",{coll:"goals",id:g.id,item:f});toast("Goals saved");pageAccounts()}catch(e){toast(e.message)}})}
  bindRange()}
 else if(ATAB==="dues"){const r=await api("/api/reports/dues");
  mb.innerHTML=tiles([["Total outstanding",inr(r.total),"t5"],...Object.entries(r.ageing).map(([k,v])=>[k,inr(v),"t2"])])+
  '<div class="tbl-wrap"><table><thead><tr><th>Bill</th><th>Patient</th><th>Date</th><th>Age</th><th>Total</th><th>Balance</th><th></th></tr></thead><tbody>'+(r.bills.map(b=>'<tr data-id="'+b.id+'"><td>'+esc(b.no)+'<br><small>'+esc(b.dept)+'</small></td><td>'+esc(b.patient?.name)+'<br><small>'+esc(b.patient?.id||"")+' '+esc(b.patient?.phone||"")+'</small></td><td>'+dt(b.date)+'</td><td>'+b.days+' d</td><td>'+inr(b.total)+'</td><td style="color:var(--red);font-weight:700">'+inr(b.balance)+'</td><td style="white-space:nowrap"><button class="btn" data-wa>WhatsApp reminder</button> <button class="btn p" data-pay>Collect online</button></td></tr>').join("")||'<tr><td colspan="7" class="empty">No pending dues</td></tr>')+'</tbody></table></div>'+
  (r.inpatients.length?panel("Running inpatient balances",["IP no","Patient","Ward","Total","Advance","Due"],r.inpatients.map(x=>'<tr class="r" onclick="location.hash=\\'ip-'+x.id+'\\'"><td>'+esc(x.no)+'</td><td>'+esc(x.patient?.name)+'</td><td>'+esc(x.ward)+'</td><td>'+inr(x.total)+'</td><td>'+inr(x.advance)+'</td><td style="color:var(--red)">'+inr(x.due)+'</td></tr>')):"");
  $$("[data-wa]").forEach(b=>b.onclick=()=>{const x=r.bills.find(y=>y.id===b.closest("tr").dataset.id);waSend(x.patient?.phone,"Dear "+x.patient?.name+", a balance of "+inr(x.balance)+" is pending on your "+x.dept+" bill "+x.no+". Please pay at the clinic or by UPI. Thank you.")});
  $$("[data-pay]").forEach(b=>b.onclick=()=>payOnline(b.closest("tr").dataset.id,r.bills.find(y=>y.id===b.closest("tr").dataset.id)))}
 else if(ATAB==="expenses"){const L=(await api("/api/rec/list",{coll:"expenses",from:AF.from,to:AF.to})).items;const tot=L.reduce((x,e)=>x+(+e.amount||0),0);
  mb.innerHTML=range+'<div class="grid2" style="grid-template-columns:minmax(0,.8fr) minmax(0,1.5fr)"><div class="panel"><h3>Add expense</h3><div class="pb" id="ef"><div class="fr">'+fld("date","Date",{type:"date",v:today()})+fld("category","Category",{opts:EXPCAT})+fld("amount","Amount ₹")+fld("mode","Paid by",{opts:["Cash","UPI","Bank transfer","Card","Cheque"]})+'</div>'+fld("paidTo","Paid to")+fld("note","Note")+'<div class="acts"><button class="btn p" id="es">Save</button></div></div></div>'+
  panel("Expenses · total "+inr(tot),["Date","Category","Paid to","Mode","Amount",""],L.map(e=>'<tr><td>'+dt(e.date)+'</td><td>'+esc(e.category)+'</td><td>'+esc(e.paidTo||"")+'<br><small>'+esc(e.note||"")+'</small></td><td>'+esc(e.mode)+'</td><td>'+inr(e.amount)+'</td><td><button class="btn d" data-del="'+e.id+'">✕</button></td></tr>'),"No expenses in this period")+'</div>';
  bindRange();$("#es").onclick=async()=>{const f=readForm($("#ef"));f.amount=+f.amount;if(!(f.amount>0))return toast("Enter the amount");try{await api("/api/rec/save",{coll:"expenses",item:f});toast("Expense saved");pageAccounts()}catch(e){toast(e.message)}};
  $$("[data-del]").forEach(b=>b.onclick=async()=>{try{await api("/api/rec/delete",{coll:"expenses",id:b.dataset.del});pageAccounts()}catch(e){toast(e.message)}})}
 else{const a=await api("/api/reports/appointments",{from:AF.from,to:AF.to});const wk=["Mon","Tue","Wed","Thu","Fri","Sat","Sun"];
  mb.innerHTML=range+tiles([["Appointments",a.total,"t1"],["Completed",a.completed,"t3"],["No-show",a.noShow+" ("+a.noShowRate+"%)","t5"],["Cancelled",a.cancelled,"t2"],["Check-ins (all visits)",a.walkIns,"t4"]])+
  '<div class="grid2"><div class="panel"><h3>By weekday</h3><div class="pb">'+bars(wk.map(d=>[d,a.byWeekday[d]||0]),Math.max(1,...Object.values(a.byWeekday)))+'</div></div><div class="panel"><h3>By hour</h3><div class="pb">'+bars(Object.keys(a.byHour).sort().map(h=>[h,a.byHour[h]]),Math.max(1,...Object.values(a.byHour)))+'</div></div>'+
  '<div class="panel"><h3>Clinic or video</h3><div class="pb">'+bars(Object.entries(a.byMode).map(([k,v])=>[k==="tele"?"Video":"Clinic",v]),Math.max(1,...Object.values(a.byMode)))+'</div></div><div class="panel"><h3>How they booked</h3><div class="pb">'+bars(Object.entries(a.bySource),Math.max(1,...Object.values(a.bySource)))+'</div></div></div>';bindRange()}
}
let QRLIB=null;
async function payOnline(id,b){try{const r=await api("/api/pay/link",{billId:id});
 const m=document.createElement("div");m.className="modal";m.innerHTML='<div style="max-width:420px;text-align:center"><h3 style="margin-top:0">Collect '+inr(r.amount)+'</h3><p>Bill '+esc(r.no)+'</p><div id="qr" style="display:inline-block;padding:8px;background:#fff"></div>'+(r.upi?'<p class="m">Patient scans with any UPI app (GPay, PhonePe, Paytm).</p>':'<p class="m">Add your clinic UPI ID in the app: Admin → Clinic details.</p>')+(r.link?'<p><a href="'+esc(r.link)+'" target="_blank">'+esc(r.link)+'</a></p>':"")+'<div class="acts">'+(r.link||r.upi?'<button class="btn" id="qw">Send on WhatsApp</button>':"")+'<button class="btn p" id="qc">Close</button></div></div>';
 document.body.appendChild(m);$("#qc",m).onclick=()=>m.remove();
 if(r.upi){if(!QRLIB){await new Promise((ok,no)=>{const s=document.createElement("script");s.src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js";s.onload=ok;s.onerror=no;document.head.appendChild(s)});QRLIB=1}new QRCode($("#qr",m),{text:r.upi,width:220,height:220})}
 $("#qw",m)&&($("#qw",m).onclick=()=>waSend(b?.patient?.phone,"Please pay "+inr(r.amount)+" for bill "+r.no+". "+(r.link?"Pay online: "+r.link:"UPI: "+r.upi)))}catch(e){toast(e.message)}}

// ---------- bed board ----------
async function pageBeds(){
 const d=await api("/api/beds");
 $("#app").innerHTML=shell("Bed board")+'';
 const mb=$("#mb");
 mb.innerHTML=tiles([["Beds",d.totals.beds,"t4"],["Occupied",d.totals.occupied,"t5"],["Free",d.totals.free,"t3"],["Admitted without a matching bed",d.unassigned.length,"t2"]])+
 d.wards.map(w=>'<div class="panel" style="margin-bottom:12px"><h3>'+esc(w.name)+' <small>'+w.occupied+' occupied · '+w.free+' free</small></h3><div class="pb" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px">'+
  w.beds.map(b=>b.admission?'<a href="#ip-'+b.admission.id+'" style="text-decoration:none;color:inherit;border:1px solid #f1b8b0;background:#fde7e5;border-radius:8px;padding:8px"><b>'+esc(b.bed)+'</b><br>'+esc(b.admission.patient?.name)+'<br><small>'+esc(b.admission.no)+' · day '+b.admission.day+'</small></a>'
   :'<div style="border:1px solid #bfe3cf;background:#e2f4ec;border-radius:8px;padding:8px"><b>'+esc(b.bed)+'</b><br><span style="color:var(--green)">'+(b.blocked?"Blocked":"Free")+'</span></div>').join("")+'</div></div>').join("")+
 (d.unassigned.length?panel("Admitted, bed not on the board",["IP no","Patient","Ward","Bed"],d.unassigned.map(a=>'<tr class="r" onclick="location.hash=\\'ip-'+a.id+'\\'"><td>'+esc(a.no)+'</td><td>'+esc(a.patient?.name)+'</td><td>'+esc(a.ward)+'</td><td>'+esc(a.bed||"–")+'</td></tr>')):"")+
 (ME.role==="admin"?'<div class="panel" style="margin-top:12px"><h3>Set up wards and beds</h3><div class="pb" id="wf"><div class="fr">'+fld("name","Ward name",{ph:"Private rooms, 2nd floor"})+fld("match","Room type (from price list)",{ph:"Private room"})+fld("order","Order",{v:"1"})+'</div>'+fld("beds","Bed numbers, separated by commas",{rows:2,ph:"P-201, P-202, P-203"})+'<div class="acts"><button class="btn p" id="ws">Add ward</button></div>'+d.wards.map(w=>'<div style="display:flex;gap:8px;align-items:center">'+esc(w.name)+' · '+w.beds.length+' beds <button class="btn d" data-wd="'+w.id+'">Remove</button></div>').join("")+'</div></div>':(d.wards.length?"":'<div class="empty">No wards set up yet. The admin adds wards and beds here.</div>'));
 $("#ws")&&($("#ws").onclick=async()=>{const f=readForm($("#wf"));if(!f.name||!f.beds)return toast("Enter the ward name and beds");f.order=+f.order||1;try{await api("/api/rec/save",{coll:"wards",item:f});pageBeds()}catch(e){toast(e.message)}});
 $$("[data-wd]").forEach(b=>b.onclick=async()=>{try{await api("/api/rec/delete",{coll:"wards",id:b.dataset.wd});pageBeds()}catch(e){toast(e.message)}});
}

// ---------- insurance ----------
let ITB="claims",ISF="open";
const SCHEMES=["Private insurance","PM-JAY (Ayushman Bharat)","CMCHIS (Tamil Nadu)","CGHS","ECHS","ESI","Corporate","Other"];
const CST={"draft":"amb","pre-auth sent":"amb","query":"red","approved":"grn","enhancement sent":"amb","final claim sent":"amb","settled":"grn","rejected":"red","closed":"gry"};
async function pageInsurance(){
 $("#app").innerHTML=shell("Insurance desk",[["claims","Claims"],["policies","Patient policies"],["corporates","Corporates"]],ITB);bindTabs(t=>{ITB=t;pageInsurance()});const mb=$("#mb");
 if(ITB==="claims"){const L=(await api("/api/rec/list",{coll:"claims"})).items;const open=(c)=>!["settled","rejected","closed"].includes(c.status);const S=L.filter(c=>ISF==="all"||(ISF==="open"?open(c):!open(c)));
  mb.innerHTML=tiles([["Open claims",L.filter(open).length,"t2"],["Approved amount",inr(L.reduce((x,c)=>x+(c.approved||0),0)),"t3"],["Settled",inr(L.reduce((x,c)=>x+(c.settled||0),0)),"t4"],["Deductions",inr(L.reduce((x,c)=>x+(c.deduction||0),0)),"t5"]])+
  '<div class="bar2">'+[["open","Open"],["done","Closed"],["all","All"]].map(([k,l])=>'<button class="chip'+(ISF===k?" on":"")+'" data-f="'+k+'">'+l+'</button>').join(" ")+'<div class="sp"></div><button class="btn p" id="nc">New claim</button></div>'+
  '<div class="tbl-wrap"><table><thead><tr><th>Claim</th><th>Patient</th><th>Insurer / TPA</th><th>Scheme</th><th>Requested</th><th>Approved</th><th>Settled</th><th>Status</th></tr></thead><tbody>'+(S.map(c=>'<tr class="r" data-id="'+c.id+'"><td>'+esc(c.no)+'<br><small>'+dt(c.date)+'</small></td><td>'+esc(c.patientName)+'<br><small>'+esc(c.patientId)+' '+esc(c.admissionNo||"")+'</small></td><td>'+esc(c.insurer||"")+'<br><small>'+esc(c.tpa||"")+'</small></td><td>'+esc(c.scheme||"")+'</td><td>'+inr(c.requested)+'</td><td>'+inr(c.approved)+'</td><td>'+inr(c.settled)+'</td><td><span class="pill '+(CST[c.status]||"")+'">'+esc(c.status||"draft")+'</span></td></tr>').join("")||'<tr><td colspan="8" class="empty">No claims</td></tr>')+'</tbody></table></div>';
  $$("[data-f]").forEach(b=>b.onclick=()=>{ISF=b.dataset.f;pageInsurance()});$$("tr[data-id]").forEach(t=>t.onclick=()=>claimView(L.find(c=>c.id===t.dataset.id)));$("#nc").onclick=newClaim}
 else if(ITB==="policies"){const L=(await api("/api/rec/list",{coll:"policies"})).items;
  mb.innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,.9fr) minmax(0,1.5fr)"><div class="panel"><h3>Add a policy</h3><div class="pb" id="pf">'+fld("pid","Patient ID or mobile")+'<div class="fr">'+fld("scheme","Scheme",{opts:SCHEMES})+fld("insurer","Insurer")+fld("tpa","TPA")+fld("policyNo","Policy / card no")+fld("memberId","Member ID")+fld("sumInsured","Sum insured ₹")+fld("validTill","Valid till",{type:"date"})+fld("corporate","Corporate (if any)")+'</div><div class="acts"><button class="btn p" id="ps">Save policy</button></div></div></div>'+
  panel("Policies",["Patient","Scheme","Insurer / TPA","Policy","Sum insured","Valid till"],L.map(x=>'<tr><td>'+esc(x.patientName)+'<br><small>'+esc(x.patientId)+'</small></td><td>'+esc(x.scheme)+'</td><td>'+esc(x.insurer||"")+'<br><small>'+esc(x.tpa||"")+'</small></td><td>'+esc(x.policyNo||"")+'</td><td>'+inr(x.sumInsured)+'</td><td style="'+(x.validTill&&x.validTill<today()?"color:var(--red)":"")+'">'+dt(x.validTill)+'</td></tr>'),"No policies yet")+'</div>';
  $("#ps").onclick=async()=>{const f=readForm($("#pf"));try{const p=await findPatient(f.pid);delete f.pid;f.patientId=p.id;f.patientName=p.name;f.phone=p.phone;f.sumInsured=+f.sumInsured||0;await api("/api/rec/save",{coll:"policies",item:f});toast("Policy saved for "+p.name);pageInsurance()}catch(e){toast(e.message)}}}
 else{const L=(await api("/api/rec/list",{coll:"corporates"})).items;
  mb.innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,.9fr) minmax(0,1.5fr)"><div class="panel"><h3>Add a corporate or panel company</h3><div class="pb" id="cf"><div class="fr">'+fld("name","Company")+fld("contact","Contact person")+fld("phone","Phone")+fld("email","Email")+fld("credit","Credit limit ₹")+fld("discount","Discount %")+'</div>'+fld("notes","Agreement notes",{rows:2})+'<div class="acts"><button class="btn p" id="cs">Save</button></div></div></div>'+
  panel("Corporates and panels",["Company","Contact","Credit limit","Discount"],L.map(x=>'<tr><td>'+esc(x.name)+'</td><td>'+esc(x.contact||"")+'<br><small>'+esc(x.phone||"")+'</small></td><td>'+inr(x.credit)+'</td><td>'+esc(x.discount||0)+'%</td></tr>'),"None yet")+'</div>';
  $("#cs").onclick=async()=>{const f=readForm($("#cf"));if(!f.name)return toast("Enter the company");f.credit=+f.credit||0;f.discount=+f.discount||0;try{await api("/api/rec/save",{coll:"corporates",item:f});pageInsurance()}catch(e){toast(e.message)}}}
}
function newClaim(){const m=document.createElement("div");m.className="modal";
 m.innerHTML='<div><h3 style="margin-top:0">New claim</h3><div id="cf">'+fld("pid","Patient ID or mobile")+'<div class="fr">'+fld("scheme","Scheme",{opts:SCHEMES})+fld("insurer","Insurer")+fld("tpa","TPA")+fld("policyNo","Policy / card no")+'</div>'+fld("diagnosis","Diagnosis")+fld("procedure","Procedure / treatment")+'<div class="fr">'+fld("estimate","Estimated cost ₹")+fld("requested","Pre-auth amount requested ₹")+'</div></div><div class="acts"><button class="btn" id="cc">Cancel</button><button class="btn p" id="cs">Create claim</button></div></div>';
 document.body.appendChild(m);$("#cc",m).onclick=()=>m.remove();
 $("#cs",m).onclick=async()=>{const f=readForm($("#cf",m));try{const p=await findPatient(f.pid);delete f.pid;f.patientId=p.id;f.patientName=p.name;f.estimate=+f.estimate||0;f.requested=+f.requested||0;f.status="draft";
  const ad=(await api("/api/ip/list",{status:"admitted"})).admissions.find(a=>a.patient?.id===p.id);if(ad){f.admissionId=ad.id;f.admissionNo=ad.no}
  const pol=(await api("/api/rec/list",{coll:"policies",where:{patientId:p.id}})).items[0];if(pol){f.insurer=f.insurer||pol.insurer;f.tpa=f.tpa||pol.tpa;f.policyNo=f.policyNo||pol.policyNo;f.policyId=pol.id}
  const r=await api("/api/rec/save",{coll:"claims",item:f});m.remove();toast("Claim "+r.item.no+" created");pageInsurance()}catch(e){toast(e.message)}}}
function claimView(c){const m=document.createElement("div");m.className="modal";
 const acts=[["submit","Send pre-auth"],["query","Query received"],["approve","Approved"],["enhance","Enhancement sent"],["final","Final claim sent"],["settle","Settled"],["reject","Rejected"],["close","Close"]];
 m.innerHTML='<div><h3 style="margin-top:0">'+esc(c.no)+' · '+esc(c.patientName)+'</h3><p>'+esc(c.scheme||"")+' · '+esc(c.insurer||"")+' '+esc(c.tpa||"")+' · '+esc(c.policyNo||"")+'<br>'+esc(c.diagnosis||"")+' · '+esc(c.procedure||"")+'<br>Requested '+inr(c.requested)+' · Approved '+inr(c.approved)+' · Settled '+inr(c.settled)+(c.deduction?' · Deduction '+inr(c.deduction):"")+(c.admissionNo?'<br>Admission '+esc(c.admissionNo):"")+'</p>'+
 '<div id="af" class="fr">'+fld("amount","Amount ₹")+fld("deduction","Deduction ₹ (on settlement)")+fld("utr","UTR / reference")+'</div>'+fld("note","Note (query details, documents sent…)",{rows:2})+'<div class="cks">'+acts.map(([k,l])=>'<button class="chip" data-a="'+k+'">'+l+'</button>').join("")+'</div>'+
 '<h4>History</h4>'+((c.log||[]).slice().reverse().map(l=>'<div class="m" style="font-size:12.5px">'+tm(l.at)+' · <b>'+esc(l.step)+'</b>'+(l.amount?' · '+inr(l.amount):"")+(l.note?' · '+esc(l.note):"")+' · '+esc(l.by)+'</div>').join("")||'<div class="m">Created '+tm(c.created)+'</div>')+'<div class="acts"><button class="btn p" id="xc">Close</button></div></div>';
 document.body.appendChild(m);$("#xc",m).onclick=()=>m.remove();
 $$("[data-a]",m).forEach(b=>b.onclick=async()=>{const f=readForm($("#af",m));f.note=$('textarea[name=note]',m).value;
  try{if(b.dataset.a==="final"&&c.admissionId){const g=await api("/api/ip/get",{id:c.admissionId});if(g.finalBill){await api("/api/rec/save",{coll:"claims",id:c.id,item:{billId:g.finalBill.id}})}}
  await api("/api/claims/action",{id:c.id,action:b.dataset.a,amount:+f.amount||0,deduction:+f.deduction||0,utr:f.utr,note:f.note});m.remove();toast("Claim updated");pageInsurance()}catch(e){toast(e.message)}})}

// ---------- home care ----------
let HCD=today();
const HCS=["Doctor visit","Nursing care","Physiotherapy","Sample collection","Wound dressing","Injection / IV","Catheter care","Elderly care","Palliative care"];
async function pageHomecare(){
 const L=(await api("/api/rec/list",{coll:"homevisits",from:HCD,to:new Date(new Date(HCD+"T00:00:00Z").getTime()+6*864e5).toISOString().slice(0,10)})).items.sort((a,b)=>(a.date+(a.time||"")).localeCompare(b.date+(b.time||"")));
 $("#app").innerHTML=shell("Home care");const mb=$("#mb");
 mb.innerHTML='<div class="bar2">From <input type="date" id="hd" class="chip" value="'+HCD+'"> · 7 days<div class="sp"></div><button class="btn p" id="hn">Book a home visit</button></div>'+tiles([["Visits",L.length,"t4"],["Done",L.filter(x=>x.status==="done").length,"t3"],["Pending",L.filter(x=>x.status!=="done"&&x.status!=="cancelled").length,"t2"],["Billed",L.filter(x=>x.billNo).length,"t1"]])+
 '<div class="tbl-wrap"><table><thead><tr><th>When</th><th>Patient</th><th>Address</th><th>Service</th><th>Staff</th><th>Fee</th><th>Status</th><th></th></tr></thead><tbody>'+(L.map(x=>'<tr data-id="'+x.id+'"><td>'+dt(x.date)+'<br><small>'+esc(x.time||"")+'</small></td><td>'+esc(x.patientName)+'<br><small>'+esc(x.patientId||"")+' '+esc(x.phone||"")+'</small></td><td style="max-width:220px">'+esc(x.address||"")+'</td><td>'+esc(x.service)+'</td><td>'+esc(x.staff||"")+'</td><td>'+inr(x.fee)+'</td><td><span class="pill '+(x.status==="done"?"grn":x.status==="cancelled"?"gry":"amb")+'">'+esc(x.status||"booked")+'</span>'+(x.billNo?'<br><small>'+esc(x.billNo)+'</small>':"")+'</td><td style="white-space:nowrap"><button class="btn" data-o>Open</button></td></tr>').join("")||'<tr><td colspan="8" class="empty">No home visits in these 7 days</td></tr>')+'</tbody></table></div>';
 $("#hd").onchange=e=>{HCD=e.target.value;pageHomecare()};$("#hn").onclick=()=>hvForm();
 $$("[data-o]").forEach(b=>b.onclick=()=>hvForm(L.find(x=>x.id===b.closest("tr").dataset.id)));
}
function hvForm(x){const v=x||{};const m=document.createElement("div");m.className="modal";
 m.innerHTML='<div><h3 style="margin-top:0">'+(x?"Home visit "+esc(v.no||""):"Book a home visit")+'</h3><div id="hf">'+(x?'<p><b>'+esc(v.patientName)+'</b> · '+esc(v.patientId||"")+' · '+esc(v.phone||"")+'</p>':fld("pid","Patient ID or mobile (registered patients)")+'<div class="fr">'+fld("patientName","Or name")+fld("phone","Mobile")+'</div>')+
 fld("address","Address",{rows:2,v:v.address})+'<div class="fr">'+fld("service","Service",{opts:HCS,v:v.service})+fld("date","Date",{type:"date",v:v.date||today()})+fld("time","Time",{type:"time",v:v.time})+fld("staff","Assigned to",{v:v.staff})+fld("fee","Fee ₹",{v:v.fee||""})+fld("status","Status",{opts:["booked","on the way","done","cancelled"],v:v.status||"booked"})+'</div>'+
 (x?'<div class="fr">'+fld("bp","BP",{v:v.bp})+fld("pulse","Pulse",{v:v.pulse})+fld("temp","Temp",{v:v.temp})+fld("spo2","SpO₂",{v:v.spo2})+fld("rbs","RBS",{v:v.rbs})+'</div>'+fld("notes","Visit notes",{rows:3,v:v.notes}):"")+'</div>'+
 '<div class="acts">'+(x?'<button class="btn" id="hw">WhatsApp patient</button>'+(!v.billNo&&(isBill()||ME.role==="staff")?'<button class="btn" id="hb">Make bill</button>':""):"")+'<button class="btn" id="hc">Close</button><button class="btn p" id="hs">Save</button></div></div>';
 document.body.appendChild(m);$("#hc",m).onclick=()=>m.remove();
 $("#hs",m).onclick=async()=>{const f=readForm($("#hf",m));try{if(!x){if(f.pid){const p=await findPatient(f.pid);f.patientId=p.id;f.patientName=p.name;f.phone=p.phone;if(!f.address)f.address=p.address||""}delete f.pid;if(!f.patientName)return toast("Choose or enter the patient")}
  f.fee=+f.fee||0;await api("/api/rec/save",{coll:"homevisits",id:x?.id,item:f});m.remove();toast("Saved");pageHomecare()}catch(e){toast(e.message)}};
 $("#hw",m)&&($("#hw",m).onclick=()=>waSend(v.phone,"Dear "+v.patientName+", your "+v.service+" home visit is on "+dt(v.date)+" "+(v.time||"")+". Our "+(v.staff?v.staff:"team")+" will reach you. Thank you."));
 $("#hb",m)&&($("#hb",m).onclick=async()=>{try{const b=await api("/api/bills/save",{bill:{dept:"opd",patient:{id:v.patientId||"",name:v.patientName,phone:v.phone},items:[{desc:"Home visit · "+v.service,qty:1,rate:+v.fee||0}]}});await api("/api/rec/save",{coll:"homevisits",id:v.id,item:{billNo:b.bill.no,billId:b.bill.id}});m.remove();toast("Bill "+b.bill.no+" made · collect it in Billing");pageHomecare()}catch(e){toast(e.message)}})}

// ---------- mobile medical units: camps ----------
let CAMP=null;
async function pageCamps(id){
 if(id){return campView(id)}
 const L=(await api("/api/rec/list",{coll:"camps"})).items;
 $("#app").innerHTML=shell("Mobile units and health camps");const mb=$("#mb");
 mb.innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,.9fr) minmax(0,1.5fr)"><div class="panel"><h3>Plan a camp or van trip</h3><div class="pb" id="cf">'+fld("name","Camp name",{ph:"Diabetes and BP screening"})+'<div class="fr">'+fld("type","Type",{opts:["General screening","Diabetes & BP","Eye camp","Dental camp","Women's health","Child health","School health","Elderly care"]})+fld("date","Date",{type:"date",v:today()})+fld("place","Village / place")+fld("vehicle","Vehicle / van no")+'</div>'+fld("team","Team (names and roles)",{rows:2})+fld("notes","Notes",{rows:2})+'<div class="acts"><button class="btn p" id="cs">Save camp</button></div></div></div>'+
 panel("Camps",["No","Date","Camp","Place","Team"],L.map(c=>'<tr class="r" onclick="location.hash=\\'camps-'+c.id+'\\'"><td>'+esc(c.no)+'</td><td>'+dt(c.date)+'</td><td>'+esc(c.name)+'<br><small>'+esc(c.type)+'</small></td><td>'+esc(c.place||"")+'<br><small>'+esc(c.vehicle||"")+'</small></td><td style="font-size:12px">'+esc(c.team||"")+'</td></tr>'),"No camps yet")+'</div>';
 $("#cs").onclick=async()=>{const f=readForm($("#cf"));if(!f.name)return toast("Enter the camp name");try{const r=await api("/api/rec/save",{coll:"camps",item:f});location.hash="camps-"+r.item.id}catch(e){toast(e.message)}};
}
async function campView(id){
 const c=(await api("/api/rec/list",{coll:"camps"})).items.find(x=>x.id===id);if(!c){$("#app").innerHTML='<div class="empty">Camp not found</div>';return}
 const R=(await api("/api/rec/list",{coll:"campregs",where:{campId:id}})).items.sort((a,b)=>(a.created||0)-(b.created||0));
 const hiBP=(b)=>{const m=String(b||"").match(/(\\d+)\\s*\\/\\s*(\\d+)/);return m&&(+m[1]>=140||+m[2]>=90)},hiS=(s)=>+s>=200;
 $("#app").innerHTML=shell(c.name+" · "+dt(c.date));const mb=$("#mb");
 mb.innerHTML='<div class="bar2"><button class="btn" onclick="location.hash=\\'camps\\'">‹ All camps</button><span>'+esc(c.place||"")+' · '+esc(c.vehicle||"")+' · '+esc(c.team||"")+'</span><div class="sp"></div><button class="btn" id="cp">Print camp report</button></div>'+
 tiles([["Registered",R.length,"t4"],["High BP (≥140/90)",R.filter(r=>hiBP(r.bp)).length,"t5"],["High sugar (≥200)",R.filter(r=>hiS(r.sugar)).length,"t2"],["Referred to hospital",R.filter(r=>r.refer==="Yes").length,"t1"]])+
 '<div class="panel" style="margin-bottom:12px"><h3>Register and screen</h3><div class="pb" id="rf"><div class="fr">'+fld("name","Name")+fld("age","Age")+fld("sex","Sex",{opts:["Female","Male","Other"]})+fld("phone","Mobile")+fld("village","Village / street")+'</div><div class="fr">'+fld("complaint","Complaint")+fld("bp","BP")+fld("sugar","RBS mg/dL")+fld("weight","Weight kg")+fld("height","Height cm")+fld("refer","Refer to hospital?",{opts:["No","Yes"]})+'</div>'+fld("advice","Advice / medicines given")+'<div class="acts"><button class="btn p" id="rs">Save and next</button></div></div></div>'+
 '<div class="tbl-wrap"><table><thead><tr><th>#</th><th>Name</th><th>Age/Sex</th><th>Mobile</th><th>Complaint</th><th>BP</th><th>RBS</th><th>BMI</th><th>Refer</th><th></th></tr></thead><tbody>'+R.map((r,i)=>{const bmi=+r.weight&&+r.height?(r.weight/((r.height/100)**2)).toFixed(1):"";return '<tr data-id="'+r.id+'"><td>'+(i+1)+'</td><td>'+esc(r.name)+'<br><small>'+esc(r.village||"")+'</small></td><td>'+esc(r.age||"")+' '+esc((r.sex||"")[0]||"")+'</td><td>'+esc(r.phone||"")+'</td><td>'+esc(r.complaint||"")+'</td><td style="'+(hiBP(r.bp)?"color:var(--red);font-weight:700":"")+'">'+esc(r.bp||"")+'</td><td style="'+(hiS(r.sugar)?"color:var(--red);font-weight:700":"")+'">'+esc(r.sugar||"")+'</td><td>'+bmi+'</td><td>'+(r.refer==="Yes"?'<span class="pill red">Yes</span>':"")+'</td><td>'+(r.patientId?'<small>'+esc(r.patientId)+'</small>':(r.refer==="Yes"?'<button class="btn" data-reg>Register as patient</button>':""))+'</td></tr>'}).join("")+'</tbody></table></div>';
 $("#rs").onclick=async()=>{const f=readForm($("#rf"));if(!f.name)return toast("Enter the name");f.campId=id;f.date=c.date;try{await api("/api/rec/save",{coll:"campregs",item:f});toast("Saved");campView(id)}catch(e){toast(e.message)}};
 $$("[data-reg]").forEach(b=>b.onclick=async()=>{const r=R.find(x=>x.id===b.closest("tr").dataset.id);try{const p=(await api("/api/patients/register",{name:r.name,age:r.age,sex:r.sex,phone:r.phone,address:r.village})).patient;await api("/api/rec/save",{coll:"campregs",id:r.id,item:{patientId:p.id}});toast("Registered "+p.id);campView(id)}catch(e){toast(e.message)}});
 $("#cp").onclick=()=>modal('<div class="rep"><h2>'+esc(c.name)+'</h2><p>'+dt(c.date)+' · '+esc(c.place||"")+' · '+esc(c.type||"")+'<br>Team: '+esc(c.team||"")+'</p><p><b>'+R.length+'</b> people screened · <b>'+R.filter(r=>hiBP(r.bp)).length+'</b> high BP · <b>'+R.filter(r=>hiS(r.sugar)).length+'</b> high sugar · <b>'+R.filter(r=>r.refer==="Yes").length+'</b> referred</p><table><thead><tr><th>#</th><th>Name</th><th>Age/Sex</th><th>BP</th><th>RBS</th><th>Complaint</th><th>Referred</th></tr></thead><tbody>'+R.map((r,i)=>'<tr><td>'+(i+1)+'</td><td>'+esc(r.name)+'</td><td>'+esc(r.age||"")+' '+esc(r.sex||"")+'</td><td>'+esc(r.bp||"")+'</td><td>'+esc(r.sugar||"")+'</td><td>'+esc(r.complaint||"")+'</td><td>'+esc(r.refer||"")+'</td></tr>').join("")+'</tbody></table></div>');
}

// ---------- follow-ups with WhatsApp ----------
async function pageFollowups(){
 const t=today(),r=await api("/api/followups",{from:new Date(new Date(t+"T00:00:00Z").getTime()-60*864e5).toISOString().slice(0,10),to:new Date(new Date(t+"T00:00:00Z").getTime()+7*864e5).toISOString().slice(0,10)});
 const L=r.followups.filter(f=>!["came","booked","not-coming"].includes(f.follow?.status));
 $("#app").innerHTML=shell("Follow-ups");$("#mb").innerHTML=tiles([["Overdue",L.filter(f=>f.review<t).length,"t5"],["Due today",L.filter(f=>f.review===t).length,"t2"],["Next 7 days",L.filter(f=>f.review>t).length,"t4"]])+
 '<div class="tbl-wrap"><table><thead><tr><th>Review</th><th>Patient</th><th>Diagnosis</th><th>Note</th><th>Status</th><th></th></tr></thead><tbody>'+(L.map(f=>'<tr data-id="'+f.visitId+'"><td style="'+(f.review<t?"color:var(--red);font-weight:700":"")+'">'+dt(f.review)+'</td><td>'+esc(f.patient?.name)+'<br><small>'+esc(f.patient?.id||"")+' '+esc(f.patient?.phone||"")+'</small></td><td>'+esc(f.dx)+'</td><td>'+esc(f.reviewNote||"")+'</td><td><span class="pill amb">'+esc(f.follow?.status||"due")+'</span>'+(f.follow?.note?'<br><small>'+esc(f.follow.note)+'</small>':"")+'</td><td style="white-space:nowrap"><button class="btn p" data-call>Call now</button> <button class="btn" data-wa>WhatsApp reminder</button> <select data-st class="chip"><option value="">Mark…</option><option value="called">Called</option><option value="no-answer">No answer</option><option value="booked">Booked</option><option value="not-coming">Not coming</option></select></td></tr>').join("")||'<tr><td colspan="6" class="empty">No reviews due.</td></tr>')+'</tbody></table></div>';
 $$("[data-wa]").forEach(b=>b.onclick=()=>{const f=L.find(x=>x.visitId===b.closest("tr").dataset.id);waSend(f.patient?.phone,"Dear "+f.patient?.name+", this is a reminder of your review visit on "+dt(f.review)+(f.reviewNote?" ("+f.reviewNote+")":"")+". Please reply to book a time. Thank you.");api("/api/followups/update",{visitId:f.visitId,status:"called",note:"WhatsApp reminder"}).catch(()=>{})});
 $$("[data-call]").forEach(b=>b.onclick=async()=>{b.disabled=true;try{const r=await api("/api/remind/call",{visitId:b.closest("tr").dataset.id});toast(r.via==="call"?"Reminder call placed":"WhatsApp reminder sent");pageFollowups()}catch(e){toast(e.message);b.disabled=false}});
 $$("[data-st]").forEach(s=>s.onchange=async()=>{if(!s.value)return;try{await api("/api/followups/update",{visitId:s.closest("tr").dataset.id,status:s.value});pageFollowups()}catch(e){toast(e.message)}});
}

// ---------- messages ----------
async function pageMessages(pid){
 const th=(await api("/api/chat/threads")).threads;
 $("#app").innerHTML=shell("Messages");const mb=$("#mb");
 mb.innerHTML='<div class="grid2" style="grid-template-columns:minmax(0,.8fr) minmax(0,1.6fr)"><div class="panel"><h3>Patients</h3><div class="pb"><div style="display:flex;gap:6px"><input id="np" placeholder="Patient ID or mobile to start" style="flex:1;border:1px solid var(--line);border-radius:5px;padding:7px"><button class="btn" id="ns">Start</button></div>'+
 (th.map(t=>'<a href="#msg-'+esc(t.patientId)+'" style="display:block;text-decoration:none;color:inherit;padding:8px;border-radius:6px;'+(t.patientId===pid?"background:var(--soft)":"")+'"><b>'+esc(t.name)+'</b>'+(t.unread?' <span class="pill red">'+t.unread+'</span>':"")+'<br><small style="color:var(--muted)">'+esc((t.last.from==="clinic"?"You: ":"")+t.last.text.slice(0,60))+' · '+tm(t.last.at)+'</small></a>').join("")||'<div class="empty">No conversations yet</div>')+'</div></div><div class="panel" id="cv"><h3>Conversation</h3><div class="empty">Choose a patient.</div></div></div>';
 $("#ns").onclick=async()=>{try{const p=await findPatient($("#np").value.trim());location.hash="msg-"+p.id}catch(e){toast(e.message)}};
 if(!pid)return;const r=await api("/api/chat/get",{patientId:pid});const name=(th.find(t=>t.patientId===pid)||{}).name||pid;
 $("#cv").innerHTML='<h3>'+esc(name)+' <small>'+esc(pid)+'</small></h3><div class="pb"><div id="ml" style="max-height:55vh;overflow:auto;display:flex;flex-direction:column;gap:6px">'+r.messages.map(m=>'<div style="align-self:'+(m.from==="clinic"?"flex-end":"flex-start")+';max-width:78%;background:'+(m.from==="clinic"?"var(--soft)":"#f1f3f4")+';border-radius:10px;padding:7px 10px"><div style="white-space:pre-wrap">'+esc(m.text)+'</div><small style="color:var(--muted)">'+esc(m.from==="clinic"?m.by:"Patient")+' · '+tm(m.at)+'</small></div>').join("")+'</div><div style="display:flex;gap:6px"><textarea id="mt" rows="2" style="flex:1;border:1px solid var(--line);border-radius:6px;padding:7px" placeholder="Write a message"></textarea><button class="btn p" id="ms">Send</button></div><small style="color:var(--muted)">The patient sees this in the Rx Clinic app under My Patient ID → Messages.</small></div>';
 const ml=$("#ml");ml.scrollTop=ml.scrollHeight;
 $("#ms").onclick=async()=>{const t=$("#mt").value.trim();if(!t)return;try{await api("/api/chat/send",{patientId:pid,text:t});pageMessages(pid)}catch(e){toast(e.message)}};
}

// ---------- speciality templates (Gold and Platinum) ----------
const SPEC={
 "General surgery":{f:[["cc","Chief complaints",2],["hpi","History of present illness",3],["local","Local examination (site, size, tenderness, swelling, lymph nodes)",3],["pr","Per rectal / hernial orifices / genitalia",2]],ck:[["Abdomen",["Soft","Distended","Guarding","Rigidity","Rebound tenderness","Bowel sounds present","Free fluid","Palpable mass"]]],f2:[["impression","Provisional diagnosis",2],["plan","Plan (conservative / surgery, investigations)",3]]},
 "Obstetrics & gynaecology":{f:[["lmp","LMP and EDD",1],["obs","Obstetric score (G P L A) and past deliveries",2],["menstrual","Menstrual history",2],["complaints","Complaints",2],["pa","Per abdomen (fundal height, lie, presentation, FHR)",2],["pv","Per speculum / per vaginal",2]],ck:[["Antenatal checks",["BP normal","No pedal oedema","Fetal movements felt","Iron & folic acid","Tetanus toxoid","Anomaly scan done","GDM screen done"]]],f2:[["plan","Plan",3]]},
 "Paediatrics":{f:[["complaints","Complaints (from parent)",2],["birth","Birth history",2],["immunisation","Immunisation status",1],["development","Developmental milestones",2],["feeding","Feeding / diet",1],["growth","Weight, height, head circumference, centile",1]],ck:[["Danger signs",["Unable to feed","Lethargy","Convulsions","Chest indrawing","Dehydration","Fever > 5 days"]]],f2:[["plan","Plan (doses by weight)",3]]},
 "Orthopaedics":{f:[["injury","Mode of injury / onset",2],["look","Look (swelling, deformity, wound)",2],["feel","Feel (tenderness, warmth, crepitus)",2],["move","Move (range of motion, power)",2],["neuro","Distal neurovascular status",1],["xray","X-ray findings",2]],ck:[],f2:[["plan","Plan (POP, splint, surgery, physiotherapy)",3]]},
 "ENT":{f:[["ear","Ear (otoscopy, tuning fork)",2],["nose","Nose and sinuses",2],["throat","Throat and neck",2]],ck:[["Symptoms",["Hearing loss","Ear discharge","Tinnitus","Vertigo","Nasal block","Epistaxis","Sore throat","Dysphagia","Hoarseness"]]],f2:[["plan","Plan",2]]},
 "Ophthalmology":{f:[["va","Visual acuity (RE / LE, with pinhole)",1],["iop","IOP (RE / LE)",1],["anterior","Anterior segment",2],["fundus","Fundus",2],["refraction","Refraction",1]],ck:[],f2:[["plan","Plan (glasses, drops, surgery)",2]]},
 "Dermatology":{f:[["lesion","Lesion: site, type, size, distribution, colour",3],["duration","Duration and progression",1],["itch","Itching, triggers, contacts",1]],ck:[["Findings",["Macule","Papule","Plaque","Vesicle","Pustule","Scaling","Nail involvement","Hair involvement","Mucosal involvement"]]],f2:[["plan","Plan",2]]},
 "Cardiology":{f:[["cp","Chest pain (site, radiation, exertional)",2],["nyha","Breathlessness / NYHA class",1],["cvs","CVS examination (JVP, apex, murmurs)",2],["ecg","ECG",2],["echo","Echo",2]],ck:[["Risk factors",["Hypertension","Diabetes","Smoking","Dyslipidaemia","Family history","Obesity"]]],f2:[["plan","Plan",3]]},
 "Psychiatry":{f:[["complaints","Presenting complaints",2],["mse","Mental status examination",4],["risk","Risk assessment (self-harm, harm to others)",2]],ck:[],f2:[["plan","Plan (medicines, therapy, follow-up)",3]]},
};

// ---------- report files in the OPD Results tab ----------
const _paneResults=paneResults;
paneResults=async function(){_paneResults();const p=C.patient||C.visit.patient||{};if(!p.id)return;
 let files=[];try{files=(await api("/api/files/list",{patientId:p.id})).files}catch{}
 const box=document.createElement("div");box.className="panel";box.style.marginTop="12px";
 box.innerHTML='<h3>Report files (photos and PDFs) <small>'+files.length+'</small></h3><div class="pb"><div class="acts" style="justify-content:flex-start"><button class="btn p" id="up">Upload a report, X-ray or scan (photo, PDF or DICOM)</button><button class="btn" id="ctm">Open CT / MRI (series, PACS folder or video)</button></div>'+files.map(f=>'<div style="display:flex;gap:10px;align-items:center"><button class="btn" data-fv="'+f.id+'">View</button>'+(isDoc()?'<button class="btn" data-fa="'+f.id+'">'+(f.aiAt?"AI read again":"Read with AI")+'</button>':"")+esc(f.name)+' · <small>'+tm(f.at)+' · '+esc(f.by)+'</small></div>').join("")+'</div>';
 $("#pane").appendChild(box);$$("[data-fv]",box).forEach(b=>b.onclick=()=>viewFile(b.dataset.fv));
 $$("[data-fa]",box).forEach(b=>b.onclick=()=>aiReadReport(b.dataset.fa,b));
 $("#ctm",box).onclick=()=>openSeries();
 $("#up",box).onclick=async()=>{if(await uploadFor({patientId:p.id,visitId:C.visit.id}))chart(C.visit.id,true)}};
// ---------- DICOM (from PACS) to an image the AI can read: uncompressed DICOM, first frame, window/level applied ----------
function dicomToJpeg(buf){const dv=new DataView(buf),N=buf.byteLength;let p=0,little=true,explicit=true,ts="",swapped=false;const T={};let pix=-1,plen=0;
 const str=(o,l)=>{let s="";for(let i=0;i<l&&o+i<N;i++){const c=dv.getUint8(o+i);if(c)s+=String.fromCharCode(c)}return s.trim()};
 if(N>132&&str(128,4)==="DICM")p=132;
 const LONG=["OB","OW","OF","SQ","UT","UN","OD","OL","UC","UR","OV","SV","UV"];
 const KEEP={0x00280010:"rows",0x00280011:"cols",0x00280100:"bits",0x00280103:"signed",0x00280004:"photo",0x00281050:"wc",0x00281051:"ww",0x00281052:"ri",0x00281053:"rs",0x00080060:"modality",0x00180015:"bodyPart",0x00081030:"study",0x0008103E:"series",0x00080020:"date",0x00280002:"spp",0x00280006:"planar"};
 const NUM=["rows","cols","bits","signed","spp","planar"];
 while(p+8<=N){let g=dv.getUint16(p,little);
  if(g!==2&&!swapped){swapped=true;if(ts==="1.2.840.10008.1.2")explicit=false;if(ts==="1.2.840.10008.1.2.2")little=false;g=dv.getUint16(p,little)}
  const e=dv.getUint16(p+2,little),tag=((g<<16)|e)>>>0,vs=String.fromCharCode(dv.getUint8(p+4),dv.getUint8(p+5));let vr="",len,h;
  if((g===2||explicit)&&/^[A-Z]{2}$/.test(vs)){vr=vs;if(LONG.includes(vr)){len=dv.getUint32(p+8,little);h=12}else{len=dv.getUint16(p+6,little);h=8}}else{len=dv.getUint32(p+4,little);h=8}
  const v=p+h;
  if(tag===0x7FE00010){pix=v;plen=len;break}
  if(len===0xFFFFFFFF){let q=v;while(q+8<=N){if(dv.getUint16(q,little)===0xFFFE&&dv.getUint16(q+2,little)===0xE0DD){q+=8;break}q+=2}p=q;continue}
  if(tag===0x00020010)ts=str(v,len);
  const k=KEEP[tag];if(k){T[k]=NUM.includes(k)&&len>=2?dv.getUint16(v,little):str(v,len)}
  p=v+len}
 if(/^1\\.2\\.840\\.10008\\.1\\.2\\.(4|5)/.test(ts)||plen===0xFFFFFFFF)throw new Error("This DICOM is compressed (JPEG / JPEG 2000). Export it from the PACS as uncompressed DICOM, or as JPG / PNG, and upload again.");
 if(pix<0||!T.rows||!T.cols)throw new Error("Couldn't find an image in this DICOM file.");
 const R=T.rows,Cc=T.cols,bits=T.bits||16,spp=T.spp||1,n=R*Cc,c=document.createElement("canvas");c.width=Cc;c.height=R;const ctx=c.getContext("2d"),img=ctx.createImageData(Cc,R),o=img.data;
 if(spp===3){for(let i=0;i<n;i++){const a=T.planar===1?[pix+i,pix+n+i,pix+2*n+i]:[pix+3*i,pix+3*i+1,pix+3*i+2];o[4*i]=dv.getUint8(a[0]);o[4*i+1]=dv.getUint8(a[1]);o[4*i+2]=dv.getUint8(a[2]);o[4*i+3]=255}}
 else{const rs=parseFloat(T.rs)||1,ri=parseFloat(T.ri)||0,first=x=>parseFloat(String(x||"").split(String.fromCharCode(92))[0]);
  const val=new Float32Array(n);for(let i=0;i<n;i++){let x=bits===8?dv.getUint8(pix+i):(T.signed?dv.getInt16(pix+2*i,little):dv.getUint16(pix+2*i,little));val[i]=x*rs+ri}
  let wc=first(T.wc),ww=first(T.ww);
  if(!(ww>0)){const s=Array.from(val.filter((_,i)=>i%Math.max(1,Math.floor(n/20000))===0)).sort((a,b)=>a-b);const lo=s[Math.floor(s.length*.01)],hi=s[Math.floor(s.length*.99)];wc=(lo+hi)/2;ww=Math.max(1,hi-lo)}
  const lo=wc-ww/2,inv=T.photo==="MONOCHROME1";
  for(let i=0;i<n;i++){let y=Math.round((val[i]-lo)/ww*255);y=y<0?0:y>255?255:y;if(inv)y=255-y;o[4*i]=o[4*i+1]=o[4*i+2]=y;o[4*i+3]=255}}
 ctx.putImageData(img,0,0);
 const sc=Math.min(1,2048/Math.max(R,Cc)),c2=document.createElement("canvas");c2.width=Math.round(Cc*sc);c2.height=Math.round(R*sc);c2.getContext("2d").drawImage(c,0,0,c2.width,c2.height);
 return {type:"image/jpeg",data:c2.toDataURL("image/jpeg",.9).split(",")[1],dicom:{modality:T.modality||"",bodyPart:T.bodyPart||"",study:T.study||"",series:T.series||"",date:T.date||"",size:Cc+" x "+R}}}
pickFile=function(){return new Promise(res=>{const i=document.createElement("input");i.type="file";i.accept="image/*,application/pdf,.dcm,.dicom,application/dicom";i.onchange=()=>res(i.files[0]);i.click()})};
const _toB64=toB64;
toB64=async function(file){const nm=(file.name||"").toLowerCase();let isDcm=/\\.(dcm|dicom)$/.test(nm)||file.type==="application/dicom";
 if(!isDcm&&!file.type&&file.size>132){const h=new Uint8Array(await file.slice(128,132).arrayBuffer());isDcm=String.fromCharCode(...h)==="DICM"}
 if(isDcm)return dicomToJpeg(await file.arrayBuffer());
 if(file.type.startsWith("image/")){const img=await createImageBitmap(file);const s=Math.min(1,2048/Math.max(img.width,img.height));const c=document.createElement("canvas");c.width=Math.round(img.width*s);c.height=Math.round(img.height*s);c.getContext("2d").drawImage(img,0,0,c.width,c.height);return {type:"image/jpeg",data:c.toDataURL("image/jpeg",.88).split(",")[1]}}
 return _toB64(file)};
uploadFor=async function(meta){const f=await pickFile();if(!f)return false;try{const b=await toB64(f);await api("/api/files/upload",Object.assign({name:f.name+(b.dicom?" (DICOM "+[b.dicom.modality,b.dicom.bodyPart].filter(Boolean).join(" ")+")":""),type:b.type,data:b.data,dicom:b.dicom||null},meta));toast(b.dicom?"DICOM image uploaded":"Uploaded");return true}catch(e){toast(e.message);return false}};

// ---------- normal values (standard Indian adult ranges) and the patient's values against them ----------
let REFS=null;
async function refsLoad(){if(!REFS)REFS=await api("/api/refranges");return REFS}
async function showNormals(){const R=await refsLoad();const m=document.createElement("div");m.className="modal";
 const draw=q=>{q=(q||"").toLowerCase();let g="";return '<table><thead><tr><th>Test</th><th>Unit</th><th>Men</th><th>Women</th><th>Critical</th></tr></thead><tbody>'+R.ranges.filter(r=>!q||(r.name+" "+r.aliases+" "+r.group).toLowerCase().includes(q)).map(r=>(r.group!==g?'<tr><td colspan="5" style="background:var(--soft);font-weight:700">'+esc(g=r.group)+'</td></tr>':"")+'<tr><td>'+esc(r.name)+'</td><td>'+esc(r.unit)+'</td><td>'+esc(r.male)+'</td><td>'+esc(r.female)+'</td><td style="color:var(--red)">'+esc(r.critical)+'</td></tr>').join("")+'</tbody></table>'};
 m.innerHTML='<div style="max-width:860px;width:100%"><h3 style="margin-top:0">Normal values <small style="color:var(--muted)">standard Indian adult reference ranges · a range printed on the patient\\'s own report takes priority</small></h3><input id="nq" placeholder="Search a test" style="width:100%;padding:8px;border:1px solid var(--line);border-radius:6px;margin-bottom:8px"><div id="nt" style="max-height:55vh;overflow:auto">'+draw("")+'</div><details style="margin-top:10px"><summary style="cursor:pointer">Imaging, ECG and echo normal values</summary><div style="white-space:pre-wrap;font-size:13px">'+esc(R.imaging)+'</div></details><div class="acts"><button class="btn p" id="nc">Close</button></div></div>';
 document.body.appendChild(m);$("#nc",m).onclick=()=>m.remove();m.onclick=e=>{if(e.target===m)m.remove()};$("#nq",m).oninput=e=>{$("#nt",m).innerHTML=draw(e.target.value)}}
const FLC={critical:"red",high:"amb",low:"amb",abnormal:"amb",normal:"grn"};
async function labPanel(box){let L;try{L=await api("/api/hmis/labvalues",{visitId:C.visit.id})}catch(e){box.innerHTML='<h3>Lab values vs normal</h3><div class="empty">'+esc(e.message)+'</div>';return}
 const R=await refsLoad().catch(()=>({ranges:[]})),ab=L.values.filter(x=>x.flag&&x.flag!=="normal");
 box.innerHTML='<h3>All results vs normal <small>haematology, biochemistry, serology, microbiology, clinical pathology · standard Indian adult ranges'+(L.sex?" · "+esc(L.sex):"")+(+L.age&&+L.age<18?" · <b style=\\'color:var(--amber)\\'>child: adult ranges may not apply</b>":"")+'</small></h3><div class="pb">'+
 '<div class="acts" style="justify-content:flex-start;margin-bottom:8px"><button class="btn" id="lnv">Normal values</button>'+(isDoc()&&L.values.length?'<button class="btn p" id="lai">Interpret with AI</button>':"")+'</div>'+
 (L.values.length?'<div style="overflow:auto"><table style="min-width:680px"><thead><tr><th>Test</th><th>Patient</th><th>Normal</th><th>Flag</th><th>From</th></tr></thead><tbody>'+L.values.map(x=>'<tr><td><b>'+esc(x.name||x.test)+'</b>'+(x.dept||x.group?'<br><small>'+esc([x.dept,x.group!==x.dept?x.group:""].filter(Boolean).join(" · "))+'</small>':"")+'</td><td style="'+(x.flag&&x.flag!=="normal"?"color:var(--red);font-weight:700":"")+'">'+esc(x.value)+' '+esc(x.unit||"")+(x.std!==undefined&&String(x.std)!==String(x.value).replace(/,/g,"")?'<br><small>= '+esc(x.std)+' '+esc(x.stdUnit)+'</small>':"")+'</td><td>'+esc(x.normal||"–")+(x.reportRange?' <small>(report)</small>':"")+'</td><td>'+(x.flag?'<span class="pill '+(FLC[x.flag]||"gry")+'">'+esc(x.flag)+'</span>':'<small>no range</small>')+'</td><td><small>'+esc(x.source)+'<br>'+tm(x.at)+'</small></td></tr>').join("")+'</tbody></table></div>':'<div class="empty">No lab values yet. They appear here from typed lab results, reports read with AI, or values you add below.</div>')+
 ((L.reports||[]).length?'<h4 style="margin:14px 0 6px">Pathology, microbiology and radiology reports</h4>'+L.reports.map(r=>'<div class="aibox" style="background:var(--card);border-color:var(--line)"><small>'+esc(r.dept)+' · '+tm(r.at)+'</small><h4>'+esc(r.test)+'</h4><div style="white-space:pre-wrap;font-size:13.5px">'+esc(r.text)+'</div></div>').join(""):"")+'<div class="fr" style="margin-top:10px"><label class="f">Add a value · test<input id="lt" list="refl" placeholder="e.g. Haemoglobin"></label><label class="f">Value<input id="lv" placeholder="e.g. 9.8"></label><label class="f">Unit (if different)<input id="lu" placeholder="e.g. mmol/L"></label><button class="btn" id="la" style="align-self:end">Add</button></div><datalist id="refl">'+R.ranges.map(r=>'<option value="'+esc(r.name)+'">').join("")+'</datalist><div id="lres"></div></div>';
 $("#lnv",box).onclick=showNormals;
 $("#la",box).onclick=async()=>{const t=$("#lt",box).value.trim(),v=$("#lv",box).value.trim();if(!t||!v)return toast("Enter the test and its value");try{await api("/api/hmis/labvalues",{visitId:C.visit.id,manual:(L.manual||[]).concat([{test:t,value:v,unit:$("#lu",box).value.trim(),at:Date.now()}])});labPanel(box)}catch(e){toast(e.message)}};
 $("#lai",box)&&($("#lai",box).onclick=async()=>{const b=$("#lai",box);b.disabled=true;b.textContent="Interpreting…";
  const tbl=L.values.map(x=>(x.name||x.test)+": "+x.value+" "+(x.unit||"")+(x.std!==undefined?" (= "+x.std+" "+x.stdUnit+")":"")+" | normal "+(x.normal||"?")+" | "+(x.flag||"no range")).join("\\n");
  const cx=typeof aiCase==="function"?aiCase(false):((C.patient||C.visit.patient||{}).age||"")+" years "+((C.patient||C.visit.patient||{}).sex||"");
  try{const j=await aiJson("You are a clinical decision-support assistant for a qualified doctor in India. Interpret this patient's lab values against the standard Indian adult reference ranges given beside each value, together with the case.\\n"+cx+"\\nLab values (test: value | normal | flag):\\n"+tbl+"\\nGroup related abnormalities into patterns (for example microcytic anaemia, obstructive jaundice, acute kidney injury, uncontrolled diabetes, dyselectrolytaemia) and give a ranked list of likely diagnoses with the values that support each. Mention values that need urgent action. Never invent a value that is not listed.\\nReply with ONLY this JSON: {\\"summary\\":\\"\\",\\"urgent\\":[\\"\\"],\\"abnormal\\":[{\\"test\\":\\"\\",\\"value\\":\\"\\",\\"meaning\\":\\"\\"}],\\"patterns\\":[\\"\\"],\\"diagnoses\\":[{\\"diagnosis\\":\\"\\",\\"likelihood\\":\\"high|moderate|low\\",\\"basis\\":\\"\\"}],\\"furtherTests\\":[{\\"name\\":\\"\\",\\"reason\\":\\"\\"}]}");
   const li=a=>(a||[]).filter(Boolean).map(x=>'<li>'+esc(x)+'</li>').join("");const lk={high:"red",moderate:"amb",low:"gry"};
   $("#lres",box).innerHTML='<div class="aibox" style="margin-top:12px"><small>AI interpretation · for the doctor to check</small>'+(j.summary?'<h4>'+esc(j.summary)+'</h4>':"")+((j.urgent||[]).filter(Boolean).length?'<p style="color:var(--red)"><b>Urgent:</b></p><ul>'+li(j.urgent)+'</ul>':"")+
    ((j.abnormal||[]).length?'<table><thead><tr><th>Test</th><th>Value</th><th>Meaning</th></tr></thead><tbody>'+j.abnormal.map(a=>'<tr><td>'+esc(a.test)+'</td><td>'+esc(a.value)+'</td><td>'+esc(a.meaning)+'</td></tr>').join("")+'</tbody></table>':"")+
    ((j.patterns||[]).filter(Boolean).length?'<p><b>Patterns</b></p><ul>'+li(j.patterns)+'</ul>':"")+
    '<p><b>Likely diagnoses</b></p>'+(j.diagnoses||[]).map((d,i)=>'<div style="margin:6px 0"><span class="pill '+(lk[d.likelihood]||"")+'">'+esc(d.likelihood||"")+'</span> <b>'+(i+1)+'. '+esc(d.diagnosis)+'</b> <small>'+esc(d.basis||"")+'</small> <button class="btn" data-pdx="'+esc(d.diagnosis)+'">Use as provisional</button></div>').join("")+
    ((j.furtherTests||[]).length?'<p><b>Further tests</b></p><ul>'+j.furtherTests.map(t=>'<li><b>'+esc(t.name)+'</b> · '+esc(t.reason||"")+'</li>').join("")+'</ul>':"")+'</div>';
   $$("[data-pdx]",box).forEach(x=>x.onclick=()=>useProvisional(x.dataset.pdx))}catch(e){toast(e.message)}
  b.disabled=false;b.textContent="Interpret with AI"})}
async function useProvisional(dx){const w=Object.assign({},C.visit.work||{},{provisional:dx});try{await api("/api/doctor/visit/save",{id:C.visit.id,patch:{work:w}});C.visit.work=w;if(typeof AIS!=="undefined"&&AIS&&AIS.vid===C.visit.id)AIS.dx=dx;toast("Provisional diagnosis: "+dx)}catch(e){toast(e.message)}}
// ---------- CT / MRI series viewer: many DICOM files, a PACS folder, multi-frame DICOM or a scan video; AI reads sampled slices ----------
function dcmRead(buf){const dv=new DataView(buf),N=buf.byteLength;let p=0,little=true,explicit=true,ts="",sw=false;const T={};let pix=-1,plen=0;
 const str=(o,l)=>{let s="";for(let i=0;i<l&&o+i<N;i++){const c=dv.getUint8(o+i);if(c)s+=String.fromCharCode(c)}return s.trim()};
 if(N>132&&str(128,4)==="DICM")p=132;
 const LONG=["OB","OW","OF","SQ","UT","UN","OD","OL","UC","UR","OV","SV","UV"];
 const K={0x00280010:"rows",0x00280011:"cols",0x00280100:"bits",0x00280103:"signed",0x00280004:"photo",0x00281050:"wc",0x00281051:"ww",0x00281052:"ri",0x00281053:"rs",0x00080060:"modality",0x00180015:"bodyPart",0x00081030:"study",0x0008103E:"series",0x00080020:"date",0x00280002:"spp",0x00280008:"frames",0x00200013:"inst",0x00200032:"pos",0x00201041:"sloc",0x0020000E:"suid",0x00180050:"thick",0x00200037:"orient"};
 const NUM=["rows","cols","bits","signed","spp"];
 while(p+8<=N){let g=dv.getUint16(p,little);
  if(g!==2&&!sw){sw=true;if(ts==="1.2.840.10008.1.2")explicit=false;if(ts==="1.2.840.10008.1.2.2")little=false;g=dv.getUint16(p,little)}
  const e=dv.getUint16(p+2,little),tag=((g<<16)|e)>>>0,vs=String.fromCharCode(dv.getUint8(p+4),dv.getUint8(p+5));let vr="",len,h;
  if((g===2||explicit)&&/^[A-Z]{2}$/.test(vs)){vr=vs;if(LONG.includes(vr)){len=dv.getUint32(p+8,little);h=12}else{len=dv.getUint16(p+6,little);h=8}}else{len=dv.getUint32(p+4,little);h=8}
  const v=p+h;if(tag===0x7FE00010){pix=v;plen=len;break}
  if(len===0xFFFFFFFF){let q=v;while(q+8<=N){if(dv.getUint16(q,little)===0xFFFE&&dv.getUint16(q+2,little)===0xE0DD){q+=8;break}q+=2}p=q;continue}
  if(tag===0x00020010)ts=str(v,len);const k=K[tag];if(k)T[k]=NUM.includes(k)&&len>=2?dv.getUint16(v,little):str(v,len);p=v+len}
 if(/^1\\.2\\.840\\.10008\\.1\\.2\\.(4|5)/.test(ts)||plen===0xFFFFFFFF)throw new Error("compressed");
 if(pix<0||!T.rows||!T.cols)throw new Error("noimage");
 const R=T.rows,Cc=T.cols,bits=T.bits||16,n=R*Cc,nf=Math.max(1,parseInt(T.frames)||1),rs=parseFloat(T.rs)||1,ri=parseFloat(T.ri)||0,BS=String.fromCharCode(92);
 const sc=Math.min(1,512/Math.max(R,Cc)),W=Math.max(1,Math.round(Cc*sc)),H=Math.max(1,Math.round(R*sc)),frames=[];
 if((T.spp||1)!==1)throw new Error("colour");
 for(let f=0;f<Math.min(nf,600);f++){const base=pix+f*n*(bits===8?1:2),a=new Int16Array(W*H);
  for(let y=0;y<H;y++){const sy=Math.min(R-1,Math.floor(y/sc));for(let x=0;x<W;x++){const sx=Math.min(Cc-1,Math.floor(x/sc)),i=sy*Cc+sx;
   const raw=bits===8?dv.getUint8(base+i):(T.signed?dv.getInt16(base+2*i,little):dv.getUint16(base+2*i,little));let val=raw*rs+ri;a[y*W+x]=val>32767?32767:val<-32768?-32768:val}}
  frames.push(a)}
 const pos=String(T.pos||"").split(BS).map(Number),first=x=>parseFloat(String(x||"").split(BS)[0]);
 return {W,H,frames,meta:{modality:T.modality||"",bodyPart:T.bodyPart||"",study:T.study||"",series:T.series||"",date:T.date||"",suid:T.suid||"",thick:T.thick||"",orient:T.orient||""},
  z:isFinite(pos[2])?pos[2]:parseFloat(T.sloc),inst:parseInt(T.inst)||0,wc:first(T.wc),ww:first(T.ww),inv:T.photo==="MONOCHROME1"}}
const CTW={"Brain":[40,80],"Subdural":[75,215],"Stroke":[32,8],"Lung":[-600,1500],"Mediastinum":[40,400],"Abdomen":[50,350],"Liver":[60,160],"Bone":[400,1800]};
let SER=null;
async function openSeries(){
 const m=document.createElement("div");m.className="modal";m.innerHTML='<div style="max-width:560px"><h3 style="margin-top:0">Open a CT or MRI</h3><p style="color:var(--muted);font-size:13.5px">The study stays on this device; only the slices you send to the AI are uploaded.</p><div class="acts" style="flex-direction:column;align-items:stretch;gap:8px"><button class="btn p" id="sf">DICOM files (select many, or one multi-frame file)</button><button class="btn" id="sd">A whole folder exported from the PACS</button><button class="btn" id="sv">A video of the scan (MP4 / WebM)</button><button class="btn" id="si">Several images (JPG / PNG slices)</button><button class="btn" id="sc">Cancel</button></div><div id="sp" style="margin-top:8px;color:var(--muted)"></div></div>';
 document.body.appendChild(m);$("#sc",m).onclick=()=>m.remove();
 const pick=(acc,dir,multi)=>new Promise(res=>{const i=document.createElement("input");i.type="file";i.multiple=multi!==false;if(acc)i.accept=acc;if(dir)i.webkitdirectory=true;i.onchange=()=>res([...i.files]);i.click()});
 const prog=t=>{$("#sp",m).textContent=t};
 const go=async(files,kind)=>{if(!files.length)return;try{const s=kind==="video"?await seriesFromVideo(files[0],prog):kind==="img"?await seriesFromImages(files,prog):await seriesFromDicom(files,prog);m.remove();SER=s;drawSeries()}catch(e){prog("");toast(e.message)}};
 $("#sf",m).onclick=async()=>go(await pick(".dcm,.dicom,application/dicom,*/*"),"dcm");$("#sd",m).onclick=async()=>go(await pick("",true),"dcm");
 $("#sv",m).onclick=async()=>go(await pick("video/*",false,false),"video");$("#si",m).onclick=async()=>go(await pick("image/*"),"img")}
async function seriesFromDicom(files,prog){const groups={};let bad=0,comp=0,col=0;
 files=files.filter(f=>!/\\.(txt|xml|html?|pdf|jpg|png|exe|inf|ini|json)$/i.test(f.name)&&!/DICOMDIR$/i.test(f.name)).slice(0,1500);
 for(let i=0;i<files.length;i++){if(i%10===0){prog("Reading "+(i+1)+" of "+files.length+"…");await new Promise(r=>setTimeout(r))}
  try{const d=dcmRead(await files[i].arrayBuffer());const k=d.meta.suid||"one";(groups[k]=groups[k]||[]).push(d)}catch(e){e.message==="compressed"?comp++:e.message==="colour"?col++:bad++}}
 const list=Object.values(groups);if(!list.length)throw new Error(comp?"These DICOM files are compressed (JPEG / JPEG 2000). Export the series from the PACS as uncompressed DICOM, or as a video or images.":"No readable DICOM images found.");
 const series=list.map(g=>{g.sort((a,b)=>isFinite(a.z)&&isFinite(b.z)?a.z-b.z:a.inst-b.inst);const sl=[];g.forEach(d=>d.frames.forEach((f,i)=>sl.push({px:f,W:d.W,H:d.H,z:d.frames.length>1?null:d.z,inst:d.inst,wc:d.wc,ww:d.ww,inv:d.inv})));return {meta:g[0].meta,slices:sl}}).sort((a,b)=>b.slices.length-a.slices.length);
 series.forEach(s=>{if(s.slices.length>400){const k=s.slices.length/400;s.slices=Array.from({length:400},(_,i)=>s.slices[Math.floor(i*k)])}});
 const s={kind:"dicom",all:series,cur:0,i:0,marked:new Set(),skipped:bad+comp+col};pickSeries(s,0);return s}
function pickSeries(s,k){s.cur=k;const se=s.all[k];s.meta=se.meta;s.slices=se.slices;s.i=Math.floor(se.slices.length/2);s.marked=new Set();
 const ct=/CT/i.test(s.meta.modality),bp=(s.meta.bodyPart+" "+s.meta.study).toUpperCase();
 s.win=ct?(/HEAD|BRAIN/.test(bp)?"Brain":/CHEST|THORAX|LUNG/.test(bp)?"Lung":/SPINE|BONE/.test(bp)?"Bone":"Abdomen"):"Auto";s.ct=ct}
async function seriesFromVideo(file,prog){const v=document.createElement("video");v.muted=true;v.playsInline=true;v.src=URL.createObjectURL(file);
 await new Promise((res,rej)=>{v.onloadedmetadata=res;v.onerror=()=>rej(new Error("This video can't be opened here. Try MP4 (H.264)."))});
 const n=Math.min(120,Math.max(10,Math.round(v.duration*8))),sc=Math.min(1,768/Math.max(v.videoWidth,v.videoHeight)),W=Math.round(v.videoWidth*sc),H=Math.round(v.videoHeight*sc),sl=[];
 const c=document.createElement("canvas");c.width=W;c.height=H;const x=c.getContext("2d");
 for(let i=0;i<n;i++){prog("Taking frame "+(i+1)+" of "+n+"…");v.currentTime=Math.min(v.duration-0.05,(i+0.5)*v.duration/n);await new Promise(r=>{v.onseeked=r});x.drawImage(v,0,0,W,H);sl.push({img:x.getImageData(0,0,W,H),W,H,t:v.currentTime})}
 URL.revokeObjectURL(v.src);return {kind:"rgb",meta:{modality:"Video",bodyPart:"",study:file.name,series:"",date:""},slices:sl,i:Math.floor(n/2),marked:new Set(),win:"As recorded",all:null}}
async function seriesFromImages(files,prog){files.sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true}));const sl=[];
 for(let i=0;i<Math.min(files.length,400);i++){prog("Reading "+(i+1)+"…");const b=await createImageBitmap(files[i]);const sc=Math.min(1,768/Math.max(b.width,b.height)),W=Math.round(b.width*sc),H=Math.round(b.height*sc);const c=document.createElement("canvas");c.width=W;c.height=H;const x=c.getContext("2d");x.drawImage(b,0,0,W,H);sl.push({img:x.getImageData(0,0,W,H),W,H,name:files[i].name})}
 return {kind:"rgb",meta:{modality:"Images",bodyPart:"",study:files[0].name,series:"",date:""},slices:sl,i:Math.floor(sl.length/2),marked:new Set(),win:"As recorded",all:null}}
function sliceImage(s,k,win){const sl=s.slices[k];if(sl.img)return sl.img;const W=sl.W,H=sl.H,o=new ImageData(W,H),d=o.data,a=sl.px;let wc,ww;
 const w=win||s.win;if(CTW[w]){[wc,ww]=CTW[w]}else if(w==="Auto"&&!(sl.ww>0)){const smp=[];for(let i=0;i<a.length;i+=37)smp.push(a[i]);smp.sort((x,y)=>x-y);const lo=smp[Math.floor(smp.length*.01)],hi=smp[Math.floor(smp.length*.995)];wc=(lo+hi)/2;ww=Math.max(1,hi-lo)}else{wc=sl.wc;ww=sl.ww}
 const lo=wc-ww/2;for(let i=0;i<a.length;i++){let y=((a[i]-lo)/ww*255)|0;y=y<0?0:y>255?255:y;if(sl.inv)y=255-y;d[4*i]=d[4*i+1]=d[4*i+2]=y;d[4*i+3]=255}return o}
const sliceLabel=(s,k)=>{const sl=s.slices[k];return (k+1)+"/"+s.slices.length+(sl.z!=null&&isFinite(sl.z)?" · z "+(+sl.z).toFixed(1)+" mm":"")+(sl.t!=null?" · "+sl.t.toFixed(1)+" s":"")};
function drawSeries(){const s=SER;let m=$("#serm");if(!m){m=document.createElement("div");m.className="modal";m.id="serm";document.body.appendChild(m)}
 const wins=s.kind==="dicom"?(s.ct?Object.keys(CTW).concat(["Auto"]):["Auto","Stored"]):[];
 m.innerHTML='<div style="max-width:980px;width:100%"><div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><h3 style="margin:0;flex:1">'+esc([s.meta.modality,s.meta.bodyPart,s.meta.study||s.meta.series].filter(Boolean).join(" · ")||"Scan")+'</h3>'+
  (s.all&&s.all.length>1?'<select id="sser">'+s.all.map((x,i)=>'<option value="'+i+'"'+(i===s.cur?" selected":"")+'>'+esc((x.meta.series||"Series "+(i+1))+" ("+x.slices.length+")")+'</option>').join("")+'</select>':"")+
  (wins.length?'<select id="swin">'+wins.map(w=>'<option'+(w===s.win?" selected":"")+'>'+w+'</option>').join("")+'</select>':"")+'<button class="btn" id="sx">Close</button></div>'+
  '<div style="background:#000;display:flex;justify-content:center;margin:10px 0;border-radius:8px"><canvas id="scv" style="max-width:100%;max-height:62vh;touch-action:none"></canvas></div>'+
  '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button class="btn" id="spl">▶ Play</button><input type="range" id="srg" min="0" max="'+(s.slices.length-1)+'" value="'+s.i+'" style="flex:1;min-width:200px"><span id="slb" style="min-width:150px;font-size:13px"></span><button class="btn" id="smk"></button></div>'+
  '<div style="margin-top:8px;font-size:13px;color:var(--muted)">'+s.slices.length+' slices'+(s.skipped?' · '+s.skipped+' file(s) skipped':"")+' · scroll with the slider, mouse wheel or arrow keys · marked: <b id="snm">'+s.marked.size+'</b></div>'+
  (isDoc()?'<div class="acts"><span style="flex:1;font-size:12.5px;color:var(--muted)">AI reads your marked slices, or 16 evenly spaced slices if none are marked.</span><button class="btn p" id="sai">Read with AI</button></div>':"")+'</div>';
 const cv=$("#scv",m),ctx=cv.getContext("2d");let timer=null;
 const show=()=>{const sl=s.slices[s.i];cv.width=sl.W;cv.height=sl.H;ctx.putImageData(sliceImage(s,s.i),0,0);$("#slb",m).textContent=sliceLabel(s,s.i);$("#srg",m).value=s.i;const mk=s.marked.has(s.i);$("#smk",m).textContent=mk?"★ Marked":"☆ Mark key slice";$("#smk",m).className="btn"+(mk?" p":"")};
 const step=d=>{s.i=Math.max(0,Math.min(s.slices.length-1,s.i+d));show()};
 $("#srg",m).oninput=e=>{s.i=+e.target.value;show()};cv.onwheel=e=>{e.preventDefault();step(e.deltaY>0?1:-1)};
 let ty=null;cv.ontouchstart=e=>{ty=e.touches[0].clientY};cv.ontouchmove=e=>{const y=e.touches[0].clientY;if(Math.abs(y-ty)>8){step(y>ty?1:-1);ty=y}e.preventDefault()};
 m.onkeydown=e=>{if(e.key==="ArrowDown"||e.key==="ArrowRight")step(1);if(e.key==="ArrowUp"||e.key==="ArrowLeft")step(-1)};m.tabIndex=0;m.focus();
 $("#spl",m).onclick=()=>{if(timer){clearInterval(timer);timer=null;$("#spl",m).textContent="▶ Play"}else{timer=setInterval(()=>{s.i=(s.i+1)%s.slices.length;show()},90);$("#spl",m).textContent="❚❚ Pause"}};
 $("#smk",m).onclick=()=>{s.marked.has(s.i)?s.marked.delete(s.i):s.marked.add(s.i);$("#snm",m).textContent=s.marked.size;show()};
 $("#sx",m).onclick=()=>{clearInterval(timer);m.remove()};
 $("#swin",m)&&($("#swin",m).onchange=e=>{s.win=e.target.value==="Stored"?"":e.target.value;show()});
 $("#sser",m)&&($("#sser",m).onchange=e=>{clearInterval(timer);pickSeries(s,+e.target.value);drawSeries()});
 $("#sai",m)&&($("#sai",m).onclick=()=>{clearInterval(timer);readSeriesAI(s,$("#sai",m))});
 show()}
function montage(s,idx,win){const cols=4,rows=Math.ceil(idx.length/cols),T=448,c=document.createElement("canvas");c.width=cols*T;c.height=rows*T;const x=c.getContext("2d");x.fillStyle="#000";x.fillRect(0,0,c.width,c.height);
 const tmp=document.createElement("canvas");idx.forEach((k,j)=>{const sl=s.slices[k];tmp.width=sl.W;tmp.height=sl.H;tmp.getContext("2d").putImageData(sliceImage(s,k,win),0,0);const sc=Math.min(T/sl.W,T/sl.H),w=sl.W*sc,h=sl.H*sc,ox=(j%cols)*T+(T-w)/2,oy=Math.floor(j/cols)*T+(T-h)/2;x.drawImage(tmp,ox,oy,w,h);
  const lb="#"+(j+1)+"  "+sliceLabel(s,k),tx=(j%cols)*T,ty=Math.floor(j/cols)*T;x.font="bold 18px system-ui,sans-serif";x.fillStyle="rgba(0,0,0,.75)";x.fillRect(tx,ty,Math.min(T,x.measureText(lb).width+12),28);x.fillStyle="#ffeb3b";x.fillText(lb,tx+6,ty+20)});
 return c.toDataURL("image/jpeg",.85).split(",")[1]}
async function readSeriesAI(s,btn){const n=s.slices.length;let idx=[...s.marked].sort((a,b)=>a-b);
 if(!idx.length){const k=Math.min(16,n);idx=Array.from({length:k},(_,i)=>Math.round((i+0.5)*n/k-0.5))}
 idx=idx.slice(0,16);const wins=s.kind==="dicom"&&s.ct&&/Lung|Mediastinum/.test(s.win)?["Lung","Mediastinum"]:[s.kind==="dicom"?s.win:""];
 btn.disabled=true;btn.textContent="Preparing slices…";const p=C.patient||C.visit.patient||{},ids=[];
 try{for(const w of wins){const data=montage(s,idx,w);const nm=[s.meta.modality,s.meta.bodyPart,s.meta.study].filter(Boolean).join(" ")+" · "+idx.length+" slices"+(w?" · "+w+" window":"");
   ids.push((await api("/api/files/upload",{name:nm,type:"image/jpeg",data,patientId:p.id,visitId:C.visit.id,dicom:Object.assign({},{modality:s.meta.modality,bodyPart:s.meta.bodyPart,study:s.meta.study,series:s.meta.series,date:s.meta.date,size:idx.length+" of "+n+" slices"})})).id)}
  btn.textContent="AI is reading…";
  const ctx=typeof aiCase==="function"?aiCase(false):"";const g=await guardIn(ctx);
  const r=await api("/api/ai/series",{fileIds:ids,context:g.text,series:{modality:s.meta.modality,bodyPart:s.meta.bodyPart,study:s.meta.study,series:s.meta.series,total:n,sent:idx.length,thickness:s.meta.thick||"",windows:wins.filter(Boolean).join(", "),labels:idx.map(k=>sliceLabel(s,k)).join("; "),marked:s.marked.size>0,video:s.kind!=="dicom"}});
  renderRead(guardOut(r.read||{},g),"series")}catch(e){toast(e.message)}
 btn.disabled=false;btn.textContent="Read with AI"}

function renderRead(j,kind){const fl=(f)=>f==="critical"||f==="high"||f==="low"||f==="abnormal",lk={high:"red",moderate:"amb",low:"gry"},img=kind==="series"||j.imageType==="image";
 const rows=(j.findings||[]).map(f=>'<tr><td>'+esc(f.test)+'</td><td style="'+(fl(f.flag)?"color:var(--red);font-weight:700":"")+'">'+esc(f.value)+' '+esc(f.unit||"")+'</td><td>'+esc(f.range||"")+'</td><td>'+(f.flag?'<span class="pill '+(FLC[f.flag]||"gry")+'">'+esc(f.flag)+'</span>':"")+'</td></tr>').join("");
 modal('<div class="rep"><h2>AI reading '+(kind==="series"?"of the CT / MRI series":img?"of the image":"of the report")+'</h2><p><small>'+(img?"An AI reading of images is not a radiologist's report. Confirm with the radiologist and the full study.":"Check every value against the original report before using it.")+'</small></p><p><b>'+esc(j.reportType||"Report")+'</b> '+esc(j.reportDate||"")+(j.patientNameOnReport?' · name on report: '+esc(j.patientNameOnReport):"")+(j.confidence?' · confidence: <b>'+esc(j.confidence)+'</b>':"")+'</p>'+
  (rows?'<table><thead><tr><th>Test</th><th>Value</th><th>Normal</th><th>Flag</th></tr></thead><tbody>'+rows+'</tbody></table>':"")+
  (j.imagingFindings?'<h4>Findings</h4><div style="white-space:pre-wrap">'+esc(j.imagingFindings)+'</div>':"")+
  ((j.normalComparison||[]).length?'<h4>Compared with normal</h4><table><thead><tr><th>Structure</th><th>This patient</th><th>Normal</th><th></th></tr></thead><tbody>'+j.normalComparison.map(x=>'<tr><td>'+esc(x.structure)+(x.slices?'<br><small>slices '+esc(x.slices)+'</small>':"")+'</td><td>'+esc(x.finding)+'</td><td><small>'+esc(x.normal)+'</small></td><td><span class="pill '+(x.status==="abnormal"?"red":"grn")+'">'+esc(x.status)+'</span></td></tr>').join("")+'</tbody></table>':"")+
  (j.impression?'<h4>Impression</h4><div>'+esc(j.impression)+'</div>':"")+
  ((j.critical||[]).filter(Boolean).length?'<h4 style="color:var(--red)">Critical</h4><ul>'+j.critical.filter(Boolean).map(x=>'<li>'+esc(x)+'</li>').join("")+'</ul>':"")+
  ((j.differentials||[]).length?'<h4>Differential diagnosis</h4>'+j.differentials.map((d,i)=>'<div style="margin:4px 0"><span class="pill '+(lk[d.likelihood]||"")+'">'+esc(d.likelihood||"")+'</span> <b>'+(i+1)+'. '+esc(d.diagnosis)+'</b> <small>'+esc(d.basis||"")+'</small></div>').join(""):"")+
  (j.suggestedDiagnosis?'<h4>Suggested diagnosis</h4><div><b>'+esc(j.suggestedDiagnosis)+'</b> '+(isDoc()?'<button class="btn" id="rdx">Use as provisional</button>':"")+'</div>':"")+
  ((j.furtherTests||[]).length?'<h4>Further tests</h4><ul>'+j.furtherTests.map(t=>'<li><b>'+esc(t.name)+'</b> · '+esc(t.reason||"")+'</li>').join("")+'</ul>':"")+
  (j.limitations?'<p><small><b>Limits:</b> '+esc(j.limitations)+'</small></p>':"")+(j.unreadable?'<p style="color:var(--red)">Not readable: '+esc(j.unreadable)+'</p>':"")+'</div>');
 const d=document.getElementById("rdx");if(d)d.onclick=()=>useProvisional(j.suggestedDiagnosis)}
aiReadReport=async function(id,btn){const v=C.visit||{},cs=v.caseSheet||{};btn.disabled=true;btn.textContent="Reading…";
 const ctx=typeof aiCase==="function"?aiCase(false):[(v.patient?.age||"")+" y "+(v.patient?.sex||""),(cs.chiefComplaints||[]).map(c=>c.complaint+" "+(c.duration||"")).join("; "),cs.hpi||""].filter(Boolean).join("\\n");
 try{const g=await guardIn(ctx);const r=await api("/api/ai/report",{fileId:id,context:g.text});renderRead(guardOut(r.read||{},g),"file");btn.textContent="AI read again"}catch(e){toast(e.message);btn.textContent="Read with AI"}btn.disabled=false};

// ---------- final diagnosis: symptoms, signs, vitals, every lab / microbiology / pathology / radiology result together ----------
FLC.positive="red";FLC.borderline="amb";
async function addToRx(meds,advice,reviewInDays,reviewNote,dx){const v=C.visit,rx=JSON.parse(JSON.stringify(v.rx||{items:[]}));rx.items=rx.items||[];let n=0;
 meds.forEach(m=>{if(!m||!m.generic)return;if(rx.items.some(x=>(x.generic||"").toLowerCase()===m.generic.toLowerCase()))return;rx.items.push({form:m.form||"",generic:m.generic,strength:m.strength||"",dose:m.dose||"",frequency:m.frequency||"",timing:m.timing||"After food",duration:m.duration||"",instructions:m.instructions||""});n++});
 if(dx)rx.dx=dx;rx.advice=[...new Set([...(rx.advice||[]),...(advice||[]).filter(Boolean)])];
 if(reviewInDays&&!rx.review){rx.review=new Date(Date.now()+reviewInDays*864e5).toISOString().slice(0,10);rx.reviewNote=rx.reviewNote||reviewNote||""}
 await api("/api/doctor/visit/save",{id:v.id,patch:{rx}});v.rx=rx;return n}
const _drawAI=drawAI;
drawAI=function(){_drawAI();const F=AIS.f||(C.visit.work||{}).final||null,isD=isDoc(),li=x=>(x||[]).filter(Boolean).map(s=>'<li>'+esc(s)+'</li>').join("");
 const box=document.createElement("div");box.className="panel";
 let h='<h3>3 · Final diagnosis and management <small>symptoms, signs, vitals and every lab, microbiology, pathology and radiology result together</small></h3><div class="pb">'+(isD?'<button class="btn p" id="afd"'+(AIS.busy?" disabled":"")+'>'+(AIS.busy==="f"?"Comparing all the findings…":F?"Analyse again":"Analyse everything and give the final diagnosis")+'</button>':'<div class="empty">Only a doctor can ask for this.</div>');
 if(F){const fd=F.finalDiagnosis||{};
  h+=(F.summary?'<p style="margin-top:10px"><b>'+esc(F.summary)+'</b></p>':"")+((F.urgent||[]).filter(Boolean).length?'<div class="aibox" style="border-color:#f3b4b4;background:#fdeeee"><b style="color:var(--red)">Urgent</b><ul>'+li(F.urgent)+'</ul></div>':"");
  if((F.systems||[]).length)h+='<h4 style="margin:12px 0 6px">System-by-system analysis</h4><div style="overflow:auto"><table style="min-width:760px"><thead><tr><th>System</th><th>Symptoms and signs</th><th>Lab / micro / pathology</th><th>Imaging</th><th>Interpretation</th></tr></thead><tbody>'+F.systems.map(x=>'<tr><td><b>'+esc(x.system)+'</b></td><td>'+esc(x.clinical||"")+'</td><td>'+esc(x.labs||"")+'</td><td>'+esc(x.imaging||"")+'</td><td>'+esc(x.interpretation||"")+'</td></tr>').join("")+'</tbody></table></div>';
  if(F.correlation)h+='<h4 style="margin:12px 0 6px">How the findings fit together</h4><p>'+esc(F.correlation)+'</p>';
  if((F.discordant||[]).filter(Boolean).length)h+='<p><b>Does not fit / needs explaining:</b></p><ul>'+li(F.discordant)+'</ul>';
  if((F.missing||[]).filter(Boolean).length)h+='<p><b>Missing information:</b></p><ul>'+li(F.missing)+'</ul>';
  h+='<div class="aibox"><small>Final diagnosis'+(F.confidence?" · confidence "+esc(F.confidence):"")+'</small><h4>'+esc(fd.diagnosis||"")+(fd.icd10?' <span class="pill gry">ICD-10 '+esc(fd.icd10)+'</span>':"")+'</h4>'+(fd.severity?'<p><b>Severity / stage:</b> '+esc(fd.severity)+'</p>':"")+((fd.basis||[]).length?'<ul>'+li(fd.basis)+'</ul>':"")+(isD&&fd.diagnosis?'<button class="btn p" id="afu">Use as final diagnosis</button>':"")+'</div>';
  if((F.secondary||[]).length)h+='<p><b>Also present:</b></p><ul>'+F.secondary.map(x=>'<li>'+esc(x.diagnosis)+(x.icd10?' <small>('+esc(x.icd10)+')</small>':"")+' · <small>'+esc(x.basis||"")+'</small></li>').join("")+'</ul>';
  if((F.excluded||[]).length)h+='<p><b>Considered and less likely:</b></p><ul>'+F.excluded.map(x=>'<li>'+esc(x.diagnosis)+' · <small>'+esc(x.why||"")+'</small></li>').join("")+'</ul>';
  const M=F.management||{},s=M.surgical||{};
  h+='<h4 style="margin:14px 0 6px">Management</h4>'+((M.immediate||[]).filter(Boolean).length?'<p><b>Immediate:</b></p><ul>'+li(M.immediate)+'</ul>':"");
  if(s.recommended)h+='<div class="aibox"><small>Surgical · '+esc(s.urgency||"")+'</small><h4>'+esc(s.procedure||"")+'</h4>'+(s.indication?'<p><b>Indication:</b> '+esc(s.indication)+'</p>':"")+((s.preop||[]).length?'<p><b>Pre-op:</b> '+esc(s.preop.join("; "))+'</p>':"")+'</div>';
  if((M.medicines||[]).length)h+='<div style="overflow:auto"><table style="min-width:800px"><thead><tr><th></th><th>Medicine</th><th>Dose</th><th>Frequency</th><th>Food</th><th>Duration</th><th>Why</th></tr></thead><tbody>'+M.medicines.map((m,i)=>'<tr><td><input type="checkbox" data-fm="'+i+'" checked></td><td><b>'+esc([m.form,m.generic,m.strength].filter(Boolean).join(" "))+'</b>'+(m.instructions?'<br><small>'+esc(m.instructions)+'</small>':"")+'</td><td>'+esc(m.dose||"")+'</td><td>'+esc(m.frequency||"")+'</td><td>'+esc(m.timing||"")+'</td><td>'+esc(m.duration||"")+'</td><td><small>'+esc(m.reason||"")+'</small></td></tr>').join("")+'</tbody></table></div>';
  [["monitoring","Monitoring"],["referral","Referral"],["diet","Diet"],["lifestyle","Lifestyle"]].forEach(([k,l])=>{if((M[k]||[]).filter(Boolean).length)h+='<p><b>'+l+':</b></p><ul>'+li(M[k])+'</ul>'});
  if(M.followUp)h+='<p><b>Follow-up:</b> '+esc(M.followUp)+(M.reviewInDays?' (review in '+esc(M.reviewInDays)+' days)':"")+'</p>';
  if(F.patientExplanation)h+='<div class="aibox"><small>For the patient, in simple words</small><p>'+esc(F.patientExplanation)+'</p></div>';
  if(isD)h+='<div class="acts"><button class="btn p" id="afm">Add ticked medicines, advice and review to the prescription</button></div>'}
 h+='</div>';box.innerHTML=h;
 const p3=$("#pane").querySelectorAll(".panel");p3[p3.length-1].after(box);
 const W=()=>Object.assign({},C.visit.work||{});
 $("#afd",box)&&($("#afd",box).onclick=async()=>{AIS.busy="f";drawAI();
  try{const L=await api("/api/hmis/labvalues",{visitId:C.visit.id});
   const byDept={};L.values.forEach(x=>{const d=x.dept||"Other";(byDept[d]=byDept[d]||[]).push((x.name||x.test)+": "+x.value+" "+(x.unit||"")+(x.std!==undefined&&String(x.std)!==String(x.value)?" (= "+x.std+" "+x.stdUnit+")":"")+" | normal "+(x.normal||"?")+" | "+(x.flag||"no range"))});
   const labs=Object.entries(byDept).map(([d,a])=>d+":\\n"+a.join("\\n")).join("\\n\\n")||"No lab values recorded.";
   const reps=(L.reports||[]).map(r=>r.dept+" · "+r.test+":\\n"+r.text).join("\\n\\n")||"No pathology, microbiology or radiology reports.";
   const W0=C.visit.work||{},prev=[W0.assessment?.provisional?.diagnosis&&"Earlier AI provisional diagnosis: "+W0.assessment.provisional.diagnosis,(AIS.dx||W0.provisional)&&"Doctor's working diagnosis: "+(AIS.dx||W0.provisional)].filter(Boolean).join("\\n");
   const stock=(STOCK||[]).filter(s=>(s.stock||0)>0).slice(0,120).map(s=>[s.generic,s.strength,s.form?"("+s.form+")":""].filter(Boolean).join(" ")).join("; ")||"not available";
   const r=await aiJson("You are a senior consultant giving clinical decision support to a qualified doctor in an Indian hospital. Bring together EVERYTHING below: the symptoms and history, the examination signs and vitals, every laboratory value compared with the standard Indian normal range shown beside it (haematology, biochemistry, serology, microbiology, clinical pathology), the pathology and microbiology reports, and the radiology (reports and AI image readings). Compare each result with normal, then correlate the clinical picture with the investigations system by system, the way a consultant writes a final assessment.\\n\\nCASE\\n"+aiCase(true)+"\\n\\nLAB VALUES (test: value | normal | flag)\\n"+labs+"\\n\\nPATHOLOGY, MICROBIOLOGY AND RADIOLOGY REPORTS\\n"+reps+(prev?"\\n\\nEARLIER\\n"+prev:"")+"\\n\\nClinic pharmacy stock: "+stock+"\\n\\nRules: use only the findings given and never invent a value, sign or report; say what is missing; anything not recorded was not assessed (do not call it normal). Give one final diagnosis with its ICD-10 code and the findings that prove it, other diagnoses that are also present, and the main alternatives you considered with why they are less likely. Management must fit this patient (age, sex, allergies, kidney and liver function from the results, pregnancy): immediate steps, medicines by generic name with Indian adult doses, frequency in 1-0-1 notation, food timing (After food, Before food, With food, Empty stomach, At bedtime, As needed) and duration, surgery if indicated with urgency and pre-op work-up, monitoring, referral, diet, lifestyle and follow-up. Add a short explanation for the patient in simple words.\\nReply with ONLY this JSON: {\\"summary\\":\\"\\",\\"urgent\\":[\\"\\"],\\"systems\\":[{\\"system\\":\\"\\",\\"clinical\\":\\"\\",\\"labs\\":\\"\\",\\"imaging\\":\\"\\",\\"interpretation\\":\\"\\"}],\\"correlation\\":\\"\\",\\"discordant\\":[\\"\\"],\\"missing\\":[\\"\\"],\\"finalDiagnosis\\":{\\"diagnosis\\":\\"\\",\\"icd10\\":\\"\\",\\"severity\\":\\"\\",\\"basis\\":[\\"\\"]},\\"secondary\\":[{\\"diagnosis\\":\\"\\",\\"icd10\\":\\"\\",\\"basis\\":\\"\\"}],\\"excluded\\":[{\\"diagnosis\\":\\"\\",\\"why\\":\\"\\"}],\\"management\\":{\\"immediate\\":[\\"\\"],\\"medicines\\":[{\\"generic\\":\\"\\",\\"form\\":\\"Tab\\",\\"strength\\":\\"\\",\\"dose\\":\\"\\",\\"frequency\\":\\"1-0-1\\",\\"timing\\":\\"After food\\",\\"duration\\":\\"\\",\\"instructions\\":\\"\\",\\"reason\\":\\"\\"}],\\"surgical\\":{\\"recommended\\":false,\\"procedure\\":\\"\\",\\"indication\\":\\"\\",\\"urgency\\":\\"emergency|urgent|elective\\",\\"preop\\":[\\"\\"]},\\"monitoring\\":[\\"\\"],\\"referral\\":[\\"\\"],\\"diet\\":[\\"\\"],\\"lifestyle\\":[\\"\\"],\\"followUp\\":\\"\\",\\"reviewInDays\\":7},\\"patientExplanation\\":\\"\\",\\"confidence\\":\\"low|moderate|high\\"}");
   AIS.f=r;const w=W();w.final=r;C.visit.work=w;await api("/api/doctor/visit/save",{id:C.visit.id,patch:{work:w}})}catch(e){toast(e.message)}
  AIS.busy="";drawAI()});
 $("#afu",box)&&($("#afu",box).onclick=async()=>{const d=F.finalDiagnosis.diagnosis;AIS.dx=d;const w=W();w.finalDx=d;w.final=F;try{await api("/api/doctor/visit/save",{id:C.visit.id,patch:{work:w,rx:Object.assign({},C.visit.rx||{items:[]},{dx:d})}});C.visit.work=w;C.visit.rx=Object.assign({},C.visit.rx||{items:[]},{dx:d});toast("Final diagnosis saved: "+d);drawAI()}catch(e){toast(e.message)}});
 $("#afm",box)&&($("#afm",box).onclick=async()=>{const M=F.management||{},ms=$$("[data-fm]",box).filter(c=>c.checked).map(c=>M.medicines[+c.dataset.fm]);
  const adv=[].concat(M.diet||[],M.lifestyle||[]).filter(Boolean);
  try{const n=await addToRx(ms,adv,M.reviewInDays,M.followUp,F.finalDiagnosis?.diagnosis);toast(n+" medicine(s) added. Check them in Medicines, then send to the pharmacy.");TAB="med";drawChart()}catch(e){toast(e.message)}});
};

const _paneResults2=paneResults;
paneResults=async function(){await _paneResults2();const box=document.createElement("div");box.className="panel";box.style.marginTop="12px";const g=$("#pane .grid2");if(g)g.after(box);else $("#pane").appendChild(box);labPanel(box)};

// AI reading of a report file or an image (including PACS / DICOM): adds the comparison with normal and the differentials
aiReadReport=async function(id,btn){const v=C.visit||{},cs=v.caseSheet||{};btn.disabled=true;btn.textContent="Reading…";
 const ctx=typeof aiCase==="function"?aiCase(false):[(v.patient?.age||"")+" y "+(v.patient?.sex||""),(cs.chiefComplaints||[]).map(c=>c.complaint+" "+(c.duration||"")).join("; "),cs.hpi||""].filter(Boolean).join("\\n");
 try{const g=await guardIn(ctx);const r=await api("/api/ai/report",{fileId:id,context:g.text});const j=guardOut(r.read||{},g);
  const fl=(f)=>f==="critical"||f==="high"||f==="low"||f==="abnormal",lk={high:"red",moderate:"amb",low:"gry"};
  const rows=(j.findings||[]).map(f=>{const c=f.range?null:f;return '<tr><td>'+esc(f.test)+'</td><td style="'+(fl(f.flag)?"color:var(--red);font-weight:700":"")+'">'+esc(f.value)+' '+esc(f.unit||"")+'</td><td>'+esc(f.range||"")+'</td><td>'+(f.flag?'<span class="pill '+(FLC[f.flag]||"gry")+'">'+esc(f.flag)+'</span>':"")+'</td></tr>'}).join("");
  modal('<div class="rep"><h2>AI reading '+(j.imageType==="image"?"of the image":"of the report")+'</h2><p><small>'+(j.imageType==="image"?"An AI reading of an image is not a radiologist's report. Confirm with the radiologist and the full study.":"Check every value against the original report before using it.")+'</small></p><p><b>'+esc(j.reportType||"Report")+'</b> '+esc(j.reportDate||"")+(j.patientNameOnReport?' · name on report: '+esc(j.patientNameOnReport):"")+(j.confidence?' · confidence: <b>'+esc(j.confidence)+'</b>':"")+'</p>'+
   (rows?'<table><thead><tr><th>Test</th><th>Value</th><th>Normal</th><th>Flag</th></tr></thead><tbody>'+rows+'</tbody></table>':"")+
   (j.imagingFindings?'<h4>Findings</h4><div style="white-space:pre-wrap">'+esc(j.imagingFindings)+'</div>':"")+
   ((j.normalComparison||[]).length?'<h4>Compared with normal</h4><table><thead><tr><th>Structure</th><th>This patient</th><th>Normal</th><th></th></tr></thead><tbody>'+j.normalComparison.map(x=>'<tr><td>'+esc(x.structure)+'</td><td>'+esc(x.finding)+'</td><td><small>'+esc(x.normal)+'</small></td><td><span class="pill '+(x.status==="abnormal"?"red":"grn")+'">'+esc(x.status)+'</span></td></tr>').join("")+'</tbody></table>':"")+
   (j.impression?'<h4>Impression</h4><div>'+esc(j.impression)+'</div>':"")+
   ((j.critical||[]).filter(Boolean).length?'<h4 style="color:var(--red)">Critical</h4><ul>'+j.critical.filter(Boolean).map(x=>'<li>'+esc(x)+'</li>').join("")+'</ul>':"")+
   ((j.differentials||[]).length?'<h4>Differential diagnosis</h4>'+j.differentials.map((d,i)=>'<div style="margin:4px 0"><span class="pill '+(lk[d.likelihood]||"")+'">'+esc(d.likelihood||"")+'</span> <b>'+(i+1)+'. '+esc(d.diagnosis)+'</b> <small>'+esc(d.basis||"")+'</small></div>').join(""):"")+
   (j.suggestedDiagnosis?'<h4>Suggested diagnosis</h4><div><b>'+esc(j.suggestedDiagnosis)+'</b> '+(isDoc()?'<button class="btn" id="rdx">Use as provisional</button>':"")+'</div>':"")+
   ((j.furtherTests||[]).length?'<h4>Further tests</h4><ul>'+j.furtherTests.map(t=>'<li><b>'+esc(t.name)+'</b> · '+esc(t.reason||"")+'</li>').join("")+'</ul>':"")+
   (j.limitations?'<p><small><b>Limits:</b> '+esc(j.limitations)+'</small></p>':"")+(j.unreadable?'<p style="color:var(--red)">Not readable: '+esc(j.unreadable)+'</p>':"")+'</div>');
  const d=document.getElementById("rdx");if(d)d.onclick=()=>useProvisional(j.suggestedDiagnosis);
  btn.textContent="AI read again";const rv=$("#pane .panel:nth-of-type(2)");}catch(e){toast(e.message);btn.textContent="Read with AI"}btn.disabled=false};


// AI reads a report photo or PDF; the doctor checks it against the original.
async function aiReadReport(id,btn){const v=C.visit||{},cs=v.caseSheet||{};btn.disabled=true;btn.textContent="Reading…";
 const ctx=[(v.patient?.age||"")+" y "+(v.patient?.sex||""),(cs.chiefComplaints||[]).map(c=>c.complaint+" "+(c.duration||"")).join("; "),cs.hpi||"",v.rx?.dx||v.work?.provisional||""].filter(Boolean).join("\\n");
 try{const g=await guardIn(ctx);const r=await api("/api/ai/report",{fileId:id,context:g.text});const j=guardOut(r.read||{},g);
  const fl=(f)=>f==="critical"||f==="high"||f==="low"||f==="abnormal";
  modal('<div class="rep"><h2>AI reading of the report</h2><p><small>Check every value against the original report before using it.</small></p><p><b>'+esc(j.reportType||"Report")+'</b> '+esc(j.reportDate||"")+(j.patientNameOnReport?' · name on report: '+esc(j.patientNameOnReport):"")+'</p>'+
   ((j.findings||[]).length?'<table><thead><tr><th>Test</th><th>Value</th><th>Range</th><th>Flag</th></tr></thead><tbody>'+j.findings.map(f=>'<tr><td>'+esc(f.test)+'</td><td style="'+(fl(f.flag)?"color:var(--red);font-weight:700":"")+'">'+esc(f.value)+' '+esc(f.unit||"")+'</td><td>'+esc(f.range||"")+'</td><td>'+esc(f.flag||"")+'</td></tr>').join("")+'</tbody></table>':"")+
   (j.imagingFindings?'<h4>Findings</h4><div style="white-space:pre-wrap">'+esc(j.imagingFindings)+'</div>':"")+(j.impression?'<h4>Impression</h4><div>'+esc(j.impression)+'</div>':"")+
   ((j.critical||[]).filter(Boolean).length?'<h4 style="color:var(--red)">Critical</h4><ul>'+j.critical.filter(Boolean).map(x=>'<li>'+esc(x)+'</li>').join("")+'</ul>':"")+
   (j.suggestedDiagnosis?'<h4>Suggested diagnosis</h4><div>'+esc(j.suggestedDiagnosis)+'</div>':"")+
   ((j.furtherTests||[]).length?'<h4>Further tests</h4><ul>'+j.furtherTests.map(t=>'<li><b>'+esc(t.name)+'</b> · '+esc(t.reason||"")+'</li>').join("")+'</ul>':"")+
   (j.unreadable?'<p style="color:var(--red)">Not readable: '+esc(j.unreadable)+'</p>':"")+'</div>');
  btn.textContent="AI read again"}catch(e){toast(e.message);btn.textContent="Read with AI"}btn.disabled=false}


// ================= modules from Danphe EMR: Emergency, General store, Medical records =================
let CLIN={};
const head=()=>'<div style="text-align:center;border-bottom:2px solid #333;margin-bottom:10px;padding-bottom:6px"><h2 style="margin:0">'+esc(CLIN.name||"Rx Clinic")+'</h2><small>'+esc([CLIN.address,CLIN.phone].filter(Boolean).join(" · "))+'</small></div>';
const row2=(a)=>'<table style="width:100%;border-collapse:collapse">'+a.filter(x=>x[1]!==undefined&&x[1]!=="").map(([k,v])=>'<tr><td style="width:38%;border:1px solid #ccc;padding:5px"><b>'+esc(k)+'</b></td><td style="border:1px solid #ccc;padding:5px;white-space:pre-wrap">'+esc(v)+'</td></tr>').join("")+'</table>';
function box(title,body,acts){const m=document.createElement("div");m.className="modal";m.innerHTML='<div><h3 style="margin-top:0">'+title+'</h3>'+body+'<div class="acts" style="margin-top:12px">'+acts+'</div></div>';document.body.appendChild(m);m.onclick=(e)=>{if(e.target===m)m.remove()};return m}

// ---------- emergency ----------
const TRI=["Red","Yellow","Green","Black"];const TRC={Red:"red",Yellow:"amb",Green:"grn",Black:"gry"};const TRL={Red:"Red · immediate",Yellow:"Yellow · urgent",Green:"Green · can wait",Black:"Black · dead on arrival"};
const DISPO=["Under treatment","Admitted","Discharged home","Referred","LAMA / DAMA","Shifted to theatre","Death"];
let ERF="active";
async function pageEmergency(){
 const L=(await api("/api/rec/list",{coll:"er"})).items;
 const act=(x)=>!x.outcome||x.outcome==="Under treatment";
 const S=L.filter(x=>ERF==="all"||(ERF==="active"?act(x):x.date===today())).sort((a,b)=>ERF==="active"?(TRI.indexOf(a.triage)-TRI.indexOf(b.triage))||(a.arrivedAt-b.arrivedAt):(b.arrivedAt||0)-(a.arrivedAt||0));
 const A=L.filter(act);
 $("#app").innerHTML=shell("Emergency");const mb=$("#mb");
 mb.innerHTML=tiles([["In emergency now",A.length,"t4"],["Red",A.filter(x=>x.triage==="Red").length,"t5"],["Yellow",A.filter(x=>x.triage==="Yellow").length,"t2"],["Green",A.filter(x=>x.triage==="Green").length,"t3"],["Today",L.filter(x=>x.date===today()).length,"t1"]])+
 '<div class="bar2">'+[["active","In emergency"],["today","Today"],["all","All"]].map(([k,l])=>'<button class="chip'+(ERF===k?" on":"")+'" data-f="'+k+'">'+l+'</button>').join(" ")+'<div class="sp"></div><button class="btn p" id="en">New emergency patient</button></div>'+
 '<div class="tbl-wrap"><table><thead><tr><th>ER no</th><th>Patient</th><th>Complaint</th><th>Triage</th><th>Vitals</th><th>MLC</th><th>Status</th><th></th></tr></thead><tbody>'+(S.map(x=>'<tr data-id="'+x.id+'"><td>'+esc(x.no)+'<br><small>'+tm(x.arrivedAt)+'</small></td><td><b>'+esc(x.name)+'</b><br><small>'+esc([x.age?x.age+" y":"",x.sex].filter(Boolean).join(" "))+' · '+(x.patientId?esc(x.patientId):'<span style="color:var(--amber)">not registered</span>')+'</small></td><td style="max-width:220px">'+esc(x.complaint||"")+'</td><td><span class="pill '+(TRC[x.triage]||"")+'">'+esc(x.triage||"–")+'</span></td><td><small>'+esc([x.bp&&"BP "+x.bp,x.pulse&&"P "+x.pulse,x.spo2&&"SpO₂ "+x.spo2,x.gcs&&"GCS "+x.gcs].filter(Boolean).join(" · "))+'</small></td><td>'+(x.mlc==="Yes"?'<span class="pill red">MLC</span>':"")+'</td><td>'+esc(x.outcome||"Under treatment")+(x.admissionNo?'<br><small>'+esc(x.admissionNo)+'</small>':"")+'</td><td><button class="btn" data-o>Open</button></td></tr>').join("")||'<tr><td colspan="8" class="empty">No emergency patients</td></tr>')+'</tbody></table></div>';
 $$("[data-f]").forEach(b=>b.onclick=()=>{ERF=b.dataset.f;pageEmergency()});$("#en").onclick=()=>erForm();
 $$("[data-o]").forEach(b=>b.onclick=()=>erForm(L.find(x=>x.id===b.closest("tr").dataset.id)));
}
function erForm(x){const v=x||{};
 const m=box(x?"Emergency "+esc(v.no):"New emergency patient",'<div id="ef">'+(x?"":fld("pid","Registered patient? Patient ID or mobile (leave empty for a new or unknown patient)"))+
 '<div class="fr">'+fld("name","Name (or Unknown male / female)",{v:v.name})+fld("age","Age",{v:v.age})+fld("sex","Sex",{opts:["Male","Female","Other"],v:v.sex})+fld("phone","Mobile",{v:v.phone})+fld("broughtBy","Brought by / relation",{v:v.broughtBy})+fld("mode","Arrival",{opts:["Walk-in","108 ambulance","Private ambulance","Police","Referred from hospital"],v:v.mode})+'</div>'+
 '<div class="fr">'+fld("triage","Triage",{opts:TRI,v:v.triage||"Yellow"})+fld("mlc","Medico-legal case",{opts:["No","Yes"],v:v.mlc||"No"})+fld("mlcNo","MLC no / police station",{v:v.mlcNo})+'</div>'+
 fld("complaint","Complaint / mechanism of injury",{rows:2,v:v.complaint})+
 '<div class="fr">'+fld("bp","BP",{v:v.bp})+fld("pulse","Pulse",{v:v.pulse})+fld("rr","RR",{v:v.rr})+fld("spo2","SpO₂ %",{v:v.spo2})+fld("temp","Temp °F",{v:v.temp})+fld("rbs","RBS",{v:v.rbs})+fld("gcs","GCS",{v:v.gcs})+'</div>'+
 fld("notes","Assessment and treatment given",{rows:4,v:v.notes})+'<div class="fr">'+fld("doctor","Doctor",{v:v.doctor||(ME.role==="doctor"?ME.name:"")})+fld("outcome","Status",{opts:DISPO,v:v.outcome||"Under treatment"})+fld("referredTo","Referred to (if referred)",{v:v.referredTo})+'</div><div id="eai"></div></div>',
 (x?'<button class="btn" id="ep">Print</button>'+(!v.patientId?'<button class="btn" id="er">Register patient</button>':"")+(!v.admissionNo&&has("ip")?'<button class="btn" id="ea">Admit</button>':""):"")+(isDoc()?'<button class="btn" id="eg">AI first-hour plan</button>':"")+'<button class="btn" id="ec">Close</button><button class="btn p" id="es">Save</button>');
 const save=async(extra)=>{const f=Object.assign(readForm($("#ef",m)),extra||{});if(!x){if(f.pid){const p=await findPatient(f.pid);f.patientId=p.id;f.name=f.name||p.name;f.age=f.age||p.age;f.sex=p.sex||f.sex;f.phone=f.phone||p.phone}delete f.pid;f.arrivedAt=Date.now()}
  if(!f.name)throw new Error("Enter a name (Unknown male / female if not known)");return (await api("/api/rec/save",{coll:"er",id:x?.id,item:f})).item};
 $("#ec",m).onclick=()=>m.remove();
 $("#es",m).onclick=async()=>{try{const r=await save();m.remove();toast("Saved "+r.no);pageEmergency()}catch(e){toast(e.message)}};
 $("#er",m)&&($("#er",m).onclick=async()=>{try{const f=readForm($("#ef",m));if(!f.phone)return toast("Enter a mobile number (the attender's is fine) to register");const p=(await api("/api/patients/register",{name:f.name,age:f.age,sex:f.sex,phone:f.phone})).patient;await save({patientId:p.id});m.remove();toast("Registered as "+p.id);pageEmergency()}catch(e){toast(e.message)}});
 $("#ea",m)&&($("#ea",m).onclick=()=>{if(!v.patientId)return toast("Register the patient first");const w=box("Admit "+esc(v.name),'<div id="af"><div class="fr">'+fld("ward","Ward",{ph:"ICU / General ward"})+fld("bed","Bed")+'</div></div>','<button class="btn" id="ac">Cancel</button><button class="btn p" id="ao">Admit</button>');
  $("#ac",w).onclick=()=>w.remove();$("#ao",w).onclick=async()=>{const f=readForm($("#af",w));try{const r=await api("/api/ip/admit",{patientId:v.patientId,ward:f.ward,bed:f.bed,doctor:v.doctor||ME.name,reason:"From emergency "+v.no+": "+(v.complaint||"")});await save({outcome:"Admitted",admissionId:r.admission.id,admissionNo:r.admission.no});w.remove();m.remove();toast("Admitted "+r.admission.no);location.hash="ip-"+r.admission.id}catch(e){toast(e.message)}}});
 $("#ep",m)&&($("#ep",m).onclick=()=>{const f=readForm($("#ef",m));modal('<div class="rep">'+head()+'<h3 style="text-align:center">Emergency record · '+esc(v.no)+'</h3>'+row2([["Arrived",tm(v.arrivedAt)],["Patient",f.name+" · "+[f.age?f.age+" y":"",f.sex].filter(Boolean).join(" ")+(v.patientId?" · "+v.patientId:"")],["Mobile",f.phone],["Brought by",f.broughtBy],["Arrival",f.mode],["Medico-legal case",f.mlc+(f.mlcNo?" · "+f.mlcNo:"")],["Triage",TRL[f.triage]],["Complaint",f.complaint],["Vitals",[f.bp&&"BP "+f.bp,f.pulse&&"Pulse "+f.pulse,f.rr&&"RR "+f.rr,f.spo2&&"SpO2 "+f.spo2+"%",f.temp&&"Temp "+f.temp,f.rbs&&"RBS "+f.rbs,f.gcs&&"GCS "+f.gcs].filter(Boolean).join(" · ")],["Assessment and treatment",f.notes],["Status",f.outcome+(f.referredTo?" · to "+f.referredTo:"")+(v.admissionNo?" · "+v.admissionNo:"")]])+'<p style="text-align:right;margin-top:30px">'+esc(f.doctor||"")+'<br><small>Doctor</small></p></div>')});
 $("#eg",m)&&($("#eg",m).onclick=async()=>{const f=readForm($("#ef",m));const b=$("#eg",m);b.disabled=true;b.textContent="Thinking…";
  try{const j=await aiJson("An emergency department patient in India. Suggest a triage category and the first-hour plan for the doctor to check. Age "+f.age+", sex "+f.sex+". Complaint: "+f.complaint+". Vitals: BP "+f.bp+", pulse "+f.pulse+", RR "+f.rr+", SpO2 "+f.spo2+", temp "+f.temp+", RBS "+f.rbs+", GCS "+f.gcs+". Notes: "+f.notes+'. Reply with ONLY JSON: {"triage":"Red|Yellow|Green","why":"","dangerSigns":[""],"immediate":[""],"investigations":[""],"specialistCall":""}');
   const li=(a)=>(a||[]).filter(Boolean).map(t=>'<li>'+esc(t)+'</li>').join("");
   $("#eai",m).innerHTML='<div class="panel" style="margin-top:10px"><h3>AI suggestion <small>for the doctor to check</small></h3><div class="pb"><p><span class="pill '+(TRC[j.triage]||"")+'">'+esc(j.triage||"")+'</span> '+esc(j.why||"")+'</p>'+(li(j.dangerSigns)?'<b>Danger signs</b><ul>'+li(j.dangerSigns)+'</ul>':"")+'<b>Immediate</b><ul>'+li(j.immediate)+'</ul><b>Investigations</b><ul>'+li(j.investigations)+'</ul>'+(j.specialistCall?'<b>Call</b> '+esc(j.specialistCall):"")+'</div></div>'}catch(e){toast(e.message)}
  b.disabled=false;b.textContent="AI first-hour plan"});
}

// ---------- general store: items, requisitions from departments, issue ----------
const SDEPTS=["Wards","OPD","Emergency","Theatre","Lab","Diagnostics","Pharmacy","Housekeeping","Kitchen","Office","Maintenance"];
const SCATS=["Surgical consumables","Linen","Stationery","Housekeeping","Equipment","Kitchen","Maintenance","Other"];
const IST={requested:"amb",issued:"grn","part issued":"amb","not available":"red",rejected:"red",cancelled:"gry"};
let STB="indents",SQ="";
async function pageStore(){
 const keeper=isBill();const tabs=[["indents","Requisitions"],["items","Stock"]].concat(keeper?[["ledger","Ledger"]]:[]);
 $("#app").innerHTML=shell("General store",tabs,STB);bindTabs(t=>{STB=t;pageStore()});const mb=$("#mb");
 const I=(await api("/api/rec/list",{coll:"storeitems"})).items.sort((a,b)=>String(a.name).localeCompare(b.name));
 const low=I.filter(x=>(+x.stock||0)<=(+x.reorder||0));
 if(STB==="indents"){const N=(await api("/api/rec/list",{coll:"indents"})).items;
  mb.innerHTML=tiles([["Waiting to issue",N.filter(x=>x.status==="requested").length,"t2"],["Issued this month",N.filter(x=>x.status!=="requested"&&(x.date||"").slice(0,7)===today().slice(0,7)).length,"t3"],["Items",I.length,"t4"],["Low stock",low.length,"t5"]])+
  '<div class="bar2"><div class="sp"></div><button class="btn p" id="nn">New requisition</button></div>'+
  '<div class="tbl-wrap"><table><thead><tr><th>No</th><th>Department</th><th>Items</th><th>Asked by</th><th>Status</th><th></th></tr></thead><tbody>'+(N.map(x=>'<tr data-id="'+x.id+'"><td>'+esc(x.no)+'<br><small>'+dt(x.date)+'</small></td><td>'+esc(x.dept)+'</td><td style="max-width:300px"><small>'+(x.lines||[]).map((l,i)=>esc(l.name)+" × "+l.qty+(x.issued?" → "+(x.issued[i]?.qty??0):"")).join("<br>")+'</small></td><td>'+esc(x.createdBy||"")+'</td><td><span class="pill '+(IST[x.status]||"")+'">'+esc(x.status)+'</span></td><td style="white-space:nowrap">'+(x.status==="requested"&&keeper?'<button class="btn p" data-i>Issue</button> ':"")+(x.status==="requested"?'<button class="btn" data-c>Cancel</button>':"")+'</td></tr>').join("")||'<tr><td colspan="6" class="empty">No requisitions yet</td></tr>')+'</tbody></table></div>';
  $("#nn").onclick=()=>indentForm(I);
  $$("[data-c]").forEach(b=>b.onclick=async()=>{try{await api("/api/rec/save",{coll:"indents",id:b.closest("tr").dataset.id,item:{status:"cancelled"}});pageStore()}catch(e){toast(e.message)}});
  $$("[data-i]").forEach(b=>b.onclick=()=>issueForm(N.find(x=>x.id===b.closest("tr").dataset.id),I))}
 else if(STB==="items"){const S=I.filter(x=>!SQ||(x.name+" "+(x.category||"")).toLowerCase().includes(SQ.toLowerCase()));
  mb.innerHTML=tiles([["Items",I.length,"t4"],["Low stock",low.length,"t5"],["Stock value",inr(I.reduce((t,x)=>t+(+x.stock||0)*(+x.rate||0),0)),"t3"]])+
  (keeper?'<div class="panel" style="margin-bottom:12px"><h3>Add an item</h3><div class="pb" id="sf"><div class="fr">'+fld("name","Item")+fld("category","Category",{opts:SCATS})+fld("unit","Unit",{ph:"piece, box, roll"})+fld("stock","Opening stock")+fld("reorder","Reorder level")+fld("rate","Rate ₹")+'</div><div class="acts"><button class="btn p" id="sa">Add item</button></div></div></div>':"")+
  '<div class="bar2"><input id="sq" class="chip" placeholder="Search items" value="'+esc(SQ)+'"></div><div class="tbl-wrap"><table><thead><tr><th>Item</th><th>Category</th><th>In stock</th><th>Reorder at</th><th>Rate</th><th></th></tr></thead><tbody>'+(S.map(x=>'<tr data-id="'+x.id+'"><td><b>'+esc(x.name)+'</b></td><td>'+esc(x.category||"")+'</td><td style="'+((+x.stock||0)<=(+x.reorder||0)?"color:var(--red);font-weight:700":"")+'">'+(+x.stock||0)+' '+esc(x.unit||"")+'</td><td>'+(+x.reorder||0)+'</td><td>'+inr(x.rate)+'</td><td style="white-space:nowrap">'+(keeper?'<button class="btn p" data-r>Receive</button> <button class="btn" data-a>Adjust</button>':"")+'</td></tr>').join("")||'<tr><td colspan="6" class="empty">No items yet'+(keeper?"":". The store keeper (Billing) adds them.")+'</td></tr>')+'</tbody></table></div>';
  $("#sq").onchange=e=>{SQ=e.target.value;pageStore()};
  $("#sa")&&($("#sa").onclick=async()=>{const f=readForm($("#sf"));if(!f.name)return toast("Enter the item");f.stock=+f.stock||0;f.reorder=+f.reorder||0;f.rate=+f.rate||0;try{await api("/api/rec/save",{coll:"storeitems",item:f});toast("Added");pageStore()}catch(e){toast(e.message)}});
  $$("[data-r],[data-a]").forEach(b=>b.onclick=()=>{const it=I.find(x=>x.id===b.closest("tr").dataset.id),rc="r" in b.dataset;
   const w=box((rc?"Receive ":"Count / adjust ")+esc(it.name),'<div id="mf"><p>In stock now: <b>'+(+it.stock||0)+' '+esc(it.unit||"")+'</b></p><div class="fr">'+fld("qty",rc?"Quantity received":"Actual count now")+(rc?fld("rate","Rate ₹",{v:it.rate||""})+fld("supplier","Supplier")+fld("invoice","Invoice no"):"")+'</div>'+fld("note","Note",{rows:2})+'</div>','<button class="btn" id="mc">Cancel</button><button class="btn p" id="ms">Save</button>');
   $("#mc",w).onclick=()=>w.remove();$("#ms",w).onclick=async()=>{const f=readForm($("#mf",w));if(f.qty==="")return toast("Enter the quantity");try{await api("/api/store/move",Object.assign(f,{itemId:it.id,type:rc?"receive":"adjust"}));w.remove();toast("Stock updated");pageStore()}catch(e){toast(e.message)}}})}
 else{const M=(await api("/api/rec/list",{coll:"storemoves"})).items;
  mb.innerHTML=panel("Stock ledger",["Date","Item","Movement","Qty","Balance","Details","By"],M.map(x=>'<tr><td>'+tm(x.created)+'</td><td>'+esc(x.item)+'</td><td>'+esc(x.type)+'</td><td style="color:'+(x.qty<0?"var(--red)":"var(--green)")+'">'+(x.qty>0?"+":"")+x.qty+'</td><td>'+x.stock+'</td><td><small>'+esc([x.dept,x.indent,x.supplier,x.invoice,x.note].filter(Boolean).join(" · "))+'</small></td><td>'+esc(x.by)+'</td></tr>'),"No movements yet")}
}
function indentForm(I){if(!I.length)return toast("The store has no items yet");
 const line=()=>'<div class="fr il"><label class="f">Item<select name="itemId">'+I.map(x=>'<option value="'+x.id+'">'+esc(x.name)+' ('+(+x.stock||0)+' '+esc(x.unit||"")+')</option>').join("")+'</select></label><label class="f">Quantity<input name="qty" type="number" min="1" value="1"></label></div>';
 const m=box("New requisition",'<div id="nf"><div class="fr">'+fld("dept","For department",{opts:SDEPTS})+fld("note","Note")+'</div><div id="ls">'+line()+'</div><button class="btn" id="al">Add another item</button></div>','<button class="btn" id="nc">Cancel</button><button class="btn p" id="ns">Send to store</button>');
 $("#al",m).onclick=()=>$("#ls",m).insertAdjacentHTML("beforeend",line());$("#nc",m).onclick=()=>m.remove();
 $("#ns",m).onclick=async()=>{const lines=$$(".il",m).map(r=>{const id=$("select",r).value,it=I.find(x=>x.id===id);return{itemId:id,name:it.name,unit:it.unit||"",qty:+$("input",r).value||0}}).filter(l=>l.qty>0);
  try{const r=await api("/api/rec/save",{coll:"indents",item:{dept:$('select[name=dept]',m).value,note:$('input[name=note]',m).value,lines}});m.remove();toast("Requisition "+r.item.no+" sent");pageStore()}catch(e){toast(e.message)}}}
function issueForm(x,I){
 const m=box("Issue "+esc(x.no)+" · "+esc(x.dept),'<div id="if"><table><thead><tr><th>Item</th><th>Asked</th><th>In stock</th><th>Issue</th></tr></thead><tbody>'+(x.lines||[]).map(l=>{const it=I.find(i=>i.id===l.itemId)||{};const st=+it.stock||0;return '<tr><td>'+esc(l.name)+'</td><td>'+l.qty+'</td><td>'+st+'</td><td><input type="number" min="0" data-q="'+l.itemId+'" value="'+Math.min(l.qty,st)+'" style="width:80px"></td></tr>'}).join("")+'</tbody></table>'+(x.note?'<p><small>Note: '+esc(x.note)+'</small></p>':"")+'</div>',
 '<button class="btn" id="xc">Close</button><button class="btn d" id="xr">Reject</button><button class="btn p" id="xi">Issue</button>');
 $("#xc",m).onclick=()=>m.remove();
 $("#xr",m).onclick=async()=>{try{await api("/api/store/issue",{id:x.id,reject:true});m.remove();pageStore()}catch(e){toast(e.message)}};
 $("#xi",m).onclick=async()=>{const lines=$$("[data-q]",m).map(i=>({itemId:i.dataset.q,qty:+i.value||0}));try{const r=await api("/api/store/issue",{id:x.id,lines});m.remove();toast(x.no+": "+r.indent.status);pageStore()}catch(e){toast(e.message)}}}

// ---------- medical records: ICD-10 coding, births, deaths ----------
const OUTC=["Recovered","Improved","Referred","LAMA / DAMA","Absconded","Died"];
let MTB="coding",MCF="todo";
async function pageMrd(){
 $("#app").innerHTML=shell("Medical records",[["coding","ICD-10 coding"],["births","Births"],["deaths","Deaths"]],MTB);bindTabs(t=>{MTB=t;pageMrd()});const mb=$("#mb");
 if(MTB==="coding"){const L=has("ip")?(await api("/api/ip/list",{status:"discharged"})).admissions:[];const S=L.filter(a=>MCF==="all"||(MCF==="todo"?!a.mrd:!!a.mrd));
  mb.innerHTML=tiles([["Discharged (last 100)",L.length,"t4"],["Not coded",L.filter(a=>!a.mrd).length,"t2"],["Coded",L.filter(a=>a.mrd).length,"t3"],["Deaths",L.filter(a=>a.mrd?.outcome==="Died").length,"t5"]])+
  '<div class="bar2">'+[["todo","Not coded"],["done","Coded"],["all","All"]].map(([k,l])=>'<button class="chip'+(MCF===k?" on":"")+'" data-f="'+k+'">'+l+'</button>').join(" ")+'</div>'+
  '<div class="tbl-wrap"><table><thead><tr><th>IP no</th><th>Patient</th><th>Discharged</th><th>Diagnosis</th><th>ICD-10</th><th>Outcome</th><th></th></tr></thead><tbody>'+(S.map(a=>'<tr data-id="'+a.id+'"><td>'+esc(a.no)+(a.mrd?.fileNo?'<br><small>File '+esc(a.mrd.fileNo)+'</small>':"")+'</td><td>'+esc(a.patient?.name)+'<br><small>'+esc(a.patient?.id||"")+'</small></td><td>'+tm(a.dischargedAt)+'</td><td style="max-width:240px">'+esc(a.diagnosis||a.reason||"")+'</td><td>'+(a.mrd?(a.mrd.codes||[]).map(c=>'<b>'+esc(c.code)+'</b> '+esc(c.desc)).join("<br>"):'<span class="pill amb">To code</span>')+'</td><td>'+esc(a.mrd?.outcome||"")+'</td><td><button class="btn" data-o>'+(a.mrd?"Edit":"Code")+'</button></td></tr>').join("")||'<tr><td colspan="7" class="empty">'+(has("ip")?"Nothing here":"Inpatient is not in your plan")+'</td></tr>')+'</tbody></table></div>';
  $$("[data-f]").forEach(b=>b.onclick=()=>{MCF=b.dataset.f;pageMrd()});$$("[data-o]").forEach(b=>b.onclick=()=>codeForm(S.find(a=>a.id===b.closest("tr").dataset.id)))}
 else if(MTB==="births"){const L=(await api("/api/rec/list",{coll:"births"})).items;
  mb.innerHTML='<div class="bar2">'+tiles([["Births this month",L.filter(x=>(x.date||"").slice(0,7)===today().slice(0,7)).length,"t3"],["Total recorded",L.length,"t4"]])+'<div class="sp"></div><button class="btn p" id="bn">Record a birth</button></div>'+
  panel("Birth register",["No","Date and time","Mother","Baby","Weight","Delivery",""],L.map(x=>'<tr data-id="'+x.id+'"><td>'+esc(x.no)+'</td><td>'+dt(x.date)+' '+esc(x.time||"")+'</td><td>'+esc(x.mother)+'<br><small>'+esc(x.motherId||"")+'</small></td><td>'+esc(x.sex)+' · '+esc(x.birth||"Live birth")+'</td><td>'+esc(x.weight||"")+' kg</td><td>'+esc(x.delivery||"")+'</td><td><button class="btn" data-o>Open</button></td></tr>'),"No births recorded");
  $("#bn").onclick=()=>birthForm();$$("[data-o]").forEach(b=>b.onclick=()=>birthForm(L.find(x=>x.id===b.closest("tr").dataset.id)))}
 else{const L=(await api("/api/rec/list",{coll:"deaths"})).items;
  mb.innerHTML='<div class="bar2">'+tiles([["Deaths this month",L.filter(x=>(x.date||"").slice(0,7)===today().slice(0,7)).length,"t5"],["Total recorded",L.length,"t4"]])+'<div class="sp"></div>'+(isDoc()?'<button class="btn p" id="dn">Record a death</button>':"")+'</div>'+
  panel("Death register",["No","Date and time","Name","Age / sex","Cause (a)","MLC",""],L.map(x=>'<tr data-id="'+x.id+'"><td>'+esc(x.no)+'</td><td>'+dt(x.date)+' '+esc(x.time||"")+'</td><td>'+esc(x.name)+'<br><small>'+esc(x.patientId||"")+'</small></td><td>'+esc([x.age,x.sex].filter(Boolean).join(" / "))+'</td><td>'+esc(x.causeA||"")+'</td><td>'+(x.mlc==="Yes"?'<span class="pill red">MLC</span>':"")+'</td><td><button class="btn" data-o>Open</button></td></tr>'),"No deaths recorded");
  $("#dn")&&($("#dn").onclick=()=>deathForm());$$("[data-o]").forEach(b=>b.onclick=()=>deathForm(L.find(x=>x.id===b.closest("tr").dataset.id)))}
}
function codeForm(a){const r=a.mrd||{},c=r.codes||[];const cl=(i,t)=>'<div class="fr">'+fld("c"+i,(t==="principal"?"Principal":"Secondary")+" ICD-10 code",{v:c[i]?.code,ph:t==="principal"?"K80.1":""})+fld("d"+i,"Description",{v:c[i]?.desc})+'</div>';
 const m=box("ICD-10 coding · "+esc(a.no),'<p><b>'+esc(a.patient?.name)+'</b> · '+esc(a.patient?.id||"")+'<br>Diagnosis: '+esc(a.diagnosis||a.reason||"not written")+(a.procedures?'<br>Procedures: '+esc(a.procedures):"")+'</p><div id="cf"><div class="fr">'+fld("fileNo","MRD file no",{v:r.fileNo})+fld("outcome","Outcome",{opts:OUTC,v:r.outcome})+'</div>'+cl(0,"principal")+cl(1)+cl(2)+cl(3)+fld("procedures","Procedures (ICD-10-PCS / ICD-9-CM, or in words)",{rows:2,v:r.procedures||a.procedures})+'</div>',
 (isDoc()?'<button class="btn" id="ai">Suggest codes with AI</button>':"")+'<button class="btn" id="cc">Cancel</button><button class="btn p" id="cs">Save</button>');
 $("#cc",m).onclick=()=>m.remove();
 $("#ai",m)&&($("#ai",m).onclick=async()=>{const b=$("#ai",m);b.disabled=true;b.textContent="Coding…";
  try{const j=await aiJson("Give WHO ICD-10 codes for this inpatient episode, for a medical records officer to check. Diagnosis: "+(a.diagnosis||a.reason)+". Procedures: "+(a.procedures||"none")+'. Reply with ONLY JSON: {"principal":{"code":"","desc":""},"secondary":[{"code":"","desc":""}],"procedures":""}');
   const all=[j.principal].concat(j.secondary||[]).filter(Boolean).slice(0,4);all.forEach((x,i)=>{const ci=$('input[name=c'+i+']',m),di=$('input[name=d'+i+']',m);if(!ci.value)ci.value=x.code||"";if(!di.value)di.value=x.desc||""});
   const pt=$('textarea[name=procedures]',m);if(!pt.value&&j.procedures)pt.value=j.procedures;toast("Filled in. Check each code.")}catch(e){toast(e.message)}b.disabled=false;b.textContent="Suggest codes with AI"});
 $("#cs",m).onclick=async()=>{const f=readForm($("#cf",m));const codes=[0,1,2,3].map(i=>({code:f["c"+i],desc:f["d"+i],type:i?"secondary":"principal"})).filter(x=>x.code||x.desc);
  try{await api("/api/mrd/code",{id:a.id,codes,procedures:f.procedures,outcome:f.outcome,fileNo:f.fileNo});m.remove();toast("Coded");pageMrd()}catch(e){toast(e.message)}}}
function birthForm(x){const v=x||{};
 const m=box(x?"Birth "+esc(v.no):"Record a birth",'<div id="bf">'+(x?"":fld("pid","Mother's Patient ID or mobile"))+'<div class="fr">'+fld("mother","Mother's name",{v:v.mother})+fld("motherAge","Mother's age",{v:v.motherAge})+fld("father","Father's name",{v:v.father})+fld("phone","Mobile",{v:v.phone})+'</div>'+fld("address","Address",{rows:2,v:v.address})+
 '<div class="fr">'+fld("date","Date of birth",{type:"date",v:v.date||today()})+fld("time","Time",{type:"time",v:v.time})+fld("sex","Baby's sex",{opts:["Male","Female","Ambiguous"],v:v.sex})+fld("weight","Weight (kg)",{v:v.weight})+fld("birth","Live / still birth",{opts:["Live birth","Still birth"],v:v.birth})+fld("gest","Gestation (weeks)",{v:v.gest})+fld("delivery","Type of delivery",{opts:["Normal vaginal","Assisted (forceps / vacuum)","LSCS"],v:v.delivery})+fld("order","Birth order",{v:v.order})+fld("apgar","APGAR 1 / 5 min",{v:v.apgar})+fld("attended","Attended by",{v:v.attended||ME.name})+'</div>'+fld("notes","Notes",{rows:2,v:v.notes})+'</div>',
 (x?'<button class="btn" id="bp">Print birth report</button>':"")+'<button class="btn" id="bc">Close</button><button class="btn p" id="bs">Save</button>');
 $("#bc",m).onclick=()=>m.remove();
 $("#bs",m).onclick=async()=>{const f=readForm($("#bf",m));try{if(f.pid){const p=await findPatient(f.pid);f.motherId=p.id;f.mother=f.mother||p.name;f.phone=f.phone||p.phone;f.address=f.address||p.address||""}delete f.pid;if(!f.mother)return toast("Enter the mother's name");await api("/api/rec/save",{coll:"births",id:x?.id,item:f});m.remove();toast("Saved");pageMrd()}catch(e){toast(e.message)}};
 $("#bp",m)&&($("#bp",m).onclick=()=>{const f=readForm($("#bf",m));modal('<div class="rep">'+head()+'<h3 style="text-align:center">Report of birth · '+esc(v.no)+'</h3><p style="text-align:center"><small>For the Registrar of Births and Deaths (to be reported within 21 days)</small></p>'+row2([["Date and time of birth",dt(f.date)+" "+f.time],["Sex of child",f.sex],["Live / still birth",f.birth],["Weight at birth",f.weight?f.weight+" kg":""],["Gestation",f.gest?f.gest+" weeks":""],["Type of delivery",f.delivery],["Birth order",f.order],["Mother",f.mother+(f.motherAge?", "+f.motherAge+" y":"")+(v.motherId?" · "+v.motherId:"")],["Father",f.father],["Address",f.address],["Place of birth",CLIN.name||"Hospital"],["Attended by",f.attended]])+'<p style="text-align:right;margin-top:36px">Signature and seal<br><small>'+esc(f.attended||"")+'</small></p></div>')});
}
function deathForm(x){const v=x||{};const ro=!isDoc();
 const m=box(x?"Death "+esc(v.no):"Record a death",'<div id="df">'+(x?"":fld("pid","Patient ID or mobile (if registered)"))+'<div class="fr">'+fld("name","Name",{v:v.name})+fld("age","Age",{v:v.age})+fld("sex","Sex",{opts:["Male","Female","Other"],v:v.sex})+fld("relative","Father / husband name",{v:v.relative})+'</div>'+fld("address","Address",{rows:2,v:v.address})+
 '<div class="fr">'+fld("date","Date of death",{type:"date",v:v.date||today()})+fld("time","Time",{type:"time",v:v.time})+fld("place","Place",{opts:["Ward","ICU","Emergency","Theatre","Brought dead"],v:v.place})+fld("ipNo","IP / ER no",{v:v.ipNo})+fld("mlc","Medico-legal case",{opts:["No","Yes"],v:v.mlc||"No"})+fld("manner","Manner of death",{opts:["Natural","Accident","Suicide","Homicide","Pending investigation"],v:v.manner})+'</div>'+
 '<h4 style="margin:10px 0 4px">Cause of death · Part I</h4><div class="fr">'+fld("causeA","(a) Immediate cause",{v:v.causeA})+fld("intA","Interval",{v:v.intA})+'</div><div class="fr">'+fld("causeB","(b) Due to",{v:v.causeB})+fld("intB","Interval",{v:v.intB})+'</div><div class="fr">'+fld("causeC","(c) Due to (underlying cause)",{v:v.causeC})+fld("intC","Interval",{v:v.intC})+'</div>'+
 fld("part2","Part II · other significant conditions",{rows:2,v:v.part2})+'<div class="fr">'+fld("certifiedBy","Certified by",{v:v.certifiedBy||(isDoc()?ME.name:"")})+fld("regNo","Registration no",{v:v.regNo})+'</div></div>',
 (x?'<button class="btn" id="dp">Print certificate</button>':"")+'<button class="btn" id="dc">Close</button>'+(ro?"":'<button class="btn p" id="ds">Save</button>'));
 $("#dc",m).onclick=()=>m.remove();
 $("#ds",m)&&($("#ds",m).onclick=async()=>{const f=readForm($("#df",m));try{if(f.pid){const p=await findPatient(f.pid);f.patientId=p.id;f.name=f.name||p.name;f.age=f.age||p.age;f.sex=p.sex||f.sex;f.address=f.address||p.address||""}delete f.pid;if(!f.name)return toast("Enter the name");if(!f.causeA)return toast("Enter the immediate cause");await api("/api/rec/save",{coll:"deaths",id:x?.id,item:f});m.remove();toast("Saved");pageMrd()}catch(e){toast(e.message)}});
 $("#dp",m)&&($("#dp",m).onclick=()=>{const f=readForm($("#df",m));modal('<div class="rep">'+head()+'<h3 style="text-align:center">Medical certificate of cause of death · '+esc(v.no)+'</h3><p style="text-align:center"><small>Hospital in-patient death (Form 4 style) · for the Registrar of Births and Deaths</small></p>'+row2([["Name of deceased",f.name+(v.patientId?" · "+v.patientId:"")],["Age / sex",[f.age,f.sex].filter(Boolean).join(" / ")],["Father / husband",f.relative],["Address",f.address],["Date and time of death",dt(f.date)+" "+f.time],["Place",f.place+(f.ipNo?" · "+f.ipNo:"")],["I (a) Immediate cause",f.causeA+(f.intA?" · interval "+f.intA:"")],["(b) Due to",f.causeB+(f.intB?" · interval "+f.intB:"")],["(c) Underlying cause",f.causeC+(f.intC?" · interval "+f.intC:"")],["II Other significant conditions",f.part2],["Manner of death",f.manner],["Medico-legal case",f.mlc]])+'<p style="text-align:right;margin-top:36px">'+esc(f.certifiedBy||"")+(f.regNo?"<br><small>Reg. no "+esc(f.regNo)+"</small>":"")+'<br><small>Signature and seal of the certifying doctor</small></p></div>')});
}


// ================= SRK Bot + the hospital's own staff chat (floating button on every page) =================
let BOT={open:false,tab:"bot",msgs:[],team:[],since:0,seen:0,busy:false,timer:null,pm:{}};
const botPt=()=>typeof C!=="undefined"&&C&&C.visit&&/^#v-/.test(location.hash)&&ME.role!=="pharmacy"&&ME.role!=="lab"&&ME.role!=="diagnostics";
try{BOT.msgs=JSON.parse(sessionStorage.getItem("srk_bot")||"[]");BOT.seen=+localStorage.getItem("srk_team_seen")||0}catch{}
const botSave=()=>{try{sessionStorage.setItem("srk_bot",JSON.stringify(BOT.msgs.slice(-30)))}catch{}};
const botFmt=(t)=>esc(t).replace(/\\*\\*(.+?)\\*\\*/g,"<b>$1</b>").replace(/^#+ /gm,"");
function botInit(){if(window._bot)return;window._bot=1;
 const b=document.createElement("button");b.id="srkb";b.title="SRK Bot and hospital chat";b.innerHTML='SRK<b id="srkn"></b>';b.onclick=()=>{BOT.open=!BOT.open;botDraw();if(BOT.open)botLoop()};document.body.appendChild(b);
 const p=document.createElement("div");p.id="srkp";document.body.appendChild(p);botLoop()}
async function botLoop(){clearTimeout(BOT.timer);if(!document.hidden)await teamPoll();BOT.timer=setTimeout(botLoop,BOT.open&&BOT.tab==="team"?5000:30000)}
async function teamPoll(){try{const r=await api("/api/team/list",{since:BOT.since});if(r.messages.length){const have=new Set(BOT.team.map(x=>x.id));BOT.team=BOT.team.concat(r.messages.filter(x=>!have.has(x.id))).slice(-300);BOT.since=r.messages[r.messages.length-1].at;if(BOT.open&&BOT.tab==="team"&&!BOT.busy)botDraw()}botBadge()}catch{}}
function botBadge(){if(BOT.open&&BOT.tab==="team"&&BOT.team.length){BOT.seen=BOT.team[BOT.team.length-1].at;try{localStorage.setItem("srk_team_seen",BOT.seen)}catch{}}
 const n=BOT.team.filter(m=>m.at>BOT.seen&&m.by!==ME.name).length;const e=$("#srkn");if(e){e.textContent=n>99?"99+":n;e.style.display=n?"block":"none"}const t=$("#srkt");if(t)t.textContent=n?" ("+n+")":""}
function botDraw(){const p=$("#srkp");if(!p)return;p.classList.toggle("on",BOT.open);if(!BOT.open){botBadge();return}
 if(BOT.tab==="pt"&&!botPt())BOT.tab="bot";
 const team=BOT.tab==="team",pt=BOT.tab==="pt",cl=esc(CLIN.name||"your hospital"),PM=pt?(BOT.pm[C.visit.id]=BOT.pm[C.visit.id]||[]):null;
 const canDel=(m)=>m.id!=="tmp"&&(ME.role==="admin"||(m.by===ME.name&&!m.bot));
 const list=team?(BOT.team.map(m=>{const mine=m.by===ME.name&&!m.bot;return '<div class="bm'+(mine?" me":m.bot?" bot":"")+'">'+(canDel(m)?'<button class="x" data-del="'+m.id+'" title="Delete">×</button>':"")+'<small>'+(m.bot?"🤖 SRK Bot":esc(m.by)+" · "+esc(ROLE[m.role]||m.role))+" · "+tm(m.at)+'</small>'+botFmt(m.text)+'</div>'}).join("")||'<div class="hint">This is the staff chat room for '+cl+'. Everyone with a staff login here can read it.<br>Start a message with <b>@SRK</b> to ask SRK Bot in the chat.</div>')
  :pt?(PM.map(m=>'<div class="bm'+(m.role==="user"?" me":" bot")+'">'+(m.role==="user"?"":'<small>🤖 SRK Bot · this patient</small>')+botFmt(m.content)+'</div>').join("")||'<div class="hint">Ask SRK Bot about <b>'+esc((C.patient||C.visit.patient||{}).name||"this patient")+'</b>. It reads this case sheet: complaints, HOPI, vitals, examination, orders and results. Names and numbers are removed first.</div><div class="sug">'+["Summarise this case","What am I missing?","Explain the results","Write a referral letter","Patient advice in simple words"].map(x=>'<button data-sug="'+esc(x)+'">'+esc(x)+'</button>').join("")+'</div>')
  :(BOT.msgs.map(m=>'<div class="bm'+(m.role==="user"?" me":" bot")+'">'+(m.role==="user"?"":'<small>🤖 SRK Bot</small>')+botFmt(m.content)+'</div>').join("")||
   '<div class="hint">Hello '+esc(ME.name||"")+', I am SRK Bot. Ask me about patient care, drugs, notes or how to use Rx Clinic. Only you can see this chat.</div><div class="sug">'+["IV paracetamol dose for a 50 kg adult","How do I admit a patient from OPD?","Write a referral letter to cardiology","Post-op orders after lap cholecystectomy","ICD-10 code for acute appendicitis"].map(x=>'<button data-sug="'+esc(x)+'">'+esc(x)+'</button>').join("")+'</div>');
 p.innerHTML='<div class="sh"><b>🤖 SRK Bot</b>'+(!team&&BOT.msgs.length?'<button id="srkc" title="New chat" style="font-size:13px">New chat</button>':"")+'<button id="srkx" title="Close">×</button></div><div class="st"><button data-bt="bot" class="'+(team||pt?"":"on")+'">SRK Bot</button><button data-bt="team" class="'+(team?"on":"")+'">Hospital chat<span id="srkt"></span></button>'+(botPt()?'<button data-bt="pt" class="'+(pt?"on":"")+'">This patient</button>':"")+'</div>'+
  '<div class="sm" id="srkm">'+list+(BOT.busy?'<div class="bm bot"><small>🤖 SRK Bot</small>Thinking…</div>':"")+'</div><div class="sf"><textarea id="srki" rows="2" placeholder="'+(team?"Message everyone at "+cl+" (@SRK to ask the bot)":pt?"Ask about this patient…":"Ask SRK Bot…")+'"></textarea><button class="btn p" id="srks"'+(BOT.busy?" disabled":"")+'>Send</button></div>';
 const m=$("#srkm");m.scrollTop=m.scrollHeight;botBadge();
 $("#srkx").onclick=()=>{BOT.open=false;botDraw()};$("#srkc")&&($("#srkc").onclick=()=>{BOT.msgs=[];botSave();botDraw()});
 $$("[data-bt]",p).forEach(b=>b.onclick=()=>{BOT.tab=b.dataset.bt;BOT.last=BOT.tab;botDraw();if(BOT.tab==="team")botLoop()});
 $$("[data-sug]",p).forEach(b=>b.onclick=()=>{$("#srki").value=b.dataset.sug;botSend()});
 $$("[data-del]",p).forEach(b=>b.onclick=async()=>{try{await api("/api/team/delete",{id:b.dataset.del});BOT.team=BOT.team.filter(x=>x.id!==b.dataset.del);botDraw()}catch(e){toast(e.message)}});
 const i=$("#srki");i.onkeydown=e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();botSend()}};$("#srks").onclick=botSend;if(window.innerWidth>560)i.focus();
}
async function botSend(){const i=$("#srki"),t=(i&&i.value||"").trim();if(!t||BOT.busy)return;
 if(BOT.tab==="team"){BOT.busy=/@srk\\b/i.test(t);i.value="";BOT.team.push({id:"tmp",at:Date.now(),by:ME.name,role:ME.role,text:t});botDraw();
  try{await api("/api/team/send",{text:t})}catch(e){toast(e.message)}BOT.team=BOT.team.filter(x=>x.id!=="tmp");BOT.busy=false;await teamPoll();botDraw();return}
 if(BOT.tab==="pt"&&botPt()){const PM=BOT.pm[C.visit.id]=BOT.pm[C.visit.id]||[];PM.push({role:"user",content:t});BOT.busy=true;botDraw();
  try{const last=PM.slice(-10),SEP="\\n<<<SRK-MSG>>>\\n";const g=await guardIn([aiCase(true)].concat(last.map(m=>m.content)).join(SEP));const parts=g.text.split(SEP);const ok=parts.length===last.length+1;
   const r=await api("/api/bot/ask",{context:ok?parts[0]:"",messages:last.map((m,k)=>({role:m.role,content:ok?parts[k+1]:m.content}))});PM.push({role:"assistant",content:guardOut(r.reply,g)})}
  catch(e){PM.push({role:"assistant",content:"Sorry, I couldn't answer: "+e.message})}
  BOT.busy=false;botDraw();return}
 BOT.msgs.push({role:"user",content:t});BOT.busy=true;botDraw();
 try{const last=BOT.msgs.slice(-12),SEP="\\n<<<SRK-MSG>>>\\n";const g=await guardIn(last.map(m=>m.content).join(SEP));const parts=g.text.split(SEP);
  const send=last.map((m,k)=>({role:m.role,content:parts.length===last.length?parts[k]:m.content}));
  const r=await api("/api/bot/ask",{messages:send});BOT.msgs.push({role:"assistant",content:guardOut(r.reply,g)})}
 catch(e){BOT.msgs.push({role:"assistant",content:"Sorry, I couldn't answer: "+e.message})}
 BOT.busy=false;botSave();botDraw()}

// ---------- routing ----------
route=async function(){
 const h=location.hash;let m;
 try{await ensureMe()}catch(e){$("#app").innerHTML='<div class="empty">'+esc(e.message)+'</div>';return}
 botInit();
 if(has("templates")&&!TPL["General surgery"])Object.assign(TPL,SPEC);
 drawMenu();
 try{
 if((m=h.match(/^#v-(.+)$/)))return await chart(m[1]);if((m=h.match(/^#ip-(.+)$/)))return await ipChart(m[1]);if((m=h.match(/^#ot-(.+)$/)))return await otRecord(m[1]);if(h==="#ot")return await otList();
 if(h==="#beds")return await pageBeds();if(h==="#followups")return await pageFollowups();if(h==="#pharmacy")return await pagePharmacy();if(h==="#lab")return await pageLab();
 if(h==="#insurance")return await pageInsurance();if(h==="#homecare")return await pageHomecare();if(h==="#accounts")return await pageAccounts();
 if((m=h.match(/^#camps-(.+)$/)))return await campView(m[1]);if(h==="#camps")return await pageCamps();
 if((m=h.match(/^#msg-(.+)$/)))return await pageMessages(m[1]);if(h==="#messages")return await pageMessages();
 if(h==="#bot"){BOT.open=true;BOT.tab=(location.hash==="#bot"&&BOT.last)?BOT.last:"bot";botDraw();history.replaceState(null,"",BOT.from||"#");return route()}
 BOT.from=h||"#";
 if(h==="#er")return await pageEmergency();if(h==="#store")return await pageStore();if(h==="#mrd")return await pageMrd();if(h==="#drugs")return await pageDrugs();
 if(ME.role==="pharmacy")return await pagePharmacy();if(ME.role==="lab"||ME.role==="diagnostics")return await pageLab();
 return await dashboard()}catch(e){$("#app").innerHTML='<div class="empty">'+esc(e.message)+'</div>'}
};

route();
</script></body></html>`;
}


// Razorpay calls this when a payment link is paid; the bill gets the payment.
async function razorpayWebhook(request, env) {
  if (!env.RAZORPAY_WEBHOOK_SECRET) return json({ error: "Not set up" }, 404);
  const raw = await request.text();
  const sig = request.headers.get("x-razorpay-signature") || "";
  const mac = [...new Uint8Array(await hmac(env.RAZORPAY_WEBHOOK_SECRET, raw))].map((x) => x.toString(16).padStart(2, "0")).join("");
  if (!safeEqual(mac, sig)) return json({ error: "Bad signature" }, 401);
  const e = JSON.parse(raw);
  if (e.event !== "payment_link.paid") return json({ ok: true });
  const pl = e.payload?.payment_link?.entity || {}, pay = e.payload?.payment?.entity || {};
  const id = String(pl.reference_id || "");
  const b = await getDoc(env, "bills", id);
  if (b && b.status !== "cancelled" && !(b.payments || []).some((p) => p.ref === pay.id)) {
    b.payments.push({ amount: Math.min(b.balance, money((pay.amount || pl.amount_paid || 0) / 100)), mode: "UPI", ref: pay.id || "razorpay", at: Date.now(), by: "Online payment" });
    computeBill(b); await putDoc(env, "bills", id, b);
    await notify(env, { to: "role:billing", title: "Online payment received", body: `${b.no} · ${b.patient?.name} · ₹${money((pay.amount || 0) / 100)}`, link: "" });
  }
  return json({ ok: true });
}


// ---------- patient web portal (/me): records, bills, reports and messages ----------
function mePage() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${BRAND_HEAD}<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>My Patient ID · Rx Clinic</title>
<style>${WEB_CSS}main{max-width:680px;margin:0 auto;padding:16px max(16px,env(safe-area-inset-left)) 40px;display:flex;flex-direction:column;gap:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px}.id{background:var(--teal);color:#fff;border-radius:14px;padding:16px}.id b{font:600 28px ui-monospace,monospace;display:block}
input,textarea{width:100%;padding:12px;border:1px solid var(--line);border-radius:8px;font:inherit;background:var(--card);color:var(--fg)}button{background:var(--teal);color:#fff;border:0;border-radius:8px;padding:12px 16px;font-weight:600}
.tabs{display:flex;gap:6px;overflow-x:auto}.tabs button{background:var(--soft);color:var(--fg)}.tabs button.on{background:var(--teal);color:#fff}.m{color:var(--muted);font-size:13px}.msg{max-width:80%;border-radius:10px;padding:8px 10px;margin:4px 0}
.err{color:var(--red)}</style></head><body><main id="app"></main><script>
const $=(s)=>document.querySelector(s);const esc=(s)=>String(s??"").replace(/[&<>"]/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
(()=>{const m=location.hash.match(/^#s=([^&]+)/);if(m){try{sessionStorage.setItem("rx_psession",decodeURIComponent(m[1]))}catch{}history.replaceState(null,"","/me"+(location.hash.includes("chat")?"#chat":""))}})();
let S=(()=>{try{return sessionStorage.getItem("rx_psession")||localStorage.getItem("rx_psession")}catch{return null}})();
const tm=(ms)=>new Date(ms).toLocaleString("en-IN",{day:"2-digit",month:"short",hour:"2-digit",minute:"2-digit"});const inr=(x)=>"₹"+Math.round(x||0).toLocaleString("en-IN");
async function api(p,b={}){const r=await fetch(p,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({session:S,...b})});const j=await r.json();if(r.status===401&&S){try{localStorage.removeItem("rx_psession");sessionStorage.removeItem("rx_psession")}catch{};S=null;login();throw new Error("Please sign in")}if(!r.ok)throw new Error(j.error||"Error");return j}
function login(mode){mode=mode||"otp";$("#app").innerHTML='<div class="logo"><span class="rx">℞</span>Rx Clinic</div><div class="card"><h2 style="margin-top:0">My reports and prescriptions</h2><div class="tabs" style="margin-bottom:10px"><button data-m="otp" class="'+(mode==="otp"?"on":"")+'">One-time code</button><button data-m="pw" class="'+(mode==="pw"?"on":"")+'">Password</button></div>'+
 (mode==="otp"?'<p class="m">Enter your Health card ID (RXH-…), Patient ID or mobile number. We send a code to your registered mobile or email, so only you can see your reports.</p><input id="l" placeholder="Health card ID, Patient ID, mobile or email" autocomplete="username"><p class="m" style="margin:10px 0 6px">Send the code by</p><div class="tabs" id="ch"><button data-c="sms" class="on">SMS</button><button data-c="whatsapp">WhatsApp</button><button data-c="email">Email</button></div><div id="cbox" style="display:none;margin-top:12px"><p class="m" id="sentto"></p><input id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="6-digit code" style="font:600 22px ui-monospace,monospace;letter-spacing:6px;text-align:center"></div><div id="pick"></div><p class="err" id="e"></p><button id="go">Send code</button>'
 :'<p class="m">Sign in with your Health card ID, Patient ID, mobile or Aadhaar and your password.</p><input id="l" placeholder="Health card ID, Patient ID, mobile or Aadhaar"><br><br><input id="p" type="password" placeholder="Password"><p class="err" id="e"></p><button id="go">Sign in</button>')+'<p class="m">New here? Register in the Rx Clinic app, or ask the reception desk.</p></div>';
 document.querySelectorAll("[data-m]").forEach(b=>b.onclick=()=>login(b.dataset.m));
 const done=(j)=>{S=j.session;try{localStorage.setItem("rx_psession",S)}catch{};D=null;show("reports")};
 const post=async(u,b)=>{const r=await fetch(u,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(b)});const j=await r.json();if(!r.ok)throw new Error(j.error);return j};
 if(mode==="pw"){$("#go").onclick=async()=>{try{done(await post("/api/patient/login",{login:$("#l").value,password:$("#p").value}))}catch(err){$("#e").textContent=err.message}};return}
 let ch="sms",sent=false;document.querySelectorAll("[data-c]").forEach(b=>b.onclick=()=>{ch=b.dataset.c;document.querySelectorAll("[data-c]").forEach(x=>x.classList.toggle("on",x===b));if(sent){sent=false;$("#cbox").style.display="none";$("#go").textContent="Send code"}});
 $("#go").onclick=async()=>{$("#e").textContent="";const l=$("#l").value.trim();if(!l){$("#e").textContent="Enter your ID or mobile number";return}$("#go").disabled=true;
  try{if(!sent){const j=await post("/api/patient/otp/send",{login:l,channel:ch});sent=true;$("#cbox").style.display="block";$("#sentto").textContent="Code sent to "+j.to+". It is valid for 10 minutes.";$("#go").textContent="Verify and open";$("#code").focus()}
   else{const j=await post("/api/patient/otp/verify",{login:l,code:$("#code").value,pick:window.__pick||""});
    if(j.choose){$("#pick").innerHTML='<p class="m">This mobile is used by more than one patient. Choose who:</p>'+j.choose.map(c=>'<button class="pk" data-id="'+esc(c.id)+'" style="display:block;width:100%;margin:6px 0;background:var(--soft);color:var(--fg);text-align:left">'+esc(c.name)+' · '+esc([c.age?c.age+" y":"",c.sex].filter(Boolean).join(" "))+'</button>').join("");document.querySelectorAll(".pk").forEach(b=>b.onclick=()=>{window.__pick=b.dataset.id;$("#go").click()})}
    else done(j)}}catch(err){$("#e").textContent=err.message}$("#go").disabled=false}}
let D=null;
async function show(tab){try{D=D||await api("/api/patient/me")}catch(e){return}const p=D.patient;
 $("#app").innerHTML='<div class="id"><small>HEALTH CARD ID</small><b>'+esc(p.card||p.id)+'</b>'+esc(p.name)+' · '+esc([p.age?p.age+" y":"",p.sex].filter(Boolean).join(" · "))+'<div style="opacity:.8;font-size:12px;margin-top:4px">Patient ID '+esc(p.id)+'</div></div><div class="tabs">'+[["reports","Reports"],["visits","Visits & prescriptions"],["bills","Bills"],["chat","Messages"],["me","My details"]].map(([k,l])=>'<button data-t="'+k+'" class="'+(tab===k?"on":"")+'">'+l+'</button>').join("")+'<button id="so" style="background:none;color:var(--muted)">Sign out</button></div><div id="pane"></div>';
 document.querySelectorAll("[data-t]").forEach(b=>b.onclick=()=>show(b.dataset.t));$("#so").onclick=()=>{try{localStorage.removeItem("rx_psession");sessionStorage.removeItem("rx_psession")}catch{};S=null;D=null;login()};
 const pane=$("#pane");
 if(tab==="reports"){pane.innerHTML='<div class="card m">Loading your reports…</div>';let R;try{R=await api("/api/patient/reports")}catch(e){pane.innerHTML='<div class="card err">'+esc(e.message)+'</div>';return}
  const fl=(x)=>/critical|high|low|positive|abnormal/i.test(x||"");
  pane.innerHTML=(R.discharges.length?'<h3 style="margin:4px 0">Discharge summaries</h3>'+R.discharges.map((d,i)=>'<div class="card"><b>'+esc(d.no)+'</b> · '+(d.discharged?tm(d.discharged):"")+'<div>'+esc(d.fields["Final diagnosis"]||"")+'</div><button class="ds" data-i="'+i+'" style="margin-top:8px;padding:8px 12px">View</button></div>').join(""):"")+
  '<h3 style="margin:4px 0">Test results</h3>'+(R.orders.map(o=>'<div class="card"><b>'+esc(o.test)+'</b> <span class="m">· '+esc(o.modality)+' · '+esc(o.date||"")+'</span><div style="white-space:pre-wrap;margin-top:6px">'+esc(o.result)+'</div>'+(o.impression?'<div style="margin-top:6px"><b>Impression:</b> '+esc(o.impression)+'</div>':"")+'</div>').join("")||'<div class="card m">No test results yet.</div>')+
  '<h3 style="margin:4px 0">Report files</h3>'+(R.files.map(f=>'<div class="card" style="display:flex;gap:10px;align-items:center"><span style="font-size:22px">'+(/pdf/.test(f.type||"")?"📄":/dicom/.test(f.type||"")?"🩻":"🖼️")+'</span><div style="flex:1"><b>'+esc(f.name||"Report")+'</b><div class="m">'+(f.at?tm(f.at):"")+'</div></div><button class="of" data-id="'+esc(f.id)+'" style="padding:8px 12px">Open</button></div>').join("")||'<div class="card m">No report files yet.</div>')+
  '<p class="m">Please discuss your results with your doctor. Do not change medicines on your own.</p>';
  document.querySelectorAll(".of").forEach(b=>b.onclick=async()=>{b.disabled=true;b.textContent="Opening…";try{const f=await api("/api/files/get",{id:b.dataset.id});const bin=atob(String(f.data).replace(/^data:[^,]*,/,""));const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);const url=URL.createObjectURL(new Blob([u],{type:f.type||"application/octet-stream"}));const a=document.createElement("a");a.href=url;a.target="_blank";a.download=f.name||"report";document.body.appendChild(a);a.click();a.remove()}catch(e){alert(e.message)}b.disabled=false;b.textContent="Open"});
  document.querySelectorAll(".ds").forEach(b=>b.onclick=()=>{const d=R.discharges[+b.dataset.i];const w=window.open("","_blank");if(!w)return alert("Allow pop-ups to view");w.document.write('<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Discharge summary</title><style>body{font:15px system-ui;padding:16px;max-width:760px;margin:auto}h4{margin:14px 0 4px;color:#0f5f6b}p{white-space:pre-wrap;margin:0}</style></head><body><h2>Discharge summary · '+esc(d.no)+'</h2>'+Object.entries(d.fields).filter(([,x])=>x).map(([k,x])=>'<h4>'+esc(k)+'</h4><p>'+esc(x)+'</p>').join("")+'</body></html>');w.document.close()})}
 else if(tab==="me"){pane.innerHTML='<div class="card"><h3 style="margin-top:0">My details</h3><p class="m">Health card ID <b>'+esc(p.card||"")+'</b> · Patient ID <b>'+esc(p.id)+'</b></p><p>Mobile: '+esc(p.phone?"XXXXXX"+p.phone.slice(-4):"–")+'<br>Aadhaar: '+esc(p.aadhaar||"–")+'</p><label class="m">Email for one-time codes</label><input id="em" type="email" value="'+esc(p.email||"")+'" placeholder="you@example.com"><p class="err" id="ee"></p><button id="es">Save email</button></div>';
  $("#es").onclick=async()=>{try{await api("/api/patient/update",{email:$("#em").value});D=null;$("#ee").style.color="var(--teal)";$("#ee").textContent="Saved"}catch(e){$("#ee").style.color="";$("#ee").textContent=e.message}}}
 else if(tab==="visits")pane.innerHTML=(D.visits.map(v=>'<div class="card"><b>'+esc(v.date)+'</b> · '+esc(v.doctor||"")+'<div>'+esc(v.diagnosis||v.complaint||"")+'</div>'+((v.rx&&v.rx.items)||[]).map(i=>'<div class="m">• '+esc([i.form,i.generic,i.strength,i.dose,i.frequency,i.timing,i.duration].filter(Boolean).join(" "))+'</div>').join("")+(v.reports||[]).filter(r=>r.status==="reported").map(r=>'<div class="m"><b>'+esc(r.test)+':</b> '+esc(r.impression||r.result)+'</div>').join("")+'</div>').join("")||'<div class="card m">No visits yet.</div>');
 else if(tab==="bills")pane.innerHTML=(D.bills.map(b=>'<div class="card"><b>'+esc(b.deptName)+' · '+esc(b.no)+'</b> · '+esc(b.date)+'<div>'+inr(b.total)+(b.balance>0?' · <span class="err">due '+inr(b.balance)+'</span>':' · paid')+'</div></div>').join("")||'<div class="card m">No bills.</div>');
 else{const r=await api("/api/chat/get");pane.innerHTML='<div class="card"><div id="ml" style="max-height:55vh;overflow:auto;display:flex;flex-direction:column">'+(r.messages.map(m=>'<div class="msg" style="align-self:'+(m.from==="patient"?"flex-end":"flex-start")+';background:'+(m.from==="patient"?"var(--soft)":"var(--band)")+'">'+esc(m.text)+'<div class="m">'+(m.from==="patient"?"You":esc(m.by))+' · '+tm(m.at)+'</div></div>').join("")||'<p class="m">Send a message to the clinic. The staff will reply here.</p>')+'</div><br><textarea id="t" rows="2" placeholder="Write a message"></textarea><br><br><button id="s">Send</button></div>';
  const ml=$("#ml");ml.scrollTop=ml.scrollHeight;$("#s").onclick=async()=>{const t=$("#t").value.trim();if(!t)return;try{await api("/api/chat/send",{text:t});show("chat")}catch(e){alert(e.message)}}}}
if(S)show(location.hash==="#chat"?"chat":"reports");else login();
</script>${publicBot({ mode: "patient", title: "SRK Bot · your clinic helper", button: "Ask", hello: "Hello! Ask me about your medicines, reports, review date, clinic timings or booking. You can write in English, தமிழ், हिन्दी, తెలుగు, ಕನ್ನಡ or മലയാളം.", chips: ["How do I take my medicines?", "What do my reports mean?", "When is my review?", "Clinic timings"], placeholder: "Type your question", note: "SRK Bot helps explain; it does not replace your doctor. Emergency? Call 108." })}</body></html>`;
}

// QR Code Generator for JavaScript, Copyright (c) 2009 Kazuhiko Arase, MIT license (qrcode-generator 1.4.4)
const QR_JS = "// QR Code Generator for JavaScript, Copyright (c) 2009 Kazuhiko Arase, MIT license (qrcode-generator 1.4.4)\nvar qrcode=function(){var t=function(t,r){var e=t,n=g[r],o=null,i=0,a=null,u=[],f={},c=function(t,r){o=function(t){for(var r=new Array(t),e=0;e<t;e+=1){r[e]=new Array(t);for(var n=0;n<t;n+=1)r[e][n]=null}return r}(i=4*e+17),l(0,0),l(i-7,0),l(0,i-7),s(),h(),d(t,r),e>=7&&v(t),null==a&&(a=p(e,n,u)),w(a,r)},l=function(t,r){for(var e=-1;e<=7;e+=1)if(!(t+e<=-1||i<=t+e))for(var n=-1;n<=7;n+=1)r+n<=-1||i<=r+n||(o[t+e][r+n]=0<=e&&e<=6&&(0==n||6==n)||0<=n&&n<=6&&(0==e||6==e)||2<=e&&e<=4&&2<=n&&n<=4)},h=function(){for(var t=8;t<i-8;t+=1)null==o[t][6]&&(o[t][6]=t%2==0);for(var r=8;r<i-8;r+=1)null==o[6][r]&&(o[6][r]=r%2==0)},s=function(){for(var t=B.getPatternPosition(e),r=0;r<t.length;r+=1)for(var n=0;n<t.length;n+=1){var i=t[r],a=t[n];if(null==o[i][a])for(var u=-2;u<=2;u+=1)for(var f=-2;f<=2;f+=1)o[i+u][a+f]=-2==u||2==u||-2==f||2==f||0==u&&0==f}},v=function(t){for(var r=B.getBCHTypeNumber(e),n=0;n<18;n+=1){var a=!t&&1==(r>>n&1);o[Math.floor(n/3)][n%3+i-8-3]=a}for(n=0;n<18;n+=1){a=!t&&1==(r>>n&1);o[n%3+i-8-3][Math.floor(n/3)]=a}},d=function(t,r){for(var e=n<<3|r,a=B.getBCHTypeInfo(e),u=0;u<15;u+=1){var f=!t&&1==(a>>u&1);u<6?o[u][8]=f:u<8?o[u+1][8]=f:o[i-15+u][8]=f}for(u=0;u<15;u+=1){f=!t&&1==(a>>u&1);u<8?o[8][i-u-1]=f:u<9?o[8][15-u-1+1]=f:o[8][15-u-1]=f}o[i-8][8]=!t},w=function(t,r){for(var e=-1,n=i-1,a=7,u=0,f=B.getMaskFunction(r),c=i-1;c>0;c-=2)for(6==c&&(c-=1);;){for(var g=0;g<2;g+=1)if(null==o[n][c-g]){var l=!1;u<t.length&&(l=1==(t[u]>>>a&1)),f(n,c-g)&&(l=!l),o[n][c-g]=l,-1==(a-=1)&&(u+=1,a=7)}if((n+=e)<0||i<=n){n-=e,e=-e;break}}},p=function(t,r,e){for(var n=A.getRSBlocks(t,r),o=b(),i=0;i<e.length;i+=1){var a=e[i];o.put(a.getMode(),4),o.put(a.getLength(),B.getLengthInBits(a.getMode(),t)),a.write(o)}var u=0;for(i=0;i<n.length;i+=1)u+=n[i].dataCount;if(o.getLengthInBits()>8*u)throw\"code length overflow. (\"+o.getLengthInBits()+\">\"+8*u+\")\";for(o.getLengthInBits()+4<=8*u&&o.put(0,4);o.getLengthInBits()%8!=0;)o.putBit(!1);for(;!(o.getLengthInBits()>=8*u||(o.put(236,8),o.getLengthInBits()>=8*u));)o.put(17,8);return function(t,r){for(var e=0,n=0,o=0,i=new Array(r.length),a=new Array(r.length),u=0;u<r.length;u+=1){var f=r[u].dataCount,c=r[u].totalCount-f;n=Math.max(n,f),o=Math.max(o,c),i[u]=new Array(f);for(var g=0;g<i[u].length;g+=1)i[u][g]=255&t.getBuffer()[g+e];e+=f;var l=B.getErrorCorrectPolynomial(c),h=k(i[u],l.getLength()-1).mod(l);for(a[u]=new Array(l.getLength()-1),g=0;g<a[u].length;g+=1){var s=g+h.getLength()-a[u].length;a[u][g]=s>=0?h.getAt(s):0}}var v=0;for(g=0;g<r.length;g+=1)v+=r[g].totalCount;var d=new Array(v),w=0;for(g=0;g<n;g+=1)for(u=0;u<r.length;u+=1)g<i[u].length&&(d[w]=i[u][g],w+=1);for(g=0;g<o;g+=1)for(u=0;u<r.length;u+=1)g<a[u].length&&(d[w]=a[u][g],w+=1);return d}(o,n)};f.addData=function(t,r){var e=null;switch(r=r||\"Byte\"){case\"Numeric\":e=M(t);break;case\"Alphanumeric\":e=x(t);break;case\"Byte\":e=m(t);break;case\"Kanji\":e=L(t);break;default:throw\"mode:\"+r}u.push(e),a=null},f.isDark=function(t,r){if(t<0||i<=t||r<0||i<=r)throw t+\",\"+r;return o[t][r]},f.getModuleCount=function(){return i},f.make=function(){if(e<1){for(var t=1;t<40;t++){for(var r=A.getRSBlocks(t,n),o=b(),i=0;i<u.length;i++){var a=u[i];o.put(a.getMode(),4),o.put(a.getLength(),B.getLengthInBits(a.getMode(),t)),a.write(o)}var g=0;for(i=0;i<r.length;i++)g+=r[i].dataCount;if(o.getLengthInBits()<=8*g)break}e=t}c(!1,function(){for(var t=0,r=0,e=0;e<8;e+=1){c(!0,e);var n=B.getLostPoint(f);(0==e||t>n)&&(t=n,r=e)}return r}())},f.createTableTag=function(t,r){t=t||2;var e=\"\";e+='<table style=\"',e+=\" border-width: 0px; border-style: none;\",e+=\" border-collapse: collapse;\",e+=\" padding: 0px; margin: \"+(r=void 0===r?4*t:r)+\"px;\",e+='\">',e+=\"<tbody>\";for(var n=0;n<f.getModuleCount();n+=1){e+=\"<tr>\";for(var o=0;o<f.getModuleCount();o+=1)e+='<td style=\"',e+=\" border-width: 0px; border-style: none;\",e+=\" border-collapse: collapse;\",e+=\" padding: 0px; margin: 0px;\",e+=\" width: \"+t+\"px;\",e+=\" height: \"+t+\"px;\",e+=\" background-color: \",e+=f.isDark(n,o)?\"#000000\":\"#ffffff\",e+=\";\",e+='\"/>';e+=\"</tr>\"}return e+=\"</tbody>\",e+=\"</table>\"},f.createSvgTag=function(t,r,e,n){var o={};\"object\"==typeof arguments[0]&&(t=(o=arguments[0]).cellSize,r=o.margin,e=o.alt,n=o.title),t=t||2,r=void 0===r?4*t:r,(e=\"string\"==typeof e?{text:e}:e||{}).text=e.text||null,e.id=e.text?e.id||\"qrcode-description\":null,(n=\"string\"==typeof n?{text:n}:n||{}).text=n.text||null,n.id=n.text?n.id||\"qrcode-title\":null;var i,a,u,c,g=f.getModuleCount()*t+2*r,l=\"\";for(c=\"l\"+t+\",0 0,\"+t+\" -\"+t+\",0 0,-\"+t+\"z \",l+='<svg version=\"1.1\" xmlns=\"http://www.w3.org/2000/svg\"',l+=o.scalable?\"\":' width=\"'+g+'px\" height=\"'+g+'px\"',l+=' viewBox=\"0 0 '+g+\" \"+g+'\" ',l+=' preserveAspectRatio=\"xMinYMin meet\"',l+=n.text||e.text?' role=\"img\" aria-labelledby=\"'+y([n.id,e.id].join(\" \").trim())+'\"':\"\",l+=\">\",l+=n.text?'<title id=\"'+y(n.id)+'\">'+y(n.text)+\"</title>\":\"\",l+=e.text?'<description id=\"'+y(e.id)+'\">'+y(e.text)+\"</description>\":\"\",l+='<rect width=\"100%\" height=\"100%\" fill=\"white\" cx=\"0\" cy=\"0\"/>',l+='<path d=\"',a=0;a<f.getModuleCount();a+=1)for(u=a*t+r,i=0;i<f.getModuleCount();i+=1)f.isDark(a,i)&&(l+=\"M\"+(i*t+r)+\",\"+u+c);return l+='\" stroke=\"transparent\" fill=\"black\"/>',l+=\"</svg>\"},f.createDataURL=function(t,r){t=t||2,r=void 0===r?4*t:r;var e=f.getModuleCount()*t+2*r,n=r,o=e-r;return I(e,e,function(r,e){if(n<=r&&r<o&&n<=e&&e<o){var i=Math.floor((r-n)/t),a=Math.floor((e-n)/t);return f.isDark(a,i)?0:1}return 1})},f.createImgTag=function(t,r,e){t=t||2,r=void 0===r?4*t:r;var n=f.getModuleCount()*t+2*r,o=\"\";return o+=\"<img\",o+=' src=\"',o+=f.createDataURL(t,r),o+='\"',o+=' width=\"',o+=n,o+='\"',o+=' height=\"',o+=n,o+='\"',e&&(o+=' alt=\"',o+=y(e),o+='\"'),o+=\"/>\"};var y=function(t){for(var r=\"\",e=0;e<t.length;e+=1){var n=t.charAt(e);switch(n){case\"<\":r+=\"&lt;\";break;case\">\":r+=\"&gt;\";break;case\"&\":r+=\"&amp;\";break;case'\"':r+=\"&quot;\";break;default:r+=n}}return r};return f.createASCII=function(t,r){if((t=t||1)<2)return function(t){t=void 0===t?2:t;var r,e,n,o,i,a=1*f.getModuleCount()+2*t,u=t,c=a-t,g={\"\u2588\u2588\":\"\u2588\",\"\u2588 \":\"\u2580\",\" \u2588\":\"\u2584\",\"  \":\" \"},l={\"\u2588\u2588\":\"\u2580\",\"\u2588 \":\"\u2580\",\" \u2588\":\" \",\"  \":\" \"},h=\"\";for(r=0;r<a;r+=2){for(n=Math.floor((r-u)/1),o=Math.floor((r+1-u)/1),e=0;e<a;e+=1)i=\"\u2588\",u<=e&&e<c&&u<=r&&r<c&&f.isDark(n,Math.floor((e-u)/1))&&(i=\" \"),u<=e&&e<c&&u<=r+1&&r+1<c&&f.isDark(o,Math.floor((e-u)/1))?i+=\" \":i+=\"\u2588\",h+=t<1&&r+1>=c?l[i]:g[i];h+=\"\\n\"}return a%2&&t>0?h.substring(0,h.length-a-1)+Array(a+1).join(\"\u2580\"):h.substring(0,h.length-1)}(r);t-=1,r=void 0===r?2*t:r;var e,n,o,i,a=f.getModuleCount()*t+2*r,u=r,c=a-r,g=Array(t+1).join(\"\u2588\u2588\"),l=Array(t+1).join(\"  \"),h=\"\",s=\"\";for(e=0;e<a;e+=1){for(o=Math.floor((e-u)/t),s=\"\",n=0;n<a;n+=1)i=1,u<=n&&n<c&&u<=e&&e<c&&f.isDark(o,Math.floor((n-u)/t))&&(i=0),s+=i?g:l;for(o=0;o<t;o+=1)h+=s+\"\\n\"}return h.substring(0,h.length-1)},f.renderTo2dContext=function(t,r){r=r||2;for(var e=f.getModuleCount(),n=0;n<e;n++)for(var o=0;o<e;o++)t.fillStyle=f.isDark(n,o)?\"black\":\"white\",t.fillRect(n*r,o*r,r,r)},f};t.stringToBytes=(t.stringToBytesFuncs={default:function(t){for(var r=[],e=0;e<t.length;e+=1){var n=t.charCodeAt(e);r.push(255&n)}return r}}).default,t.createStringToBytes=function(t,r){var e=function(){for(var e=S(t),n=function(){var t=e.read();if(-1==t)throw\"eof\";return t},o=0,i={};;){var a=e.read();if(-1==a)break;var u=n(),f=n()<<8|n();i[String.fromCharCode(a<<8|u)]=f,o+=1}if(o!=r)throw o+\" != \"+r;return i}(),n=\"?\".charCodeAt(0);return function(t){for(var r=[],o=0;o<t.length;o+=1){var i=t.charCodeAt(o);if(i<128)r.push(i);else{var a=e[t.charAt(o)];\"number\"==typeof a?(255&a)==a?r.push(a):(r.push(a>>>8),r.push(255&a)):r.push(n)}}return r}};var r,e,n,o,i,a=1,u=2,f=4,c=8,g={L:1,M:0,Q:3,H:2},l=0,h=1,s=2,v=3,d=4,w=5,p=6,y=7,B=(r=[[],[6,18],[6,22],[6,26],[6,30],[6,34],[6,22,38],[6,24,42],[6,26,46],[6,28,50],[6,30,54],[6,32,58],[6,34,62],[6,26,46,66],[6,26,48,70],[6,26,50,74],[6,30,54,78],[6,30,56,82],[6,30,58,86],[6,34,62,90],[6,28,50,72,94],[6,26,50,74,98],[6,30,54,78,102],[6,28,54,80,106],[6,32,58,84,110],[6,30,58,86,114],[6,34,62,90,118],[6,26,50,74,98,122],[6,30,54,78,102,126],[6,26,52,78,104,130],[6,30,56,82,108,134],[6,34,60,86,112,138],[6,30,58,86,114,142],[6,34,62,90,118,146],[6,30,54,78,102,126,150],[6,24,50,76,102,128,154],[6,28,54,80,106,132,158],[6,32,58,84,110,136,162],[6,26,54,82,110,138,166],[6,30,58,86,114,142,170]],e=1335,n=7973,i=function(t){for(var r=0;0!=t;)r+=1,t>>>=1;return r},(o={}).getBCHTypeInfo=function(t){for(var r=t<<10;i(r)-i(e)>=0;)r^=e<<i(r)-i(e);return 21522^(t<<10|r)},o.getBCHTypeNumber=function(t){for(var r=t<<12;i(r)-i(n)>=0;)r^=n<<i(r)-i(n);return t<<12|r},o.getPatternPosition=function(t){return r[t-1]},o.getMaskFunction=function(t){switch(t){case l:return function(t,r){return(t+r)%2==0};case h:return function(t,r){return t%2==0};case s:return function(t,r){return r%3==0};case v:return function(t,r){return(t+r)%3==0};case d:return function(t,r){return(Math.floor(t/2)+Math.floor(r/3))%2==0};case w:return function(t,r){return t*r%2+t*r%3==0};case p:return function(t,r){return(t*r%2+t*r%3)%2==0};case y:return function(t,r){return(t*r%3+(t+r)%2)%2==0};default:throw\"bad maskPattern:\"+t}},o.getErrorCorrectPolynomial=function(t){for(var r=k([1],0),e=0;e<t;e+=1)r=r.multiply(k([1,C.gexp(e)],0));return r},o.getLengthInBits=function(t,r){if(1<=r&&r<10)switch(t){case a:return 10;case u:return 9;case f:case c:return 8;default:throw\"mode:\"+t}else if(r<27)switch(t){case a:return 12;case u:return 11;case f:return 16;case c:return 10;default:throw\"mode:\"+t}else{if(!(r<41))throw\"type:\"+r;switch(t){case a:return 14;case u:return 13;case f:return 16;case c:return 12;default:throw\"mode:\"+t}}},o.getLostPoint=function(t){for(var r=t.getModuleCount(),e=0,n=0;n<r;n+=1)for(var o=0;o<r;o+=1){for(var i=0,a=t.isDark(n,o),u=-1;u<=1;u+=1)if(!(n+u<0||r<=n+u))for(var f=-1;f<=1;f+=1)o+f<0||r<=o+f||0==u&&0==f||a==t.isDark(n+u,o+f)&&(i+=1);i>5&&(e+=3+i-5)}for(n=0;n<r-1;n+=1)for(o=0;o<r-1;o+=1){var c=0;t.isDark(n,o)&&(c+=1),t.isDark(n+1,o)&&(c+=1),t.isDark(n,o+1)&&(c+=1),t.isDark(n+1,o+1)&&(c+=1),0!=c&&4!=c||(e+=3)}for(n=0;n<r;n+=1)for(o=0;o<r-6;o+=1)t.isDark(n,o)&&!t.isDark(n,o+1)&&t.isDark(n,o+2)&&t.isDark(n,o+3)&&t.isDark(n,o+4)&&!t.isDark(n,o+5)&&t.isDark(n,o+6)&&(e+=40);for(o=0;o<r;o+=1)for(n=0;n<r-6;n+=1)t.isDark(n,o)&&!t.isDark(n+1,o)&&t.isDark(n+2,o)&&t.isDark(n+3,o)&&t.isDark(n+4,o)&&!t.isDark(n+5,o)&&t.isDark(n+6,o)&&(e+=40);var g=0;for(o=0;o<r;o+=1)for(n=0;n<r;n+=1)t.isDark(n,o)&&(g+=1);return e+=Math.abs(100*g/r/r-50)/5*10},o),C=function(){for(var t=new Array(256),r=new Array(256),e=0;e<8;e+=1)t[e]=1<<e;for(e=8;e<256;e+=1)t[e]=t[e-4]^t[e-5]^t[e-6]^t[e-8];for(e=0;e<255;e+=1)r[t[e]]=e;var n={glog:function(t){if(t<1)throw\"glog(\"+t+\")\";return r[t]},gexp:function(r){for(;r<0;)r+=255;for(;r>=256;)r-=255;return t[r]}};return n}();function k(t,r){if(void 0===t.length)throw t.length+\"/\"+r;var e=function(){for(var e=0;e<t.length&&0==t[e];)e+=1;for(var n=new Array(t.length-e+r),o=0;o<t.length-e;o+=1)n[o]=t[o+e];return n}(),n={getAt:function(t){return e[t]},getLength:function(){return e.length},multiply:function(t){for(var r=new Array(n.getLength()+t.getLength()-1),e=0;e<n.getLength();e+=1)for(var o=0;o<t.getLength();o+=1)r[e+o]^=C.gexp(C.glog(n.getAt(e))+C.glog(t.getAt(o)));return k(r,0)},mod:function(t){if(n.getLength()-t.getLength()<0)return n;for(var r=C.glog(n.getAt(0))-C.glog(t.getAt(0)),e=new Array(n.getLength()),o=0;o<n.getLength();o+=1)e[o]=n.getAt(o);for(o=0;o<t.getLength();o+=1)e[o]^=C.gexp(C.glog(t.getAt(o))+r);return k(e,0).mod(t)}};return n}var A=function(){var t=[[1,26,19],[1,26,16],[1,26,13],[1,26,9],[1,44,34],[1,44,28],[1,44,22],[1,44,16],[1,70,55],[1,70,44],[2,35,17],[2,35,13],[1,100,80],[2,50,32],[2,50,24],[4,25,9],[1,134,108],[2,67,43],[2,33,15,2,34,16],[2,33,11,2,34,12],[2,86,68],[4,43,27],[4,43,19],[4,43,15],[2,98,78],[4,49,31],[2,32,14,4,33,15],[4,39,13,1,40,14],[2,121,97],[2,60,38,2,61,39],[4,40,18,2,41,19],[4,40,14,2,41,15],[2,146,116],[3,58,36,2,59,37],[4,36,16,4,37,17],[4,36,12,4,37,13],[2,86,68,2,87,69],[4,69,43,1,70,44],[6,43,19,2,44,20],[6,43,15,2,44,16],[4,101,81],[1,80,50,4,81,51],[4,50,22,4,51,23],[3,36,12,8,37,13],[2,116,92,2,117,93],[6,58,36,2,59,37],[4,46,20,6,47,21],[7,42,14,4,43,15],[4,133,107],[8,59,37,1,60,38],[8,44,20,4,45,21],[12,33,11,4,34,12],[3,145,115,1,146,116],[4,64,40,5,65,41],[11,36,16,5,37,17],[11,36,12,5,37,13],[5,109,87,1,110,88],[5,65,41,5,66,42],[5,54,24,7,55,25],[11,36,12,7,37,13],[5,122,98,1,123,99],[7,73,45,3,74,46],[15,43,19,2,44,20],[3,45,15,13,46,16],[1,135,107,5,136,108],[10,74,46,1,75,47],[1,50,22,15,51,23],[2,42,14,17,43,15],[5,150,120,1,151,121],[9,69,43,4,70,44],[17,50,22,1,51,23],[2,42,14,19,43,15],[3,141,113,4,142,114],[3,70,44,11,71,45],[17,47,21,4,48,22],[9,39,13,16,40,14],[3,135,107,5,136,108],[3,67,41,13,68,42],[15,54,24,5,55,25],[15,43,15,10,44,16],[4,144,116,4,145,117],[17,68,42],[17,50,22,6,51,23],[19,46,16,6,47,17],[2,139,111,7,140,112],[17,74,46],[7,54,24,16,55,25],[34,37,13],[4,151,121,5,152,122],[4,75,47,14,76,48],[11,54,24,14,55,25],[16,45,15,14,46,16],[6,147,117,4,148,118],[6,73,45,14,74,46],[11,54,24,16,55,25],[30,46,16,2,47,17],[8,132,106,4,133,107],[8,75,47,13,76,48],[7,54,24,22,55,25],[22,45,15,13,46,16],[10,142,114,2,143,115],[19,74,46,4,75,47],[28,50,22,6,51,23],[33,46,16,4,47,17],[8,152,122,4,153,123],[22,73,45,3,74,46],[8,53,23,26,54,24],[12,45,15,28,46,16],[3,147,117,10,148,118],[3,73,45,23,74,46],[4,54,24,31,55,25],[11,45,15,31,46,16],[7,146,116,7,147,117],[21,73,45,7,74,46],[1,53,23,37,54,24],[19,45,15,26,46,16],[5,145,115,10,146,116],[19,75,47,10,76,48],[15,54,24,25,55,25],[23,45,15,25,46,16],[13,145,115,3,146,116],[2,74,46,29,75,47],[42,54,24,1,55,25],[23,45,15,28,46,16],[17,145,115],[10,74,46,23,75,47],[10,54,24,35,55,25],[19,45,15,35,46,16],[17,145,115,1,146,116],[14,74,46,21,75,47],[29,54,24,19,55,25],[11,45,15,46,46,16],[13,145,115,6,146,116],[14,74,46,23,75,47],[44,54,24,7,55,25],[59,46,16,1,47,17],[12,151,121,7,152,122],[12,75,47,26,76,48],[39,54,24,14,55,25],[22,45,15,41,46,16],[6,151,121,14,152,122],[6,75,47,34,76,48],[46,54,24,10,55,25],[2,45,15,64,46,16],[17,152,122,4,153,123],[29,74,46,14,75,47],[49,54,24,10,55,25],[24,45,15,46,46,16],[4,152,122,18,153,123],[13,74,46,32,75,47],[48,54,24,14,55,25],[42,45,15,32,46,16],[20,147,117,4,148,118],[40,75,47,7,76,48],[43,54,24,22,55,25],[10,45,15,67,46,16],[19,148,118,6,149,119],[18,75,47,31,76,48],[34,54,24,34,55,25],[20,45,15,61,46,16]],r=function(t,r){var e={};return e.totalCount=t,e.dataCount=r,e},e={};return e.getRSBlocks=function(e,n){var o=function(r,e){switch(e){case g.L:return t[4*(r-1)+0];case g.M:return t[4*(r-1)+1];case g.Q:return t[4*(r-1)+2];case g.H:return t[4*(r-1)+3];default:return}}(e,n);if(void 0===o)throw\"bad rs block @ typeNumber:\"+e+\"/errorCorrectionLevel:\"+n;for(var i=o.length/3,a=[],u=0;u<i;u+=1)for(var f=o[3*u+0],c=o[3*u+1],l=o[3*u+2],h=0;h<f;h+=1)a.push(r(c,l));return a},e}(),b=function(){var t=[],r=0,e={getBuffer:function(){return t},getAt:function(r){var e=Math.floor(r/8);return 1==(t[e]>>>7-r%8&1)},put:function(t,r){for(var n=0;n<r;n+=1)e.putBit(1==(t>>>r-n-1&1))},getLengthInBits:function(){return r},putBit:function(e){var n=Math.floor(r/8);t.length<=n&&t.push(0),e&&(t[n]|=128>>>r%8),r+=1}};return e},M=function(t){var r=a,e=t,n={getMode:function(){return r},getLength:function(t){return e.length},write:function(t){for(var r=e,n=0;n+2<r.length;)t.put(o(r.substring(n,n+3)),10),n+=3;n<r.length&&(r.length-n==1?t.put(o(r.substring(n,n+1)),4):r.length-n==2&&t.put(o(r.substring(n,n+2)),7))}},o=function(t){for(var r=0,e=0;e<t.length;e+=1)r=10*r+i(t.charAt(e));return r},i=function(t){if(\"0\"<=t&&t<=\"9\")return t.charCodeAt(0)-\"0\".charCodeAt(0);throw\"illegal char :\"+t};return n},x=function(t){var r=u,e=t,n={getMode:function(){return r},getLength:function(t){return e.length},write:function(t){for(var r=e,n=0;n+1<r.length;)t.put(45*o(r.charAt(n))+o(r.charAt(n+1)),11),n+=2;n<r.length&&t.put(o(r.charAt(n)),6)}},o=function(t){if(\"0\"<=t&&t<=\"9\")return t.charCodeAt(0)-\"0\".charCodeAt(0);if(\"A\"<=t&&t<=\"Z\")return t.charCodeAt(0)-\"A\".charCodeAt(0)+10;switch(t){case\" \":return 36;case\"$\":return 37;case\"%\":return 38;case\"*\":return 39;case\"+\":return 40;case\"-\":return 41;case\".\":return 42;case\"/\":return 43;case\":\":return 44;default:throw\"illegal char :\"+t}};return n},m=function(r){var e=f,n=t.stringToBytes(r),o={getMode:function(){return e},getLength:function(t){return n.length},write:function(t){for(var r=0;r<n.length;r+=1)t.put(n[r],8)}};return o},L=function(r){var e=c,n=t.stringToBytesFuncs.SJIS;if(!n)throw\"sjis not supported.\";!function(){var t=n(\"\u53cb\");if(2!=t.length||38726!=(t[0]<<8|t[1]))throw\"sjis not supported.\"}();var o=n(r),i={getMode:function(){return e},getLength:function(t){return~~(o.length/2)},write:function(t){for(var r=o,e=0;e+1<r.length;){var n=(255&r[e])<<8|255&r[e+1];if(33088<=n&&n<=40956)n-=33088;else{if(!(57408<=n&&n<=60351))throw\"illegal char at \"+(e+1)+\"/\"+n;n-=49472}n=192*(n>>>8&255)+(255&n),t.put(n,13),e+=2}if(e<r.length)throw\"illegal char at \"+(e+1)}};return i},D=function(){var t=[],r={writeByte:function(r){t.push(255&r)},writeShort:function(t){r.writeByte(t),r.writeByte(t>>>8)},writeBytes:function(t,e,n){e=e||0,n=n||t.length;for(var o=0;o<n;o+=1)r.writeByte(t[o+e])},writeString:function(t){for(var e=0;e<t.length;e+=1)r.writeByte(t.charCodeAt(e))},toByteArray:function(){return t},toString:function(){var r=\"\";r+=\"[\";for(var e=0;e<t.length;e+=1)e>0&&(r+=\",\"),r+=t[e];return r+=\"]\"}};return r},S=function(t){var r=t,e=0,n=0,o=0,i={read:function(){for(;o<8;){if(e>=r.length){if(0==o)return-1;throw\"unexpected end of file./\"+o}var t=r.charAt(e);if(e+=1,\"=\"==t)return o=0,-1;t.match(/^\\s$/)||(n=n<<6|a(t.charCodeAt(0)),o+=6)}var i=n>>>o-8&255;return o-=8,i}},a=function(t){if(65<=t&&t<=90)return t-65;if(97<=t&&t<=122)return t-97+26;if(48<=t&&t<=57)return t-48+52;if(43==t)return 62;if(47==t)return 63;throw\"c:\"+t};return i},I=function(t,r,e){for(var n=function(t,r){var e=t,n=r,o=new Array(t*r),i={setPixel:function(t,r,n){o[r*e+t]=n},write:function(t){t.writeString(\"GIF87a\"),t.writeShort(e),t.writeShort(n),t.writeByte(128),t.writeByte(0),t.writeByte(0),t.writeByte(0),t.writeByte(0),t.writeByte(0),t.writeByte(255),t.writeByte(255),t.writeByte(255),t.writeString(\",\"),t.writeShort(0),t.writeShort(0),t.writeShort(e),t.writeShort(n),t.writeByte(0);var r=a(2);t.writeByte(2);for(var o=0;r.length-o>255;)t.writeByte(255),t.writeBytes(r,o,255),o+=255;t.writeByte(r.length-o),t.writeBytes(r,o,r.length-o),t.writeByte(0),t.writeString(\";\")}},a=function(t){for(var r=1<<t,e=1+(1<<t),n=t+1,i=u(),a=0;a<r;a+=1)i.add(String.fromCharCode(a));i.add(String.fromCharCode(r)),i.add(String.fromCharCode(e));var f,c,g,l=D(),h=(f=l,c=0,g=0,{write:function(t,r){if(t>>>r!=0)throw\"length over\";for(;c+r>=8;)f.writeByte(255&(t<<c|g)),r-=8-c,t>>>=8-c,g=0,c=0;g|=t<<c,c+=r},flush:function(){c>0&&f.writeByte(g)}});h.write(r,n);var s=0,v=String.fromCharCode(o[s]);for(s+=1;s<o.length;){var d=String.fromCharCode(o[s]);s+=1,i.contains(v+d)?v+=d:(h.write(i.indexOf(v),n),i.size()<4095&&(i.size()==1<<n&&(n+=1),i.add(v+d)),v=d)}return h.write(i.indexOf(v),n),h.write(e,n),h.flush(),l.toByteArray()},u=function(){var t={},r=0,e={add:function(n){if(e.contains(n))throw\"dup key:\"+n;t[n]=r,r+=1},size:function(){return r},indexOf:function(r){return t[r]},contains:function(r){return void 0!==t[r]}};return e};return i}(t,r),o=0;o<r;o+=1)for(var i=0;i<t;i+=1)n.setPixel(i,o,e(i,o));var a=D();n.write(a);for(var u=function(){var t=0,r=0,e=0,n=\"\",o={},i=function(t){n+=String.fromCharCode(a(63&t))},a=function(t){if(t<0);else{if(t<26)return 65+t;if(t<52)return t-26+97;if(t<62)return t-52+48;if(62==t)return 43;if(63==t)return 47}throw\"n:\"+t};return o.writeByte=function(n){for(t=t<<8|255&n,r+=8,e+=1;r>=6;)i(t>>>r-6),r-=6},o.flush=function(){if(r>0&&(i(t<<6-r),t=0,r=0),e%3!=0)for(var o=3-e%3,a=0;a<o;a+=1)n+=\"=\"},o.toString=function(){return n},o}(),f=a.toByteArray(),c=0;c<f.length;c+=1)u.writeByte(f[c]);return u.flush(),\"data:image/gif;base64,\"+u};return t}();qrcode.stringToBytesFuncs[\"UTF-8\"]=function(t){return function(t){for(var r=[],e=0;e<t.length;e++){var n=t.charCodeAt(e);n<128?r.push(n):n<2048?r.push(192|n>>6,128|63&n):n<55296||n>=57344?r.push(224|n>>12,128|n>>6&63,128|63&n):(e++,n=65536+((1023&n)<<10|1023&t.charCodeAt(e)),r.push(240|n>>18,128|n>>12&63,128|n>>6&63,128|63&n))}return r}(t)},function(t){\"function\"==typeof define&&define.amd?define([],t):\"object\"==typeof exports&&(module.exports=t())}(function(){return qrcode});";
