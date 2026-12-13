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

// ================= Rx Clinic drug reference: doses, maximums, children's mg/kg, toxic doses =================
// Hand-checked against standard references (BNF / BNF for Children, IAP drug formulary, WHO pocket book,
// Harriet Lane, product labels). Doses vary by indication: always check the indication, kidney and liver
// function, and the product in hand. `paed.mgkg` is per dose unless `per: "day"`. `preps` are mg per ml.
export const DRUG_CORE = [
  { id: "paracetamol", names: /paracetamol|acetaminophen|\bpcm\b/i, name: "Paracetamol", cls: "Analgesic, antipyretic",
    adult: "500 mg–1 g every 4–6 hours", adultMax: "4 g a day (2–3 g a day in liver disease, alcohol use, low body weight < 50 kg)",
    paed: { mgkg: [10, 15], per: "dose", freq: "every 6 hours", perDay: 4, maxDayKg: 60, maxDose: 1000, note: "Max 4 doses in 24 hours" },
    preps: [["Syp 120 mg/5 ml", 24], ["Syp 250 mg/5 ml", 50], ["Drops 100 mg/ml", 100, true], ["Inj (IV) 10 mg/ml", 10]],
    contra: "Severe liver disease", side: "Rare at normal doses; rash; liver injury in overdose",
    inter: "Warfarin (INR rises with regular use); alcohol and enzyme inducers raise liver risk",
    toxic: "Over 150 mg/kg (or over 7.5–10 g in an adult) in 24 hours can cause liver failure; lower threshold (75 mg/kg) with risk factors",
    antidote: "N-acetylcysteine (NAC); paracetamol level at 4 hours on the nomogram" },
  { id: "ibuprofen", names: /ibuprofen/i, name: "Ibuprofen", cls: "NSAID",
    adult: "200–400 mg every 6–8 hours after food", adultMax: "1.2 g a day (up to 2.4 g a day under supervision)",
    paed: { mgkg: [5, 10], per: "dose", freq: "every 6–8 hours", perDay: 3, maxDayKg: 30, maxDose: 400, note: "Over 3 months and 5 kg; avoid in dehydration" },
    preps: [["Syp 100 mg/5 ml", 20]],
    contra: "Active peptic ulcer or GI bleed, severe kidney or heart failure, aspirin-induced asthma, last trimester of pregnancy, dengue",
    side: "Dyspepsia, GI bleeding, kidney injury, fluid retention, bronchospasm",
    inter: "Anticoagulants and SSRIs (bleeding), ACE inhibitors/ARBs and diuretics (kidney injury), lithium and methotrexate (toxicity)",
    toxic: "Under 100 mg/kg usually mild; over 400 mg/kg can cause seizures, coma, metabolic acidosis and kidney failure",
    antidote: "No antidote: supportive care, activated charcoal within 1 hour" },
  { id: "diclofenac", names: /diclofenac/i, name: "Diclofenac", cls: "NSAID",
    adult: "50 mg 2–3 times a day; 75 mg IM", adultMax: "150 mg a day",
    paed: { mgkg: [0.3, 1], per: "dose", freq: "every 8 hours", perDay: 3, maxDayKg: 3, maxDose: 50, note: "Over 1 year" },
    preps: [["Inj 25 mg/ml", 25]],
    contra: "As for NSAIDs; ischaemic heart disease, stroke, heart failure, severe kidney disease",
    side: "GI upset and bleeding, raised liver enzymes, kidney injury, injection-site reactions",
    inter: "As for NSAIDs", toxic: "Similar to other NSAIDs: GI bleeding, kidney failure, seizures in large doses", antidote: "Supportive" },
  { id: "aspirin", names: /aspirin|acetylsalicylic/i, name: "Aspirin", cls: "Antiplatelet / NSAID",
    adult: "Antiplatelet 75–150 mg once a day; ACS loading 300 mg", adultMax: "Analgesic 4 g a day (rarely used)",
    contra: "Under 16 years (Reye's syndrome, except Kawasaki disease), active bleeding, peptic ulcer, haemophilia",
    side: "Dyspepsia, GI bleeding, bronchospasm", inter: "Anticoagulants, clopidogrel, NSAIDs, SSRIs (bleeding); methotrexate",
    toxic: "Over 150 mg/kg toxic; over 300 mg/kg severe; over 500 mg/kg can be fatal (tinnitus, vomiting, hyperventilation, acidosis)",
    antidote: "No antidote: urinary alkalinisation with sodium bicarbonate, haemodialysis if severe" },
  { id: "amoxicillin", names: /^(?!.*clav).*amox/i, name: "Amoxicillin", cls: "Penicillin antibiotic",
    adult: "500 mg every 8 hours (1 g every 8 hours for severe infection)", adultMax: "3 g a day orally (up to 6 g in severe infection)",
    paed: { mgkg: [40, 90], per: "day", perDay: 2, freq: "divided every 8–12 hours", maxDose: 1000, note: "40–50 mg/kg/day usual; 80–90 mg/kg/day for otitis media and pneumonia" },
    preps: [["Syp 125 mg/5 ml", 25], ["Syp 250 mg/5 ml", 50], ["Drops 100 mg/ml", 100, true]],
    contra: "Penicillin allergy", side: "Diarrhoea, rash (common with infectious mononucleosis), anaphylaxis (rare)",
    inter: "Methotrexate; warfarin (INR may rise)", toxic: "Low toxicity; very large doses can cause crystalluria and seizures in kidney failure", antidote: "Supportive" },
  { id: "coamox", names: /amox.*clav|clav.*amox|co-?amoxiclav/i, name: "Amoxicillin + clavulanate", cls: "Penicillin + beta-lactamase inhibitor",
    adult: "625 mg every 8 hours or 1 g every 12 hours", adultMax: "Amoxicillin 3 g a day orally; IV 1.2 g every 8 hours",
    paed: { mgkg: [25, 45], per: "day", perDay: 2, freq: "divided every 12 hours (as amoxicillin)", maxDose: 875, note: "Dose as amoxicillin; up to 90 mg/kg/day with the 14:1 (ES) syrup" },
    preps: [["Syp 228.5 mg/5 ml (amox 200)", 40], ["Syp 457 mg/5 ml (amox 400)", 80]],
    contra: "Penicillin allergy; past cholestatic jaundice with co-amoxiclav", side: "Diarrhoea, nausea, rash, cholestatic hepatitis",
    inter: "Methotrexate, warfarin", toxic: "Low toxicity", antidote: "Supportive" },
  { id: "azithromycin", names: /azithro/i, name: "Azithromycin", cls: "Macrolide antibiotic",
    adult: "500 mg once a day for 3 days (or 500 mg then 250 mg for 4 days)", adultMax: "500 mg a day (1 g single dose for some STIs)",
    paed: { mgkg: [10, 10], per: "dose", freq: "once a day for 3 days", perDay: 1, maxDose: 500, note: "Enteric fever 10–20 mg/kg/day for 7 days" },
    preps: [["Syp 100 mg/5 ml", 20], ["Syp 200 mg/5 ml", 40]],
    contra: "Macrolide allergy, past liver injury with azithromycin", side: "Diarrhoea, abdominal pain, QT prolongation, hearing loss (rare)",
    inter: "Other QT-prolonging drugs (ondansetron, fluoroquinolones, hydroxychloroquine, domperidone)", toxic: "Overdose: GI upset, hearing loss, QT prolongation", antidote: "Supportive, ECG monitoring" },
  { id: "cefixime", names: /cefixime/i, name: "Cefixime", cls: "3rd-generation cephalosporin (oral)",
    adult: "200 mg every 12 hours or 400 mg once a day", adultMax: "400 mg a day",
    paed: { mgkg: [8, 10], per: "day", perDay: 2, freq: "divided every 12 hours", maxDose: 200, note: "Enteric fever up to 20 mg/kg/day" },
    preps: [["Syp 50 mg/5 ml", 10], ["Syp 100 mg/5 ml", 20], ["Drops 25 mg/ml", 25, true]],
    contra: "Cephalosporin allergy; caution in severe penicillin allergy", side: "Diarrhoea, abdominal pain, rash", inter: "Warfarin", toxic: "Low toxicity", antidote: "Supportive" },
  { id: "cephalexin", names: /cephalexin|cefalexin/i, name: "Cephalexin", cls: "1st-generation cephalosporin",
    adult: "250–500 mg every 6 hours", adultMax: "4 g a day",
    paed: { mgkg: [25, 50], per: "day", perDay: 4, freq: "divided every 6–8 hours", maxDose: 500, note: "Up to 100 mg/kg/day in severe infection" },
    preps: [["Syp 125 mg/5 ml", 25], ["Syp 250 mg/5 ml", 50], ["Drops 100 mg/ml", 100, true]],
    contra: "Cephalosporin allergy", side: "Diarrhoea, nausea, rash", inter: "Metformin (levels rise slightly)", toxic: "Low toxicity", antidote: "Supportive" },
  { id: "cefuroxime", names: /cefuroxime/i, name: "Cefuroxime", cls: "2nd-generation cephalosporin",
    adult: "250–500 mg every 12 hours orally; 750 mg–1.5 g IV every 8 hours", adultMax: "1 g a day orally; 6 g a day IV",
    paed: { mgkg: [10, 15], per: "dose", freq: "every 12 hours (oral)", perDay: 2, maxDose: 500 },
    preps: [["Syp 125 mg/5 ml", 25]], contra: "Cephalosporin allergy", side: "Diarrhoea, rash", inter: "Antacids reduce absorption", toxic: "Low toxicity", antidote: "Supportive" },
  { id: "ceftriaxone", names: /ceftriaxone/i, name: "Ceftriaxone", cls: "3rd-generation cephalosporin (injection)",
    adult: "1–2 g IV/IM once a day (2 g every 12 hours in meningitis)", adultMax: "4 g a day",
    paed: { mgkg: [50, 100], per: "day", perDay: 1, freq: "once a day (or divided every 12 hours)", maxDose: 2000, note: "Meningitis 100 mg/kg/day (max 4 g); avoid in jaundiced neonates" },
    preps: [["Inj 1 g in 10 ml (100 mg/ml)", 100], ["Inj 500 mg in 5 ml (100 mg/ml)", 100]],
    contra: "Cephalosporin allergy; neonates with jaundice; never mix with calcium-containing IV fluids in neonates",
    side: "Diarrhoea, rash, biliary sludge, raised liver enzymes", inter: "Calcium IV (precipitate)", toxic: "Low toxicity", antidote: "Supportive" },
  { id: "metronidazole", names: /metronidazole/i, name: "Metronidazole", cls: "Nitroimidazole (anaerobes, amoebae, giardia)",
    adult: "400 mg every 8 hours orally; 500 mg IV every 8 hours", adultMax: "4 g a day",
    paed: { mgkg: [7.5, 10], per: "dose", freq: "every 8 hours", perDay: 3, maxDose: 500, note: "Amoebiasis 10–15 mg/kg/dose every 8 hours" },
    preps: [["Syp 200 mg/5 ml", 40], ["IV 500 mg/100 ml", 5]],
    contra: "First trimester (relative), alcohol during and 48 hours after", side: "Metallic taste, nausea, dark urine, peripheral neuropathy with long use",
    inter: "Alcohol (disulfiram-like), warfarin (INR rises sharply), lithium", toxic: "Overdose: vomiting, ataxia, seizures, neuropathy", antidote: "Supportive" },
  { id: "cotrimoxazole", names: /cotrimoxazole|co-trimoxazole|trimethoprim|sulfamethoxazole/i, name: "Cotrimoxazole (TMP–SMX)", cls: "Sulfonamide + trimethoprim",
    adult: "960 mg (160/800) every 12 hours", adultMax: "PCP: TMP 15–20 mg/kg/day",
    paed: { mgkg: [8, 10], per: "day", perDay: 2, freq: "divided every 12 hours (as trimethoprim)", maxDose: 160, note: "Dose as trimethoprim; not under 6 weeks" },
    preps: [["Syp TMP 40 mg + SMX 200 mg/5 ml (TMP 8 mg/ml)", 8]],
    contra: "Sulfa allergy, pregnancy (term), neonates, G6PD deficiency, severe liver/kidney disease", side: "Rash (including SJS), bone-marrow suppression, high potassium",
    inter: "Warfarin (INR rises), methotrexate (marrow toxicity), ACE inhibitors/spironolactone (high potassium)", toxic: "Overdose: marrow suppression, crystalluria", antidote: "Folinic acid for marrow toxicity" },
  { id: "ondansetron", names: /ondansetron/i, name: "Ondansetron", cls: "5-HT3 antiemetic",
    adult: "4–8 mg every 8 hours", adultMax: "24 mg a day (16 mg single IV dose max)",
    paed: { mgkg: [0.1, 0.15], per: "dose", freq: "every 8 hours", perDay: 3, maxDose: 4, note: "Over 6 months" },
    preps: [["Syp 2 mg/5 ml", 0.4], ["Inj 2 mg/ml", 2]],
    contra: "Long QT, with apomorphine", side: "Constipation, headache, QT prolongation",
    inter: "Other QT drugs; serotonergic drugs (serotonin syndrome)", toxic: "Overdose: QT prolongation, serotonin syndrome", antidote: "Supportive, ECG" },
  { id: "domperidone", names: /domperidone/i, name: "Domperidone", cls: "Dopamine antagonist antiemetic",
    adult: "10 mg up to 3 times a day, short course", adultMax: "30 mg a day",
    paed: { mgkg: [0.25, 0.25], per: "dose", freq: "up to 3 times a day", perDay: 3, maxDayKg: 0.75, maxDose: 10, note: "Weight 35 kg or less; shortest course" },
    preps: [["Susp 1 mg/ml", 1]],
    contra: "Heart disease, QT prolongation, liver impairment, with strong CYP3A4 inhibitors", side: "Dry mouth, QT prolongation, galactorrhoea",
    inter: "Ketoconazole, clarithromycin, erythromycin, other QT drugs", toxic: "Overdose: drowsiness, extrapyramidal reactions, arrhythmia", antidote: "Supportive; anticholinergic for dystonia" },
  { id: "cetirizine", names: /cetirizine/i, name: "Cetirizine", cls: "Antihistamine (2nd generation)",
    adult: "10 mg once a day", adultMax: "10 mg a day (5 mg in kidney failure)",
    paed: { mgkg: [0.25, 0.25], per: "day", perDay: 1, freq: "once a day (or divided twice)", maxDose: 10, note: "2–6 years 5 mg a day; over 6 years 10 mg a day" },
    preps: [["Syp 5 mg/5 ml", 1], ["Drops 10 mg/ml", 10, true]], contra: "Severe kidney failure", side: "Drowsiness, dry mouth, headache",
    inter: "Alcohol and sedatives", toxic: "Overdose: drowsiness, agitation in children", antidote: "Supportive" },
  { id: "chlorpheniramine", names: /chlorphen/i, name: "Chlorpheniramine", cls: "Antihistamine (sedating)",
    adult: "4 mg every 4–6 hours", adultMax: "24 mg a day",
    paed: { mgkg: [0.35, 0.35], per: "day", perDay: 4, freq: "divided every 6 hours", maxDose: 4, note: "Not under 2 years" },
    preps: [["Syp 2 mg/5 ml", 0.4]], contra: "Under 2 years, glaucoma, urinary retention", side: "Sedation, dry mouth, paradoxical excitation in children",
    inter: "Alcohol, sedatives, anticholinergics", toxic: "Anticholinergic toxicity, seizures in children", antidote: "Supportive; benzodiazepine for seizures" },
  { id: "salbutamol", names: /salbutamol|albuterol/i, name: "Salbutamol", cls: "Short-acting beta-2 agonist",
    adult: "Inhaler 100–200 mcg as needed; nebulised 2.5–5 mg; oral 2–4 mg 3–4 times a day", adultMax: "Oral 32 mg a day",
    paed: { mgkg: [0.1, 0.15], per: "dose", freq: "every 8 hours (oral); nebulised 0.15 mg/kg (min 2.5 mg)", perDay: 3, maxDose: 4, note: "Inhaler with spacer preferred over syrup" },
    preps: [["Syp 2 mg/5 ml", 0.4], ["Respules 2.5 mg/2.5 ml", 1]], contra: "Hypersensitivity", side: "Tremor, tachycardia, low potassium, headache",
    inter: "Beta-blockers (opposing), diuretics and steroids (low potassium)", toxic: "Overdose: tachycardia, low potassium, high lactate", antidote: "Supportive; cautious beta-blocker" },
  { id: "prednisolone", names: /prednisolone|\bprednisone/i, name: "Prednisolone", cls: "Corticosteroid",
    adult: "5–60 mg once a day in the morning, depending on the disease", adultMax: "Usually 60 mg a day (higher in specific conditions)",
    paed: { mgkg: [1, 2], per: "day", perDay: 1, freq: "once a day in the morning", maxDose: 60, note: "Asthma 1–2 mg/kg for 3–5 days; nephrotic 2 mg/kg/day (max 60)" },
    preps: [["Syp 5 mg/5 ml", 1], ["Syp 15 mg/5 ml", 3]], contra: "Untreated systemic infection, live vaccines with high doses",
    side: "High sugar, mood change, weight gain, infection, adrenal suppression with long use", inter: "NSAIDs (GI bleed), rifampicin (lower effect), diuretics (low potassium)",
    toxic: "Acute overdose rarely dangerous; long use causes Cushing's features", antidote: "Taper; do not stop suddenly after over 3 weeks" },
  { id: "dexamethasone", names: /dexameth/i, name: "Dexamethasone", cls: "Corticosteroid",
    adult: "4–8 mg IV/IM; cerebral oedema 10 mg then 4 mg every 6 hours", adultMax: "Depends on the condition",
    paed: { mgkg: [0.15, 0.6], per: "dose", freq: "single dose for croup", perDay: 1, maxDose: 16, note: "Croup 0.15–0.6 mg/kg once" },
    preps: [["Inj 4 mg/ml", 4]], contra: "Systemic fungal infection", side: "High sugar, insomnia, perineal burning with fast IV push", inter: "As for steroids", toxic: "As for steroids", antidote: "—" },
  { id: "pantoprazole", names: /pantoprazole/i, name: "Pantoprazole", cls: "Proton pump inhibitor",
    adult: "40 mg once a day before breakfast; GI bleed 80 mg IV then 8 mg/hour", adultMax: "80 mg a day orally",
    paed: { mgkg: [1, 1], per: "day", perDay: 1, freq: "once a day", maxDose: 40 }, preps: [["Inj 40 mg in 10 ml (4 mg/ml)", 4]],
    contra: "With rilpivirine", side: "Headache, diarrhoea, low magnesium and B12 with long use, C. difficile", inter: "Reduces absorption of iron, itraconazole", toxic: "Low toxicity", antidote: "Supportive" },
  { id: "omeprazole", names: /omeprazole|esomeprazole/i, name: "Omeprazole", cls: "Proton pump inhibitor",
    adult: "20–40 mg once a day before food", adultMax: "80 mg a day (more in Zollinger–Ellison)",
    paed: { mgkg: [1, 1], per: "day", perDay: 1, freq: "once a day", maxDose: 40 }, contra: "—", side: "As for PPIs", inter: "Clopidogrel (less effect; prefer pantoprazole)", toxic: "Low toxicity", antidote: "Supportive" },
  { id: "furosemide", names: /furosemide|frusemide/i, name: "Furosemide", cls: "Loop diuretic",
    adult: "20–80 mg orally or IV; repeat as needed", adultMax: "Usually 600 mg a day (higher in kidney failure)",
    paed: { mgkg: [0.5, 1], per: "dose", freq: "every 6–12 hours", perDay: 2, maxDose: 40, maxDayKg: 6 }, preps: [["Inj 10 mg/ml", 10]],
    contra: "Anuria, severe low sodium or potassium, hepatic coma", side: "Low potassium, sodium and magnesium, dehydration, ototoxicity with fast IV",
    inter: "Aminoglycosides (ototoxicity), digoxin (toxicity with low potassium), lithium, NSAIDs", toxic: "Dehydration, electrolyte loss", antidote: "Fluids and electrolytes" },
  { id: "gentamicin", names: /gentamicin/i, name: "Gentamicin", cls: "Aminoglycoside",
    adult: "5–7 mg/kg IV once a day", adultMax: "Dose by levels; reduce in kidney disease",
    paed: { mgkg: [5, 7.5], per: "day", perDay: 1, freq: "once a day", maxDose: 560, note: "Neonates by gestational age" }, preps: [["Inj 40 mg/ml", 40], ["Inj 10 mg/ml (paediatric)", 10]],
    contra: "Myasthenia gravis", side: "Kidney injury, ototoxicity (often permanent)", inter: "Loop diuretics, vancomycin, amphotericin (toxicity)", toxic: "Kidney failure, deafness, neuromuscular block", antidote: "Haemodialysis; calcium for neuromuscular block" },
  { id: "amikacin", names: /amikacin/i, name: "Amikacin", cls: "Aminoglycoside",
    adult: "15 mg/kg IV once a day", adultMax: "1.5 g a day", paed: { mgkg: [15, 20], per: "day", perDay: 1, freq: "once a day", maxDose: 1500 },
    preps: [["Inj 250 mg/ml", 250], ["Inj 100 mg/2 ml (50 mg/ml)", 50]], contra: "Myasthenia gravis", side: "As for gentamicin", inter: "As for gentamicin", toxic: "As for gentamicin", antidote: "Haemodialysis" },
  { id: "ampicillin", names: /\bampicillin/i, name: "Ampicillin", cls: "Penicillin",
    adult: "500 mg–2 g IV every 6 hours", adultMax: "12 g a day (meningitis)", paed: { mgkg: [100, 200], per: "day", perDay: 4, freq: "divided every 6 hours", maxDose: 2000, note: "Meningitis 300–400 mg/kg/day" },
    preps: [["Inj 500 mg in 5 ml (100 mg/ml)", 100]], contra: "Penicillin allergy", side: "Rash, diarrhoea", inter: "Allopurinol (rash), methotrexate", toxic: "Seizures in kidney failure", antidote: "Supportive" },
  { id: "cloxacillin", names: /cloxacillin|flucloxacillin/i, name: "Cloxacillin", cls: "Anti-staphylococcal penicillin",
    adult: "500 mg–1 g every 6 hours", adultMax: "8 g a day IV", paed: { mgkg: [50, 100], per: "day", perDay: 4, freq: "divided every 6 hours", maxDose: 2000 },
    preps: [["Syp 125 mg/5 ml", 25]], contra: "Penicillin allergy", side: "GI upset, cholestatic jaundice (flucloxacillin)", inter: "Methotrexate", toxic: "Low", antidote: "Supportive" },
  { id: "piptaz", names: /piperacillin|tazobactam/i, name: "Piperacillin + tazobactam", cls: "Antipseudomonal penicillin",
    adult: "4.5 g IV every 6–8 hours", adultMax: "18 g a day", paed: { mgkg: [80, 100], per: "dose", freq: "every 6–8 hours (as piperacillin)", perDay: 3, maxDose: 4000 },
    contra: "Penicillin allergy", side: "Diarrhoea, low potassium, kidney injury (with vancomycin), bleeding", inter: "Vancomycin (kidney injury), methotrexate", toxic: "Seizures, bleeding", antidote: "Supportive" },
  { id: "meropenem", names: /meropenem/i, name: "Meropenem", cls: "Carbapenem",
    adult: "1 g IV every 8 hours (2 g in meningitis)", adultMax: "6 g a day", paed: { mgkg: [20, 40], per: "dose", freq: "every 8 hours (40 mg/kg in meningitis)", perDay: 3, maxDose: 2000 },
    contra: "Carbapenem allergy", side: "Diarrhoea, seizures (less than imipenem), raised liver enzymes", inter: "Valproate (level falls sharply)", toxic: "Seizures", antidote: "Supportive" },
  { id: "vancomycin", names: /vancomycin/i, name: "Vancomycin", cls: "Glycopeptide",
    adult: "15–20 mg/kg IV every 8–12 hours over at least 60 minutes", adultMax: "Dose by levels (trough 10–20 mg/L or AUC)", paed: { mgkg: [15, 15], per: "dose", freq: "every 6 hours", perDay: 4, maxDose: 2000 },
    contra: "—", side: "Red-man syndrome with fast infusion, kidney injury, ototoxicity", inter: "Aminoglycosides, piperacillin–tazobactam (kidney)", toxic: "Kidney failure", antidote: "Haemodialysis (high-flux)" },
  { id: "acyclovir", names: /acyclovir|aciclovir/i, name: "Acyclovir", cls: "Antiviral",
    adult: "Zoster 800 mg 5 times a day; HSV encephalitis 10 mg/kg IV every 8 hours", adultMax: "Oral 4 g a day",
    paed: { mgkg: [20, 20], per: "dose", freq: "4 times a day for chickenpox (oral)", perDay: 4, maxDose: 800 }, preps: [["Susp 400 mg/5 ml", 80]],
    contra: "—", side: "Nausea; kidney crystal injury with IV (hydrate well)", inter: "Nephrotoxic drugs", toxic: "Kidney failure, confusion", antidote: "Haemodialysis" },
  { id: "fluconazole", names: /fluconazole/i, name: "Fluconazole", cls: "Azole antifungal",
    adult: "150 mg single (vaginal candida); 200–400 mg a day", adultMax: "800 mg a day", paed: { mgkg: [6, 12], per: "dose", freq: "once a day (6 mg/kg day 1, then 3–6)", perDay: 1, maxDose: 400 },
    preps: [["Susp 50 mg/5 ml", 10]], contra: "With QT drugs like cisapride, pregnancy (high dose)", side: "Nausea, raised liver enzymes, QT prolongation",
    inter: "Warfarin, statins, sulfonylureas, phenytoin (levels rise)", toxic: "Hallucination, paranoia, QT", antidote: "Supportive" },
  { id: "albendazole", names: /albendazole/i, name: "Albendazole", cls: "Anthelmintic",
    adult: "400 mg single dose", adultMax: "Neurocysticercosis 15 mg/kg/day (max 800 mg)", paed: { mgkg: [0, 0], per: "dose", fixed: "1–2 years 200 mg; over 2 years 400 mg, single dose" },
    preps: [["Susp 200 mg/5 ml", 40]], contra: "First trimester of pregnancy", side: "Abdominal pain, raised liver enzymes", inter: "—", toxic: "Low", antidote: "Supportive" },
  { id: "ivermectin", names: /ivermectin/i, name: "Ivermectin", cls: "Anthelmintic / scabies",
    adult: "200 mcg/kg single dose (repeat in 1–2 weeks for scabies)", adultMax: "—", paed: { mgkg: [0.2, 0.2], per: "dose", freq: "single dose", perDay: 1, maxDose: 18, note: "Over 15 kg" },
    contra: "Under 15 kg, pregnancy", side: "Itching, dizziness", inter: "Warfarin", toxic: "Ataxia, coma", antidote: "Supportive" },
  { id: "zinc", names: /\bzinc\b/i, name: "Zinc (diarrhoea)", cls: "Mineral", adult: "20 mg a day", adultMax: "40 mg a day",
    paed: { mgkg: [0, 0], per: "dose", fixed: "Under 6 months 10 mg; 6 months and over 20 mg, once a day for 14 days" }, preps: [["Syp 20 mg/5 ml", 4]],
    contra: "—", side: "Vomiting", inter: "Reduces absorption of quinolones and tetracyclines", toxic: "GI upset; copper deficiency with long use", antidote: "—" },
  { id: "iron", names: /ferrous|iron|ferric/i, name: "Iron (elemental)", cls: "Haematinic",
    adult: "60–120 mg elemental iron a day", adultMax: "200 mg elemental a day", paed: { mgkg: [3, 6], per: "day", perDay: 1, freq: "once or twice a day (elemental iron)", maxDose: 200, note: "Prophylaxis 1–2 mg/kg/day" },
    contra: "Haemochromatosis, thalassaemia without iron deficiency", side: "Constipation, black stools, nausea", inter: "Antacids, PPIs, tetracyclines, quinolones, levothyroxine (space 2 hours)",
    toxic: "Over 20 mg/kg elemental: GI symptoms; over 60 mg/kg: serious (shock, acidosis, liver failure); keep away from children", antidote: "Desferrioxamine" },
  { id: "phenytoin", names: /phenytoin|fosphenytoin/i, name: "Phenytoin", cls: "Antiepileptic",
    adult: "Load 20 mg/kg IV at no more than 50 mg/min; then 100 mg every 8 hours", adultMax: "By levels (10–20 mg/L)",
    paed: { mgkg: [20, 20], per: "dose", freq: "loading dose IV over 20 minutes (no faster than 1 mg/kg/min), then 5–8 mg/kg/day", perDay: 1, maxDose: 1500 },
    preps: [["Inj 50 mg/ml", 50], ["Susp 30 mg/5 ml", 6]], contra: "Heart block, sinus bradycardia (IV)", side: "Ataxia, nystagmus, gum hypertrophy, rash/SJS, purple-glove with IV",
    inter: "Many: warfarin, OCPs (fail), valproate, carbamazepine", toxic: "Over 20 mg/L nystagmus; over 30 ataxia; over 40 lethargy; IV too fast: arrhythmia and hypotension", antidote: "Supportive" },
  { id: "phenobarbitone", names: /phenobarb/i, name: "Phenobarbitone", cls: "Antiepileptic (barbiturate)",
    adult: "Status: 15–20 mg/kg IV; maintenance 60–180 mg at night", adultMax: "By levels", paed: { mgkg: [20, 20], per: "dose", freq: "loading IV, then 3–5 mg/kg/day", perDay: 1, maxDose: 1000 },
    preps: [["Inj 200 mg/ml", 200], ["Syp 20 mg/5 ml", 4]], contra: "Porphyria, severe respiratory depression", side: "Sedation, hyperactivity in children, respiratory depression",
    inter: "Enzyme inducer: OCPs, warfarin, steroids less effective", toxic: "Coma, respiratory depression, hypotension", antidote: "Supportive; urinary alkalinisation, multiple-dose charcoal" },
  { id: "midazolam", names: /midazolam/i, name: "Midazolam", cls: "Benzodiazepine",
    adult: "Seizure 10 mg IM/buccal; sedation 1–2.5 mg IV titrated", adultMax: "Titrate to effect", paed: { mgkg: [0.1, 0.3], per: "dose", freq: "IV 0.1–0.2; buccal/nasal 0.2–0.3 mg/kg", perDay: 1, maxDose: 10 },
    preps: [["Inj 1 mg/ml", 1], ["Inj 5 mg/ml", 5]], contra: "Severe respiratory failure, myasthenia", side: "Respiratory depression, hypotension", inter: "Opioids, alcohol, macrolides and azoles (levels rise)",
    toxic: "Respiratory depression and coma, worse with opioids", antidote: "Flumazenil (caution: seizures)" },
  { id: "diazepam", names: /diazepam/i, name: "Diazepam", cls: "Benzodiazepine",
    adult: "Seizure 10 mg IV or rectal; anxiety 2–5 mg", adultMax: "30 mg a day orally", paed: { mgkg: [0.2, 0.5], per: "dose", freq: "IV 0.2–0.3; rectal 0.5 mg/kg", perDay: 1, maxDose: 10 },
    preps: [["Inj 5 mg/ml", 5]], contra: "Respiratory failure, sleep apnoea", side: "Sedation, falls, respiratory depression", inter: "Opioids, alcohol", toxic: "Coma, respiratory depression", antidote: "Flumazenil (caution)" },
  { id: "morphine", names: /morphine/i, name: "Morphine", cls: "Opioid",
    adult: "2.5–10 mg IV/SC every 4 hours, titrated", adultMax: "Titrate; no fixed maximum in palliative care", paed: { mgkg: [0.05, 0.1], per: "dose", freq: "IV every 4 hours", perDay: 6, maxDose: 10 },
    preps: [["Inj 10 mg/ml", 10]], contra: "Respiratory depression, head injury (without ventilation), paralytic ileus", side: "Nausea, constipation, sedation, respiratory depression, itching",
    inter: "Benzodiazepines, alcohol (respiratory depression)", toxic: "Pinpoint pupils, coma, respiratory depression", antidote: "Naloxone" },
  { id: "tramadol", names: /tramadol/i, name: "Tramadol", cls: "Opioid analgesic",
    adult: "50–100 mg every 6 hours", adultMax: "400 mg a day (300 mg over 75 years; 200 mg in CrCl < 30)", contra: "Under 12 years, epilepsy, with MAOIs",
    side: "Nausea, dizziness, seizures, serotonin syndrome", inter: "SSRIs, linezolid, ondansetron (serotonin); other CNS depressants", toxic: "Seizures, respiratory depression, serotonin syndrome", antidote: "Naloxone (partial); benzodiazepine for seizures" },
  { id: "adrenaline", names: /(?<!nor)adrenaline|(?<!nor)epinephrine/i, name: "Adrenaline", cls: "Catecholamine",
    adult: "Anaphylaxis 0.5 mg IM (1 mg/ml) in thigh; cardiac arrest 1 mg IV (0.1 mg/ml) every 3–5 min", adultMax: "Repeat IM every 5 minutes as needed",
    paed: { mgkg: [0.01, 0.01], per: "dose", freq: "IM 0.01 mg/kg (1 mg/ml) for anaphylaxis; IV 0.01 mg/kg (0.1 mg/ml) in arrest", perDay: 1, maxDose: 0.5, note: "IM max 0.3 mg in children under 12 (0.5 mg over 12)" },
    preps: [["Inj 1 mg/ml (1:1000)", 1], ["Inj 0.1 mg/ml (1:10 000)", 0.1]], contra: "None in anaphylaxis or cardiac arrest", side: "Tachycardia, arrhythmia, hypertension, anxiety",
    inter: "Beta-blockers (resistant), TCAs", toxic: "Arrhythmia, hypertension, pulmonary oedema", antidote: "Supportive" },
  { id: "atropine", names: /atropine/i, name: "Atropine", cls: "Anticholinergic",
    adult: "Bradycardia 0.5–1 mg IV every 3–5 min (max 3 mg); organophosphate poisoning 1–3 mg IV doubling every 5 min until chest is clear", adultMax: "3 mg for bradycardia (no maximum in OP poisoning)",
    paed: { mgkg: [0.02, 0.02], per: "dose", freq: "IV, may repeat once", perDay: 1, maxDose: 0.5, note: "Minimum 0.1 mg" }, preps: [["Inj 0.6 mg/ml", 0.6]],
    contra: "Angle-closure glaucoma (non-emergency)", side: "Dry mouth, tachycardia, urinary retention, delirium", inter: "Other anticholinergics", toxic: "Hot, dry, flushed, delirium, tachycardia", antidote: "Physostigmine (rarely)" },
  { id: "hydrocortisone", names: /hydrocortisone/i, name: "Hydrocortisone", cls: "Corticosteroid",
    adult: "100–200 mg IV; adrenal crisis 100 mg then 50 mg every 6 hours", adultMax: "Depends on the condition", paed: { mgkg: [4, 4], per: "dose", freq: "IV every 6 hours (acute asthma)", perDay: 4, maxDose: 100 },
    preps: [["Inj 100 mg (reconstitute in 2 ml: 50 mg/ml)", 50]], contra: "Systemic fungal infection", side: "High sugar, fluid retention", inter: "As for steroids", toxic: "—", antidote: "—" },
  { id: "calgluc", names: /calcium gluconate/i, name: "Calcium gluconate 10%", cls: "Electrolyte",
    adult: "10–20 ml IV over 10 minutes (hyperkalaemia, hypocalcaemia)", adultMax: "Repeat by ECG and calcium", paed: { mgkg: [50, 100], per: "dose", freq: "IV slowly over 10 minutes (0.5–1 ml/kg)", perDay: 1, maxDose: 2000 },
    preps: [["Inj 10% (100 mg/ml)", 100]], contra: "Digoxin toxicity (caution), never mix with bicarbonate or ceftriaxone", side: "Bradycardia with fast push, tissue necrosis if it leaks", inter: "Digoxin", toxic: "High calcium, arrhythmia", antidote: "—" },
  { id: "magsulph", names: /magnesium sulph/i, name: "Magnesium sulphate", cls: "Electrolyte / anticonvulsant",
    adult: "Eclampsia (Pritchard): 4 g IV over 15–20 min + 10 g IM (5 g each buttock), then 5 g IM every 4 hours; asthma 2 g IV over 20 min", adultMax: "Stop if knee jerk absent, RR < 12, urine < 30 ml/hour",
    paed: { mgkg: [25, 50], per: "dose", freq: "IV over 20 minutes (asthma)", perDay: 1, maxDose: 2000 }, preps: [["Inj 50% (500 mg/ml)", 500]],
    contra: "Myasthenia gravis, heart block", side: "Flushing, hypotension, loss of reflexes", inter: "Nifedipine, neuromuscular blockers", toxic: "Loss of knee jerk (Mg ~10 mEq/L), respiratory arrest (~15), cardiac arrest (> 25)", antidote: "Calcium gluconate 10% 10 ml IV" },
  { id: "kcl", names: /potassium chloride|\bkcl\b/i, name: "Potassium chloride", cls: "Electrolyte",
    adult: "IV no faster than 10 mEq/hour peripheral (20 mEq/hour central with monitoring); max 40 mEq/L in peripheral fluid", adultMax: "Usually 200 mEq a day",
    paed: { mgkg: [0, 0], per: "dose", fixed: "Maintenance 1–2 mEq/kg/day; IV no faster than 0.5 mEq/kg/hour" }, preps: [["Inj 15% (2 mEq/ml)", 2]],
    contra: "High potassium, never as an IV push", side: "Phlebitis, high potassium, arrhythmia", inter: "ACE inhibitors, ARBs, spironolactone", toxic: "Arrhythmia and cardiac arrest (IV push is fatal)", antidote: "Calcium gluconate, insulin–dextrose, salbutamol" },
  { id: "metformin", names: /metformin/i, name: "Metformin", cls: "Biguanide",
    adult: "500 mg once or twice a day with food, increase slowly", adultMax: "2.55 g a day (2 g for SR); max 1 g if eGFR 30–45, stop below 30",
    contra: "eGFR below 30, acidosis, severe liver disease, iodinated contrast with low eGFR", side: "GI upset, B12 deficiency, lactic acidosis (rare)", inter: "Contrast, alcohol", toxic: "Lactic acidosis, low sugar (rare)", antidote: "Haemodialysis" },
  { id: "glimepiride", names: /glimepiride/i, name: "Glimepiride", cls: "Sulfonylurea", adult: "1–4 mg once a day with breakfast", adultMax: "8 mg a day",
    contra: "Type 1 diabetes, severe kidney or liver disease", side: "Low blood sugar, weight gain", inter: "Fluoroquinolones, fluconazole (low sugar), beta-blockers (mask)", toxic: "Prolonged low blood sugar", antidote: "Dextrose; octreotide" },
  { id: "amlodipine", names: /amlodipine/i, name: "Amlodipine", cls: "Calcium-channel blocker", adult: "2.5–10 mg once a day", adultMax: "10 mg a day",
    contra: "Cardiogenic shock, severe aortic stenosis", side: "Ankle swelling, flushing, headache", inter: "Simvastatin (max 20 mg)", toxic: "Severe hypotension, shock", antidote: "Calcium, high-dose insulin, vasopressors" },
  { id: "telmisartan", names: /telmisartan|losartan|olmesartan|valsartan/i, name: "ARB (telmisartan / losartan)", cls: "Angiotensin receptor blocker", adult: "Telmisartan 20–80 mg; losartan 25–100 mg once a day", adultMax: "Telmisartan 80 mg; losartan 100 mg",
    contra: "Pregnancy, bilateral renal artery stenosis, with aliskiren in diabetes", side: "Dizziness, high potassium, kidney function changes", inter: "NSAIDs, potassium, spironolactone, lithium", toxic: "Hypotension", antidote: "Fluids" },
  { id: "enalapril", names: /enalapril|ramipril|lisinopril/i, name: "ACE inhibitor (enalapril / ramipril)", cls: "ACE inhibitor", adult: "Enalapril 2.5–20 mg twice a day; ramipril 2.5–10 mg a day", adultMax: "Enalapril 40 mg; ramipril 10 mg a day",
    contra: "Pregnancy, angioedema history, bilateral renal artery stenosis", side: "Dry cough, high potassium, angioedema", inter: "NSAIDs, potassium, ARBs, lithium", toxic: "Hypotension", antidote: "Fluids; naloxone sometimes used" },
  { id: "metoprolol", names: /metoprolol|atenolol|bisoprolol|propranolol/i, name: "Beta-blocker (metoprolol / atenolol)", cls: "Beta-blocker", adult: "Metoprolol 25–100 mg twice a day; atenolol 25–100 mg a day", adultMax: "Metoprolol 400 mg; atenolol 100 mg a day",
    contra: "Asthma (non-selective), heart block, cardiogenic shock, severe bradycardia", side: "Bradycardia, fatigue, cold hands, masks low sugar", inter: "Verapamil/diltiazem (heart block), clonidine (rebound)", toxic: "Bradycardia, hypotension, shock", antidote: "Glucagon, high-dose insulin, atropine" },
  { id: "atorvastatin", names: /atorvastatin|rosuvastatin|simvastatin/i, name: "Statin (atorvastatin / rosuvastatin)", cls: "HMG-CoA reductase inhibitor", adult: "Atorvastatin 10–80 mg; rosuvastatin 5–40 mg at night", adultMax: "Atorvastatin 80 mg; rosuvastatin 40 mg",
    contra: "Active liver disease, pregnancy, breastfeeding", side: "Muscle pain, raised liver enzymes, rhabdomyolysis (rare)", inter: "Clarithromycin, azoles, gemfibrozil (myopathy)", toxic: "Low acute toxicity", antidote: "Supportive" },
  { id: "warfarin", names: /warfarin|acenocoumarol/i, name: "Warfarin", cls: "Vitamin K antagonist", adult: "By INR (usually 2–3)", adultMax: "By INR",
    contra: "Active bleeding, pregnancy (first trimester and near term)", side: "Bleeding, skin necrosis (rare)", inter: "Very many: metronidazole, cotrimoxazole, fluconazole, macrolides raise INR; rifampicin lowers", toxic: "Bleeding", antidote: "Vitamin K; prothrombin complex concentrate or FFP for serious bleeding" },
  { id: "enoxaparin", names: /enoxaparin/i, name: "Enoxaparin", cls: "Low-molecular-weight heparin", adult: "Prophylaxis 40 mg SC once a day; treatment 1 mg/kg every 12 hours", adultMax: "Treatment 1 mg/kg twice a day (once a day if CrCl < 30)",
    contra: "Active bleeding, HIT, spinal/epidural within 12 hours", side: "Bleeding, bruising, low platelets", inter: "Antiplatelets, NSAIDs", toxic: "Bleeding", antidote: "Protamine (partial)" },
  { id: "heparin", names: /\bheparin/i, name: "Heparin (unfractionated)", cls: "Anticoagulant", adult: "80 units/kg IV bolus then 18 units/kg/hour; adjust by aPTT", adultMax: "By aPTT",
    contra: "Active bleeding, HIT", side: "Bleeding, HIT, high potassium", inter: "Antiplatelets, NSAIDs", toxic: "Bleeding", antidote: "Protamine 1 mg per 100 units given in the last 2–3 hours" },
  { id: "insulin", names: /insulin/i, name: "Insulin (regular)", cls: "Insulin", adult: "DKA: 0.1 unit/kg/hour IV infusion after potassium is over 3.3", adultMax: "By blood sugar",
    contra: "Low blood sugar", side: "Low sugar, low potassium", inter: "Beta-blockers mask low sugar", toxic: "Severe low blood sugar, low potassium", antidote: "Dextrose (25–50 ml of 50% IV, or 10% 2–5 ml/kg in a child); glucagon" },
  { id: "nitroglycerin", names: /nitroglycerin|glyceryl trinitrate|\bntg\b/i, name: "Nitroglycerin (GTN)", cls: "Nitrate", adult: "SL 0.4–0.5 mg; IV 5–200 mcg/min", adultMax: "200 mcg/min IV",
    contra: "Sildenafil/tadalafil in last 24–48 hours, SBP < 90, RV infarct", side: "Headache, hypotension", inter: "PDE-5 inhibitors (severe hypotension)", toxic: "Hypotension, methaemoglobinaemia", antidote: "Methylene blue for methaemoglobinaemia" },
  { id: "dopamine", names: /\bdopamine/i, name: "Dopamine", cls: "Inotrope / vasopressor", adult: "2–20 mcg/kg/min IV infusion", adultMax: "20 mcg/kg/min", contra: "Phaeochromocytoma, uncorrected tachyarrhythmia",
    side: "Tachyarrhythmia, tissue necrosis if it leaks (use a central line if possible)", inter: "MAOIs", toxic: "Arrhythmia, hypertension", antidote: "Phentolamine for extravasation" },
  { id: "dobutamine", names: /dobutamine/i, name: "Dobutamine", cls: "Inotrope", adult: "2–20 mcg/kg/min IV infusion", adultMax: "20 mcg/kg/min (up to 40 in rare cases)", contra: "Hypertrophic obstructive cardiomyopathy",
    side: "Tachycardia, arrhythmia, hypotension", inter: "Beta-blockers", toxic: "Arrhythmia", antidote: "Supportive" },
  { id: "noradrenaline", names: /noradrenaline|norepinephrine/i, name: "Noradrenaline", cls: "Vasopressor", adult: "0.05–1 mcg/kg/min IV infusion via a central line", adultMax: "Titrate to MAP 65", contra: "Hypovolaemia not corrected",
    side: "Peripheral ischaemia, arrhythmia, tissue necrosis if it leaks", inter: "MAOIs, linezolid", toxic: "Severe hypertension, ischaemia", antidote: "Phentolamine for extravasation" },
];
export function coreFor(name) { const n = String(name || ""); return DRUG_CORE.find((d) => d.name && d.names.test(n)) || null; }
export function corePublic(d) { if (!d) return null; const { names, ...rest } = d; return rest; }

const LABEL_FULL = [
  ["dose", ["dosage_and_administration"]], ["paed", ["pediatric_use"]], ["contra", ["contraindications"]], ["warn", ["boxed_warning", "warnings_and_cautions", "warnings"]],
  ["inter", ["drug_interactions"]], ["adverse", ["adverse_reactions"]], ["over", ["overdosage"]], ["preg", ["pregnancy", "pregnancy_or_breast_feeding", "lactation"]], ["special", ["use_in_specific_populations"]],
];
/** Long sections of the US FDA label for one ingredient (for the AI monograph). */
export async function fdaLabelText(env, ingredient) {
  const key = env.OPENFDA_API_KEY ? `&api_key=${encodeURIComponent(env.OPENFDA_API_KEY)}` : "";
  const name = usName(ingredient);
  const q = (field) => `https://api.fda.gov/drug/label.json?search=${field}:%22${encodeURIComponent(name)}%22${key}&limit=5`;
  let j = await getJson(q("openfda.generic_name"));
  if (!j?.results?.length) j = await getJson(q("openfda.substance_name"));
  const list = (j?.results || []).sort((a, b) => (b.openfda?.product_type?.[0] === "HUMAN PRESCRIPTION DRUG" ? 1 : 0) - (a.openfda?.product_type?.[0] === "HUMAN PRESCRIPTION DRUG" ? 1 : 0) || LABEL_FULL.filter(([, f]) => f.some((x) => b[x])).length - LABEL_FULL.filter(([, f]) => f.some((x) => a[x])).length);
  const r = list[0];
  if (!r) return null;
  const out = {};
  for (const [id, fields] of LABEL_FULL) { const f = fields.find((x) => r[x]); if (f) out[id] = clip(r[f], id === "dose" || id === "inter" || id === "adverse" ? 2500 : 1500); }
  return { ingredient: name, sections: out, updated: r.effective_time || "" };
}
