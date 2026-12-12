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
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/*
 * Chief complaints by body system for patient check-in.
 * Every label is [English, Tamil, Hindi, Telugu, Kannada, Malayalam].
 * The doctor always gets the English words; the patient sees their own language.
 */
private val LANG_INDEX = mapOf("en" to 0, "ta" to 1, "hi" to 2, "te" to 3, "kn" to 4, "ml" to 5)
internal fun pickLang(l: List<String>, lang: String): String = l.getOrNull(LANG_INDEX[lang] ?: 0)?.takeIf { it.isNotBlank() } ?: l[0]

internal class BodySystem(val icon: String, val name: List<String>, val items: List<List<String>>, val sex: String = "")

internal val BODY_SYSTEMS: List<BodySystem> = listOf(
    BodySystem("🌡️", listOf("General / constitutional", "பொது", "सामान्य", "సాధారణ", "ಸಾಮಾನ್ಯ", "പൊതുവായവ"), listOf(
        listOf("Fever", "காய்ச்சல்", "बुखार", "జ్వరం", "ಜ್ವರ", "പനി"),
        listOf("Low-grade fever", "லேசான காய்ச்சல்", "हल्का बुखार", "తక్కువ జ్వరం", "ಸಣ್ಣ ಜ್ವರ", "ചെറിയ പനി"),
        listOf("High-grade fever", "கடுமையான காய்ச்சல்", "तेज़ बुखार", "తీవ్ర జ్వరం", "ತೀವ್ರ ಜ್ವರ", "കടുത്ത പനി"),
        listOf("Intermittent fever", "விட்டு விட்டு வரும் காய்ச்சல்", "रुक-रुक कर बुखार", "వచ్చి పోయే జ్వరం", "ಬಂದು ಹೋಗುವ ಜ್ವರ", "ഇടവിട്ടുള്ള പനി"),
        listOf("Continuous fever", "தொடர் காய்ச்சல்", "लगातार बुखार", "నిరంతర జ్వరం", "ನಿರಂತರ ಜ್ವರ", "തുടർച്ചയായ പനി"),
        listOf("Fever with chills and rigors", "குளிர் நடுக்கத்துடன் காய்ச்சல்", "ठंड और कंपकंपी के साथ बुखार", "చలి వణుకుతో జ్వరం", "ಚಳಿ ನಡುಕದೊಂದಿಗೆ ಜ್ವರ", "കുളിരും വിറയലുമുള്ള പനി"),
        listOf("Generalised weakness", "உடல் முழுவதும் பலவீனம்", "पूरे शरीर में कमज़ोरी", "ఒళ్ళంతా బలహీనత", "ಮೈಯೆಲ್ಲಾ ದೌರ್ಬಲ್ಯ", "ശരീരമാകെ തളർച്ച"),
        listOf("Fatigue", "சோர்வு", "थकान", "అలసట", "ಆಯಾಸ", "ക്ഷീണം"),
        listOf("Easy fatigability", "விரைவில் களைப்படைதல்", "जल्दी थक जाना", "త్వరగా అలసిపోవడం", "ಬೇಗ ಸುಸ್ತಾಗುವುದು", "പെട്ടെന്ന് ക്ഷീണിക്കൽ"),
        listOf("Malaise", "உடல் அசௌகரியம்", "तबीयत ठीक न लगना", "నలతగా ఉండటం", "ಮೈ ಸರಿಯಿಲ್ಲದಿರುವುದು", "അസ്വസ്ഥത"),
        listOf("Loss of appetite", "பசியின்மை", "भूख न लगना", "ఆకలి లేకపోవడం", "ಹಸಿವು ಇಲ್ಲದಿರುವುದು", "വിശപ്പില്ലായ്മ"),
        listOf("Increased appetite", "அதிக பசி", "ज़्यादा भूख", "ఎక్కువ ఆకలి", "ಹೆಚ್ಚು ಹಸಿವು", "അമിത വിശപ്പ്"),
        listOf("Unintentional weight loss", "காரணமின்றி எடை குறைவு", "बिना कारण वज़न घटना", "కారణం లేకుండా బరువు తగ్గడం", "ಕಾರಣವಿಲ್ಲದೆ ತೂಕ ಇಳಿಕೆ", "കാരണമില്ലാതെ ഭാരം കുറയൽ"),
        listOf("Weight gain", "எடை அதிகரிப்பு", "वज़न बढ़ना", "బరువు పెరగడం", "ತೂಕ ಹೆಚ್ಚಳ", "ഭാരം കൂടൽ"),
        listOf("Night sweats", "இரவில் வியர்த்தல்", "रात में पसीना", "రాత్రి చెమటలు", "ರಾತ್ರಿ ಬೆವರುವುದು", "രാത്രി വിയർപ്പ്"),
        listOf("Generalised body pain", "உடல் முழுவதும் வலி", "पूरे शरीर में दर्द", "ఒళ్ళంతా నొప్పులు", "ಮೈಯೆಲ್ಲಾ ನೋವು", "ശരീരമാകെ വേദന"),
        listOf("Body ache", "உடல் வலி", "बदन दर्द", "ఒళ్ళు నొప్పులు", "ಮೈ ಕೈ ನೋವು", "മേലുവേദന"),
        listOf("Decreased activity", "செயல்பாடு குறைவு", "काम करने की ताकत कम होना", "చురుకుదనం తగ్గడం", "ಚಟುವಟಿಕೆ ಕಡಿಮೆಯಾಗಿರುವುದು", "പ്രവർത്തനശേഷി കുറയൽ"),
        listOf("Dehydration", "நீர்ச்சத்து குறைவு", "पानी की कमी", "ఒంట్లో నీరు తగ్గడం", "ನಿರ್ಜಲೀಕರಣ", "നിർജ്ജലീകരണം"),
        listOf("Swelling of body", "உடல் வீக்கம்", "शरीर में सूजन", "ఒంటి వాపు", "ಮೈ ಊತ", "ശരീരത്തിൽ നീര്"),
        listOf("Generalised itching", "உடல் முழுவதும் அரிப்பு", "पूरे शरीर में खुजली", "ఒళ్ళంతా దురద", "ಮೈಯೆಲ್ಲಾ ತುರಿಕೆ", "ശരീരമാകെ ചൊറിച്ചിൽ"),
    )),
    BodySystem("❤️", listOf("Heart (cardiovascular)", "இதயம்", "दिल", "గుండె", "ಹೃದಯ", "ഹൃദയം"), listOf(
        listOf("Chest pain", "நெஞ்சு வலி", "सीने में दर्द", "ఛాతీ నొప్పి", "ಎದೆ ನೋವು", "നെഞ്ചുവേദന"),
        listOf("Palpitations (fast heartbeat)", "படபடப்பு", "धड़कन तेज़ होना", "గుండె దడ", "ಎದೆ ಬಡಿತ", "നെഞ്ചിടിപ്പ്"),
        listOf("Breathless on walking", "நடக்கும்போது மூச்சு வாங்குதல்", "चलने पर सांस फूलना", "నడిచేటప్పుడు ఆయాసం", "ನಡೆಯುವಾಗ ಉಸಿರಾಟದ ತೊಂದರೆ", "നടക്കുമ്പോൾ കിതപ്പ്"),
        listOf("Swelling of legs", "கால் வீக்கம்", "पैरों में सूजन", "కాళ్ల వాపు", "ಕಾಲು ಊತ", "കാലിൽ നീര്"),
        listOf("Fainting", "மயக்கம்", "बेहोशी", "స్పృహ తప్పడం", "ಮೂರ್ಛೆ", "ബോധക്ഷയം"),
    )),
    BodySystem("🫁", listOf("Lungs (respiratory)", "நுரையீரல்", "फेफड़े", "ఊపిరితిత్తులు", "ಶ್ವಾಸಕೋಶ", "ശ്വാസകോശം"), listOf(
        listOf("Cough", "இருமல்", "खांसी", "దగ్గు", "ಕೆಮ್ಮು", "ചുമ"),
        listOf("Phlegm / sputum", "சளி", "बलगम", "కఫం", "ಕಫ", "കഫം"),
        listOf("Breathing difficulty", "மூச்சுத் திணறல்", "सांस लेने में तकलीफ़", "ఊపిరి ఆడకపోవడం", "ಉಸಿರಾಟದ ತೊಂದರೆ", "ശ്വാസതടസ്സം"),
        listOf("Wheezing", "மூச்சில் விசில் சத்தம்", "सांस में सीटी", "ఊపిరిలో పిల్లికూతలు", "ಉಸಿರಿನಲ್ಲಿ ಸೀಟಿ ಶಬ್ದ", "ശ്വാസം വലിവ്"),
        listOf("Blood in cough", "இருமலில் ரத்தம்", "खांसी में खून", "దగ్గులో రక్తం", "ಕೆಮ್ಮಿನಲ್ಲಿ ರಕ್ತ", "ചുമയിൽ രക്തം"),
    )),
    BodySystem("🍽️", listOf("Stomach (gastrointestinal)", "வயிறு", "पेट", "కడుపు", "ಹೊಟ್ಟೆ", "വയർ"), listOf(
        listOf("Stomach pain", "வயிற்று வலி", "पेट दर्द", "కడుపు నొప్పి", "ಹೊಟ್ಟೆ ನೋವು", "വയറുവേദന"),
        listOf("Vomiting", "வாந்தி", "उल्टी", "వాంతులు", "ವಾಂತಿ", "ഛർദ്ദി"),
        listOf("Loose motions", "வயிற்றுப்போக்கு", "दस्त", "విరేచనాలు", "ಭೇದಿ", "വയറിളക്കം"),
        listOf("Constipation", "மலச்சிக்கல்", "कब्ज़", "మలబద్ధకం", "ಮಲಬದ್ಧತೆ", "മലബന്ധം"),
        listOf("Blood in stools / black stools", "மலத்தில் ரத்தம் / கருப்பு மலம்", "मल में खून / काला मल", "మలంలో రక్తం / నల్లని మలం", "ಮಲದಲ್ಲಿ ರಕ್ತ / ಕಪ್ಪು ಮಲ", "മലത്തിൽ രക്തം / കറുത്ത മലം"),
        listOf("Yellow eyes (jaundice)", "மஞ்சள் காமாலை", "पीलिया", "కామెర్లు", "ಕಾಮಾಲೆ", "മഞ്ഞപ്പിത്തം"),
        listOf("Difficulty swallowing", "விழுங்குவதில் சிரமம்", "निगलने में तकलीफ़", "మింగడంలో ఇబ్బంది", "ನುಂಗಲು ತೊಂದರೆ", "വിഴുങ്ങാൻ ബുദ്ധിമുട്ട്"),
    )),
    BodySystem("🧠", listOf("Brain and nerves (neurological)", "மூளை, நரம்பு", "दिमाग और नसें", "మెదడు, నరాలు", "ಮೆದುಳು, ನರಗಳು", "തലച്ചോറ്, ഞരമ്പുകൾ"), listOf(
        listOf("Headache", "தலைவலி", "सिरदर्द", "తలనొప్పి", "ತಲೆನೋವು", "തലവേദന"),
        listOf("Giddiness", "தலைசுற்றல்", "चक्कर", "తల తిరగడం", "ತಲೆಸುತ್ತು", "തലകറക്കം"),
        listOf("Fits / seizures", "வலிப்பு", "दौरे / मिर्गी", "ఫిట్స్ / మూర్ఛ", "ಫಿಟ್ಸ್ / ಸೆಳವು", "അപസ്മാരം / ഫിറ്റ്സ്"),
        listOf("Weakness of arm or leg", "கை அல்லது கால் பலவீனம்", "हाथ या पैर में कमज़ोरी", "చేయి లేదా కాలు బలహీనత", "ಕೈ ಅಥವಾ ಕಾಲು ದುರ್ಬಲ", "കൈയ്ക്കോ കാലിനോ തളർച്ച"),
        listOf("Numbness / tingling", "மரத்துப்போதல் / கூச்சம்", "सुन्नपन / झुनझुनी", "తిమ్మిర్లు", "ಜೋಮು / ಮರಗಟ್ಟುವಿಕೆ", "മരവിപ്പ് / തരിപ്പ്"),
    )),
    BodySystem("💧", listOf("Urine and kidney (genitourinary)", "சிறுநீர், சிறுநீரகம்", "पेशाब और गुर्दे", "మూత్రం, కిడ్నీ", "ಮೂತ್ರ, ಮೂತ್ರಪಿಂಡ", "മൂത്രം, വൃക്ക"), listOf(
        listOf("Burning while passing urine", "சிறுநீர் எரிச்சல்", "पेशाब में जलन", "మూత్రంలో మంట", "ಮೂತ್ರದಲ್ಲಿ ಉರಿ", "മൂത്രത്തിൽ പുകച്ചിൽ"),
        listOf("Passing urine often", "அடிக்கடி சிறுநீர் கழித்தல்", "बार-बार पेशाब", "తరచుగా మూత్రం", "ಪದೇ ಪದೇ ಮೂತ್ರ", "ഇടയ്ക്കിടെ മൂത്രമൊഴിക്കൽ"),
        listOf("Blood in urine", "சிறுநீரில் ரத்தம்", "पेशाब में खून", "మూత్రంలో రక్తం", "ಮೂತ್ರದಲ್ಲಿ ರಕ್ತ", "മൂത്രത്തിൽ രക്തം"),
        listOf("Difficulty passing urine", "சிறுநீர் கழிக்க சிரமம்", "पेशाब करने में दिक्कत", "మూత్రం రావడంలో ఇబ్బంది", "ಮೂತ್ರ ವಿಸರ್ಜನೆಗೆ ತೊಂದರೆ", "മൂത്രമൊഴിക്കാൻ ബുദ്ധിമുട്ട്"),
        listOf("Pain in the side of the back (loin)", "இடுப்பின் பக்கவாட்டு வலி", "कमर के बगल में दर्द", "నడుము పక్క నొప్పి", "ಸೊಂಟದ ಪಕ್ಕ ನೋವು", "നടുവിന്റെ വശത്ത് വേദന"),
    )),
    BodySystem("🦴", listOf("Bones and joints (musculoskeletal)", "எலும்பு, மூட்டு", "हड्डी और जोड़", "ఎముకలు, కీళ్ళు", "ಮೂಳೆ, ಕೀಲು", "എല്ല്, സന്ധികൾ"), listOf(
        listOf("Joint pain", "மூட்டு வலி", "जोड़ों में दर्द", "కీళ్ల నొప్పులు", "ಕೀಲು ನೋವು", "സന്ധിവേദന"),
        listOf("Joint swelling", "மூட்டு வீக்கம்", "जोड़ों में सूजन", "కీళ్ల వాపు", "ಕೀಲು ಊತ", "സന്ധിയിൽ നീര്"),
        listOf("Back pain", "முதுகு வலி", "कमर दर्द", "నడుము నొప్పి", "ಬೆನ್ನು ನೋವು", "നടുവേദന"),
        listOf("Neck pain", "கழுத்து வலி", "गर्दन दर्द", "మెడ నొప్పి", "ಕುತ್ತಿಗೆ ನೋವು", "കഴുത്തുവേദന"),
        listOf("Injury / fall", "அடிபட்டது / விழுந்தது", "चोट / गिरना", "దెబ్బ / పడిపోవడం", "ಗಾಯ / ಬೀಳುವಿಕೆ", "പരിക്ക് / വീഴ്ച"),
    )),
    BodySystem("⚖️", listOf("Sugar and thyroid (endocrine)", "சர்க்கரை, தைராய்டு", "शुगर और थायरॉइड", "షుగర్, థైరాయిడ్", "ಸಕ್ಕರೆ, ಥೈರಾಯ್ಡ್", "ഷുഗർ, തൈറോയ്ഡ്"), listOf(
        listOf("Excess thirst", "அதிக தாகம்", "बहुत प्यास", "ఎక్కువ దాహం", "ಅತಿಯಾದ ಬಾಯಾರಿಕೆ", "അമിത ദാഹം"),
        listOf("Passing more urine", "அதிகமாக சிறுநீர் கழித்தல்", "ज़्यादा पेशाब", "ఎక్కువ మూత్రం", "ಹೆಚ್ಚು ಮೂತ್ರ", "കൂടുതൽ മൂത്രം"),
        listOf("Feeling too hot or too cold", "அதிக வெப்பம் அல்லது குளிர் உணர்வு", "बहुत गर्मी या ठंड लगना", "ఎక్కువ వేడి లేదా చలి అనిపించడం", "ಅತಿ ಸೆಖೆ ಅಥವಾ ಚಳಿ", "അമിത ചൂടോ തണുപ്പോ തോന്നൽ"),
        listOf("Swelling in the neck", "கழுத்து வீக்கம்", "गले में सूजन", "మెడ వాపు", "ಕುತ್ತಿಗೆ ಊತ", "കഴുത്തിൽ മുഴ"),
    )),
    BodySystem("🩹", listOf("Skin (dermatological)", "தோல்", "त्वचा", "చర్మం", "ಚರ್ಮ", "ത്വക്ക്"), listOf(
        listOf("Rash", "தோல் தடிப்பு", "दाने / चकत्ते", "దద్దుర్లు", "ದದ್ದು", "തിണർപ്പ്"),
        listOf("Itching", "அரிப்பு", "खुजली", "దురద", "ತುರಿಕೆ", "ചൊറിച്ചിൽ"),
        listOf("Wound / ulcer", "புண்", "घाव", "పుండు", "ಗಾಯ / ಹುಣ್ಣು", "മുറിവ് / വ്രണം"),
        listOf("Lump / swelling", "கட்டி / வீக்கம்", "गांठ / सूजन", "గడ్డ / వాపు", "ಗಡ್ಡೆ / ಊತ", "മുഴ / നീര്"),
        listOf("Hair loss", "முடி உதிர்தல்", "बाल झड़ना", "జుట్టు రాలడం", "ಕೂದಲು ಉದುರುವಿಕೆ", "മുടി കൊഴിച്ചിൽ"),
    )),
    BodySystem("👂", listOf("Ear, nose and throat (ENT)", "காது, மூக்கு, தொண்டை", "कान, नाक, गला", "చెవి, ముక్కు, గొంతు", "ಕಿವಿ, ಮೂಗು, ಗಂಟಲು", "ചെവി, മൂക്ക്, തൊണ്ട"), listOf(
        listOf("Ear pain", "காது வலி", "कान दर्द", "చెవి నొప్పి", "ಕಿವಿ ನೋವು", "ചെവിവേദന"),
        listOf("Ear discharge", "காதில் சீழ்", "कान बहना", "చెవి నుంచి చీము", "ಕಿವಿ ಸೋರುವಿಕೆ", "ചെവിയിൽ പഴുപ്പ്"),
        listOf("Hearing loss", "காது கேளாமை", "कम सुनाई देना", "వినికిడి తగ్గడం", "ಕಡಿಮೆ ಕೇಳುವಿಕೆ", "കേൾവിക്കുറവ്"),
        listOf("Blocked or runny nose", "மூக்கடைப்பு / சளி", "नाक बंद / बहना", "ముక్కు దిబ్బడ / జలుబు", "ಮೂಗು ಕಟ್ಟುವಿಕೆ / ನೆಗಡಿ", "മൂക്കടപ്പ് / ജലദോഷം"),
        listOf("Nose bleed", "மூக்கில் ரத்தம்", "नाक से खून", "ముక్కు నుంచి రక్తం", "ಮೂಗಿನಿಂದ ರಕ್ತ", "മൂക്കിൽ നിന്ന് രക്തം"),
        listOf("Throat pain", "தொண்டை வலி", "गले में दर्द", "గొంతు నొప్పి", "ಗಂಟಲು ನೋವು", "തൊണ്ടവേദന"),
    )),
    BodySystem("👁️", listOf("Eye (ophthalmology)", "கண்", "आँख", "కన్ను", "ಕಣ್ಣು", "കണ്ണ്"), listOf(
        listOf("Red eye", "கண் சிவப்பு", "आँख लाल होना", "కళ్ళు ఎర్రబడటం", "ಕಣ್ಣು ಕೆಂಪಾಗುವುದು", "കണ്ണ് ചുവക്കൽ"),
        listOf("Eye pain", "கண் வலி", "आँख में दर्द", "కంటి నొప్పి", "ಕಣ್ಣು ನೋವು", "കണ്ണുവേദന"),
        listOf("Blurred vision", "பார்வை மங்கல்", "धुंधला दिखना", "చూపు మసకబారడం", "ಮಸುಕಾದ ದೃಷ್ಟಿ", "കാഴ്ച മങ്ങൽ"),
        listOf("Watering of eye", "கண்ணில் நீர் வடிதல்", "आँख से पानी आना", "కళ్ళ నుంచి నీరు కారడం", "ಕಣ್ಣಿನಲ್ಲಿ ನೀರು ಸುರಿಯುವುದು", "കണ്ണിൽ നിന്ന് വെള്ളം വരൽ"),
    )),
    BodySystem("🩸", listOf("Blood (haematology)", "ரத்தம்", "खून", "రక్తం", "ರಕ್ತ", "രക്തം"), listOf(
        listOf("Looking pale", "வெளிறிய தோற்றம்", "पीलापन / खून की कमी", "పాలిపోవడం", "ಬಿಳಿಚಿಕೊಳ್ಳುವಿಕೆ", "വിളർച്ച"),
        listOf("Bruising easily", "எளிதில் ரத்தக்கட்டு", "आसानी से नील पड़ना", "సులభంగా కమిలిపోవడం", "ಸುಲಭವಾಗಿ ಕಪ್ಪು ಕಲೆ", "എളുപ്പം ചതവ്"),
        listOf("Bleeding from gums or nose", "ஈறு அல்லது மூக்கில் ரத்தம்", "मसूड़ों या नाक से खून", "చిగుళ్ళు లేదా ముక్కు నుంచి రక్తం", "ವಸಡು ಅಥವಾ ಮೂಗಿನಿಂದ ರಕ್ತ", "മോണയിൽ നിന്നോ മൂക്കിൽ നിന്നോ രക്തം"),
        listOf("Lumps in neck or armpit", "கழுத்து அல்லது அக்குளில் கட்டி", "गर्दन या बगल में गांठ", "మెడ లేదా చంకలో గడ్డలు", "ಕುತ್ತಿಗೆ ಅಥವಾ ಕಂಕುಳಲ್ಲಿ ಗಡ್ಡೆ", "കഴുത്തിലോ കക്ഷത്തിലോ മുഴ"),
    )),
    BodySystem("💭", listOf("Mind (psychiatry)", "மனநலம்", "मन", "మానసిక ఆరోగ్యం", "ಮಾನಸಿಕ ಆರೋಗ್ಯ", "മാനസികാരോഗ്യം"), listOf(
        listOf("Sadness / low mood", "மன சோர்வு / சோகம்", "उदासी", "బాధ / దిగులు", "ದುಃಖ / ಖಿನ್ನತೆ", "വിഷാദം / സങ്കടം"),
        listOf("Worry / anxiety", "பதற்றம் / கவலை", "चिंता / घबराहट", "ఆందోళన", "ಆತಂಕ / ಚಿಂತೆ", "ഉത്കണ്ഠ"),
        listOf("Sleep problem", "தூக்கமின்மை", "नींद की समस्या", "నిద్ర సమస్య", "ನಿದ್ರೆಯ ತೊಂದರೆ", "ഉറക്കക്കുറവ്"),
        listOf("Stress", "மன அழுத்தம்", "तनाव", "ఒత్తిడి", "ಒತ್ತಡ", "മാനസിക സമ്മർദ്ദം"),
    )),
    BodySystem("🌸", listOf("Women's health (reproductive)", "பெண்கள் நலம்", "महिला स्वास्थ्य", "స్త్రీల ఆరోగ్యం", "ಮಹಿಳೆಯರ ಆರೋಗ್ಯ", "സ്ത്രീകളുടെ ആരോഗ്യം"), listOf(
        listOf("Irregular periods", "ஒழுங்கற்ற மாதவிடாய்", "अनियमित माहवारी", "క్రమం తప్పిన పీరియడ్స్", "ಅನಿಯಮಿತ ಮುಟ್ಟು", "ക്രമം തെറ്റിയ ആർത്തവം"),
        listOf("Heavy bleeding in periods", "மாதவிடாயில் அதிக ரத்தப்போக்கு", "माहवारी में ज़्यादा खून", "పీరియడ్స్‌లో ఎక్కువ రక్తస్రావం", "ಮುಟ್ಟಿನಲ್ಲಿ ಹೆಚ್ಚು ರಕ್ತಸ್ರಾವ", "ആർത്തവത്തിൽ അമിത രക്തസ്രാവം"),
        listOf("Missed period", "மாதவிடாய் தள்ளிப்போனது", "माहवारी न आना", "పీరియడ్ రాకపోవడం", "ಮುಟ್ಟು ತಪ್ಪಿರುವುದು", "ആർത്തവം വരാതിരിക്കൽ"),
        listOf("White discharge", "வெள்ளைப்படுதல்", "सफ़ेद पानी", "తెల్లబట్ట", "ಬಿಳಿ ಸೆರಗು", "വെള്ളപോക്ക്"),
        listOf("Breast lump", "மார்பகத்தில் கட்டி", "स्तन में गांठ", "రొమ్ములో గడ్డ", "ಸ್ತನದಲ್ಲಿ ಗಡ್ಡೆ", "സ്തനത്തിൽ മുഴ"),
        listOf("Lower tummy pain", "அடிவயிற்று வலி", "पेट के निचले हिस्से में दर्द", "పొత్తికడుపు నొప్పి", "ಕೆಳ ಹೊಟ್ಟೆ ನೋವು", "അടിവയറുവേദന"),
    ), sex = "Female"),
    BodySystem("🔹", listOf("Men's health (reproductive)", "ஆண்கள் நலம்", "पुरुष स्वास्थ्य", "పురుషుల ఆరోగ్యం", "ಪುರುಷರ ಆರೋಗ್ಯ", "പുരുഷന്മാരുടെ ആരോഗ്യം"), listOf(
        listOf("Swelling in the scrotum", "விரைப்பையில் வீக்கம்", "अंडकोष में सूजन", "వృషణాల వాపు", "ವೃಷಣ ಚೀಲದಲ್ಲಿ ಊತ", "വൃഷണസഞ്ചിയിൽ വീക്കം"),
        listOf("Pain in the testis", "விரை வலி", "अंडकोष में दर्द", "వృషణాల నొప్పి", "ವೃಷಣ ನೋವು", "വൃഷണവേദന"),
        listOf("Swelling in the groin", "தொடை இடுக்கில் வீக்கம்", "जांघ के जोड़ में सूजन", "గజ్జల్లో వాపు", "ತೊಡೆಸಂದಿನಲ್ಲಿ ಊತ", "തുടയിടുക്കിൽ വീക്കം"),
        listOf("Discharge from the penis", "ஆண்குறியில் கசிவு", "लिंग से स्राव", "పురుషాంగం నుంచి స్రావం", "ಶಿಶ್ನದಿಂದ ಸ್ರಾವ", "ലിംഗത്തിൽ നിന്ന് സ്രവം"),
    ), sex = "Male"),
)

/** Systems to show for this patient: women's health for women, men's health for men, both for "Other". */
internal fun systemsFor(sex: String): List<Pair<Int, BodySystem>> =
    BODY_SYSTEMS.withIndex().filter { (_, s) -> s.sex.isEmpty() || sex == "Other" || s.sex == sex }.map { it.index to it.value }

/** The ticked complaints in English for the doctor, grouped by system, e.g. "Fever (General); Cough, Wheezing (Lungs)". */
internal fun complaintsForDoctor(picked: List<String>): String =
    picked.mapNotNull { k -> k.split(":").let { p -> p.getOrNull(0)?.toIntOrNull()?.let { s -> p.getOrNull(1)?.toIntOrNull()?.let { i -> s to i } } } }
        .groupBy({ it.first }, { it.second }).toSortedMap()
        .map { (s, items) -> val sys = BODY_SYSTEMS[s]; items.sorted().joinToString(", ") { sys.items[it][0] } + " (" + sys.name[0] + ")" }
        .joinToString("; ")

/** System cards; tap one to open its symptoms, tap a symptom to tick or untick it. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ComplaintPicker(lang: String, sex: String, picked: SnapshotStateList<String>, open: Int, chosenWord: String, onOpen: (Int) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        systemsFor(sex).forEach { (si, sys) ->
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
                        Text(pickLang(sys.name, lang), color = Ui.Text, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                        Text("$n $chosenWord", color = if (n > 0) Ui.Teal else Ui.Muted, fontSize = 14.sp)
                    }
                    Text(if (isOpen) "⌄" else "›", color = Ui.Muted, fontSize = 24.sp)
                }
                if (isOpen) FlowRow(
                    Modifier.fillMaxWidth().padding(start = 14.dp, end = 14.dp, bottom = 14.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    sys.items.forEachIndexed { ii, item ->
                        val key = "$si:$ii"
                        Choice(pickLang(item, lang), key in picked) { if (key in picked) picked.remove(key) else picked.add(key) }
                    }
                }
            }
        }
    }
}

/** Words for the complaint screen in the six check-in languages. */
internal val CC_TEXT: Map<String, Map<String, String>> = mapOf(
    "en" to mapOf("q" to "What brings you to the clinic today?", "sub" to "Tap a part of the body, then tick your problems. You can tick more than one.",
        "chosen" to "selected", "other" to "Anything else? Type or speak it", "you" to "You chose"),
    "ta" to mapOf("q" to "இன்று என்ன பிரச்சனைக்காக வந்தீர்கள்?", "sub" to "உடல் பகுதியைத் தொட்டு, உங்கள் பிரச்சனைகளைத் தேர்வு செய்யுங்கள். ஒன்றுக்கு மேற்பட்டவை தேர்வு செய்யலாம்.",
        "chosen" to "தேர்வு", "other" to "வேறு ஏதாவது? டைப் செய்யுங்கள் அல்லது பேசுங்கள்", "you" to "நீங்கள் தேர்ந்தவை"),
    "hi" to mapOf("q" to "आज आप किस तकलीफ़ के लिए आए हैं?", "sub" to "शरीर का हिस्सा चुनें, फिर अपनी तकलीफ़ों पर टिक करें। एक से ज़्यादा चुन सकते हैं।",
        "chosen" to "चुने गए", "other" to "कुछ और? लिखें या बोलें", "you" to "आपने चुना"),
    "te" to mapOf("q" to "ఈ రోజు మీరు ఏ సమస్యతో వచ్చారు?", "sub" to "శరీర భాగాన్ని నొక్కి, మీ సమస్యలను ఎంచుకోండి. ఒకటి కంటే ఎక్కువ ఎంచుకోవచ్చు.",
        "chosen" to "ఎంచుకున్నవి", "other" to "ఇంకేమైనా? టైప్ చేయండి లేదా చెప్పండి", "you" to "మీరు ఎంచుకున్నవి"),
    "kn" to mapOf("q" to "ಇಂದು ನೀವು ಯಾವ ತೊಂದರೆಗೆ ಬಂದಿದ್ದೀರಿ?", "sub" to "ದೇಹದ ಭಾಗವನ್ನು ಒತ್ತಿ, ನಿಮ್ಮ ತೊಂದರೆಗಳನ್ನು ಆಯ್ಕೆಮಾಡಿ. ಒಂದಕ್ಕಿಂತ ಹೆಚ್ಚು ಆಯ್ಕೆ ಮಾಡಬಹುದು.",
        "chosen" to "ಆಯ್ಕೆ", "other" to "ಬೇರೆ ಏನಾದರೂ? ಟೈಪ್ ಮಾಡಿ ಅಥವಾ ಹೇಳಿ", "you" to "ನೀವು ಆಯ್ಕೆ ಮಾಡಿದವು"),
    "ml" to mapOf("q" to "ഇന്ന് എന്ത് ബുദ്ധിമുട്ടുമായാണ് വന്നത്?", "sub" to "ശരീരഭാഗം തിരഞ്ഞെടുത്ത് നിങ്ങളുടെ ബുദ്ധിമുട്ടുകൾ ടിക്ക് ചെയ്യുക. ഒന്നിലധികം തിരഞ്ഞെടുക്കാം.",
        "chosen" to "തിരഞ്ഞെടുത്തു", "other" to "മറ്റെന്തെങ്കിലും? ടൈപ്പ് ചെയ്യുക അല്ലെങ്കിൽ പറയുക", "you" to "നിങ്ങൾ തിരഞ്ഞെടുത്തത്"),
)
internal fun ccText(lang: String, k: String): String = CC_TEXT[lang]?.get(k) ?: CC_TEXT["en"]!![k] ?: k
