/* Rx Clinic patient-data guard (OpenMed).
 *
 * Before any text goes to the AI, names, phone numbers, Aadhaar, Patient IDs, addresses and other
 * identifiers are swapped for placeholders such as [NAME_1]. The AI's answer is then put back with
 * the real values, so the doctor still reads the patient's details. The OpenMed model runs on this
 * device (phone or computer): the clinical text is never sent anywhere to be checked.
 *
 * Model: OpenMed PII ClinicalE5 Small (≈70 MB), downloaded once from Hugging Face and cached.
 * Until it has downloaded, a pattern check (numbers, e-mail, Patient IDs, "Mr./Mrs. Name") is used,
 * and the server applies its own pattern check to every AI call as well.
 *
 * window.RxGuard = { enabled, setEnabled, warm, state, protect, restore, onChange }
 */
// Transformers.js (Apache-2.0) is loaded from the jsDelivr CDN, pinned to the version OpenMed 4.0.0 was tested with.
import * as T from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js";
import { loadOnnxModel, extractPii, DEFAULT_MODEL_ID, DEFAULT_MODEL_REVISION } from "openmed";

T.env.allowLocalModels = false;
// OpenMed switches "local models" on while it loads; give it its own settings object so the
// shared Transformers.js settings stay remote-only (no probing of this site for model files).
const RT = { pipeline: (...a) => T.pipeline(...a), env: {} };
T.env.useBrowserCache = typeof caches !== "undefined" && self.isSecureContext;
const onnx = T.env.backends.onnx;
onnx.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;

const KEY = "rx_guard"; // "off" switches the on-device model off (pattern check still runs)
const listeners = new Set();
const S = { state: "idle", progress: 0, error: "" }; // idle | downloading | loading | ready | error | off
const emit = () => listeners.forEach((f) => { try { f(state()); } catch {} });
const set = (p) => { Object.assign(S, p); emit(); };

function enabled() { try { return localStorage.getItem(KEY) !== "off"; } catch { return true; } }
function setEnabled(on) {
  try { on ? localStorage.removeItem(KEY) : localStorage.setItem(KEY, "off"); } catch {}
  if (!on) set({ state: "off" }); else { if (S.state === "off") set({ state: "idle" }); warm(); }
}

let modelP = null;
function warm() {
  if (!enabled()) { set({ state: "off" }); return null; }
  if (modelP) return modelP;
  set({ state: "loading", progress: 0, error: "" });
  const files = {};
  modelP = loadOnnxModel(DEFAULT_MODEL_ID, {
    runtime: RT, variant: "int8", dtype: "fp32", device: "wasm", revision: DEFAULT_MODEL_REVISION,
    pipelineOptions: {
      progress_callback: (e) => {
        if (e && e.status === "progress" && e.file && e.total) {
          files[e.file] = [e.loaded || 0, e.total];
          let a = 0, b = 0; for (const [x, y] of Object.values(files)) { a += x; b += y; }
          if (b > 2e6) set({ state: "downloading", progress: Math.round((100 * a) / b) });
        }
      },
    },
  }).then((p) => { set({ state: "ready", progress: 100 }); return p; })
    .catch((e) => { modelP = null; set({ state: "error", error: String((e && e.message) || e).slice(0, 160) }); throw e; });
  return modelP;
}

// ---------- pattern check (works without the model) ----------
const PATTERNS = [
  ["EMAIL", /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g],
  ["ID", /\bRX\d{5,}\b/g],                                             // Rx Clinic Patient ID
  ["ID", /\b\d{4}[ -]?\d{4}[ -]?\d{4}\b/g],                             // Aadhaar
  ["PHONE", /(?:\+91[\s-]?|\b0)?\b[6-9]\d{4}[\s-]?\d{5}\b/g],           // Indian mobile
  ["ID", /\b(?:IP|OP|UHID|MRD|MRN|CR|Reg(?:istration)?|Bed)\.?\s*(?:No\.?|Number|#)?\s*[:\-]?\s*[A-Z]{0,4}[\/\-]?\d[\d\/\-]{2,}\b/gi],
  ["PIN", /\b(?:PIN|Pincode|Pin code)\s*[:\-]?\s*\d{6}\b/gi],
  ["NAME", /\b(?:Mr|Mrs|Ms|Miss|Master|Baby|Smt|Shri|Sri|Thiru|Selvi|Kumari|Selvan)\.?\s+((?:[A-Z]\.\s?)*[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})/g, 1],
  ["NAME", /\b(?:[SDWCsdwc]\/[Oo]|[Ss]on of|[Dd]aughter of|[Ww]ife of|[Hh]usband of|[Cc]are of)\s*[:\-]?\s*((?:[A-Z]\.\s?)*[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})/g, 1],
];
function patternSpans(text) {
  const out = [];
  for (const [label, re, group] of PATTERNS) {
    re.lastIndex = 0; let m;
    while ((m = re.exec(text))) {
      let s = m.index, e = m.index + m[0].length;
      if (group) { const g = m[group]; s = m.index + m[0].lastIndexOf(g); e = s + g.length; }
      out.push({ start: s, end: e, label });
    }
  }
  return out;
}

// What the AI may still see (needed for medical reasoning): age, sex, dates, occupation, amounts…
const KEEP = new Set(["AGE", "GENDER", "DATE", "TIME", "HEIGHT", "EYE_COLOR", "OCCUPATION", "JOB_TITLE", "JOB_DEPARTMENT",
  "AMOUNT", "CURRENCY", "ORDINAL_DIRECTION", "ORGANIZATION", "PREFIX", "OTHER"]);
const TAG = (l) => /NAME|PERSON/.test(l) ? "NAME" : l === "PHONE" ? "PHONE" : l === "EMAIL" ? "EMAIL"
  : /STREET|BUILDING|GPS/.test(l) ? "ADDRESS" : l === "LOCATION" ? "PLACE" : l === "ZIPCODE" || l === "PIN" ? "PIN"
  : l === "DATE_OF_BIRTH" ? "DOB" : "ID";

// Long notes are read in pieces; a piece the model can't line up is left to the pattern check.
function pieces(text, max = 900) {
  const out = []; let i = 0;
  while (i < text.length) {
    let end = Math.min(text.length, i + max);
    if (end < text.length) { const w = text.slice(i, end); let c = Math.max(w.lastIndexOf("\n"), w.lastIndexOf(". ")); if (c < max * 0.4) c = w.lastIndexOf(" "); if (c > 0) end = i + c + 1; }
    out.push([i, text.slice(i, end)]); i = end;
  }
  return out;
}
function chunked(pipe) {
  return async (text, opts) => {
    const all = []; let n = 0;
    // a piece with a symbol the model can't line up is retried in smaller pieces (sentence, then a few words)
    const run = async (t, start, level) => {
      if (!t.trim()) return;
      let out;
      try { out = await pipe(t, opts); }
      catch (e) {
        if (!/alignment|offset/i.test(String(e && e.message))) throw e;
        if (level < 3) for (const [s2, t2] of pieces(t, [160, 40, 12][level])) await run(t2, start + s2, level + 1);
        return;
      }
      if (Array.isArray(out[0])) out = out.flat();
      for (const x of out) all.push({ ...x, start: x.start + start, end: x.end + start, index: (x.index ?? 0) + n * 100000 });
      n++;
    };
    for (const [start, t] of pieces(text)) await run(t, start, 0);
    return all;
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Swap identifiers for placeholders. Returns { text, map, by: "openmed" | "patterns", count }. */
async function protect(text, { known = [], wait = 8000 } = {}) {
  text = String(text ?? "");
  let spans = patternSpans(text), by = "patterns";
  for (const k of known) {
    const v = String(k || "").trim(); if (v.length < 3) continue;
    const re = new RegExp("\\b" + v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b", "gi"); let m;
    while ((m = re.exec(text))) spans.push({ start: m.index, end: m.index + m[0].length, label: "NAME" });
  }
  if (enabled()) {
    try {
      const p = warm();
      // wait for the model if it is already on this device; never hold the doctor up for a first download
      const pipe = S.state === "ready" ? await p : await Promise.race([p, sleep(S.state === "downloading" ? 0 : wait)]);
      if (pipe) {
        const found = await extractPii(text, { pipeline: chunked(pipe), threshold: 0.6 });
        for (const s of found) {
          const l = s.canonical_label || s.entity_type;
          if (!KEEP.has(l)) spans.push({ start: s.start, end: s.end, label: TAG(l) });
        }
        by = "openmed";
      }
    } catch { /* model unavailable: pattern check only */ }
  }
  // merge overlaps (longest wins), then replace right-to-left with stable placeholders
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const s of spans) {
    const l = merged[merged.length - 1];
    if (l && s.start < l.end) { if (s.end - s.start > l.end - l.start) l.label = s.label; l.end = Math.max(l.end, s.end); continue; }
    if (/^\[[A-Z]+_\d+\]$/.test(text.slice(s.start, s.end))) continue;
    merged.push({ ...s });
  }
  const map = {}, bySurface = {}, counts = {};
  let out = text;
  for (const s of merged) {
    const surface = text.slice(s.start, s.end), key = s.label + "|" + surface.toLowerCase();
    if (!bySurface[key]) { counts[s.label] = (counts[s.label] || 0) + 1; bySurface[key] = "[" + s.label + "_" + counts[s.label] + "]"; map[bySurface[key]] = surface; }
  }
  for (const s of merged.slice().reverse()) {
    const ph = bySurface[s.label + "|" + text.slice(s.start, s.end).toLowerCase()];
    out = out.slice(0, s.start) + ph + out.slice(s.end);
  }
  return { text: out, map, by, count: merged.length };
}

/** Put the real values back into the AI's answer (string or JSON). */
function restore(value, map) {
  if (!map || !Object.keys(map).length) return value;
  const fix = (s) => s.replace(/\[([A-Z]+_\d+)\]/g, (m) => (Object.prototype.hasOwnProperty.call(map, m) ? map[m] : m));
  if (typeof value === "string") return fix(value);
  try { return JSON.parse(fix(JSON.stringify(value))); } catch { return value; }
}

const state = () => ({ ...S, enabled: enabled() });
const onChange = (f) => { listeners.add(f); f(state()); return () => listeners.delete(f); };

window.RxGuard = { enabled, setEnabled, warm, state, protect, restore, onChange };
window.dispatchEvent(new Event("rxguard-ready"));
