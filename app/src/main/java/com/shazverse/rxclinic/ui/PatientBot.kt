package com.shazverse.rxclinic.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shazverse.rxclinic.Api
import com.shazverse.rxclinic.call.CallViewModel
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/** SRK Bot for patients: medicines, reports, review date, clinic timings, booking. Reads their own records when signed in. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun PatientBotScreen(vm: CallViewModel, onBack: () -> Unit) {
    val api = remember { Api(vm.prefs.serverUrl) }
    val scope = rememberCoroutineScope()
    val msgs = remember { mutableStateListOf<Pair<String, String>>() } // role to text
    var input by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    val list = rememberLazyListState()
    val signedIn = vm.prefs.patientSession != null

    fun send(text: String) {
        val t = text.trim()
        if (t.isEmpty() || busy) return
        msgs.add("user" to t); input = ""; busy = true
        scope.launch {
            try {
                val arr = JSONArray()
                msgs.takeLast(10).forEach { (r, c) -> arr.put(JSONObject().put("role", r).put("content", c)) }
                val body = JSONObject().put("mode", "patient").put("messages", arr)
                vm.prefs.patientSession?.let { body.put("patientSession", it) }
                msgs.add("assistant" to api.call("/api/bot/public", body).optString("reply").ifBlank { "Sorry, I have no answer. Please try again." })
            } catch (e: Exception) {
                msgs.add("assistant" to "Sorry, I couldn't answer: ${e.message}")
            } finally { busy = false }
        }
    }
    LaunchedEffect(msgs.size, busy) { if (msgs.isNotEmpty()) list.animateScrollToItem(msgs.size + (if (busy) 1 else 0)) }

    Column(Modifier.fillMaxSize().imePadding()) {
        TopBar("Ask SRK Bot", onBack) { if (msgs.isNotEmpty()) TextButton(onClick = { msgs.clear() }) { Text("New chat", color = Color.White) } }
        LazyColumn(Modifier.weight(1f).fillMaxWidth().padding(horizontal = 14.dp), state = list, verticalArrangement = Arrangement.spacedBy(8.dp)) {
            item {
                Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        "Hello! Ask me about your medicines, reports, review date, clinic timings or booking. You can write in English, தமிழ், हिन्दी, తెలుగు, ಕನ್ನಡ or മലയാളം.",
                        color = Ui.Muted, fontSize = 15.sp,
                    )
                    if (!signedIn) Text("Sign in under Register / sign in so I can explain your own prescription and reports.", color = Ui.Teal, fontSize = 14.sp)
                    if (msgs.isEmpty()) FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf("How do I take my medicines?", "What do my reports mean?", "When is my review?", "Clinic timings", "என் மருந்துகளை எப்படி சாப்பிடுவது?")
                            .forEach { s -> Choice(s, false) { send(s) } }
                    }
                }
            }
            items(msgs) { (role, text) ->
                val me = role == "user"
                Row(Modifier.fillMaxWidth(), horizontalArrangement = if (me) Arrangement.End else Arrangement.Start) {
                    Text(
                        text, color = Ui.Text, fontSize = 16.sp, lineHeight = 22.sp,
                        modifier = Modifier.widthIn(max = 320.dp).clip(RoundedCornerShape(14.dp))
                            .background(if (me) Color(0xFFE3F3EF) else Color(0xFFEEF4FD))
                            .border(1.dp, if (me) Color(0xFFBFE3DC) else Color(0xFFC9D8F0), RoundedCornerShape(14.dp)).padding(10.dp),
                    )
                }
            }
            if (busy) item { Text("SRK Bot is typing…", color = Ui.Muted, fontSize = 14.sp) }
            item { Text("SRK Bot helps explain; it does not replace your doctor. Emergency? Call 108.", color = Ui.Muted, fontSize = 12.sp, modifier = Modifier.padding(vertical = 8.dp)) }
        }
        Row(Modifier.fillMaxWidth().padding(10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(input, { input = it.take(1000) }, placeholder = { Text("Type your question") }, modifier = Modifier.weight(1f), maxLines = 4)
            Button(onClick = { send(input) }, enabled = !busy && input.isNotBlank()) { Text("Send") }
        }
    }
}
