// Drug reference for the doctor's prescription screen, from free public APIs
// (found through SRK API Hub / public-apis):
//   - RxNorm (US National Library of Medicine): generic names, strengths, forms, spelling help. No key.
//   - RxClass (NLM): drug classes (ATC), used for the allergy cross-check. No key.
//   - openFDA: US FDA prescribing label sections. Works without a key (1,000 calls a day);
//     add the Cloudflare secret OPENFDA_API_KEY (free at open.fda.gov) for 120,000 a day.
// These are US sources: Indian brand names are not in them, and FDA labels can differ
// from Indian prescribing information. Everything here is an aid for the doctor, never a decision.

const RXNAV = "https://rxnav.nlm.nih.gov/REST";
const DAY = 86400;

// Indian (INN/BAN) generic names that differ from US names, so lookups still work.
const INDIA_TO_US = {
  paracetamol: "acetaminophen", salbutamol: "albuterol", levosalbutamol: "levalbuterol", adrenaline: "epinephrine",
  noradrenaline: "norepinephrine", frusemide: "furosemide", lignocaine: "lidocaine", glibenclamide: "glyburide",
  pethidine: "meperidine", thyroxine: "levothyroxine", isoprenaline: "isoproterenol", mesalazine: "mesalamine",
  rifampicin: "rifampin", cyclosporin: "cyclosporine", ciclosporin: "cyclosporine", frusemid: "furosemide",
  amoxycillin: "amoxicillin", cephalexin: "cephalexin", cefalexin: "cephalexin", sulphasalazine: "sulfasalazine",
  sulfamethoxazole: "sulfamethoxazole", cotrimoxazole: "sulfamethoxazole / trimethoprim", "co-trimoxazole": "sulfamethoxazole / trimethoprim",
  "co-amoxiclav": "amoxicillin / clavulanate", metronidazol: "metronidazole", dicyclomine: "dicyclomine",
  dothiepin: "dosulepin", oxpentifylline: "pentoxifylline", trihexyphenidyl: "trihexyphenidyl", phenobarbitone: "phenobarbital",
  thiopentone: "thiopental", suxamethonium: "succinylcholine", tranexamic: "tranexamic acid", chlorpheniramine: "chlorpheniramine",
  "glyceryl trinitrate": "nitroglycerin", "vitamin b12": "cyanocobalamin", "vitamin d3": "cholecalciferol",
};
// Shown on Indian prescriptions: US name → Indian name (single-ingredient names only).
const US_TO_INDIA = {
  acetaminophen: "paracetamol", albuterol: "salbutamol", levalbuterol: "levosalbutamol", epinephrine: "adrenaline",
  norepinephrine: "noradrenaline", glyburide: "glibenclamide", meperidine: "pethidine", isoproterenol: "isoprenaline",
  mesalamine: "mesalazine", rifampin: "rifampicin", phenobarbital: "phenobarbitone", thiopental: "thiopentone",
  succinylcholine: "suxamethonium", nitroglycerin: "glyceryl trinitrate", dosulepin: "dothiepin",
};
export function indianName(g) { return US_TO_INDIA[g] || g; }
// Allergy words people write → words that appear in drug or class names.
const ALLERGY_ALIASES = {
  sulfa: ["sulfonamide", "sulfa"], sulpha: ["sulfonamide", "sulfa"], sulphonamide: ["sulfonamide"],
  nsaid: ["non-steroids", "anti-inflammatory"], nsaids: ["non-steroids", "anti-inflammatory"],
  penicillins: ["penicillin"], pcn: ["penicillin"], cephalosporins: ["cephalosporin"],
  aspirin: ["aspirin", "acetylsalicylic"], quinolone: ["quinolone"], fluoroquinolone: ["quinolone"],
  macrolide: ["macrolide"], tetracyclines: ["tetracycline"], opioid: ["opioid", "opium"], opioids: ["opioid", "opium"],
  paracetamol: ["acetaminophen", "paracetamol"], statin: ["hmg coa reductase"], statins: ["hmg coa reductase"],
};
const NO_ALLERGY = /^(nil|none|no|nkda|nka|not known|no known.*|denies|not asked|unknown|-|–)$/i;

const FORMS = [
  [/extended release oral tablet/i, "Tab ER"], [/delayed release oral tablet/i, "Tab DR"], [/chewable tablet/i, "Tab (chewable)"],
  [/disintegrating oral tablet/i, "Tab MD"], [/sublingual tablet/i, "Tab SL"], [/oral tablet/i, "Tab"],
  [/extended release oral capsule/i, "Cap ER"], [/delayed release oral capsule/i, "Cap DR"], [/oral capsule/i, "Cap"],
  [/oral suspension/i, "Susp"], [/oral solution|oral syrup|elixir/i, "Syp"], [/oral powder|granules/i, "Sachet"],
  [/inject|prefilled syringe|cartridge|auto-injector/i, "Inj"], [/ophthalmic/i, "Eye drops"], [/otic/i, "Ear drops"],
  [/nasal spray/i, "Nasal spray"], [/inhal|metered dose/i, "Inhaler"], [/topical cream|cream/i, "Cream"],
  [/ointment/i, "Oint"], [/gel|jelly/i, "Gel"], [/lotion/i, "Lotion"], [/rectal suppository|suppository/i, "Supp"],
  [/transdermal/i, "Patch"], [/mouthwash|oral rinse/i, "Mouthwash"], [/vaginal/i, "Vaginal"],
];

function formLabel(f) { for (const [re, l] of FORMS) if (re.test(f)) return l; return f; }
function unitText(s) {
  return s.replace(/\bMG\b/g, "mg").replace(/\bMCG\b/g, "mcg").replace(/\bML\b/g, "ml").replace(/\bUNT\b/g, "units")
    .replace(/\bMEQ\b/g, "mEq").replace(/\bACTUAT\b/g, "puff").replace(/\bHR\b/g, "hr").replace(/\bG\b/g, "g").replace(/\s+/g, " ").trim();
}

// "amoxicillin 500 MG / clavulanate 125 MG Oral Tablet" → { generic: "amoxicillin + clavulanate", strength: "500 mg / 125 mg", form: "Tab" }
export function parseClinicalDrug(name) {
  const m = name.match(/^(.*\d[\d.,]*\s*[A-Z%]+(?:\/[A-Z%]+)?)\s+(.+)$/);
  if (!m) return null;
  const parts = m[1].split(/\s+\/\s+/).map((p) => p.match(/^(.+?)\s+(\d[\d.,]*\s*\S+)$/)).filter(Boolean);
  if (!parts.length) return null;
  return {
    generic: parts.map((p) => indianName(p[1].toLowerCase().replace(/^\d+ hr /, ""))).join(" + "),
    strength: parts.map((p) => unitText(p[2])).join(" / "),
    form: formLabel(m[2]), rxForm: m[2],
  };
}

export function usName(q) {
  const k = String(q || "").toLowerCase().trim().replace(/\s+/g, " ");
  return INDIA_TO_US[k] || k;
}

async function getJson(url, ttl = DAY) {
  try {
    const r = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "RxClinic/1.0" }, cf: { cacheTtl: ttl, cacheEverything: true } });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

async function clinicalDrugs(name) {
  const j = await getJson(`${RXNAV}/drugs.json?name=${encodeURIComponent(name)}`);
  const groups = j?.drugGroup?.conceptGroup || [];
  const out = [], seen = new Set();
  for (const g of groups) {
    if (g.tty !== "SCD") continue;
    for (const c of g.conceptProperties || []) {
      const d = parseClinicalDrug(c.name || "");
      if (!d) continue;
      const key = d.generic + "|" + d.strength + "|" + d.form;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...d, rxcui: c.rxcui, label: `${d.form} ${d.generic} ${d.strength}` });
    }
  }
  const order = ["Tab", "Cap", "Syp", "Susp", "Inj"];
  const rank = (f) => { const i = order.indexOf(f); return i < 0 ? 99 : i; };
  return out.sort((a, b) => rank(a.form) - rank(b.form) || a.form.localeCompare(b.form) || parseFloat(a.strength) - parseFloat(b.strength)).slice(0, 40);
}

/** Search box: generic name (Indian or US spelling, or a typo) → strengths and forms to tap. */
export async function drugLookup(q) {
  const typed = String(q || "").trim().slice(0, 80);
  if (typed.length < 3) return { query: typed, items: [], suggestions: [] };
  const name = usName(typed);
  let items = await clinicalDrugs(name);
  let matched = name, suggestions = [];
  if (!items.length) {
    const s = await getJson(`${RXNAV}/spellingsuggestions.json?name=${encodeURIComponent(name)}`);
    suggestions = (s?.suggestionGroup?.suggestionList?.suggestion || []).slice(0, 6);
    if (suggestions.length) { matched = suggestions[0]; items = await clinicalDrugs(matched); }
  }
  return {
    query: typed, matched, usName: name !== typed.toLowerCase() ? name : "",
    items, suggestions: suggestions.filter((x) => x.toLowerCase() !== matched.toLowerCase()),
    source: "RxNorm, US National Library of Medicine",
  };
}

function ingredientsOf(generic) {
  return usName(generic).split(/\s*(?:\+|\/|,| and | with )\s*/i).map((x) => usName(x.trim())).filter((x) => x.length >= 3).slice(0, 3);
}

async function atcClasses(ingredient) {
  const j = await getJson(`${RXNAV}/rxclass/class/byDrugName.json?drugName=${encodeURIComponent(ingredient)}&relaSource=ATC`);
  const names = new Set();
  for (const it of j?.rxclassDrugInfoList?.rxclassDrugInfo || []) {
    const n = it?.rxclassMinConceptItem?.className;
    if (n) names.add(n);
  }
  return [...names];
}

function allergyTerms(text) {
  return String(text || "").toLowerCase().split(/[,;\n/]|\band\b/).map((s) => s.replace(/\(.*?\)|allerg(y|ic|ies)( to)?|\bdrugs?\b|\bmedicines?\b|reactions?|rash|hypersensitivity|group|class/g, "").replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 3 && !NO_ALLERGY.test(s));
}

/** Compares a medicine with the patient's recorded allergies by name and by drug class. */
export async function allergyCheck(generic, allergyText) {
  const terms = allergyTerms(allergyText);
  const ings = ingredientsOf(generic);
  if (!terms.length || !ings.length) return { alerts: [], classes: [], checked: terms.length > 0 };
  const classes = (await Promise.all(ings.map(atcClasses))).flat();
  const alerts = [];
  for (const t of terms) {
    const words = new Set([t, usName(t), ...(ALLERGY_ALIASES[t] || [])]);
    for (const w of words) {
      if (w.length < 3) continue;
      const ing = ings.find((i) => i.includes(w) || w.includes(i));
      if (ing) { alerts.push({ allergy: t, match: ing, via: "drug" }); break; }
      const cls = classes.find((c) => c.toLowerCase().includes(w));
      if (cls) { alerts.push({ allergy: t, match: cls, via: "class" }); break; }
    }
  }
  return { alerts, classes: [...new Set(classes)].slice(0, 8), checked: true };
}

const LABEL_SECTIONS = [
  ["boxed", "Boxed warning", ["boxed_warning"]],
  ["contra", "Contraindications", ["contraindications"]],
  ["warn", "Warnings and precautions", ["warnings_and_cautions", "warnings", "precautions"]],
  ["preg", "Pregnancy and breastfeeding", ["pregnancy", "pregnancy_or_breast_feeding", "lactation", "nursing_mothers"]],
  ["inter", "Drug interactions", ["drug_interactions"]],
  ["renal", "Kidney and liver", ["use_in_specific_populations"]],
];

function clip(arr, max) {
  const t = (Array.isArray(arr) ? arr.join(" ") : String(arr || "")).replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max).replace(/\s\S*$/, "") + " …" : t;
}

async function fdaLabel(env, ingredient) {
  const key = env.OPENFDA_API_KEY ? `&api_key=${encodeURIComponent(env.OPENFDA_API_KEY)}` : "";
  const q = (field) => `https://api.fda.gov/drug/label.json?search=${field}:%22${encodeURIComponent(ingredient)}%22${key}&limit=5`;
  let j = await getJson(q("openfda.generic_name"));
  if (!j?.results?.length) j = await getJson(q("openfda.substance_name"));
  const list = j?.results || [];
  // Prefer a prescription label with the most sections filled in
  const score = (r) => (r.openfda?.product_type?.[0] === "HUMAN PRESCRIPTION DRUG" ? 10 : 0) + LABEL_SECTIONS.filter(([, , f]) => f.some((x) => r[x])).length;
  const r = list.sort((a, b) => score(b) - score(a))[0];
  if (!r) return null;
  const sections = [];
  for (const [id, title, fields] of LABEL_SECTIONS) {
    const f = fields.find((x) => r[x]);
    if (f) sections.push({ id, title, text: clip(r[f], id === "inter" || id === "warn" ? 1600 : 1000) });
  }
  return {
    ingredient, sections,
    brandUS: (r.openfda?.brand_name || []).slice(0, 3),
    type: r.openfda?.product_type?.[0] || "",
    updated: r.effective_time || "",
  };
}

/** Doctor's "Drug info": allergy cross-check plus US FDA label highlights. */
export async function drugInfo(env, generic, allergyText) {
  const ings = ingredientsOf(generic);
  if (!ings.length) return { generic, ingredients: [], labels: [], alerts: [], classes: [] };
  const [allergy, labels] = await Promise.all([allergyCheck(generic, allergyText), Promise.all(ings.map((i) => fdaLabel(env, i)))]);
  return {
    generic, ingredients: ings, ...allergy, labels: labels.filter(Boolean),
    source: "US FDA drug labels (openFDA) and RxClass (NLM). US information; check Indian prescribing information.",
  };
}
