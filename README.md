# Rx Clinic

AI-assisted hospital app for Android by ShazVerse Technologies: appointment booking, in-app video teleconsultation, and (in the next stages) OPD consults, ward records, lab, pharmacy and AI review calls.

Video calls are built in, using the same engine as **SRK Meet** (LiveKit): the doctor is the host, the patient waits in a waiting room until the doctor admits them. Mute, camera flip, chat, reactions and screen sharing all work inside Rx Clinic.

## What's in this version

- **Patient check-in:** an AI interview takes the history one question at a time in English, Tamil or Hindi, reads each question aloud, and sends an English case sheet to the doctor. The patient gets a token number.
- **Patient booking:** book a clinic visit or a video teleconsult (15-minute slots, next 7 days), keep a list of bookings on the phone, and **Join video call** at the booked time.
- **Doctor OPD:** the day's checked-in patients; case sheet with history, vitals and examination; AI-suggested investigations, differential and provisional diagnosis; AI analysis of typed results; AI treatment suggestions (surgical plan, medicines, advice, referrals, review date); an editable prescription that can be saved and shared.
- **Doctor appointments:** **Start video call** for teleconsults, admit the patient from the waiting room, and mark visits arrived, completed, no-show or cancelled.
- **AI reads reports:** the doctor picks a report photo or PDF (app: case sheet → Investigation results; HMIS: Results → Read with AI). It is saved to the patient's record and the AI (OpenAI) copies the values, flags abnormal and critical ones, and suggests a diagnosis and further tests. Always check against the original.
- **Voice check-in in six languages:** English, Tamil, Hindi, Telugu, Kannada, Malayalam. Questions are read aloud and the patient can tap the mic to speak the answer.
- **Post-op orders with AI:** in the theatre record, *Suggest with AI* fills fluids, antibiotics, analgesia, drains, mobilisation, diet and investigations from the operation notes and allergy, for the surgeon to edit.
- **Patient-data guard (OpenMed):** before any text goes to the AI, names, places, phone, Aadhaar, Patient ID and hospital numbers are swapped for placeholders like `[NAME_1]`, and put back in the AI's answer. The [OpenMed](https://github.com/maziyarpanahi/openmed) model (≈70 MB, downloaded once) runs on the doctor's phone or computer, so the note is never sent anywhere to be checked. The server also strips phone, Aadhaar, Patient ID, e-mail and "Mr./Mrs. Name" from every AI call as a safety net. Tap 🛡️ in the HMIS top bar to see its status or switch it off. Report photos/PDFs go to the AI as images, so names printed on them are not hidden.
- **Emergency (from Danphe EMR):** emergency register with Red / Yellow / Green / Black triage, vitals and GCS, medico-legal (MLC) flag, unknown patients, *AI first-hour plan* for the doctor, register the patient, admit straight to a bed, printable emergency record.
- **General store (from Danphe EMR):** non-pharmacy items (linen, consumables, stationery, housekeeping…), receive and stock-count, low-stock alerts, requisitions from any department, issue or part-issue by the store keeper (Billing / Admin), stock ledger.
- **Medical records (from Danphe EMR):** ICD-10 coding of every discharged admission (with *Suggest codes with AI*), MRD file number and outcome, birth register with a printable birth report, death register with a Form 4-style cause-of-death certificate (doctors only).
- **SRK Bot and hospital chat:** a round **SRK** button on every HMIS screen (web and app). *SRK Bot* is a private AI assistant for each staff login (drug doses, notes, letters, how to use Rx Clinic); patient identifiers are removed before anything goes to the AI. *Hospital chat* is one shared chat room for everyone at the institution, with an unread count on the button; start a message with **@SRK** to have SRK Bot answer in the room. Messages are kept for 30 days; people can delete their own, and the admin can delete any.
- **More SRK Bots:** an **Ask** button on the patient portal (`/me`) and an **Ask SRK Bot** card in the app's patient section explain the patient's own medicines, reports and review date (when signed in), clinic timings and booking, in the patient's language, with emergency advice to call 108. It never diagnoses or changes medicines. The public website (`/home`) has an **Ask SRK Bot** button for visitors (features, plans, free trial). In the HMIS, SRK Bot is also in the top menu, and inside a case sheet a **This patient** tab answers questions about the open case, with names and numbers removed first.
- **Normal values and results comparison:** standard Indian adult reference ranges for about 85 lab tests (with women's ranges, critical limits and unit conversion). The Results tab collects the patient's values from typed lab results, report files read with AI and values the doctor adds, flags each one low, high or critical against normal, and **Interpret with AI** gives patterns, likely diagnoses and further tests. X-ray and scan images can be uploaded as photos or as uncompressed DICOM exported from a PACS (converted in the browser); the AI reads the image against normal anatomy and normal measurements and gives findings, a normal-vs-patient table, differentials and a suggested diagnosis with its limits.
- **CT and MRI:** **Open CT / MRI** in the Results tab loads a whole series on the device (many DICOM files, a PACS-exported folder, a multi-frame DICOM, a scan video or a set of slice images): scroll or play it, CT window presets (brain, subdural, stroke, lung, mediastinum, abdomen, liver, bone), mark key slices. **Read with AI** sends the marked slices, or 16 evenly spaced ones, as labelled grids (chest CT in both lung and mediastinal windows); the AI reads them as a series against normal anatomy and names the slices for each finding. Only the grids are uploaded and kept with the patient's files.
- **All results together and final diagnosis:** microbiology, serology and clinical-pathology tests (cultures, Gram stain, AFB, CBNAAT, dengue, malaria, Widal, HIV, HBsAg, HCV, VDRL, urine and stool tests) are compared with their expected normal result alongside the numeric ranges, each labelled haematology, biochemistry, serology, microbiology or clinical pathology; pathology, microbiology and radiology reports are listed with them. In **AI support**, **Analyse everything and give the final diagnosis** brings together symptoms, signs, vitals, every result vs normal, all reports and AI image readings: system-by-system analysis, correlation, what doesn't fit, what's missing, the final diagnosis with ICD-10 and its proof, other diagnoses, alternatives excluded, urgent steps and full management (medicines with dose, frequency, food timing and duration, surgery, monitoring, referral, diet, lifestyle, follow-up) and a patient explanation.
- **Second opinion (from SRK Agents):** in **AI support**, *Challenge this diagnosis* has one AI argue against the working diagnosis (points against it, can't-miss diagnoses to rule out, findings that don't fit, missing history or examination) and a second AI judge both sides: keep, revise or not settled yet, with its confidence, the tests that would settle it (tick and order) and safety-net advice. Saved with the visit.
- **Patient leaflet (from SRK Agents):** in **AI support**, *Write leaflet* makes simple advice for this patient's diagnosis in English, Tamil or both: what the condition is, treatment, diet, activity, medicines (no doses: "take exactly as written"), warning signs with 108, and follow-up. Print it on the letterhead or send it on WhatsApp. Saved with the visit.
- **Surgical extras:** pre-op fitness (ASA, Mallampati, RCRI cardiac risk, investigation checklist, physician/cardiology/anaesthesia fitness, AI risk review), 20 operation-note templates, a post-op day tracker (drain, wound, mobilisation, diet, bowels) with AI recovery review, and an AI discharge summary that reads the whole admission.
- **Drug safety:** every prescription is checked live for interactions, allergy cross-reactions, duplicates, kidney (eGFR) and potassium, liver disease, pregnancy, child weight-based doses and elderly (Beers) risks, with an AI pharmacist check and a warning before sending.
- **Body diagram:** tap the front or back figure to mark pain, swelling, wounds, scars and more; the site (e.g. right hypochondrium) is named automatically; printable.
- **Voice note:** the doctor speaks the case (Tamil, English or mixed); it is transcribed and AI fills the case sheet, vitals and prescription.
- **Health card ID and private reports:** every patient gets a unique health card ID (RXH-XXXX-XXXXX) made from a protected hash of the Aadhaar (or mobile and name). Patients open their reports, discharge summaries and prescriptions at /me with the ID or mobile and a one-time code by SMS (MSG91 or Twilio), WhatsApp or email (Resend).
- **WhatsApp for patients:** send the prescription, "reports ready" and the discharge summary with a secure link to the reports.
- **Insurance eligibility:** CMCHIS, PM-JAY (including 70+ Vay Vandana), the Tamil Nadu elderly scheme, CGHS/ECHS/ESI and 25 private insurers with TPAs; documents to bring, official links, and AI-drafted pre-authorisation notes.
- **ABHA:** record the ABHA number and address on the patient and print it. Live ABDM linking needs NHA registration (HFR, HPR, sandbox client ID/secret as ABDM_CLIENT_ID and ABDM_CLIENT_SECRET).
- **Printed prescription and reports:** letterhead with doctor's registration, Tamil dosing line under each medicine, and a QR code that opens the patient's reports.
- **Look and feel:** one Rx Clinic identity (℞ mark, teal and coral, same on the app, web, patient page and prints), dark mode and large text (◐ button), the doctor's **Today** screen (who is waiting, critical results, theatre list, reviews due, pending reports, inpatients to watch) and a **patient timeline** of every visit, test, scan, prescription, admission and operation with trend graphs (Hb, sugar, HbA1c, creatinine, BP, weight).
- **Drugs:** a drug list of everything in the pharmacy plus a hand-checked reference of 60+ common medicines (adult dose, maximum dose, child mg/kg, preparations, contraindications, side effects, interactions, toxic dose and antidote), and a full monograph for any medicine (AI summary of the US FDA label, saved for 60 days). Calculators: child dose by weight with ml and drops, IV drip rate in drops per minute, Holliday–Segar maintenance and deficit, WHO Plan C, Parkland burns formula, continuous IV infusions (mcg/kg/min, mg/kg/hr, units/hr → mg per ml, ml/hour and drops per minute) and intermittent IV doses. The phone app's prescription also has medicine search (RxNorm), an allergy check and FDA label info.
- **Referral letter:** from the OPD visit or the admission, pre-filled from the history, examination, body diagram, investigations, diagnosis and treatment; reason, referral centre (remembered for next time), referring doctor and date; AI can rewrite it; print on the letterhead or send on WhatsApp.
- **Plans:** Bronze, Silver, Gold, Platinum at ₹1,000 per doctor login per month (GST extra).

## How it fits together

```
Rx Clinic app ──(booking, sign-in, video pass)──▶ Rx Clinic server (Cloudflare Worker + D1, reports in R2)
Rx Clinic app ◀══════════ live audio / video / chat ══════════▶ LiveKit Cloud (shared with SRK Meet)
Rx Clinic server ──(AI prompts, identifiers removed)──▶ OpenAI / Claude
Doctor's phone or browser: OpenMed patient-data guard (on-device) before every AI prompt
```

## Setup (one time)

### 1. Database (Cloudflare D1, free)
Nothing to do: the first deploy creates the D1 database `rxclinic-db` and links it to the worker. Tables are created automatically on first use.

### 1b. Report storage (Cloudflare R2, free 10 GB)
Lab and scan photos/PDFs are kept in R2 so they don't fill the 1 GB D1 database.
In the Cloudflare dashboard open **R2 Object Storage → Enable R2** (it asks for a card; the first 10 GB a month are free).
The next deploy creates the bucket `rxclinic-files` and links it as `FILES`. Reports can then be up to 5 MB,
and older reports saved in D1 move into R2 the first time they are opened. `/status` shows `"files": "r2"`.

### 1c. Nightly database backup (GitHub Actions → R2)
Every night at 03:00 IST the **Nightly database backup** workflow exports `rxclinic-db` into the private
bucket at `rxclinic-files/backups/db-day-DD.sql.gz` (one per day of the month, so ~31 days are kept).
Add two repository secrets once: `CLOUDFLARE_API_TOKEN` (D1: Edit + Workers R2 Storage: Edit) and
`CLOUDFLARE_ACCOUNT_ID`. Restore steps are at the top of `.github/workflows/backup-db.yml`.

### 2. The Rx Clinic server (Cloudflare Worker)
1. **Workers & Pages → Create → Import a repository →** this repo, worker name `rx-clinic` (leave the root directory as `/`).
2. In the worker's **Settings → Variables and Secrets**, add Secrets:
   - `LIVEKIT_API_SECRET`: the same LiveKit API secret SRK Meet uses
   - `ANTHROPIC_API_KEY`: your Claude API key (for the AI features), **or** `OPENAI_API_KEY` for OpenAI. If both are set, Claude is used.
3. Open `https://rx-clinic.<your-subdomain>.workers.dev`. You should see `"database": true, "video": true`.

Optional secrets (same place):
   - `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM`: automatic **review reminder calls**. Every day at 10 am the patients whose review is tomorrow get a phone call in their language (English, Tamil, Hindi, Telugu, Kannada, Malayalam): press 1 = coming, 2 = need another date (goes to the call-back list), 3 = repeat. Staff can also press **Call now** on the Follow-ups page. Without Twilio, a WhatsApp reminder is sent if `WHATSAPP_TOKEN` and `WHATSAPP_PHONE_ID` are set. The admin can switch this off in the app (Admin).
   - `OWNER_CODE`: ShazVerse's code. When set, changing the clinic's plan or licence date needs it, so a clinic can't upgrade itself.
   - `PUBLIC_URL`: only if the worker address is not `https://rx-clinic.rajkumarsurgeon34.workers.dev` (used for the call webhooks).

`LIVEKIT_URL` and `LIVEKIT_API_KEY` are already set in `wrangler.toml` (at the top of the repo) (same LiveKit project as SRK Meet).

### 3. The APK
Every push to `main` that changes the app builds a **signed release** `Rx-Clinic.apk`; download it from **Releases** (or Actions → Build APK → Run workflow). Pull requests only check that the app compiles.
To sign with your own private key instead of the fixed key in `keystore/` (which is public), add the repository secrets `RX_KEYSTORE_BASE64`, `RX_KEYSTORE_PASSWORD`, `RX_KEY_ALIAS` and `RX_KEY_PASSWORD`. Changing the key means uninstalling the old app once.
If your worker address is not `https://rx-clinic.rajkumarsurgeon34.workers.dev`, either add a repository variable `RX_CLINIC_SERVER_URL`, or change it in the app under ⚙️ Settings.

## Logins

**Staff** sign in with a username and password. The admin creates one login per person, so a clinic can have several doctors, nurses, pharmacists, lab and diagnostics staff, each with their own password.

1. First sign-in: username `admin`, password `admin123`. The app makes you choose a new password at once.
2. Admin → Staff logins → Add login: name, username, role (Doctor, Nursing staff, Pharmacy, Lab, Diagnostics, Admin), starting password. Doctors also get qualification and registration number for prescriptions.
3. Each person signs in and sets their own password. The admin can reset a password or disable a login; that signs the person out everywhere.

Five wrong passwords lock a login for 15 minutes. The old PIN sign-in (app 0.5) is switched off. A new login can do nothing until its owner sets their own password (in the app and on the website).

**Patients** get a Patient ID (RX100001, RX100002, …) linked to their mobile number and/or Aadhaar:
- Register themselves in the app (Patient → Register / sign in) and sign in with Patient ID, mobile or Aadhaar plus password.
- Or the reception registers them (Nursing → Patients, or Doctor → Patient records) and can set an app password.
- Check-in links the visit to their ID automatically (same name + mobile), or makes a new ID for a first visit.
- Aadhaar is checked (Verhoeff checksum) and never stored in full: only a keyed hash for lookup and the last 4 digits.
- Family members can share one mobile number; each gets their own Patient ID.

## Privacy

Patient records live in your own Cloudflare D1 database, and video goes through your own LiveKit project. Only use example patients until consent, access control and data-protection review (DPDP Act) are complete.

## Patient-data guard (OpenMed)

`/openmed-guard` holds the source; the built file `server/public/openmed/guard.js` is served by the worker as a static file
(`[assets]` in `wrangler.toml`). To rebuild after changing it: `cd openmed-guard && npm install --ignore-scripts && npm run build`, then commit.
OpenMed is Apache-2.0 (Copyright Maziyar Panahi); see `server/public/openmed/NOTICE.txt`. It is a privacy helper, not a guarantee: doctors should still avoid typing patient identifiers into free-text notes where they are not needed.

## Credits

The Emergency, General store and Medical records modules follow the design of [Danphe EMR](https://github.com/opensource-emr/hospital-management-emr) (MIT licence). They were written fresh for Rx Clinic; no Danphe code is included.

## Safety rules in the server

- **Allergy stop:** a medicine that matches a recorded allergy (patient flag or check-in history) is not sent to the pharmacy or added to an inpatient chart until the doctor gives a reason. The reason is kept. Rules and Indian brand names are in `server/safety.js`.
- **Earlier versions are kept:** issued prescriptions, reports, final discharge summaries, birth, death and emergency records. Doctors open them with **Earlier versions**.
- **Critical results** stay at the top of the doctor's screen until confirmed.
- **Saving together:** each record has a version number, so two people saving at once do not erase each other.
- **Sign-in codes** open only the records that carry the mobile or email the code was sent to.

Tests: `node --experimental-sqlite --test server/test/safety.test.mjs` (invented patients, temporary database).
