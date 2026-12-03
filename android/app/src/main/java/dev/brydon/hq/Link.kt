package dev.brydon.hq

import org.json.JSONObject
import java.math.BigInteger
import java.net.URI
import java.net.URLDecoder
import java.nio.ByteBuffer
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.PublicKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * The phone link's crypto and wire format: the same steps as HQ's ui/phonelink.js, checked against
 * the same test vectors (tests/phone-link-vectors.json, read by LinkTest). Plain JVM, so it runs in
 * unit tests as it does on the phone.
 *
 * ECDH on P-256, HKDF-SHA256 over ECDH(ephemeral, ephemeral) || ECDH(long-term, long-term), then
 * AES-256-GCM with an implicit counter as the nonce, one key per direction. The relay sees only
 * sealed frames.
 */
object Link {
    const val VERSION = 1
    const val LABEL = "hq-link-v1"
    const val PUBLIC_LEN = 65
    const val CODE_LEN = 16
    const val MAX_FRAME = 8 * 1024 * 1024

    private val B64U = Regex("^[A-Za-z0-9_-]*$")
    private val ROOM = Regex("^[A-Za-z0-9_-]{22,64}$")

    fun b64u(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    fun unb64u(text: String?, length: Int? = null): ByteArray {
        require(text != null && B64U.matches(text)) { "bad base64url" }
        val out = Base64.getUrlDecoder().decode(text)
        require(length == null || out.size == length) { "wrong length" }
        return out
    }

    fun utf8(text: String) = text.toByteArray(Charsets.UTF_8)

    fun concat(vararg parts: ByteArray): ByteArray {
        val out = ByteArray(parts.sumOf { it.size })
        var at = 0
        for (p in parts) { p.copyInto(out, at); at += p.size }
        return out
    }

    fun sha256(vararg parts: ByteArray): ByteArray =
        MessageDigest.getInstance("SHA-256").run { parts.forEach { update(it) }; digest() }

    fun hmac(key: ByteArray, data: ByteArray): ByteArray =
        Mac.getInstance("HmacSHA256").run { init(SecretKeySpec(key, "HmacSHA256")); doFinal(data) }

    /** HKDF-SHA256 (RFC 5869), as WebCrypto's. */
    fun hkdf(ikm: ByteArray, salt: ByteArray, info: String, length: Int): ByteArray {
        val prk = hmac(if (salt.isEmpty()) ByteArray(32) else salt, ikm)
        val out = ByteArray(length)
        var t = ByteArray(0)
        var at = 0
        var i = 1
        while (at < length) {
            t = hmac(prk, concat(t, utf8(info), byteArrayOf(i.toByte())))
            val n = minOf(t.size, length - at)
            t.copyInto(out, at, 0, n)
            at += n
            i++
        }
        return out
    }

    /** Compares in time that does not depend on where the arrays differ. */
    fun same(a: ByteArray, b: ByteArray) = MessageDigest.isEqual(a, b)

    // ---------- P-256 ----------

    private val curve: ECParameterSpec by lazy { (generate().public as ECPublicKey).params }
    private val P = BigInteger("ffffffff00000001000000000000000000000000ffffffffffffffffffffffff", 16)
    private val A = BigInteger("ffffffff00000001000000000000000000000000fffffffffffffffffffffffc", 16)
    private val B = BigInteger("5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b", 16)

    fun generate(): KeyPair = KeyPairGenerator.getInstance("EC").run {
        initialize(ECGenParameterSpec("secp256r1"))
        generateKeyPair()
    }

    /** An uncompressed point: 0x04 || x || y, 32 bytes each. */
    fun publicRaw(key: PublicKey): ByteArray {
        val w = (key as ECPublicKey).w
        return concat(byteArrayOf(4), fixed(w.affineX), fixed(w.affineY))
    }

    private fun fixed(n: BigInteger): ByteArray {
        val b = n.toByteArray()
        return when {
            b.size == 32 -> b
            b.size > 32 -> b.copyOfRange(b.size - 32, b.size)
            else -> ByteArray(32 - b.size) + b
        }
    }

    /** A peer's public key, refused unless it is a point on P-256 (an invalid point leaks the private key). */
    fun importPublic(raw: ByteArray): PublicKey {
        require(raw.size == PUBLIC_LEN && raw[0] == 4.toByte()) { "not a P-256 public key" }
        val x = BigInteger(1, raw.copyOfRange(1, 33))
        val y = BigInteger(1, raw.copyOfRange(33, 65))
        require(x < P && y < P) { "not a P-256 public key" }
        require(y.multiply(y).mod(P) == x.pow(3).add(A.multiply(x)).add(B).mod(P)) { "not on P-256" }
        return KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(x, y), curve))
    }

    fun dh(priv: PrivateKey, pub: PublicKey): ByteArray = KeyAgreement.getInstance("ECDH").run {
        init(priv)
        doPhase(pub, true)
        val s = generateSecret()
        if (s.size == 32) s else fixed(BigInteger(1, s))
    }

    fun phoneId(staticPub: ByteArray) = b64u(sha256(staticPub)).substring(0, 22)

    /** HMAC(code, label || the phone's keys || HQ's key): proves the phone read the QR code. */
    fun pairProof(code: ByteArray, phoneStatic: ByteArray, phoneEph: ByteArray, hqStatic: ByteArray) =
        hmac(code, concat(utf8("$LABEL pair"), phoneStatic, phoneEph, hqStatic))

    class Keys(val toHq: ByteArray, val toPhone: ByteArray)

    fun sessionKeys(
        ephPriv: PrivateKey, staticPriv: PrivateKey, peerEph: PublicKey, peerStatic: PublicKey,
        phoneEphRaw: ByteArray, hqEphRaw: ByteArray,
    ): Keys {
        val ikm = concat(dh(ephPriv, peerEph), dh(staticPriv, peerStatic))
        val salt = sha256(utf8(LABEL), phoneEphRaw, hqEphRaw)
        val okm = hkdf(ikm, salt, "$LABEL keys", 64)
        return Keys(okm.copyOfRange(0, 32), okm.copyOfRange(32, 64))
    }

    private fun nonce(counter: Long): ByteArray = ByteBuffer.allocate(12).putLong(4, counter).array()

    /** One encrypted connection. A frame that does not open breaks it for good. Not thread-safe: use from one thread. */
    class Channel(sendKey: ByteArray, recvKey: ByteArray) {
        private val sendKey = SecretKeySpec(sendKey, "AES")
        private val recvKey = SecretKeySpec(recvKey, "AES")
        private var sent = 0L
        private var received = 0L
        var broken = false
            private set

        /** Seals a JSON text and returns the frame, {"c": ...}. */
        fun seal(json: String): String {
            check(!broken) { "the link is broken" }
            val c = Cipher.getInstance("AES/GCM/NoPadding")
            c.init(Cipher.ENCRYPT_MODE, sendKey, GCMParameterSpec(128, nonce(sent++)))
            c.updateAAD(utf8(LABEL))
            return JSONObject().put("c", b64u(c.doFinal(utf8(json)))).toString()
        }

        /** Opens a frame into its JSON text, or throws (and stays broken). */
        fun open(frame: String): String {
            check(!broken) { "the link is broken" }
            try {
                require(frame.length <= MAX_FRAME) { "frame too big" }
                val c = Cipher.getInstance("AES/GCM/NoPadding")
                c.init(Cipher.DECRYPT_MODE, recvKey, GCMParameterSpec(128, nonce(received)))
                c.updateAAD(utf8(LABEL))
                val plain = c.doFinal(unb64u(JSONObject(frame).getString("c")))
                received++
                val text = Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(plain)).toString()
                JSONObject(text) // only objects are messages
                return text
            } catch (e: Exception) {
                broken = true
                throw e
            }
        }
    }

    /** What a pairing QR code carries. */
    class Pairing(val relay: String, val room: String, val hqPub: ByteArray, val code: ByteArray, val name: String)

    /** Reads a pairing link (https://<relay>/pair#v=1&r=..&k=..&c=..&n=..), or null when the text is not one. */
    fun readPairLink(text: String): Pairing? = try {
        val uri = URI(text.trim())
        require(uri.scheme == "https" && uri.rawPath == "/pair" && uri.rawUserInfo == null && !uri.host.isNullOrEmpty())
        val params = (uri.rawFragment ?: "").split('&').filter { it.isNotEmpty() }.associate {
            val eq = it.indexOf('=')
            val k = if (eq < 0) it else it.substring(0, eq)
            val v = if (eq < 0) "" else it.substring(eq + 1)
            URLDecoder.decode(k, "UTF-8") to URLDecoder.decode(v, "UTF-8")
        }
        require(params["v"] == VERSION.toString() && ROOM.matches(params["r"] ?: ""))
        val origin = "https://${uri.host.lowercase()}" + (if (uri.port == -1 || uri.port == 443) "" else ":${uri.port}")
        Pairing(origin, params.getValue("r"), unb64u(params["k"], PUBLIC_LEN), unb64u(params["c"], CODE_LEN),
            (params["n"] ?: "").ifBlank { "HQ" }.take(60))
    } catch (e: Exception) {
        null
    }
}
