package dev.brydon.hq

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyStore
import java.security.spec.PKCS8EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * What pairing leaves on the phone: the relay, HQ's room and public key, and this phone's own key
 * pair. The private key is kept encrypted with an AES key that lives in the Android Keystore and
 * never leaves it, so a copy of the app's files alone does not give it away.
 */
class Store(context: Context) {
    class Paired(val relay: String, val room: String, val hqPub: ByteArray, val hqName: String, val keys: KeyPair, val pubRaw: ByteArray)

    private val prefs = context.getSharedPreferences("link", Context.MODE_PRIVATE)

    fun load(): Paired? = try {
        val relay = prefs.getString("relay", null) ?: return null
        val room = prefs.getString("room", null) ?: return null
        val hqPub = Link.unb64u(prefs.getString("hqPub", null), Link.PUBLIC_LEN)
        val pubRaw = Link.unb64u(prefs.getString("pub", null), Link.PUBLIC_LEN)
        val sealed = Link.unb64u(prefs.getString("priv", null))
        val pkcs8 = unwrap(sealed)
        val priv = KeyFactory.getInstance("EC").generatePrivate(PKCS8EncodedKeySpec(pkcs8))
        Paired(relay, room, hqPub, prefs.getString("hqName", null) ?: "HQ", KeyPair(Link.importPublic(pubRaw), priv), pubRaw)
    } catch (e: Exception) {
        null // a broken or half-written pairing reads as none: the user pairs again
    }

    fun save(p: Paired) {
        prefs.edit()
            .putString("relay", p.relay)
            .putString("room", p.room)
            .putString("hqPub", Link.b64u(p.hqPub))
            .putString("hqName", p.hqName)
            .putString("pub", Link.b64u(p.pubRaw))
            .putString("priv", Link.b64u(wrap(p.keys.private.encoded)))
            .commit()
    }

    fun clear() {
        prefs.edit().clear().commit()
        try {
            KeyStore.getInstance(KEYSTORE).apply { load(null) }.deleteEntry(ALIAS)
        } catch (e: Exception) {
            // nothing to delete
        }
    }

    /** Whether the user stopped the connection with Disconnect (it then waits for the app to be opened). */
    var stopped: Boolean
        get() = prefs.getBoolean("stopped", false)
        set(v) { prefs.edit().putBoolean("stopped", v).apply() }

    private fun key(): SecretKey {
        val ks = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        gen.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build(),
        )
        return gen.generateKey()
    }

    private fun wrap(plain: ByteArray): ByteArray {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key())
        return c.iv + c.doFinal(plain)
    }

    private fun unwrap(sealed: ByteArray): ByteArray {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, sealed.copyOfRange(0, 12)))
        return c.doFinal(sealed, 12, sealed.size - 12)
    }

    private companion object {
        const val KEYSTORE = "AndroidKeyStore"
        const val ALIAS = "hq-link"
    }
}
