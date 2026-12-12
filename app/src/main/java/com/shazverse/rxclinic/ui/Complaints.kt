package com.shazverse.rxclinic.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.json.JSONObject

/*
 * Chief complaints by body system for patient check-in. The master list (26 systems) lives on the server,
 * which also translates it into the patient's language once and keeps it. The doctor always gets the English words.
 */
internal class CItem(val en: String, val local: String, val syn: String)
internal class CSys(val id: String, val icon: String, val name: String, val local: String, val sex: String, val minAge: Int, val maxAge: Int, val items: List<CItem>)

internal fun parseMaster(o: JSONObject): List<CSys> {
    val arr = o.optJSONArray("systems") ?: return emptyList()
    return (0 until arr.length()).map { i ->
        val s = arr.getJSONObject(i)
        val it = s.optJSONArray("items")
        CSys(
            s.optString("id"), s.optString("icon"), s.optString("name"), s.optString("local").ifBlank { s.optString("name") },
            s.optString("sex"), s.optInt("minAge"), s.optInt("maxAge"),
            (0 until (it?.length() ?: 0)).map { k -> val x = it!!.getJSONObject(k); CItem(x.optString("en"), x.optString("local").ifBlank { x.optString("en") }, x.optString("syn")) },
        )
    }
}

/** What this patient sees: women's / men's / obstetric sections by sex, paediatric and obstetric by age. */
internal fun systemsFor(all: List<CSys>, sex: String, age: Int?): List<Pair<Int, CSys>> = all.withIndex().filter { (_, s) ->
    (s.sex.isEmpty() || sex == "Other" || s.sex == sex) && (age == null || ((s.minAge == 0 || age >= s.minAge) && (s.maxAge == 0 || age <= s.maxAge)))
}.map { it.index to it.value }

private fun label(lang: String, en: String, local: String) = if (lang == "en") en else local

/** The ticked complaints in English, grouped by system, e.g. "Fever (General / constitutional); Cough, Wheezing (Respiratory)". */
internal fun complaintsForDoctor(all: List<CSys>, picked: List<String>): String =
    pickedPairs(all, picked).groupBy({ it.first }, { it.second }).map { (sys, items) -> items.joinToString(", ") + " (" + sys + ")" }.joinToString("; ")

/** [system name, complaint] in English for each ticked key "system:item". */
internal fun pickedPairs(all: List<CSys>, picked: List<String>): List<Pair<String, String>> = picked.mapNotNull { k ->
    val p = k.split(":").mapNotNull { it.toIntOrNull() }
    val s = all.getOrNull(p.getOrNull(0) ?: -1) ?: return@mapNotNull null
    val i = s.items.getOrNull(p.getOrNull(1) ?: -1) ?: return@mapNotNull null
    s.name to i.en
}

internal fun pickedLabel(all: List<CSys>, key: String, lang: String): String {
    val p = key.split(":").mapNotNull { it.toIntOrNull() }
    val i = all.getOrNull(p.getOrNull(0) ?: -1)?.items?.getOrNull(p.getOrNull(1) ?: -1) ?: return key
    return label(lang, i.en, i.local)
}

/** Search box, then system cards; tap a card to open its complaints, tap a complaint to tick or untick it. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ComplaintPicker(
    all: List<CSys>, lang: String, sex: String, age: Int?, picked: SnapshotStateList<String>,
    open: Int, query: String, onQuery: (String) -> Unit, onOpen: (Int) -> Unit,
) {
    val shown = systemsFor(all, sex, age)
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        OutlinedTextField(query, { onQuery(it.take(40)) }, label = { Text(ccText(lang, "search")) }, singleLine = true, modifier = Modifier.fillMaxWidth())
        val q = query.trim().lowercase()
        if (q.length >= 2) {
            val hits = shown.flatMap { (si, s) -> s.items.withIndex().filter { (_, x) -> (x.local + " " + x.en + " " + x.syn).lowercase().contains(q) }.map { "$si:${it.index}" } }.take(60)
            if (hits.isEmpty()) Text(ccText(lang, "none"), color = Ui.Muted)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                hits.forEach { key -> Choice(pickedLabel(all, key, lang), key in picked) { if (key in picked) picked.remove(key) else picked.add(key) } }
            }
            return@Column
        }
        shown.forEach { (si, sys) ->
            val n = picked.count { it.startsWith("$si:") }
            val isOpen = open == si
            Column(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(Ui.Card)
                    .border(if (isOpen || n > 0) 2.dp else 1.dp, if (isOpen || n > 0) Ui.Teal else Ui.Line, RoundedCornerShape(14.dp)),
            ) {
                Row(
                    Modifier.fillMaxWidth().clickable { onOpen(if (isOpen) -1 else si) }.padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(sys.icon, fontSize = 24.sp)
                    Spacer(Modifier.width(12.dp))
                    Column(Modifier.weight(1f)) {
                        Text(label(lang, sys.name, sys.local), color = Ui.Text, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                        Text("$n ${ccText(lang, "chosen")}", color = if (n > 0) Ui.Teal else Ui.Muted, fontSize = 14.sp)
                    }
                    Text(if (isOpen) "⌄" else "›", color = Ui.Muted, fontSize = 24.sp)
                }
                if (isOpen) FlowRow(
                    Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, bottom = 14.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    sys.items.forEachIndexed { ii, item ->
                        val key = "$si:$ii"
                        Choice(label(lang, item.en, item.local), key in picked) { if (key in picked) picked.remove(key) else picked.add(key) }
                    }
                }
            }
        }
    }
}

/** Words for the complaint screen in the six check-in languages. */
internal val CC_TEXT: Map<String, Map<String, String>> = mapOf(
    "en" to mapOf("search" to "Search your problem", "none" to "No match. Type it in the box below.", "loading" to "Getting the list ready…", "q" to "What brings you to the clinic today?", "sub" to "Tap a part of the body, then tick your problems. You can tick more than one.",
        "chosen" to "selected", "other" to "Anything else? Type or speak it", "you" to "You chose"),
    "ta" to mapOf("search" to "உங்கள் பிரச்சனையைத் தேடுங்கள்", "none" to "பொருத்தம் இல்லை. கீழே உள்ள பெட்டியில் டைப் செய்யுங்கள்.", "loading" to "பட்டியல் தயாராகிறது…", "q" to "இன்று என்ன பிரச்சனைக்காக வந்தீர்கள்?", "sub" to "உடல் பகுதியைத் தொட்டு, உங்கள் பிரச்சனைகளைத் தேர்வு செய்யுங்கள். ஒன்றுக்கு மேற்பட்டவை தேர்வு செய்யலாம்.",
        "chosen" to "தேர்வு", "other" to "வேறு ஏதாவது? டைப் செய்யுங்கள் அல்லது பேசுங்கள்", "you" to "நீங்கள் தேர்ந்தவை"),
    "hi" to mapOf("search" to "अपनी तकलीफ़ खोजें", "none" to "कुछ नहीं मिला। नीचे के बॉक्स में लिखें।", "loading" to "सूची तैयार हो रही है…", "q" to "आज आप किस तकलीफ़ के लिए आए हैं?", "sub" to "शरीर का हिस्सा चुनें, फिर अपनी तकलीफ़ों पर टिक करें। एक से ज़्यादा चुन सकते हैं।",
        "chosen" to "चुने गए", "other" to "कुछ और? लिखें या बोलें", "you" to "आपने चुना"),
    "te" to mapOf("search" to "మీ సమస్యను వెతకండి", "none" to "ఏమీ దొరకలేదు. కింది బాక్స్‌లో టైప్ చేయండి.", "loading" to "జాబితా సిద్ధమవుతోంది…", "q" to "ఈ రోజు మీరు ఏ సమస్యతో వచ్చారు?", "sub" to "శరీర భాగాన్ని నొక్కి, మీ సమస్యలను ఎంచుకోండి. ఒకటి కంటే ఎక్కువ ఎంచుకోవచ్చు.",
        "chosen" to "ఎంచుకున్నవి", "other" to "ఇంకేమైనా? టైప్ చేయండి లేదా చెప్పండి", "you" to "మీరు ఎంచుకున్నవి"),
    "kn" to mapOf("search" to "ನಿಮ್ಮ ತೊಂದರೆಯನ್ನು ಹುಡುಕಿ", "none" to "ಏನೂ ಸಿಗಲಿಲ್ಲ. ಕೆಳಗಿನ ಬಾಕ್ಸ್‌ನಲ್ಲಿ ಟೈಪ್ ಮಾಡಿ.", "loading" to "ಪಟ್ಟಿ ಸಿದ್ಧವಾಗುತ್ತಿದೆ…", "q" to "ಇಂದು ನೀವು ಯಾವ ತೊಂದರೆಗೆ ಬಂದಿದ್ದೀರಿ?", "sub" to "ದೇಹದ ಭಾಗವನ್ನು ಒತ್ತಿ, ನಿಮ್ಮ ತೊಂದರೆಗಳನ್ನು ಆಯ್ಕೆಮಾಡಿ. ಒಂದಕ್ಕಿಂತ ಹೆಚ್ಚು ಆಯ್ಕೆ ಮಾಡಬಹುದು.",
        "chosen" to "ಆಯ್ಕೆ", "other" to "ಬೇರೆ ಏನಾದರೂ? ಟೈಪ್ ಮಾಡಿ ಅಥವಾ ಹೇಳಿ", "you" to "ನೀವು ಆಯ್ಕೆ ಮಾಡಿದವು"),
    "ml" to mapOf("search" to "നിങ്ങളുടെ ബുദ്ധിമുട്ട് തിരയുക", "none" to "ഒന്നും കണ്ടില്ല. താഴെയുള്ള ബോക്സിൽ ടൈപ്പ് ചെയ്യുക.", "loading" to "പട്ടിക തയ്യാറാക്കുന്നു…", "q" to "ഇന്ന് എന്ത് ബുദ്ധിമുട്ടുമായാണ് വന്നത്?", "sub" to "ശരീരഭാഗം തിരഞ്ഞെടുത്ത് നിങ്ങളുടെ ബുദ്ധിമുട്ടുകൾ ടിക്ക് ചെയ്യുക. ഒന്നിലധികം തിരഞ്ഞെടുക്കാം.",
        "chosen" to "തിരഞ്ഞെടുത്തു", "other" to "മറ്റെന്തെങ്കിലും? ടൈപ്പ് ചെയ്യുക അല്ലെങ്കിൽ പറയുക", "you" to "നിങ്ങൾ തിരഞ്ഞെടുത്തത്"),
)
internal fun ccText(lang: String, k: String): String = CC_TEXT[lang]?.get(k) ?: CC_TEXT["en"]!![k] ?: k
