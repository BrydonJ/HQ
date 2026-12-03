package dev.brydon.hq

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.security.KeyPair
import java.util.concurrent.TimeUnit

/**
 * Keeps the phone's encrypted link to HQ open while the app runs, including in the background, as a
 * foreground service (so its "Connected to HQ" notification stays up). It raises a notification
 * when a session needs the user or finishes. No push service is involved: alerts come over this
 * connection, which is why the app has to keep running.
 *
 * The link: a WebSocket to the user's own relay (relay/ in HQ), then a handshake with HQ through it
 * and AES-GCM frames (Link.kt). Everything runs on one thread, `handler`.
 */
class LinkService : Service() {
    companion object {
        @Volatile var instance: LinkService? = null
            private set

        /** The open screen's listener for events (JSON text), called on the link's thread. */
        @Volatile var ui: ((String) -> Unit)? = null

        /** Whether the app is on screen: HQ then sends the full board, and finished sessions need no alert. */
        @Volatile var visible = false
            private set

        fun setVisible(v: Boolean) {
            visible = v
            instance?.visibleChanged(v)
        }

        const val ACTION_DISCONNECT = "dev.brydon.hq.DISCONNECT"
        const val EXTRA_PAIR = "pair"
        const val EXTRA_CELL = "cell"

        private const val CH_LINK = "link"
        private const val CH_NEEDS = "needs"
        private const val CH_DONE = "done"
        private const val ID_LINK = 1
        private const val ID_NEEDS = 2
        private const val ID_DONE = 3
        private const val PING_MS = 30_000L
        private const val SILENT_MS = 75_000L
        private const val RETRY_MIN_MS = 2_000L
        private const val RETRY_MAX_MS = 60_000L

        fun start(context: Context, pairLink: String? = null) {
            val intent = Intent(context, LinkService::class.java)
            if (pairLink != null) intent.putExtra(EXTRA_PAIR, pairLink)
            ContextCompat.startForegroundService(context, intent)
        }

        /** The status while the service is not running. */
        fun idleStatus(context: Context, paired: Boolean, error: String = ""): String =
            status(context, paired, false, if (paired) "off" else "wait", error, "")

        private fun status(context: Context, paired: Boolean, pairing: Boolean, conn: String, error: String, name: String): String {
            val power = context.getSystemService(PowerManager::class.java)
            return JSONObject()
                .put("t", "status")
                .put("paired", paired)
                .put("pairing", pairing)
                .put("conn", conn)
                .put("error", error)
                .put("name", name)
                .put("batteryLimited", !power.isIgnoringBatteryOptimizations(context.packageName))
                .put("notificationsOff", !NotificationManagerCompat.from(context).areNotificationsEnabled())
                .toString()
        }
    }

    private enum class Stage { IDLE, HELLO, CONFIRM, OPEN }

    private class Seen(val working: Boolean, val prompts: Set<String>)

    private lateinit var thread: HandlerThread
    private lateinit var handler: Handler
    private lateinit var store: Store
    private val http = OkHttpClient.Builder().readTimeout(0, TimeUnit.MILLISECONDS).build()

    // Read by the screen's thread too (statusJson), written only on the link's.
    @Volatile private var paired: Store.Paired? = null
    @Volatile private var pairing: Link.Pairing? = null
    private var pairKeys: KeyPair? = null
    @Volatile private var hqName = "HQ"

    private var ws: WebSocket? = null
    private var gen = 0                 // the socket's generation: callbacks of an older one are ignored
    private var stage = Stage.IDLE
    private var eph: KeyPair? = null
    private var channel: Link.Channel? = null
    @Volatile private var conn = "wait" // on | wait | away | off
    @Volatile private var error = ""
    private var retryMs = RETRY_MIN_MS
    private var lastHeard = 0L
    private var refused = false         // HQ said why before hanging up

    @Volatile var board: String? = null // the last full board, for a screen that opens
        private set
    private var seen = HashMap<String, Seen>()
    private val notified = HashSet<String>()

    private val connectRun = Runnable { connect() }
    private val pingRun = object : Runnable {
        override fun run() {
            val socket = ws ?: return
            if (System.currentTimeMillis() - lastHeard > SILENT_MS) {
                socket.cancel() // the network went quiet: start over
                return
            }
            socket.send("ping")
            handler.postDelayed(this, PING_MS)
        }
    }

    private val network = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(n: Network) {
            handler.post {
                if (ws == null && (paired != null || pairing != null)) {
                    handler.removeCallbacks(connectRun)
                    retryMs = RETRY_MIN_MS
                    connect()
                }
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        store = Store(this)
        thread = HandlerThread("hq-link").apply { start() }
        handler = Handler(thread.looper)
        channels()
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_DISCONNECT) {
            store.stopped = true
            handler.post { closeSocket(); conn = "off"; publish() }
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent == null && store.stopped) { // a restart by the system after Disconnect
            stopSelf()
            return START_NOT_STICKY
        }
        if (!foreground()) {
            stopSelf()
            return START_NOT_STICKY
        }
        store.stopped = false
        val pairText = intent?.getStringExtra(EXTRA_PAIR)
        handler.post {
            if (pairText != null) {
                val p = Link.readPairLink(pairText)
                if (p == null) {
                    error = "That is not an HQ pairing code."
                } else {
                    pairing = p
                    pairKeys = Link.generate()
                    error = ""
                    closeSocket()
                }
            }
            if (paired == null) paired = store.load()
            if (paired == null && pairing == null) {
                publish()
                stopNow()
            } else if (ws == null) {
                connect()
            } else {
                publish()
            }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        instance = null
        try {
            getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network)
        } catch (e: Exception) {
            // not registered
        }
        handler.post { closeSocket() }
        thread.quitSafely()
        super.onDestroy()
    }

    // ---------- what the screen asks ----------

    fun statusJson(): String = status(this, paired != null, pairing != null, conn, error, hqName)

    private fun visibleChanged(v: Boolean) {
        handler.post {
            if (stage == Stage.OPEN) seal(JSONObject().put("t", "visible").put("visible", v))
            if (v) for (cell in seen.keys) cancel(cell, ID_DONE) // the user is looking now
        }
    }

    /** An action for HQ, {id, action, args}; its reply comes back to the screen as {t:"reply", id, reply}. */
    fun call(json: String) = handler.post {
        val msg = try { JSONObject(json) } catch (e: Exception) { return@post }
        if (stage != Stage.OPEN) {
            reply(msg.opt("id"), "Not connected to HQ right now.")
            return@post
        }
        seal(JSONObject().put("t", "call").put("id", msg.opt("id")).put("action", msg.optString("action")).put("args", msg.optJSONObject("args") ?: JSONObject()))
    }

    /** Forgets HQ: tells it to forget this phone too when it can, then stops. */
    fun unpair() = handler.post {
        if (stage == Stage.OPEN) seal(JSONObject().put("t", "forget"))
        ws?.close(1000, "Unpaired")
        ws = null
        forgetPairing("")
    }

    // ---------- the connection ----------

    private fun connect() {
        handler.removeCallbacks(connectRun)
        closeSocket()
        val relay = pairing?.relay ?: paired?.relay ?: return
        val room = pairing?.room ?: paired?.room ?: return
        conn = "wait"
        refused = false
        publish()
        val mine = ++gen
        lastHeard = System.currentTimeMillis()
        ws = http.newWebSocket(Request.Builder().url("$relay/v1/$room/phone").build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = on(mine) {
                lastHeard = System.currentTimeMillis()
                handler.postDelayed(pingRun, PING_MS)
            }
            override fun onMessage(webSocket: WebSocket, text: String) = on(mine) {
                lastHeard = System.currentTimeMillis()
                if (text != "pong") onRelay(text)
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                on(mine) { gone(code) }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = on(mine) { gone(0) }
        })
    }

    private fun on(mine: Int, run: () -> Unit) {
        handler.post { if (mine == gen && ws != null) run() }
    }

    private fun closeSocket() {
        gen++
        handler.removeCallbacks(pingRun)
        handler.removeCallbacks(connectRun)
        ws?.cancel()
        ws = null
        stage = Stage.IDLE
        channel = null
        eph = null
    }

    private fun gone(code: Int) {
        val wasOpen = stage == Stage.OPEN
        closeSocket()
        if (code == 4003 && wasOpen && !refused) return forgetPairing("HQ removed this phone. Scan a new code to pair it again.")
        conn = if (code == 4004) "away" else "off"
        publish()
        handler.removeCallbacks(connectRun)
        handler.postDelayed(connectRun, retryMs)
        retryMs = minOf(retryMs * 2, RETRY_MAX_MS)
    }

    private fun onRelay(text: String) {
        val frame = try { JSONObject(text) } catch (e: Exception) { return }
        when {
            frame.has("hq") -> if (frame.optBoolean("hq")) hello() else {
                stage = Stage.IDLE
                channel = null
                conn = "away"
                publish()
            }
            frame.has("d") -> onFrame(frame.optString("d"))
        }
    }

    private fun hello() {
        val keys = pairKeys ?: paired?.keys ?: return
        val staticRaw = Link.publicRaw(keys.public)
        val e = Link.generate()
        val ephRaw = Link.publicRaw(e.public)
        eph = e
        channel = null
        val hello = JSONObject().put("t", "hello").put("v", Link.VERSION).put("id", Link.phoneId(staticRaw)).put("e", Link.b64u(ephRaw))
        pairing?.let { p ->
            hello.put("pub", Link.b64u(staticRaw)).put("pair", Link.b64u(Link.pairProof(p.code, staticRaw, ephRaw, p.hqPub)))
        }
        stage = Stage.HELLO
        ws?.send(JSONObject().put("d", hello.toString()).toString())
    }

    private fun onFrame(d: String) {
        val frame = try { JSONObject(d) } catch (e: Exception) { return broken() }
        if (frame.has("t")) { // in the clear: only a welcome or a refusal
            when (frame.optString("t")) {
                "refused" -> refusedBy(frame.optString("why"))
                "welcome" -> if (stage == Stage.HELLO) welcome(frame) else broken()
                else -> broken()
            }
            return
        }
        val ch = channel ?: return broken()
        val msg = try { JSONObject(ch.open(d)) } catch (e: Exception) { return broken() }
        when (stage) {
            Stage.CONFIRM -> if (msg.optString("t") == "ok") opened() else broken()
            Stage.OPEN -> onMessage(msg)
            else -> broken()
        }
    }

    private fun welcome(w: JSONObject) {
        try {
            require(w.optInt("v") == Link.VERSION)
            val keys = pairKeys ?: paired?.keys ?: return
            val hqPub = pairing?.hqPub ?: paired?.hqPub ?: return
            val e = eph ?: return
            val hqEphRaw = Link.unb64u(w.optString("e"), Link.PUBLIC_LEN)
            val k = Link.sessionKeys(e.private, keys.private, Link.importPublic(hqEphRaw), Link.importPublic(hqPub),
                Link.publicRaw(e.public), hqEphRaw)
            channel = Link.Channel(k.toHq, k.toPhone)
            hqName = w.optString("name").ifBlank { "HQ" }.take(60)
            stage = Stage.CONFIRM
        } catch (e: Exception) {
            broken()
        }
    }

    /** HQ's first sealed frame opened, so it holds the key the QR code showed: the link is up. */
    private fun opened() {
        stage = Stage.OPEN
        seal(JSONObject().put("t", "hi").put("name", Build.MODEL.take(40)).put("visible", visible))
        val p = pairing
        val k = pairKeys
        if (p != null && k != null) {
            val done = Store.Paired(p.relay, p.room, p.hqPub, hqName, k, Link.publicRaw(k.public))
            store.save(done)
            paired = done
            pairing = null
            pairKeys = null
        }
        conn = "on"
        error = ""
        retryMs = RETRY_MIN_MS
        publish()
    }

    private fun refusedBy(why: String) {
        refused = true
        val pairingNow = pairing != null
        when (why) {
            "unknown" -> if (!pairingNow) return forgetPairing("HQ no longer knows this phone. Scan a new code to pair it again.")
            "expired" -> if (pairingNow) return pairingFailed("That code has expired. Show a new one in HQ and scan it again.")
            "code" -> if (pairingNow) return pairingFailed("That code did not work. Show a new one in HQ and scan it again.")
            "full" -> if (pairingNow) return pairingFailed("HQ already has 10 phones paired. Remove one in HQ first.")
            "version" -> error = "This app and HQ need updating to the same version."
        }
        // Otherwise the relay hangs up next, and the link tries again.
    }

    private fun broken() {
        ws?.cancel() // onFailure follows, and the link tries again
    }

    private fun pairingFailed(why: String) {
        pairing = null
        pairKeys = null
        error = why
        closeSocket()
        if (paired != null) connect() else { conn = "off"; publish(); stopNow() }
    }

    private fun forgetPairing(why: String) {
        closeSocket()
        handler.removeCallbacks(connectRun)
        store.clear()
        paired = null
        pairing = null
        pairKeys = null
        board = null
        seen.clear()
        notified.clear()
        error = why
        conn = "off"
        NotificationManagerCompat.from(this).cancelAll()
        publish()
        stopNow()
    }

    private fun stopNow() {
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun seal(message: JSONObject) {
        val ch = channel ?: return
        try {
            ws?.send(JSONObject().put("d", ch.seal(message.toString())).toString())
        } catch (e: Exception) {
            broken()
        }
    }

    // ---------- what HQ says ----------

    private fun onMessage(msg: JSONObject) {
        when (msg.optString("t")) {
            "board" -> msg.optJSONObject("board")?.let { b ->
                alerts(b)
                if (!b.optBoolean("lite")) {
                    val text = b.toString()
                    board = text
                    ui?.invoke("{\"t\":\"board\",\"board\":$text}")
                }
            }
            "reply" -> ui?.invoke(JSONObject().put("t", "reply").put("id", msg.opt("id")).put("reply", msg.optJSONObject("reply") ?: JSONObject()).toString())
        }
    }

    private fun reply(id: Any?, error: String) {
        ui?.invoke(JSONObject().put("t", "reply").put("id", id).put("reply", JSONObject().put("ok", false).put("error", error)).toString())
    }

    private fun publish() {
        ui?.invoke(statusJson())
        foreground()
    }

    // ---------- notifications ----------

    private fun channels() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_LINK, getString(R.string.channel_link), NotificationManager.IMPORTANCE_LOW).apply {
            description = getString(R.string.channel_link_desc)
            setShowBadge(false)
        })
        nm.createNotificationChannel(NotificationChannel(CH_NEEDS, getString(R.string.channel_needs), NotificationManager.IMPORTANCE_HIGH))
        nm.createNotificationChannel(NotificationChannel(CH_DONE, getString(R.string.channel_done), NotificationManager.IMPORTANCE_DEFAULT))
    }

    private fun openApp(cell: String?): PendingIntent {
        val intent = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        if (cell != null) intent.putExtra(EXTRA_CELL, cell)
        return PendingIntent.getActivity(this, cell?.hashCode() ?: 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    /** Puts up (or refreshes) the "Connected to HQ" notification; false if Android would not let it start. */
    private fun foreground(): Boolean {
        val text = when (conn) {
            "on" -> getString(R.string.link_on, hqName)
            "away" -> getString(R.string.link_away)
            "off" -> getString(R.string.link_off)
            else -> getString(R.string.link_wait)
        }
        val stop = PendingIntent.getService(this, 1, Intent(this, LinkService::class.java).setAction(ACTION_DISCONNECT), PendingIntent.FLAG_IMMUTABLE)
        val n = NotificationCompat.Builder(this, CH_LINK)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(text)
            .setContentText(getString(R.string.link_keep))
            .setContentIntent(openApp(null))
            .setOngoing(true)
            .setSilent(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(0, getString(R.string.disconnect), stop)
            .build()
        return try {
            if (Build.VERSION.SDK_INT >= 34) {
                ServiceCompat.startForeground(this, ID_LINK, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
            } else {
                startForeground(ID_LINK, n)
            }
            true
        } catch (e: Exception) {
            false // Android refused a start from the background: the app starts it when opened
        }
    }

    /** Notifies when a session starts waiting on the user, and when one finishes while the app is out of sight. */
    private fun alerts(b: JSONObject) {
        val cells = b.optJSONArray("cells") ?: return
        val now = HashMap<String, Seen>()
        val waiting = HashSet<String>()
        for (i in 0 until cells.length()) {
            val c = cells.optJSONObject(i) ?: continue
            val id = c.optString("id")
            if (id.isEmpty()) continue
            val title = c.optString("title").ifBlank { "A session" }
            val prompts = c.optJSONArray("prompts")
            val ids = LinkedHashMap<String, String>()
            for (j in 0 until (prompts?.length() ?: 0)) {
                val p = prompts!!.optJSONObject(j) ?: continue
                ids["$id/${p.optString("id")}"] = p.optString("title")
            }
            waiting += ids.keys
            val working = c.optBoolean("working")
            val before = seen[id]
            val fresh = ids.filterKeys { it !in notified }
            if (fresh.isNotEmpty()) {
                notified += fresh.keys
                if (!visible) post(id, ID_NEEDS, CH_NEEDS, getString(R.string.needs_you, title), fresh.values.first().ifBlank { getString(R.string.needs_you_text) })
            }
            if (ids.isEmpty() && before != null && before.prompts.isNotEmpty()) cancel(id, ID_NEEDS)
            if (before != null && before.working && !working && ids.isEmpty() && !visible) {
                post(id, ID_DONE, CH_DONE, getString(R.string.finished, title), getString(R.string.finished_text))
            }
            now[id] = Seen(working, ids.keys)
        }
        for (gone in seen.keys - now.keys) cancel(gone, ID_NEEDS)
        notified.retainAll(waiting)
        seen = now
    }

    @SuppressLint("MissingPermission")
    private fun post(cell: String, id: Int, channel: String, title: String, text: String) {
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
        val n: Notification = NotificationCompat.Builder(this, channel)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setContentIntent(openApp(cell))
            .setAutoCancel(true)
            .setCategory(if (channel == CH_NEEDS) NotificationCompat.CATEGORY_REMINDER else NotificationCompat.CATEGORY_STATUS)
            .build()
        NotificationManagerCompat.from(this).notify(cell, id, n)
    }

    private fun cancel(cell: String, id: Int) = NotificationManagerCompat.from(this).cancel(cell, id)
}
