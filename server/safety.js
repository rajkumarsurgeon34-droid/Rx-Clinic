// Rx Clinic: allergy safety rules, used by the server and (as data) by the web prescription screens.
// The server refuses a medicine that directly matches a recorded allergy unless the doctor gives a reason.

/** Common Indian brand names, so "Augmentin" is checked as amoxicillin. */
export const BRANDS = {
  augmentin: "amoxicillin clavulanate", moxikind: "amoxicillin clavulanate", clavam: "amoxicillin clavulanate", mox: "amoxicillin", novamox: "amoxicillin", megapen: "ampicillin cloxacillin", ampiclox: "ampicillin cloxacillin",
  piptaz: "piperacillin tazobactam", zosyn: "piperacillin tazobactam", tazact: "piperacillin tazobactam", penidure: "benzathine penicillin",
  taxim: "cefotaxime", monocef: "ceftriaxone", zifi: "cefixime", cefix: "cefixime", ceftum: "cefuroxime", magnex: "cefoperazone sulbactam", sporidex: "cephalexin",
  septran: "cotrimoxazole", bactrim: "cotrimoxazole", ciplox: "ciprofloxacin", cifran: "ciprofloxacin", levoflox: "levofloxacin", zanocin: "ofloxacin", oflox: "ofloxacin",
  azithral: "azithromycin", azee: "azithromycin", althrocin: "erythromycin", flagyl: "metronidazole", metrogyl: "metronidazole",
  brufen: "ibuprofen", combiflam: "ibuprofen paracetamol", voveran: "diclofenac", dynapar: "diclofenac", zerodol: "aceclofenac", hifenac: "aceclofenac", ecosprin: "aspirin", disprin: "aspirin", meftal: "mefenamic acid", nise: "nimesulide", ketanov: "ketorolac",
  ultracet: "tramadol paracetamol", dolo: "paracetamol", calpol: "paracetamol", crocin: "paracetamol", xylocaine: "lignocaine", tegretol: "carbamazepine", eptoin: "phenytoin",
};

/** [id, words in the allergy note, medicines that directly match, medicines with a possible cross-reaction, name shown] (regular expression sources) */
export const ALLERGY_GROUPS = [
  ["pen", "penicillin|cillin\\b|clavulan", "cillin\\b|penicillin|clavulan", "\\bcef|\\bceph|penem\\b", "Penicillin"],
  ["ceph", "\\bcef|\\bceph", "\\bcef|\\bceph", "cillin\\b|penicillin|penem\\b", "Cephalosporin"],
  ["carba", "penem\\b|carbapenem", "penem\\b", "cillin\\b|penicillin|\\bcef|\\bceph", "Carbapenem"],
  ["sulfa", "sulfa|sulpha|sulfon|sulphon|cotrimox|co-trimox|trimethoprim", "sulfa|sulpha|cotrimox|co-trimox|trimethoprim", "", "Sulfa"],
  ["nsaid", "nsaid|pain ?killer|aspirin|acetylsalicylic|ibuprofen|\\w*fenac\\b|naproxen|ketorolac|piroxicam|coxib|mefenamic|indomethacin|nimesulide", "aspirin|acetylsalicylic|ibuprofen|\\w*fenac\\b|naproxen|ketorolac|piroxicam|coxib|mefenamic|indomethacin|nimesulide", "", "NSAID / aspirin"],
  ["quin", "quinolone|floxacin", "floxacin", "", "Fluoroquinolone"],
  ["macro", "macrolide|thromycin|roxithro", "thromycin|roxithro", "", "Macrolide"],
  ["tetra", "cycline\\b", "cycline\\b", "", "Tetracycline"],
  ["amino", "aminoglycoside|gentamicin|amikacin|tobramycin|streptomycin", "gentamicin|amikacin|tobramycin|streptomycin", "", "Aminoglycoside"],
  ["nida", "nidazole", "nidazole", "", "Metronidazole group"],
  ["opioid", "opioid|opiate|morphine|codeine|tramadol|fentanyl|pethidine", "morphine|codeine", "tramadol|tapentadol|fentanyl|pethidine|buprenorphine|pentazocine", "Opioid"],
  ["local", "lignocaine|lidocaine|bupivacaine|local an", "lignocaine|lidocaine|bupivacaine|ropivacaine", "", "Local anaesthetic"],
  ["aed", "phenytoin|carbamazepine|oxcarbazepine|phenobarb|lamotrigine", "phenytoin|carbamazepine|oxcarbazepine|phenobarb", "lamotrigine", "Aromatic antiepileptic"],
  ["acei", "ace inhib|\\w+pril\\b", "\\w+pril\\b", "", "ACE inhibitor"],
  ["contrast", "contrast|iohexol|iopamidol", "contrast|iohexol|iopamidol", "", "Contrast"],
];

const NOT_ALLERGY = /^(nil|none|no|na|n\/a|nka|nkda|not known|not asked|not assessed|unknown|denies|-+|–|no\s+(known\s+)?((drug|food|medicine)\s+)*(allerg\w*|reactions?)(\s+(known|recorded|reported))?)$/;
const COMMON = new Set("tablet tablets capsule capsules syrup injection suspension cream ointment drops sodium potassium chloride hydrochloride phosphate sulphate sulfate maleate acid forte plus with allergic allergy allergies drugs medicine reaction rash severe".split(" "));

/** Lower case, with the generic name added after any brand name. */
export function canonDrug(t) {
  return String(t || "").toLowerCase().replace(/[a-z]+/g, (w) => (Object.hasOwn(BRANDS, w) ? w + " " + BRANDS[w] : w));
}
/** Joins allergy notes from different places and drops "nil", "no known allergy" and the like. */
export function allergyNotes(...parts) {
  const out = [];
  for (const p of parts.flat()) for (const s of String(p || "").split(/[;,\n]|\.\s|\.$/)) {
    const x = s.trim(), low = x.toLowerCase();
    if (!x || NOT_ALLERGY.test(low) || /\b(not allergic|no allergy to|tolerates)\b/.test(low)) continue;
    if (!out.some((o) => o.toLowerCase() === low)) out.push(x);
  }
  return out.join("; ");
}
/** Compares one medicine with the allergy notes: [{ level: "direct" | "cross", msg }]. */
export function allergyHits(name, notes) {
  const al = canonDrug(allergyNotes(notes)), g = canonDrug(name);
  if (!al || !g.trim()) return [];
  for (const [, inNote, direct, , label] of ALLERGY_GROUPS)
    if (new RegExp(inNote).test(al) && new RegExp(direct).test(g)) return [{ level: "direct", msg: `${name}: recorded allergy "${allergyNotes(notes)}" (${label} group).` }];
  const word = (g.match(/[a-z]{5,}/g) || []).find((w) => !COMMON.has(w) && new RegExp("\\b" + w + "\\b").test(al));
  if (word) return [{ level: "direct", msg: `${name}: recorded allergy "${allergyNotes(notes)}".` }];
  for (const [, inNote, , cross, label] of ALLERGY_GROUPS)
    if (cross && new RegExp(inNote).test(al) && new RegExp(cross).test(g)) return [{ level: "cross", msg: `${name}: possible cross-reaction with the recorded ${label.toLowerCase()} allergy.` }];
  return [];
}
