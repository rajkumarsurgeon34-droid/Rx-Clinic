package com.shazverse.rxclinic.ui

import android.content.Intent
import android.net.Uri
import android.util.Base64
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.shazverse.rxclinic.Api
import com.shazverse.rxclinic.call.CallViewModel
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.time.LocalDate

/** The sections of the referral letter, in print order (same as the HMIS referral tab). */
internal val REF_SECTIONS = listOf(
    "reason" to "Reason for referral", "history" to "History (complaints and history of present illness)",
    "past" to "Past history, medicines and allergy", "exam" to "Examination findings", "vitals" to "Vitals at referral",
    "invest" to "Investigations done", "dx" to "Provisional diagnosis", "treat" to "Treatment given", "condition" to "Condition at referral",
)
private val URGENCY = listOf("Routine", "Urgent", "Emergency")
private val TRANSPORT = listOf("Own vehicle", "Hospital ambulance", "108 ambulance", "Ambulance with doctor", "Ambulance with nurse")

/**
 * Full referral letter from the OPD case sheet: [prefill] carries history, past, exam, vitals, invest, dx and treat.
 * Saved to the visit (so it shows in the HMIS referral tab too), printed / saved as PDF, or saved as a Word file.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ReferralDialog(vm: CallViewModel, session: String, patient: JSONObject, visitId: String, prefill: Map<String, String>, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val api = remember { Api(vm.prefs.serverUrl) }
    val f = remember {
        mutableStateMapOf<String, String>().apply {
            putAll(prefill)
            put("date", LocalDate.now().toString()); put("urgency", "Routine"); put("docs", "Reports, films/CD, prescription")
            put("refDoctor", vm.prefs.doctorName); put("refQual", vm.prefs.staffQual); put("refReg", vm.prefs.staffReg)
            put("refPhone", runCatching { JSONObject(vm.prefs.clinicJson).optString("phone") }.getOrDefault(""))
        }
    }
    val centres = remember { mutableStateListOf<JSONObject>() }
    var err by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf("") }
    var undo by remember { mutableStateOf<Map<String, String>?>(null) }

    LaunchedEffect(Unit) {
        runCatching { api.call("/api/referral/centres", JSONObject().put("session", session)).objs("centres") }.getOrNull()?.let { centres.clear(); centres.addAll(it) }
    }
    fun check(): Boolean {
        err = when { f["centre"].isNullOrBlank() -> "Enter the referral centre"; f["reason"].isNullOrBlank() -> "Enter the reason for referral"; else -> null }
        return err == null
    }
    fun json(): JSONObject = JSONObject().apply { f.forEach { (k, v) -> put(k, v) } }
    suspend fun save() {
        if (visitId.isNotBlank()) api.call("/api/referral/save", JSONObject().put("session", session).put("visitId", visitId).put("referral", json()))
    }
    fun html() = referralHtml(vm.prefs, patient, f)

    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(Modifier.fillMaxSize().background(Ui.Bg)) {
            TopBar("Referral letter", onDismiss)
            Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).imePadding().padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("${patient.str("name")} · ${patient.str("age")} ${patient.str("sex")} · ${patient.str("id")}", color = Ui.Muted, fontSize = 13.sp)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(f["date"].orEmpty(), { f["date"] = it.take(10) }, label = { Text("Referral date") }, singleLine = true, modifier = Modifier.weight(1f))
                }
                Text("Urgency", color = Ui.Muted, fontSize = 12.sp)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) { URGENCY.forEach { u -> Choice(u, f["urgency"] == u) { f["urgency"] = u } } }
                Text("Referral centre", fontWeight = FontWeight.Bold, color = Ui.Teal)
                RField(f, "centre", "Hospital (e.g. Government Rajaji Hospital, Madurai)")
                if (centres.isNotEmpty() && f["centre"].orEmpty().length < 40) {
                    val q = f["centre"].orEmpty().lowercase()
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        centres.filter { q.isBlank() || it.str("name").lowercase().contains(q) }.take(6).forEach { c ->
                            Choice(c.str("name"), false) {
                                f["centre"] = c.str("name"); if (f["dept"].isNullOrBlank()) f["dept"] = c.str("dept")
                                if (f["centrePhone"].isNullOrBlank()) f["centrePhone"] = c.str("phone"); if (f["centreAddress"].isNullOrBlank()) f["centreAddress"] = c.str("address")
                            }
                        }
                    }
                }
                RField(f, "dept", "Department / speciality"); RField(f, "toDoctor", "To doctor (optional)")
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(f["centrePhone"].orEmpty(), { f["centrePhone"] = it.take(20) }, label = { Text("Centre phone") }, singleLine = true, modifier = Modifier.weight(1f))
                    OutlinedTextField(f["centreAddress"].orEmpty(), { f["centreAddress"] = it.take(200) }, label = { Text("Address / city") }, singleLine = true, modifier = Modifier.weight(1f))
                }
                Text("Clinical details (filled in from the case sheet)", fontWeight = FontWeight.Bold, color = Ui.Teal)
                REF_SECTIONS.forEach { (k, l) -> RField(f, k, l, if (k in setOf("history", "exam", "invest", "treat")) 4 else if (k == "vitals" || k == "condition") 1 else 2) }
                OutlinedButton(enabled = busy.isEmpty(), onClick = {
                    busy = "ai"; err = null
                    scope.launch {
                        try {
                            val prompt = "You are a doctor in India writing a referral letter to another hospital. Use only the facts below; do not invent findings or results. Be concise and clinical. " +
                                "Referral to: ${listOf(f["dept"], f["centre"]).filter { !it.isNullOrBlank() }.joinToString(", ")}. Urgency: ${f["urgency"]}.\n" +
                                "Patient: ${patient.str("age")} y ${patient.str("sex")}.\n" + REF_SECTIONS.joinToString("\n") { (k, l) -> "$l: ${f[k].orEmpty()}" } +
                                "\nReply ONLY JSON {\"reason\":\"\",\"history\":\"\",\"past\":\"\",\"exam\":\"\",\"invest\":\"key results, abnormal first\",\"dx\":\"\",\"treat\":\"\",\"condition\":\"\",\"questions\":[\"what we would like the receiving team to do\"]}"
                            val j = api.aiJson(session, prompt, listOf(patient.str("name")))
                            undo = REF_SECTIONS.associate { (k, _) -> k to f[k].orEmpty() }
                            REF_SECTIONS.forEach { (k, _) -> j.str(k).takeIf { it.isNotBlank() }?.let { f[k] = it } }
                            j.strs("questions").filter { it.isNotBlank() }.takeIf { it.isNotEmpty() }?.let { f["reason"] = f["reason"].orEmpty().trim() + "\nRequest: " + it.joinToString("; ") }
                        } catch (e: Exception) { err = e.message }
                        busy = ""
                    }
                }, modifier = Modifier.fillMaxWidth()) { Text(if (busy == "ai") "Writing…" else "Write with AI") }
                undo?.let { u -> Text("AI rewrote the clinical details. Check every section.", color = Ui.Ai, fontSize = 13.sp)
                    OutlinedButton(onClick = { u.forEach { (k, v) -> f[k] = v }; undo = null }) { Text("Undo AI") } }
                Text("Transfer", fontWeight = FontWeight.Bold, color = Ui.Teal)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) { TRANSPORT.forEach { t -> Choice(t, f["transport"] == t) { f["transport"] = if (f["transport"] == t) "" else t } } }
                RField(f, "escort", "Escort / attender"); RField(f, "docs", "Documents sent")
                Text("Referring doctor", fontWeight = FontWeight.Bold, color = Ui.Teal)
                RField(f, "refDoctor", "Name")
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(f["refQual"].orEmpty(), { f["refQual"] = it.take(80) }, label = { Text("Qualification") }, singleLine = true, modifier = Modifier.weight(1f))
                    OutlinedTextField(f["refReg"].orEmpty(), { f["refReg"] = it.take(40) }, label = { Text("Reg. No.") }, singleLine = true, modifier = Modifier.weight(1f))
                }
                RField(f, "refPhone", "Contact number")
                ErrorText(err)
            }
            Column(Modifier.fillMaxWidth().background(Ui.Card).padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(enabled = busy.isEmpty(), onClick = {
                        if (!check()) return@Button
                        busy = "print"
                        scope.launch {
                            runCatching { save() }.onFailure { Toast.makeText(context, "Not saved: ${it.message}", Toast.LENGTH_LONG).show() }
                            Printer.print(context, "Referral ${patient.str("name")}", html()); busy = ""
                        }
                    }, modifier = Modifier.weight(1f)) { Text("Save & print / PDF") }
                    OutlinedButton(enabled = busy.isEmpty(), onClick = {
                        if (!check()) return@OutlinedButton
                        busy = "word"
                        scope.launch {
                            runCatching { save() }
                            val doc = wordHtml(html())
                            FileSaver.save(context, "Referral ${patient.str("name")}.doc".replace(Regex("[^A-Za-z0-9 ._-]"), ""), "application/msword",
                                Base64.encodeToString(doc.toByteArray(Charsets.UTF_8), Base64.NO_WRAP)); busy = ""
                        }
                    }, modifier = Modifier.weight(1f)) { Text("Word (.doc)") }
                }
                OutlinedButton(enabled = busy.isEmpty(), onClick = {
                    if (!check()) return@OutlinedButton
                    val clinic = runCatching { JSONObject(vm.prefs.clinicJson).optString("name") }.getOrDefault("").ifBlank { "Rx Clinic" }
                    val txt = "*Referral* from $clinic\nTo: ${listOf(f["toDoctor"], f["dept"], f["centre"]).filter { !it.isNullOrBlank() }.joinToString(", ")}\n" +
                        "Patient: ${patient.str("name")}, ${patient.str("age")} ${patient.str("sex")} (${patient.str("id")})\nUrgency: ${f["urgency"]}\n\n" +
                        "Reason: ${f["reason"]}\nDiagnosis: ${f["dx"]}\nVitals: ${f["vitals"]}\nCondition: ${f["condition"]}\n\nReferring doctor: ${f["refDoctor"]} ${f["refPhone"].orEmpty()}"
                    val to = f["centrePhone"].orEmpty().filter { it.isDigit() }.takeLast(10)
                    val url = if (to.length == 10) "https://wa.me/91$to?text=" + Uri.encode(txt) else "https://wa.me/?text=" + Uri.encode(txt)
                    scope.launch { runCatching { save() } }
                    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
                }, modifier = Modifier.fillMaxWidth()) { Text("Send on WhatsApp") }
            }
        }
    }
}

@Composable
private fun RField(f: MutableMap<String, String>, k: String, label: String, lines: Int = 1) {
    OutlinedTextField(f[k].orEmpty(), { f[k] = it.take(4000) }, label = { Text(label) }, singleLine = lines == 1, minLines = lines, modifier = Modifier.fillMaxWidth())
}

/** Printable referral letter on the clinic letterhead. */
internal fun referralHtml(prefs: com.shazverse.rxclinic.Prefs, p: JSONObject, f: Map<String, String>): String {
    fun s(k: String) = f[k].orEmpty().trim()
    val urgColor = when (s("urgency")) { "Emergency" -> "#c62828"; "Urgent" -> "#b26a00"; else -> "#0f5f6b" }
    val sections = REF_SECTIONS.filter { s(it.first).isNotBlank() }.joinToString("") { (k, l) -> "<h3>${esc(l)}</h3><p style=\"margin:0;white-space:pre-wrap\">${esc(s(k)).replace("\n", "<br>")}</p>" }
    val transfer = listOf("Transport" to s("transport"), "Escort" to s("escort"), "Documents sent" to s("docs")).filter { it.second.isNotBlank() }.joinToString(" · ") { "${it.first}: ${esc(it.second)}" }
    val body = patientMeta(p.str("name"), p.str("age"), p.str("sex"), p.str("id"), "",
        "<span><b>Referral date:</b> ${esc(longDate(s("date")))}</span><span><b>Urgency:</b> <b style=\"color:$urgColor\">${esc(s("urgency"))}</b></span>") +
        "<p style=\"margin:8px 0 2px\"><b>To:</b> ${esc(listOf(s("toDoctor"), s("dept")).filter { it.isNotBlank() }.joinToString(", "))}<br><b>${esc(s("centre"))}</b>" +
        (if (s("centreAddress").isNotBlank()) ", ${esc(s("centreAddress"))}" else "") + (if (s("centrePhone").isNotBlank()) " · Ph: ${esc(s("centrePhone"))}" else "") + "</p>" +
        "<p style=\"margin:8px 0\">Respected Sir / Madam, I am referring the above patient for your expert opinion and further management.</p>" + sections +
        (if (transfer.isNotBlank()) "<h3>Transfer</h3><p style=\"margin:0\">$transfer</p>" else "") +
        "<p style=\"font-size:9.5pt;color:#4b5b58;margin-top:10px\">Kindly send your findings and advice back with the patient. Contact: ${esc(s("refDoctor"))}${if (s("refPhone").isNotBlank()) ", " + esc(s("refPhone")) else ""}.</p>"
    return page(prefs, "Referral letter", body, signer = s("refDoctor").ifBlank { prefs.doctorName }, qual = s("refQual"), reg = s("refReg"))
}

/** Word opens HTML saved as .doc; flexbox is replaced so the letterhead keeps its shape. */
internal fun wordHtml(html: String): String = html
    .replace("<html>", "<html xmlns:o=\"urn:schemas-microsoft-com:office:office\" xmlns:w=\"urn:schemas-microsoft-com:office:word\" xmlns=\"http://www.w3.org/TR/REC-html40\">")
    .replace(".head { display: flex;", ".head { display: block;").replace(".meta { display: flex;", ".meta { display: block;").replace(".sign { margin-top: 36px; display: flex;", ".sign { margin-top: 36px; display: block; text-align: right;")
    .replace(".meta b {", ".meta span { margin-right: 14px; } .meta b {")
