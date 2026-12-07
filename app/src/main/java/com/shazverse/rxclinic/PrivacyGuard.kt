package com.shazverse.rxclinic

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.webkit.WebViewClient
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Patient-data guard (OpenMed, on this phone).
 *
 * Before a prompt goes to the AI, names, places, phone, Aadhaar, Patient ID and hospital numbers are
 * swapped for placeholders such as [NAME_1]; the AI's answer gets the real values back. The OpenMed
 * model runs in a hidden WebView loading `<server>/openmed/guard.html` (the same guard the HMIS uses),
 * so the text is checked on the phone and never sent anywhere to be checked. The model (≈70 MB)
 * downloads once. If the guard can't run, the prompt goes as it is and the server's own pattern check
 * (phone, Aadhaar, Patient ID, e-mail, "Mr./Mrs. Name") still applies.
 */
object PrivacyGuard {
    class Result(val text: String, val map: Map<String, String>)

    private val main = Handler(Looper.getMainLooper())
    private val waiting = ConcurrentHashMap<String, CompletableDeferred<JSONObject>>()
    private val ids = AtomicInteger()
    private var app: Context? = null
    private var server = ""
    private var web: WebView? = null
    @Volatile private var loaded = false
    private val placeholder = Regex("""\[[A-Z]+_\d+]""")

    /** Call once at start-up; [warm] = start loading the model now (for doctors). */
    fun init(context: Context, serverUrl: String, warm: Boolean) {
        app = context.applicationContext
        main.post {
            if (serverUrl != server) { web?.destroy(); web = null; server = serverUrl }
            if (warm) ensure()
        }
    }

    internal object Bridge {
        @JavascriptInterface
        fun result(id: String, json: String) {
            waiting.remove(id)?.complete(runCatching { JSONObject(json) }.getOrElse { JSONObject() })
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
    private fun ensure(): WebView? { // main thread only
        web?.let { return it }
        val ctx = app ?: return null
        if (server.isBlank()) return null
        loaded = false
        val w = WebView(ctx)
        w.settings.javaScriptEnabled = true
        w.settings.domStorageEnabled = true
        w.addJavascriptInterface(Bridge, "RxNative")
        w.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) { loaded = true }
        }
        w.loadUrl("$server/openmed/guard.html")
        web = w
        return w
    }

    /** Swap identifiers for placeholders. Never throws: on any problem the text comes back unchanged. */
    suspend fun protect(text: String, known: List<String> = emptyList(), timeoutMs: Long = 20_000): Result {
        if (text.isBlank()) return Result(text, emptyMap())
        val id = "g" + ids.incrementAndGet()
        val done = CompletableDeferred<JSONObject>()
        waiting[id] = done
        val js = "window.rxProtect?rxProtect(" + JSONObject.quote(id) + "," + JSONObject.quote(text) + "," +
            JSONObject.quote(JSONArray(known.filter { it.isNotBlank() }).toString()) + ")" +
            ":RxNative.result(" + JSONObject.quote(id) + ",'{\"ok\":false}')"
        main.post {
            val w = ensure()
            if (w == null) { waiting.remove(id)?.complete(JSONObject()); return@post }
            var tries = 0
            fun send() {
                if (loaded) w.evaluateJavascript(js, null)
                else if (tries++ < 75) main.postDelayed({ send() }, 200)
                else waiting.remove(id)?.complete(JSONObject())
            }
            send()
        }
        val r = withTimeoutOrNull(timeoutMs) { done.await() }
        waiting.remove(id)
        if (r == null || !r.optBoolean("ok")) return Result(text, emptyMap())
        val m = r.optJSONObject("map") ?: JSONObject()
        val map = m.keys().asSequence().associateWith { m.optString(it) }
        return Result(r.optString("text", text), map)
    }

    /** Put the real values back into the AI's answer. */
    fun restore(json: JSONObject, map: Map<String, String>): JSONObject {
        if (map.isEmpty()) return json
        val s = placeholder.replace(json.toString()) { m -> map[m.value]?.let { JSONObject.quote(it).drop(1).dropLast(1) } ?: m.value }
        return runCatching { JSONObject(s) }.getOrDefault(json)
    }
}
