package dev.brydon.hq

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.security.KeyFactory
import java.security.PrivateKey
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Base64

/** Link.kt against the vectors HQ's own tests check ui/phonelink.js with (tests/phone-link-vectors.json). */
class LinkTest {
    private val v = JSONObject(File(System.getProperty("vectors") ?: "../../tests/phone-link-vectors.json").readText())

    private fun priv(name: String): PrivateKey =
        KeyFactory.getInstance("EC").generatePrivate(PKCS8EncodedKeySpec(Base64.getDecoder().decode(v.getString(name))))

    private fun raw(name: String) = Link.unb64u(v.getString(name), Link.PUBLIC_LEN)
    private fun pub(name: String) = Link.importPublic(raw(name))

    private fun phoneKeys() = Link.sessionKeys(priv("phoneEph"), priv("phoneStatic"), pub("hqEphPub"), pub("hqStaticPub"), raw("phoneEphPub"), raw("hqEphPub"))
    private fun hqKeys() = Link.sessionKeys(priv("hqEph"), priv("hqStatic"), pub("phoneEphPub"), pub("phoneStaticPub"), raw("phoneEphPub"), raw("hqEphPub"))

    @Test
    fun idProofAndSessionKeysMatchHq() {
        assertEquals(v.getString("phoneId"), Link.phoneId(raw("phoneStaticPub")))
        val proof = Link.pairProof(Link.unb64u(v.getString("code")), raw("phoneStaticPub"), raw("phoneEphPub"), raw("hqStaticPub"))
        assertEquals(v.getString("pairProof"), Link.b64u(proof))
        for (k in listOf(phoneKeys(), hqKeys())) {
            assertEquals(v.getString("toHq"), Link.b64u(k.toHq))
            assertEquals(v.getString("toPhone"), Link.b64u(k.toPhone))
        }
    }

    @Test
    fun publicKeysRoundTrip() {
        for (name in listOf("hqStaticPub", "phoneStaticPub", "hqEphPub", "phoneEphPub")) {
            assertEquals(v.getString(name), Link.b64u(Link.publicRaw(pub(name))))
        }
        val fresh = Link.generate()
        assertEquals(Link.PUBLIC_LEN, Link.publicRaw(fresh.public).size)
    }

    @Test
    fun opensAndSealsHqsFrames() {
        val k = phoneKeys()
        val phone = Link.Channel(k.toHq, k.toPhone)
        val hqFrames = v.getJSONArray("hqFrames")
        for (i in 0 until hqFrames.length()) {
            val f = hqFrames.getJSONObject(i)
            assertEquals(f.getString("plain"), phone.open(f.getString("frame")))
        }
        // What the phone seals is what HQ expects, byte for byte.
        val phoneFrames: JSONArray = v.getJSONArray("phoneFrames")
        val fresh = Link.Channel(k.toHq, k.toPhone)
        for (i in 0 until phoneFrames.length()) {
            val f = phoneFrames.getJSONObject(i)
            assertEquals(f.getString("frame"), fresh.seal(f.getString("plain")))
        }
    }

    @Test
    fun aReplayedOrChangedFrameBreaksTheLink() {
        val k = phoneKeys()
        val first = v.getJSONArray("hqFrames").getJSONObject(0).getString("frame")
        val second = v.getJSONArray("hqFrames").getJSONObject(1).getString("frame")

        val replay = Link.Channel(k.toHq, k.toPhone)
        replay.open(first)
        assertThrows(Exception::class.java) { replay.open(first) }
        assertTrue(replay.broken)
        assertThrows(Exception::class.java) { replay.open(second) }

        assertThrows(Exception::class.java) { Link.Channel(k.toHq, k.toPhone).open(second) }
        val c = JSONObject(first).getString("c")
        val changed = JSONObject().put("c", c.dropLast(2) + (if (c.endsWith("AA")) "BA" else "AA")).toString()
        assertThrows(Exception::class.java) { Link.Channel(k.toHq, k.toPhone).open(changed) }
    }

    @Test
    fun refusesPointsOffTheCurve() {
        val bad = raw("hqStaticPub").copyOf()
        bad[64] = (bad[64].toInt() xor 1).toByte()
        assertThrows(IllegalArgumentException::class.java) { Link.importPublic(bad) }
        assertThrows(IllegalArgumentException::class.java) { Link.importPublic(ByteArray(65).also { it[0] = 4 }) }
    }

    @Test
    fun readsThePairingLink() {
        val link = v.getString("pairLink")
        val p = Link.readPairLink(link)!!
        assertEquals("https://hq-relay.example.workers.dev", p.relay)
        assertEquals("AAAAAAAAAAAAAAAAAAAAAA", p.room)
        assertArrayEquals(raw("hqStaticPub"), p.hqPub)
        assertArrayEquals(Link.unb64u(v.getString("code")), p.code)
        assertEquals("HQ", p.name)
        assertNull(Link.readPairLink(link.replace("https:", "http:")))
        assertNull(Link.readPairLink(link.replace("/pair#", "/other#")))
        assertNull(Link.readPairLink("hello"))
        assertNull(Link.readPairLink(link.replace(Regex("c=[^&]+"), "c=AAAA")))
        assertNull(Link.readPairLink(link.replace("v=1", "v=2")))
    }
}
