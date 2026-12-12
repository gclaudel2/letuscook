package com.letusgeek.letuscook

import android.Manifest
import android.content.ClipboardManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.lifecycleScope
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import org.json.JSONObject
import java.io.File

/**
 * Let Us Cook pour Android : le site letuscook (GitHub Pages) dans une WebView, comme l'app iPhone,
 * plus ce qu'un site ne sait pas faire :
 *  • minuteurs → vraies notifications, même écran éteint ou appli fermée ;
 *  • écran gardé allumé pendant la recette ;
 *  • IA du téléphone (Gemini Nano), gratuite et hors ligne, sur les téléphones compatibles ;
 *  • liens d'invitation dans un carnet partagé, et liens de recettes « partagés » depuis Chrome ;
 *  • appareil photo, partage Android, liens e-mail / SMS / WhatsApp.
 */
class MainActivity : ComponentActivity() {

    private lateinit var web: WebView
    private var pageReady = false
    private val pendingScripts = ArrayList<String>()

    private var chooserCallback: ValueCallback<Array<Uri>>? = null
    private var chooserParams: WebChromeClient.FileChooserParams? = null
    private var cameraUri: Uri? = null
    private var pendingWebPermission: PermissionRequest? = null

    // ── Sélection de photos (galerie, fichiers ou appareil photo) ──
    private val chooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        var uris = WebChromeClient.FileChooserParams.parseResult(r.resultCode, r.data)
        val cam = cameraUri
        if ((uris == null || uris.isEmpty()) && r.resultCode == RESULT_OK && cam != null && photoTaken()) uris = arrayOf(cam)
        chooserCallback?.onReceiveValue(uris)
        chooserCallback = null
        cameraUri = null
    }

    /** Autorisation caméra demandée juste avant d'ouvrir le sélecteur de photos (pour proposer l'appareil photo). */
    private val cameraForChooser = registerForActivityResult(ActivityResultContracts.RequestPermission()) { openChooser() }

    /** Autorisation caméra pour la page (commande par geste de la main). */
    private val cameraForPage = registerForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        val req = pendingWebPermission ?: return@registerForActivityResult
        pendingWebPermission = null
        if (ok) req.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) else req.deny()
    }

    private val notifPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        web = WebView(this)
        val root = FrameLayout(this)
        root.setBackgroundColor(SLATE)
        root.addView(web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        setContentView(root)
        // Barres système et clavier : la page se redimensionne, rien n'est caché
        ViewCompat.setOnApplyWindowInsetsListener(root) { v, insets ->
            val b = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(b.left, b.top, b.right, b.bottom)
            WindowInsetsCompat.CONSUMED
        }

        web.setBackgroundColor(SLATE)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = true
            mediaPlaybackRequiresUserGesture = false   // lecture à voix haute du mode cuisine
            cacheMode = WebSettings.LOAD_DEFAULT
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            userAgentString = "$userAgentString letuscook-android"
        }
        web.addJavascriptInterface(Bridge(), "LetUsCookAndroid")

        // Script injecté avant la page : même pont que l'app iPhone (window.webkit.messageHandlers.letuscook)
        val shim = startScript()
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            WebViewCompat.addDocumentStartJavaScript(web, shim, setOf(APP_ORIGIN, OLD_APP_ORIGIN))
        }

        web.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                pageReady = false
                if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) view.evaluateJavascript(shim, null)
            }

            override fun onPageFinished(view: WebView, url: String?) {
                pageReady = true
                pushAIStatus()
                val scripts = ArrayList(pendingScripts)
                pendingScripts.clear()
                if (scripts.isNotEmpty()) view.postDelayed({ scripts.forEach { view.evaluateJavascript(it, null) } }, 600)
            }

            // letuscook reste dans l'app ; le reste part vers Chrome, Mail, Messages, WhatsApp…
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val u = request.url
                val scheme = u.scheme?.lowercase() ?: ""
                if ((scheme == "https" || scheme == "http") && u.host == APP_HOST && (u.path ?: "").startsWith("/relais/rejoindre/")) {
                    pageUrlFor(u)?.let { view.loadUrl(it); return true }   // lien d'invitation touché dans l'app
                }
                if ((scheme == "https" || scheme == "http") && (u.host == APP_HOST || u.host == OLD_APP_HOST)) return false
                if (scheme in setOf("about", "blob", "data")) return false
                pageUrlFor(u)?.let { view.loadUrl(it); return true }   // lien d'invitation touché dans l'app
                openOutside(u)
                return true
            }

            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                recreate()   // la page a planté (mémoire) : on repart proprement
                return true
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(w: WebView, cb: ValueCallback<Array<Uri>>, p: FileChooserParams): Boolean {
                chooserCallback?.onReceiveValue(null)
                chooserCallback = cb
                chooserParams = p
                if (wantsImages(p) && !hasCamera()) cameraForChooser.launch(Manifest.permission.CAMERA) else openChooser()
                return true
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                val video = PermissionRequest.RESOURCE_VIDEO_CAPTURE
                if (request.origin.host != APP_HOST || !request.resources.contains(video)) { request.deny(); return }
                runOnUiThread {
                    if (hasCamera()) request.grant(arrayOf(video))
                    else { pendingWebPermission = request; cameraForPage.launch(Manifest.permission.CAMERA) }
                }
            }

            override fun onJsAlert(v: WebView, url: String?, message: String?, r: JsResult): Boolean {
                AlertDialog.Builder(this@MainActivity).setMessage(message)
                    .setPositiveButton("OK") { _, _ -> r.confirm() }.setOnCancelListener { r.cancel() }.show()
                return true
            }

            override fun onJsConfirm(v: WebView, url: String?, message: String?, r: JsResult): Boolean {
                AlertDialog.Builder(this@MainActivity).setMessage(message)
                    .setPositiveButton("OK") { _, _ -> r.confirm() }
                    .setNegativeButton("Annuler") { _, _ -> r.cancel() }
                    .setOnCancelListener { r.cancel() }.show()
                return true
            }

            override fun onJsPrompt(v: WebView, url: String?, message: String?, def: String?, r: JsPromptResult): Boolean {
                val input = EditText(this@MainActivity).apply { setText(def ?: "") }
                AlertDialog.Builder(this@MainActivity).setMessage(message).setView(input)
                    .setPositiveButton("OK") { _, _ -> r.confirm(input.text.toString()) }
                    .setNegativeButton("Annuler") { _, _ -> r.cancel() }
                    .setOnCancelListener { r.cancel() }.show()
                return true
            }
        }

        // Retour Android : page précédente de letuscook, sinon on quitte
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (web.canGoBack()) web.goBack() else finish()
            }
        })

        // Page de départ : lien d'invitation qui a lancé l'app, sinon l'accueil
        val start = intent?.data?.let { pageUrlFor(it) }
        web.loadUrl(start ?: APP_URL)
        sharedText(intent)?.let { runWhenReady("window.LUC_openUrl && window.LUC_openUrl(${JSONObject.quote(it)})") }
        sharedImage(intent)

        // IA du téléphone : état réel (le script injecté utilise le dernier état connu), téléchargement si besoin
        lifecycleScope.launch {
            LocalAI.refresh(applicationContext)
            pushAIStatus()
        }
        LocalAI.onChange = { runOnUiThread { pushAIStatus() } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        intent.data?.let { pageUrlFor(it) }?.let { web.loadUrl(it); return }
        sharedText(intent)?.let { runWhenReady("window.LUC_openUrl && window.LUC_openUrl(${JSONObject.quote(it)})") }
        sharedImage(intent)
        intent.getStringExtra(EXTRA_OPEN_HASH)?.let { runWhenReady("location.hash = ${JSONObject.quote(it)}") }
    }

    override fun onResume() {
        super.onResume()
        if (pageReady) pushAIStatus()
    }

    /** Script exécuté avant la page : pont natif, clé du relais, IA du téléphone, partage Android. */
    private fun startScript(): String {
        val app = JSONObject()
            .put("key", RELAY_APP_KEY)
            .put("noAI", true)
            .put("store", true)
            .put("platform", "android")
            .put("appleAI", LocalAI.lastKnownStatus(this))
            .put("aiMaxChars", LocalAI.MAX_CHARS)
            .put("aiPairing", true)
            .put("pasteImage", true)
        return """
            window.webkit = { messageHandlers: { letuscook: { postMessage: function (m) { LetUsCookAndroid.post(JSON.stringify(m)); } } } };
            window.LUC_APP = Object.freeze($app);
            navigator.share = function (d) { d = d || {}; LetUsCookAndroid.share(d.title || "", [d.text, d.url].filter(Boolean).join("\n")); return Promise.resolve(); };
            navigator.canShare = function () { return true; };
        """.trimIndent()
    }

    private fun pushAIStatus() {
        if (!pageReady) return
        web.evaluateJavascript("window.LUC_appleAIStatus && window.LUC_appleAIStatus(${JSONObject.quote(LocalAI.status)}); void 0", null)
    }

    private fun runWhenReady(script: String) {
        if (pageReady) web.evaluateJavascript(script, null) else pendingScripts.add(script)
    }

    // ── Liens ──
    /** https://<relais>/rejoindre/<carnet>.<code> → page « rejoindre » de letuscook ; lien letuscook → tel quel. */
    private fun pageUrlFor(link: Uri): String? {
        val path = link.path ?: return null
        if (link.host == RELAY_HOST && path.startsWith("/relais/rejoindre/")) {
            val code = path.removePrefix("/relais/rejoindre/")
            if (!Regex("^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$").matches(code)) return null
            return "$APP_URL#/rejoindre/$code"
        }
        if (link.host == APP_HOST && link.scheme == "https") return link.toString()
        return null
    }

    private fun sharedText(i: Intent?): String? {
        if (i?.action != Intent.ACTION_SEND || i.type != "text/plain") return null
        val t = i.getStringExtra(Intent.EXTRA_TEXT) ?: return null
        i.action = null   // ne pas relancer l'analyse à la rotation
        return t
    }

    /** Image partagée vers l'app (Gmail, Photos, Keep…) → analyse comme une photo de recette. */
    @Suppress("DEPRECATION")
    private fun sharedImage(i: Intent?) {
        if (i?.action != Intent.ACTION_SEND || i.type?.startsWith("image/") != true) return
        val uri = (if (Build.VERSION.SDK_INT >= 33) i.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
                   else i.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri) ?: return
        i.action = null   // ne pas relancer l'analyse à la rotation
        lifecycleScope.launch {
            val b64 = withContext(Dispatchers.IO) { pastedJpeg(uri) } ?: return@launch
            runWhenReady("window.LUC_sharedImage && window.LUC_sharedImage(\"$b64\", \"image/jpeg\"); void 0")
        }
    }

    private fun openOutside(u: Uri) {
        try {
            val intent = if (u.scheme == "intent") Intent.parseUri(u.toString(), Intent.URI_INTENT_SCHEME) else Intent(Intent.ACTION_VIEW, u)
            intent.addCategory(Intent.CATEGORY_BROWSABLE)
            intent.component = null
            intent.selector = null
            startActivity(intent)
        } catch (_: ActivityNotFoundException) {
        } catch (_: Exception) {
        }
    }

    // ── Photos ──
    private fun hasCamera() = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED

    private fun wantsImages(p: WebChromeClient.FileChooserParams) =
        p.acceptTypes.any { it.isBlank() || it.startsWith("image") }

    private fun photoTaken(): Boolean = File(cacheDir, "photos/photo.jpg").let { it.exists() && it.length() > 0 }

    private fun openChooser() {
        val p = chooserParams ?: return
        try {
            val pick = p.createIntent()
            val extras = ArrayList<Intent>()
            if (wantsImages(p) && hasCamera()) {
                val dir = File(cacheDir, "photos").apply { mkdirs() }
                val f = File(dir, "photo.jpg").apply { delete() }
                val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", f)
                cameraUri = uri
                extras.add(Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                    putExtra(MediaStore.EXTRA_OUTPUT, uri)
                    addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                })
            }
            val chooserIntent = Intent.createChooser(pick, "Photo de la recette").apply {
                if (extras.isNotEmpty()) putExtra(Intent.EXTRA_INITIAL_INTENTS, extras.toTypedArray())
            }
            chooser.launch(chooserIntent)
        } catch (_: Exception) {
            chooserCallback?.onReceiveValue(null)
            chooserCallback = null
        }
    }

    // ── Partage Android (remplace navigator.share, absent des WebView) ──
    private fun share(title: String, text: String) {
        try {
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "text/plain"
                if (title.isNotBlank()) putExtra(Intent.EXTRA_SUBJECT, title)
                putExtra(Intent.EXTRA_TEXT, text)
            }
            startActivity(Intent.createChooser(send, null))
        } catch (_: Exception) {
        }
    }

    // ── Messages envoyés par la page (window.webkit.messageHandlers.letuscook.postMessage) ──
    private inner class Bridge {
        @JavascriptInterface
        fun post(json: String) {
            val o = try { JSONObject(json) } catch (_: Exception) { return }
            runOnUiThread { handle(o) }
        }

        @JavascriptInterface
        fun share(title: String, text: String) {
            runOnUiThread { this@MainActivity.share(title, text) }
        }
    }

    private fun handle(o: JSONObject) {
        when (o.optString("type")) {
            "wake" -> if (o.optBoolean("on")) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                      else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            "timers" -> {
                val list = o.optJSONArray("list")
                if (list != null && list.length() > 0 && Build.VERSION.SDK_INT >= 33 &&
                    ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    notifPermission.launch(Manifest.permission.POST_NOTIFICATIONS)   // la première fois : autorisation
                }
                TimerAlarms.sync(this, list)
            }
            "apple-ai" -> {   // texte → recette par l'IA du téléphone ; réponse renvoyée avec le même id
                val id = o.optString("id").filter { it.isLetterOrDigit() }
                val text = o.optString("text")
                val title = o.optString("title")
                val source = o.optString("source", "page")
                lifecycleScope.launch {
                    val result = LocalAI.recipe(text, title, source)
                    web.evaluateJavascript("window.LUC_appleAIDone && window.LUC_appleAIDone(\"$id\", $result); void 0", null)
                }
            }
            "ai-pairing" -> {   // accord mets-vins par l'IA du téléphone ; réponse avec le même id
                val id = o.optString("id").filter { it.isLetterOrDigit() }
                val ings = o.optJSONArray("ingredients")
                val list = (0 until (ings?.length() ?: 0)).map { ings!!.optString(it) }.filter { it.isNotBlank() }
                val title = o.optString("title")
                val steps = o.optString("steps")
                lifecycleScope.launch {
                    val result = LocalAI.pairing(title, list, steps)
                    web.evaluateJavascript("window.LUC_appleAIDone && window.LUC_appleAIDone(\"$id\", $result); void 0", null)
                }
            }
            "paste-image" -> {   // photo du presse-papiers → page, en JPEG base64
                val clip = getSystemService(ClipboardManager::class.java)?.primaryClip
                var uri: Uri? = null
                if (clip != null) for (i in 0 until clip.itemCount) {
                    val u = clip.getItemAt(i).uri ?: continue
                    if ((contentResolver.getType(u) ?: "").startsWith("image/")) { uri = u; break }
                }
                lifecycleScope.launch {
                    val b64 = withContext(Dispatchers.IO) { uri?.let { pastedJpeg(it) } }
                    val arg = if (b64.isNullOrEmpty()) "null" else "\"$b64\""
                    web.evaluateJavascript("window.LUC_pasteImage && window.LUC_pasteImage($arg, \"image/jpeg\"); void 0", null)
                }
            }
            "apple-ai-status" -> lifecycleScope.launch { LocalAI.refresh(applicationContext); pushAIStatus() }
            "push-enable" -> Unit   // notifications des carnets partagés : pas encore sur Android (la page se synchronise toute seule)
        }
    }

    /** Image du presse-papiers, réduite à 1 600 px, en JPEG base64 (sans retour à la ligne). */
    private fun pastedJpeg(uri: Uri): String? = try {
        val bmp = contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it) }
        bmp?.let {
            val scale = minOf(1f, 1600f / maxOf(it.width, it.height))
            val img = if (scale < 1f) Bitmap.createScaledBitmap(it, (it.width * scale).toInt(), (it.height * scale).toInt(), true) else it
            val out = ByteArrayOutputStream()
            img.compress(Bitmap.CompressFormat.JPEG, 85, out)
            Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
        }
    } catch (_: Exception) { null }

    companion object {
        const val APP_URL = "https://letuscook.letusgeek.com/app/"
        const val APP_HOST = "letuscook.letusgeek.com"
        const val APP_ORIGIN = "https://letuscook.letusgeek.com"
        // ancienne adresse : on y passe une fois pour reprendre le carnet rangé sur le téléphone
        const val OLD_APP_HOST = "gclaudel2.github.io"
        const val OLD_APP_ORIGIN = "https://gclaudel2.github.io"
        const val RELAY_HOST = "letuscook.letusgeek.com"
        /** Clé de l'app pour le relais Cloudflare (secret APP_KEY), la même que l'app iPhone. Ne jamais la publier. */
        const val RELAY_APP_KEY = "CLE_APP_KEY_DU_RELAIS"
        const val EXTRA_OPEN_HASH = "openHash"
        const val SLATE = 0xFF1F2A26.toInt()
    }
}
