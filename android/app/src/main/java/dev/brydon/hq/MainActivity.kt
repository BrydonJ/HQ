package dev.brydon.hq

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import org.json.JSONObject

/**
 * The app's one screen: HQ's phone page (assets/phone/) in a WebView, talking to LinkService through
 * the `HQApp` bridge. The page never touches the network: it only loads from the app itself.
 */
class MainActivity : ComponentActivity() {
    private lateinit var web: WebView
    private var ready = false
    private val queued = ArrayList<String>()
    private var openCell: String? = null

    private val scan = registerForActivityResult(ScanContract()) { result ->
        val text = result.contents ?: return@registerForActivityResult
        if (Link.readPairLink(text) == null) {
            send(JSONObject().put("t", "toast").put("text", "That is not an HQ pairing code.").put("bad", true).toString())
            return@registerForActivityResult
        }
        askForNotifications()
        LinkService.start(this, text)
    }

    private var notificationsAsked = false // by the user's tap, rather than at pairing
    private val notifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        // Android stops showing its question after two refusals: the app's settings are the way then.
        if (!granted && notificationsAsked) startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
        notificationsAsked = false
        pushStatus()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val assets = WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this)).build()
        web = WebView(this)
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
        }
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                assets.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url
                if (url.host == HOST) return false
                if (url.scheme == "https") startActivity(Intent(Intent.ACTION_VIEW, url)) // a link in a reply: the browser opens it
                return true
            }
        }
        web.addJavascriptInterface(Bridge(), "HQApp")
        // Android 15 draws apps edge to edge: keep the page clear of the bars, the notch and the keyboard.
        val frame = FrameLayout(this).apply { addView(web) }
        ViewCompat.setOnApplyWindowInsetsListener(frame) { v, insets ->
            val i = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            v.setPadding(i.left, i.top, i.right, i.bottom)
            WindowInsetsCompat.CONSUMED
        }
        frame.setBackgroundColor(getColor(R.color.background))
        setContentView(frame)
        openCell = intent.getStringExtra(LinkService.EXTRA_CELL)
        web.loadUrl("https://$HOST/assets/phone/index.html")

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                web.evaluateJavascript("(function(){var b=document.getElementById('back');if(b&&!b.classList.contains('hidden')){b.click();return true}return false})()") { went ->
                    if (went != "true") moveTaskToBack(true) // keep running rather than close
                }
            }
        })
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        intent.getStringExtra(LinkService.EXTRA_CELL)?.let { send(JSONObject().put("t", "open").put("cell", it).toString()) }
    }

    override fun onStart() {
        super.onStart()
        LinkService.ui = { text -> runOnUiThread { send(text) } }
        if (Store(this).load() != null) LinkService.start(this)
        LinkService.setVisible(true)
        pushStatus()
    }

    override fun onResume() {
        super.onResume()
        pushStatus() // back from Android's settings, perhaps
    }

    override fun onStop() {
        LinkService.setVisible(false)
        LinkService.ui = null
        super.onStop()
    }

    private fun statusJson(): String =
        LinkService.instance?.statusJson() ?: LinkService.idleStatus(this, Store(this).load() != null)

    private fun pushStatus() = send(statusJson())

    /** Hands an event to the page (on the main thread), or keeps it until the page is ready. */
    private fun send(text: String) {
        if (!ready) {
            queued += text
            return
        }
        web.evaluateJavascript("window.hqNative(${JSONObject.quote(text)})", null)
    }

    private fun askForNotifications() {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            notifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    /** What the page may call. Each runs on a WebView thread. */
    inner class Bridge {
        @JavascriptInterface fun status(): String = statusJson()

        @JavascriptInterface fun board(): String = LinkService.instance?.board ?: ""

        @JavascriptInterface fun ready() = runOnUiThread {
            ready = true
            queued.forEach { send(it) }
            queued.clear()
            openCell?.let { send(JSONObject().put("t", "open").put("cell", it).toString()) }
            openCell = null
        }

        @JavascriptInterface fun call(json: String) {
            val service = LinkService.instance
            if (service != null) {
                service.call(json)
            } else {
                val id = try { JSONObject(json).opt("id") } catch (e: Exception) { null }
                val reply = JSONObject().put("ok", false).put("error", "Not connected to HQ right now.")
                runOnUiThread { send(JSONObject().put("t", "reply").put("id", id).put("reply", reply).toString()) }
            }
        }

        @JavascriptInterface fun scan() = runOnUiThread {
            scan.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setPrompt("Scan the code HQ shows").setBeepEnabled(false))
        }

        @JavascriptInterface fun unpair() = runOnUiThread {
            val service = LinkService.instance
            if (service != null) service.unpair() else Store(this@MainActivity).clear()
            pushStatus()
        }

        @SuppressLint("BatteryLife") // the app's whole job is to stay connected; the user is asked
        @JavascriptInterface fun allowBackground() = runOnUiThread {
            try {
                startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
            } catch (e: Exception) {
                startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            }
        }

        @JavascriptInterface fun allowNotifications() = runOnUiThread {
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                notificationsAsked = true
                notifications.launch(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
            }
        }
    }

    private companion object {
        const val HOST = WebViewAssetLoader.DEFAULT_DOMAIN
    }
}
