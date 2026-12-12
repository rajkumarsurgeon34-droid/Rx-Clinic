@file:OptIn(ExperimentalLayoutApi::class)

package com.shazverse.rxclinic.ui

import android.app.Activity
import android.content.Intent
import android.speech.RecognizerIntent
import android.speech.tts.TextToSpeech
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shazverse.rxclinic.Api
import com.shazverse.rxclinic.call.CallViewModel
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.Locale

private val LANGS = listOf("en" to "English", "ta" to "தமிழ்", "hi" to "हिन्दी", "te" to "తెలుగు", "kn" to "ಕನ್ನಡ", "ml" to "മലയാളം")
private val LOCALES = LANGS.associate { (k, _) -> k to Locale(k, "IN") }

private val T: Map<String, Map<String, String>> = mapOf(
    "en" to mapOf(
        "welcome" to "Welcome. A few questions before you see the doctor",
        "sub" to "Your answers go only to the doctor treating you today.",
        "name" to "Full name", "age" to "Age", "phone" to "Mobile number (optional)",
        "Male" to "Male", "Female" to "Female", "Other" to "Other",
        "consent" to "I agree that my answers are stored for the doctor to see.",
        "start" to "Start", "type" to "Or type your answer", "next" to "Next",
        "thinking" to "Preparing the next question…", "saving" to "Preparing your details for the doctor…",
        "thanks" to "Thank you. Your details have been sent to the doctor. Please wait for your token to be called.",
        "pid" to "Patient ID, if you have one (e.g. RX100001)", "yourid" to "Your Patient ID",
        "newid" to "New Patient ID made for you. Keep it for your next visit.", "keepid" to "Show this ID at your next visit.",
        "token" to "Your token", "another" to "Next patient", "urgent" to "Please tell the staff at the desk right now.",
        "need" to "Please fill in name, age and sex, and tick the box.", "retry" to "Try again", "q" to "Question",
        "voice" to "Read questions aloud", "novoice" to "No voice for this language on this phone. Questions will show as text.",
        "speak" to "Speak your answer", "nomic" to "Voice typing isn't available on this phone. Please tap or type your answer.",
    ),
    "ta" to mapOf(
        "welcome" to "வணக்கம். மருத்துவரைப் பார்க்கும் முன் சில கேள்விகள்",
        "sub" to "உங்கள் பதில்கள் இன்று உங்களைப் பார்க்கும் மருத்துவருக்கு மட்டுமே செல்லும்.",
        "name" to "முழுப் பெயர்", "age" to "வயது", "phone" to "கைபேசி எண் (விருப்பம்)",
        "Male" to "ஆண்", "Female" to "பெண்", "Other" to "மற்றவை",
        "consent" to "மருத்துவர் பார்ப்பதற்காக என் பதில்களைச் சேமிக்க ஒப்புக்கொள்கிறேன்.",
        "start" to "தொடங்கு", "type" to "அல்லது உங்கள் பதிலை எழுதுங்கள்", "next" to "அடுத்து",
        "thinking" to "அடுத்த கேள்வி தயாராகிறது…", "saving" to "மருத்துவருக்காக உங்கள் விவரங்கள் தயாராகின்றன…",
        "thanks" to "நன்றி. உங்கள் விவரங்கள் மருத்துவருக்கு அனுப்பப்பட்டன. உங்கள் டோக்கன் அழைக்கப்படும் வரை காத்திருங்கள்.",
        "pid" to "நோயாளி அடையாள எண் (இருந்தால்), எ.கா. RX100001", "yourid" to "உங்கள் நோயாளி அடையாள எண்",
        "newid" to "உங்களுக்கு புதிய நோயாளி அடையாள எண் உருவாக்கப்பட்டது. அடுத்த முறை வரும்போது வைத்திருங்கள்.", "keepid" to "அடுத்த முறை இந்த எண்ணைக் காட்டுங்கள்.",
        "token" to "உங்கள் டோக்கன்", "another" to "அடுத்த நோயாளி", "urgent" to "உடனே வரவேற்பு மேசையில் உள்ள ஊழியரிடம் சொல்லுங்கள்.",
        "need" to "பெயர், வயது, பாலினம் நிரப்பி, பெட்டியைத் தேர்வு செய்யுங்கள்.", "retry" to "மீண்டும் முயற்சி", "q" to "கேள்வி",
        "voice" to "கேள்விகளைச் சத்தமாகப் படி", "novoice" to "இந்தக் கைபேசியில் தமிழ் குரல் இல்லை. கேள்விகள் எழுத்தில் காட்டப்படும்.",
        "speak" to "உங்கள் பதிலைப் பேசுங்கள்", "nomic" to "இந்தக் கைபேசியில் குரல் தட்டச்சு இல்லை. பதிலைத் தொட்டு அல்லது எழுதித் தாருங்கள்.",
    ),
    "hi" to mapOf(
        "welcome" to "नमस्ते। डॉक्टर से मिलने से पहले कुछ सवाल",
        "sub" to "आपके जवाब सिर्फ़ आज आपका इलाज करने वाले डॉक्टर को जाएँगे।",
        "name" to "पूरा नाम", "age" to "उम्र", "phone" to "मोबाइल नंबर (वैकल्पिक)",
        "Male" to "पुरुष", "Female" to "महिला", "Other" to "अन्य",
        "consent" to "मैं सहमत हूँ कि मेरे जवाब डॉक्टर के देखने के लिए सहेजे जाएँ।",
        "start" to "शुरू करें", "type" to "या अपना जवाब लिखें", "next" to "आगे",
        "thinking" to "अगला सवाल तैयार हो रहा है…", "saving" to "डॉक्टर के लिए आपकी जानकारी तैयार हो रही है…",
        "thanks" to "धन्यवाद। आपकी जानकारी डॉक्टर को भेज दी गई है। अपना टोकन बुलाए जाने तक इंतज़ार करें।",
        "pid" to "मरीज़ आईडी, अगर है (जैसे RX100001)", "yourid" to "आपकी मरीज़ आईडी",
        "newid" to "आपके लिए नई मरीज़ आईडी बनाई गई है। अगली बार के लिए संभाल कर रखें।", "keepid" to "अगली बार यह आईडी दिखाएँ।",
        "token" to "आपका टोकन", "another" to "अगला मरीज़", "urgent" to "कृपया अभी डेस्क पर स्टाफ़ को बताएँ।",
        "need" to "नाम, उम्र और लिंग भरें, और बॉक्स पर टिक करें।", "retry" to "फिर से कोशिश करें", "q" to "सवाल",
        "voice" to "सवाल पढ़कर सुनाएँ", "novoice" to "इस फ़ोन पर हिन्दी आवाज़ नहीं है। सवाल लिखकर दिखेंगे।",
        "speak" to "अपना जवाब बोलें", "nomic" to "इस फ़ोन पर बोलकर लिखने की सुविधा नहीं है। कृपया जवाब चुनें या लिखें।",
    ),
    "te" to mapOf(
        "welcome" to "నమస్కారం. డాక్టర్‌ను కలిసే ముందు కొన్ని ప్రశ్నలు",
        "sub" to "మీ సమాధానాలు ఈ రోజు మీకు చికిత్స చేసే డాక్టర్‌కు మాత్రమే వెళ్తాయి.",
        "name" to "పూర్తి పేరు", "age" to "వయస్సు", "phone" to "మొబైల్ నంబర్ (ఐచ్ఛికం)",
        "Male" to "పురుషుడు", "Female" to "స్త్రీ", "Other" to "ఇతర",
        "consent" to "డాక్టర్ చూడటానికి నా సమాధానాలను భద్రపరచడానికి నేను అంగీకరిస్తున్నాను.",
        "start" to "ప్రారంభించండి", "type" to "లేదా మీ సమాధానం టైప్ చేయండి", "next" to "తర్వాత",
        "thinking" to "తదుపరి ప్రశ్న సిద్ధమవుతోంది…", "saving" to "డాక్టర్ కోసం మీ వివరాలు సిద్ధమవుతున్నాయి…",
        "thanks" to "ధన్యవాదాలు. మీ వివరాలు డాక్టర్‌కు పంపబడ్డాయి. మీ టోకెన్ పిలిచే వరకు వేచి ఉండండి.",
        "pid" to "పేషెంట్ ID ఉంటే (ఉదా. RX100001)", "yourid" to "మీ పేషెంట్ ID",
        "newid" to "మీ కోసం కొత్త పేషెంట్ ID తయారైంది. తదుపరి సందర్శనకు దాచుకోండి.", "keepid" to "తదుపరి సందర్శనలో ఈ IDని చూపించండి.",
        "token" to "మీ టోకెన్", "another" to "తదుపరి పేషెంట్", "urgent" to "దయచేసి వెంటనే డెస్క్ దగ్గర సిబ్బందికి చెప్పండి.",
        "need" to "పేరు, వయస్సు, లింగం నింపి, బాక్స్‌ను టిక్ చేయండి.", "retry" to "మళ్ళీ ప్రయత్నించండి", "q" to "ప్రశ్న",
        "voice" to "ప్రశ్నలను గట్టిగా చదవండి", "novoice" to "ఈ ఫోన్‌లో తెలుగు గొంతు లేదు. ప్రశ్నలు అక్షరాలలో కనిపిస్తాయి.",
        "speak" to "మీ సమాధానం చెప్పండి", "nomic" to "ఈ ఫోన్‌లో వాయిస్ టైపింగ్ లేదు. దయచేసి సమాధానం ఎంచుకోండి లేదా టైప్ చేయండి.",
    ),
    "kn" to mapOf(
        "welcome" to "ನಮಸ್ಕಾರ. ವೈದ್ಯರನ್ನು ನೋಡುವ ಮೊದಲು ಕೆಲವು ಪ್ರಶ್ನೆಗಳು",
        "sub" to "ನಿಮ್ಮ ಉತ್ತರಗಳು ಇಂದು ನಿಮಗೆ ಚಿಕಿತ್ಸೆ ನೀಡುವ ವೈದ್ಯರಿಗೆ ಮಾತ್ರ ಹೋಗುತ್ತವೆ.",
        "name" to "ಪೂರ್ಣ ಹೆಸರು", "age" to "ವಯಸ್ಸು", "phone" to "ಮೊಬೈಲ್ ಸಂಖ್ಯೆ (ಐಚ್ಛಿಕ)",
        "Male" to "ಪುರುಷ", "Female" to "ಮಹಿಳೆ", "Other" to "ಇತರೆ",
        "consent" to "ವೈದ್ಯರು ನೋಡಲು ನನ್ನ ಉತ್ತರಗಳನ್ನು ಉಳಿಸಲು ನಾನು ಒಪ್ಪುತ್ತೇನೆ.",
        "start" to "ಪ್ರಾರಂಭಿಸಿ", "type" to "ಅಥವಾ ನಿಮ್ಮ ಉತ್ತರವನ್ನು ಟೈಪ್ ಮಾಡಿ", "next" to "ಮುಂದೆ",
        "thinking" to "ಮುಂದಿನ ಪ್ರಶ್ನೆ ತಯಾರಾಗುತ್ತಿದೆ…", "saving" to "ವೈದ್ಯರಿಗಾಗಿ ನಿಮ್ಮ ವಿವರಗಳು ತಯಾರಾಗುತ್ತಿವೆ…",
        "thanks" to "ಧನ್ಯವಾದಗಳು. ನಿಮ್ಮ ವಿವರಗಳನ್ನು ವೈದ್ಯರಿಗೆ ಕಳುಹಿಸಲಾಗಿದೆ. ನಿಮ್ಮ ಟೋಕನ್ ಕರೆಯುವವರೆಗೆ ಕಾಯಿರಿ.",
        "pid" to "ರೋಗಿಯ ID ಇದ್ದರೆ (ಉದಾ. RX100001)", "yourid" to "ನಿಮ್ಮ ರೋಗಿಯ ID",
        "newid" to "ನಿಮಗಾಗಿ ಹೊಸ ರೋಗಿಯ ID ಮಾಡಲಾಗಿದೆ. ಮುಂದಿನ ಭೇಟಿಗೆ ಇಟ್ಟುಕೊಳ್ಳಿ.", "keepid" to "ಮುಂದಿನ ಭೇಟಿಯಲ್ಲಿ ಈ ID ತೋರಿಸಿ.",
        "token" to "ನಿಮ್ಮ ಟೋಕನ್", "another" to "ಮುಂದಿನ ರೋಗಿ", "urgent" to "ದಯವಿಟ್ಟು ಈಗಲೇ ಡೆಸ್ಕ್‌ನಲ್ಲಿರುವ ಸಿಬ್ಬಂದಿಗೆ ತಿಳಿಸಿ.",
        "need" to "ಹೆಸರು, ವಯಸ್ಸು, ಲಿಂಗ ತುಂಬಿ, ಬಾಕ್ಸ್ ಟಿಕ್ ಮಾಡಿ.", "retry" to "ಮತ್ತೆ ಪ್ರಯತ್ನಿಸಿ", "q" to "ಪ್ರಶ್ನೆ",
        "voice" to "ಪ್ರಶ್ನೆಗಳನ್ನು ಜೋರಾಗಿ ಓದಿ", "novoice" to "ಈ ಫೋನ್‌ನಲ್ಲಿ ಕನ್ನಡ ಧ್ವನಿ ಇಲ್ಲ. ಪ್ರಶ್ನೆಗಳು ಅಕ್ಷರಗಳಲ್ಲಿ ಕಾಣುತ್ತವೆ.",
        "speak" to "ನಿಮ್ಮ ಉತ್ತರವನ್ನು ಹೇಳಿ", "nomic" to "ಈ ಫೋನ್‌ನಲ್ಲಿ ಧ್ವನಿ ಟೈಪಿಂಗ್ ಇಲ್ಲ. ದಯವಿಟ್ಟು ಉತ್ತರ ಆರಿಸಿ ಅಥವಾ ಟೈಪ್ ಮಾಡಿ.",
    ),
    "ml" to mapOf(
        "welcome" to "നമസ്കാരം. ഡോക്ടറെ കാണുന്നതിന് മുമ്പ് ചില ചോദ്യങ്ങൾ",
        "sub" to "നിങ്ങളുടെ ഉത്തരങ്ങൾ ഇന്ന് നിങ്ങളെ ചികിത്സിക്കുന്ന ഡോക്ടർക്ക് മാത്രമേ പോകൂ.",
        "name" to "മുഴുവൻ പേര്", "age" to "വയസ്സ്", "phone" to "മൊബൈൽ നമ്പർ (നിർബന്ധമില്ല)",
        "Male" to "പുരുഷൻ", "Female" to "സ്ത്രീ", "Other" to "മറ്റുള്ളവ",
        "consent" to "ഡോക്ടർ കാണുന്നതിനായി എന്റെ ഉത്തരങ്ങൾ സൂക്ഷിക്കാൻ ഞാൻ സമ്മതിക്കുന്നു.",
        "start" to "തുടങ്ങുക", "type" to "അല്ലെങ്കിൽ നിങ്ങളുടെ ഉത്തരം ടൈപ്പ് ചെയ്യുക", "next" to "അടുത്തത്",
        "thinking" to "അടുത്ത ചോദ്യം തയ്യാറാകുന്നു…", "saving" to "ഡോക്ടർക്കായി നിങ്ങളുടെ വിവരങ്ങൾ തയ്യാറാകുന്നു…",
        "thanks" to "നന്ദി. നിങ്ങളുടെ വിവരങ്ങൾ ഡോക്ടർക്ക് അയച്ചു. നിങ്ങളുടെ ടോക്കൺ വിളിക്കുന്നത് വരെ കാത്തിരിക്കുക.",
        "pid" to "പേഷ്യന്റ് ID ഉണ്ടെങ്കിൽ (ഉദാ. RX100001)", "yourid" to "നിങ്ങളുടെ പേഷ്യന്റ് ID",
        "newid" to "നിങ്ങൾക്കായി പുതിയ പേഷ്യന്റ് ID ഉണ്ടാക്കി. അടുത്ത സന്ദർശനത്തിനായി സൂക്ഷിക്കുക.", "keepid" to "അടുത്ത സന്ദർശനത്തിൽ ഈ ID കാണിക്കുക.",
        "token" to "നിങ്ങളുടെ ടോക്കൺ", "another" to "അടുത്ത രോഗി", "urgent" to "ദയവായി ഇപ്പോൾ തന്നെ ഡെസ്കിലെ ജീവനക്കാരോട് പറയുക.",
        "need" to "പേര്, വയസ്സ്, ലിംഗം നൽകി ബോക്സ് ടിക്ക് ചെയ്യുക.", "retry" to "വീണ്ടും ശ്രമിക്കുക", "q" to "ചോദ്യം",
        "voice" to "ചോദ്യങ്ങൾ ഉറക്കെ വായിക്കുക", "novoice" to "ഈ ഫോണിൽ മലയാളം ശബ്ദം ഇല്ല. ചോദ്യങ്ങൾ എഴുത്തായി കാണിക്കും.",
        "speak" to "നിങ്ങളുടെ ഉത്തരം പറയുക", "nomic" to "ഈ ഫോണിൽ വോയ്സ് ടൈപ്പിംഗ് ഇല്ല. ദയവായി ഉത്തരം തിരഞ്ഞെടുക്കുകയോ ടൈപ്പ് ചെയ്യുകയോ ചെയ്യുക.",
    ),
)

private class Question(val text: String, val options: List<String>, val multi: Boolean, val urgent: Boolean)

/** Patient check-in: the AI interviews the patient one question at a time, then sends the case sheet to the doctor. */
@Composable
fun CheckinScreen(vm: CallViewModel, onBack: () -> Unit) {
    val context = LocalContext.current
    val api = remember { Api(vm.prefs.serverUrl) }
    val scope = rememberCoroutineScope()

    var lang by remember { mutableStateOf("en") }
    fun t(k: String) = T[lang]?.get(k) ?: T["en"]!![k] ?: k

    var stage by remember { mutableStateOf("start") } // start, complaints, chat, saving, done
    val picked = remember { mutableStateListOf<String>() } // chief complaints ticked by body system, "system:item"
    var openSystem by remember { mutableStateOf(0) }
    var ccQuery by remember { mutableStateOf("") }
    var master by remember { mutableStateOf<List<CSys>>(emptyList()) }
    var masterLang by remember { mutableStateOf("") }
    var masterErr by remember { mutableStateOf<String?>(null) }
    var masterTry by remember { mutableStateOf(0) }
    var name by remember { mutableStateOf(vm.prefs.patientName) }
    var age by remember { mutableStateOf("") }
    var sex by remember { mutableStateOf("") }
    var phone by remember { mutableStateOf("") }
    var pid by remember { mutableStateOf("") }
    var givenId by remember { mutableStateOf("") }
    var newPatient by remember { mutableStateOf(false) }
    var consent by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var urgent by remember { mutableStateOf(false) }
    var token by remember { mutableStateOf(0) }
    var closing by remember { mutableStateOf("") }
    var current by remember { mutableStateOf<Question?>(null) }
    val selected = remember { mutableStateListOf<Int>() }
    var free by remember { mutableStateOf("") }
    val turns = remember { mutableStateListOf<Pair<String, String>>() }
    val qa = remember { mutableStateListOf<Pair<String, String>>() }

    // Voice: Android's own text-to-speech, in the patient's language
    var voiceOn by remember { mutableStateOf(true) }
    var ttsReady by remember { mutableStateOf(false) }
    var voiceMissing by remember { mutableStateOf(false) }
    val tts = remember { arrayOfNulls<TextToSpeech>(1) }
    DisposableEffect(Unit) {
        tts[0] = TextToSpeech(context) { status -> ttsReady = status == TextToSpeech.SUCCESS }
        onDispose { tts[0]?.stop(); tts[0]?.shutdown() }
    }
    fun speak(text: String) {
        val engine = tts[0] ?: return
        if (!ttsReady || !voiceOn) return
        val r = engine.setLanguage(LOCALES[lang] ?: Locale.ENGLISH)
        voiceMissing = r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED
        if (!voiceMissing) engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, "q")
    }

    // Voice answers: Android's speech-to-text in the patient's language; the words land in the answer box to check.
    var micMissing by remember { mutableStateOf(false) }
    val listen = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        if (res.resultCode == Activity.RESULT_OK) {
            val said = res.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull().orEmpty().trim()
            if (said.isNotEmpty()) free = (if (free.isBlank()) said else "${free.trim()} $said").take(300)
        }
    }
    fun startListening() {
        tts[0]?.stop()
        val tag = (LOCALES[lang] ?: Locale("en", "IN")).toLanguageTag()
        val i = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, tag).putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, tag)
            .putExtra(RecognizerIntent.EXTRA_PROMPT, t("speak"))
        runCatching { listen.launch(i) }.onFailure { micMissing = true }
    }

    fun finish(closingLine: String) {
        stage = "saving"; closing = closingLine
        scope.launch {
            try {
                val r = api.checkinFinish(name.trim(), age, sex, phone, lang, qa.toList(), urgent, givenId.trim(), vm.prefs.patientSession, pickedPairs(master, picked.toList()))
                token = r.optInt("token"); pid = r.optString("patientId"); newPatient = r.optBoolean("newPatient")
                stage = "done"
                speak(closingLine.ifBlank { t("thanks") })
            } catch (e: Exception) {
                err = e.message; stage = "chat"
            }
        }
    }

    fun nextQuestion() {
        busy = true; err = null; current = null; selected.clear(); free = ""
        scope.launch {
            try {
                val r: JSONObject = api.checkinNext(lang, age, sex, turns.toList())
                if (r.optBoolean("done") || qa.size >= 26) {
                    busy = false; finish(r.optString("closing")); return@launch
                }
                val opts = r.optJSONArray("options")
                val q = Question(
                    r.optString("question").trim(),
                    (0 until (opts?.length() ?: 0)).map { opts!!.optString(it) }.filter { it.isNotBlank() }.take(8),
                    r.optBoolean("multi"), r.optBoolean("urgent"),
                )
                if (q.text.isBlank()) throw IllegalStateException("The question came back empty. Try again.")
                if (q.urgent) urgent = true
                turns.add("assistant" to r.toString())
                current = q
                speak(q.text + if (q.options.isNotEmpty()) ". " + q.options.joinToString(", ") else "")
            } catch (e: Exception) {
                err = e.message ?: "Couldn't get the next question"
            } finally { busy = false }
        }
    }

    fun answer(text: String) {
        val q = current ?: return
        val a = text.trim()
        if (a.isEmpty()) return
        tts[0]?.stop()
        qa.add(q.text to a)
        turns.add("user" to a)
        nextQuestion()
    }

    // Load the complaints list in the patient's language when the complaint screen opens or the language changes.
    LaunchedEffect(stage, lang, masterTry) {
        if (stage == "complaints" && masterLang != lang) {
            masterErr = null
            try { master = parseMaster(api.complaintsMaster(lang)); masterLang = lang } catch (e: Exception) { masterErr = e.message ?: "Couldn't load the list" }
        }
    }

    Column(Modifier.fillMaxSize().imePadding()) {
        TopBar(if (stage == "chat" || stage == "complaints") "${t("q")} ${qa.size + 1}" else "Check-in", onBack)
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (stage == "start" || stage == "complaints" || stage == "chat") {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    LANGS.forEach { (k, label) ->
                        Choice(label, lang == k) {
                            lang = k
                            if (stage == "chat" && current != null && !busy) {
                                turns.add("user" to "(The patient switched the language to ${label}. Ask the same question again in that language and continue in it.)")
                                nextQuestion()
                            }
                        }
                    }
                }
            }
            when (stage) {
                "start" -> {
                    Text(t("welcome"), color = Ui.Text, fontSize = 28.sp, fontWeight = FontWeight.SemiBold, fontFamily = FontFamily.Serif, lineHeight = 34.sp)
                    Text(t("sub"), color = Ui.Muted)
                    if (vm.prefs.patientSession != null) Text("Patient ID ${vm.prefs.patientId}", color = Ui.Teal, fontWeight = FontWeight.SemiBold)
                    else OutlinedTextField(givenId, { givenId = it.uppercase().filter { c -> c.isLetterOrDigit() }.take(12) }, label = { Text(t("pid")) }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    OutlinedTextField(name, { name = it.take(60) }, label = { Text(t("name")) }, singleLine = true, modifier = Modifier.fillMaxWidth())
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(age, { age = it.filter(Char::isDigit).take(3) }, label = { Text(t("age")) }, singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), modifier = Modifier.weight(1f))
                        OutlinedTextField(phone, { phone = it.filter(Char::isDigit).take(10) }, label = { Text(t("phone")) }, singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Phone), modifier = Modifier.weight(2f))
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf("Male", "Female", "Other").forEach { s -> Choice(t(s), sex == s, modifier = Modifier.weight(1f)) { sex = s } }
                    }
                    Row(verticalAlignment = Alignment.Top, modifier = Modifier.clickable { consent = !consent }) {
                        Checkbox(consent, { consent = it })
                        Text(t("consent"), color = Ui.Text, modifier = Modifier.padding(top = 12.dp))
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(t("voice"), color = Ui.Text, modifier = Modifier.weight(1f))
                        Switch(voiceOn, { voiceOn = it })
                    }
                    ErrorText(err)
                    Button(
                        onClick = {
                            if (name.isBlank() || age.isBlank() || sex.isBlank() || !consent) { err = t("need") }
                            else {
                                err = null; turns.clear(); qa.clear(); urgent = false; picked.clear(); free = ""; openSystem = 0; ccQuery = ""
                                stage = "complaints"; speak(ccText(lang, "q") + ". " + ccText(lang, "sub"))
                            }
                        },
                        modifier = Modifier.fillMaxWidth().height(54.dp),
                    ) { Text(t("start"), fontSize = 18.sp) }
                }
                "complaints" -> {
                    // Question 1: chief complaints, ticked by body system (fixed list, no AI); the AI then asks about them.
                    Row(verticalAlignment = Alignment.Top) {
                        Text(ccText(lang, "q"), color = Ui.Text, fontSize = 24.sp, fontFamily = FontFamily.Serif, lineHeight = 30.sp, modifier = Modifier.weight(1f))
                        IconButton(onClick = { speak(ccText(lang, "q") + ". " + ccText(lang, "sub")) }) {
                            Icon(Icons.AutoMirrored.Filled.VolumeUp, "Read aloud", tint = Ui.Teal)
                        }
                    }
                    Text(ccText(lang, "sub"), color = Ui.Muted, fontSize = 15.sp)
                    if (picked.isNotEmpty()) {
                        Text(ccText(lang, "you"), color = Ui.Text, fontWeight = FontWeight.SemiBold)
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            picked.toList().forEach { k ->
                                Choice(pickedLabel(master, k, lang) + "  ✕", true) { picked.remove(k) }
                            }
                        }
                    }
                    when {
                        master.isEmpty() && masterErr != null -> { ErrorText(masterErr); Button(onClick = { masterErr = null; masterTry++ }) { Text(t("retry")) } }
                        master.isEmpty() || masterLang != lang -> Row(verticalAlignment = Alignment.CenterVertically) {
                            CircularProgressIndicator(color = Ui.Teal, modifier = Modifier.size(22.dp))
                            Spacer(Modifier.width(12.dp)); Text(ccText(lang, "loading"), color = Ui.Muted)
                        }
                        else -> ComplaintPicker(master, lang, sex, age.toIntOrNull(), picked, openSystem, ccQuery, { ccQuery = it }) { openSystem = it }
                    }
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(free, { free = it.take(300) }, label = { Text(ccText(lang, "other")) }, modifier = Modifier.weight(1f))
                        IconButton(onClick = { startListening() }, modifier = Modifier.size(56.dp).clip(RoundedCornerShape(28.dp)).background(Ui.Teal)) {
                            Icon(Icons.Filled.Mic, t("speak"), tint = androidx.compose.ui.graphics.Color.White)
                        }
                    }
                    if (micMissing) Text(t("nomic"), color = Ui.Muted, fontSize = 13.sp)
                    Button(
                        onClick = {
                            val q = "What brings you to the clinic today?"
                            val ticked = complaintsForDoctor(master, picked.toList())
                            val a = listOf(ticked, free.trim().let { if (it.isNotEmpty()) "Patient's own words: $it" else "" }).filter { it.isNotBlank() }.joinToString("; ")
                            tts[0]?.stop()
                            qa.add(q to a)
                            turns.add("assistant" to JSONObject().put("done", false).put("question", ccText(lang, "q")).put("multi", true).toString())
                            turns.add("user" to "Chief complaints ticked by body system: $a. Ask about each one next (duration first), one question at a time.")
                            stage = "chat"; nextQuestion()
                        },
                        enabled = picked.isNotEmpty() || free.isNotBlank(),
                        modifier = Modifier.fillMaxWidth().height(54.dp),
                    ) { Text(t("next"), fontSize = 18.sp) }
                }
                "chat" -> {
                    qa.takeLast(2).forEach { (q, a) -> Text("$q — $a", color = Ui.Muted, fontSize = 13.sp) }
                    Column(
                        Modifier.fillMaxWidth().clip(RoundedCornerShape(18.dp)).background(Ui.Card).border(1.dp, Ui.Line, RoundedCornerShape(18.dp)).padding(18.dp),
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        val q = current
                        when {
                            busy -> Row(verticalAlignment = Alignment.CenterVertically) {
                                CircularProgressIndicator(color = Ui.Teal, modifier = Modifier.size(22.dp))
                                Spacer(Modifier.width(12.dp)); Text(t("thinking"), color = Ui.Muted)
                            }
                            err != null && q == null -> {
                                ErrorText(err)
                                Button(onClick = { nextQuestion() }) { Text(t("retry")) }
                            }
                            q != null -> {
                                if (q.urgent) Text(t("urgent"), color = Ui.Red, fontWeight = FontWeight.Bold, fontSize = 17.sp)
                                Row(verticalAlignment = Alignment.Top) {
                                    Text(q.text, color = Ui.Text, fontSize = 22.sp, fontFamily = FontFamily.Serif, lineHeight = 30.sp, modifier = Modifier.weight(1f))
                                    IconButton(onClick = { speak(q.text + ". " + q.options.joinToString(", ")) }) {
                                        Icon(Icons.AutoMirrored.Filled.VolumeUp, "Read aloud", tint = Ui.Teal)
                                    }
                                }
                                if (q.options.isNotEmpty()) FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    q.options.forEachIndexed { i, o ->
                                        Choice(o, i in selected) {
                                            if (q.multi) { if (i in selected) selected.remove(i) else selected.add(i) } else answer(o)
                                        }
                                    }
                                }
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    OutlinedTextField(free, { free = it.take(300) }, label = { Text(t("type")) }, modifier = Modifier.weight(1f))
                                    IconButton(onClick = { startListening() }, modifier = Modifier.size(56.dp).clip(RoundedCornerShape(28.dp)).background(Ui.Teal)) {
                                        Icon(Icons.Filled.Mic, t("speak"), tint = androidx.compose.ui.graphics.Color.White)
                                    }
                                }
                                if (micMissing) Text(t("nomic"), color = Ui.Muted, fontSize = 13.sp)
                                ErrorText(err)
                                Button(
                                    onClick = { answer((selected.sorted().map { q.options[it] } + free.trim()).filter { it.isNotBlank() }.joinToString(", ")) },
                                    enabled = selected.isNotEmpty() || free.isNotBlank(),
                                    modifier = Modifier.fillMaxWidth().height(50.dp),
                                ) { Text(t("next"), fontSize = 17.sp) }
                            }
                        }
                    }
                    if (voiceMissing && lang != "en") Text(t("novoice"), color = Ui.Muted, fontSize = 13.sp)
                }
                "saving" -> Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 24.dp)) {
                    CircularProgressIndicator(color = Ui.Teal, modifier = Modifier.size(24.dp))
                    Spacer(Modifier.width(12.dp)); Text(t("saving"), color = Ui.Text)
                }
                "done" -> Column(
                    Modifier.fillMaxWidth().padding(top = 24.dp).clip(RoundedCornerShape(18.dp)).background(Ui.Card).border(1.dp, Ui.Line, RoundedCornerShape(18.dp)).padding(24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(t("token"), color = Ui.Muted)
                    Text("$token", color = Ui.Teal, fontSize = 64.sp, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold)
                    Text(closing.ifBlank { t("thanks") }, color = Ui.Text, fontSize = 18.sp, textAlign = TextAlign.Center)
                    if (urgent) Text(t("urgent"), color = Ui.Red, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
                    if (pid.isNotBlank()) {
                        Text(t("yourid"), color = Ui.Muted)
                        Text(pid, color = Ui.Text, fontSize = 30.sp, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Bold)
                        Text(t(if (newPatient) "newid" else "keepid"), color = Ui.Muted, fontSize = 14.sp, textAlign = TextAlign.Center)
                    }
                    Button(onClick = {
                        name = ""; age = ""; sex = ""; phone = ""; givenId = ""; pid = ""; consent = false; stage = "start"; token = 0; closing = ""; picked.clear()
                        turns.clear(); qa.clear(); current = null; urgent = false
                    }) { Text(t("another")) }
                }
            }
            Spacer(Modifier.height(24.dp))
        }
    }
}
