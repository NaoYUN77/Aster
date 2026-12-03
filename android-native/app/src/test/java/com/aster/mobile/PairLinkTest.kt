package com.aster.mobile

import com.aster.mobile.net.PairLink
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class PairLinkTest {

    @Test
    fun `aster pair link parses with network`() {
        val p = PairLink.parse(
            "aster://pair?net=home&secret=s3cr3t&peer=tcp://1.2.3.4:11010&target=10.0.0.1:8787"
        )
        assertTrue(p is PairLink.Parsed.EasyTier)
        val e = p as PairLink.Parsed.EasyTier
        assertEquals("home", e.network)
        assertTrue(e.pairLink.startsWith("aster://pair"))
    }

    @Test
    fun `loopback http url is a direct base`() {
        val p = PairLink.parse("http://127.0.0.1:8787/")
        assertTrue(p is PairLink.Parsed.Direct)
        assertEquals("http://127.0.0.1:8787", (p as PairLink.Parsed.Direct).baseUrl)
    }

    @Test
    fun `localhost allowed bare host defaults to https`() {
        val p = PairLink.parse("piko.internal:8787")
        assertTrue(p is PairLink.Parsed.Direct)
        assertEquals("https://piko.internal:8787", (p as PairLink.Parsed.Direct).baseUrl)
    }

    @Test
    fun `rejects garbage and insecure remote http`() {
        assertThrows(PairLink.ParseException::class.java) { PairLink.parse("") }
        assertThrows(PairLink.ParseException::class.java) { PairLink.parse("   ") }
        assertThrows(PairLink.ParseException::class.java) { PairLink.parse("ftp://x") }
        assertThrows(PairLink.ParseException::class.java) { PairLink.parse("http://8.8.8.8:8787") }
        assertThrows(PairLink.ParseException::class.java) { PairLink.parse("aster://pair?net=home") } // no secret
    }

    @Test
    fun `wrapping quotes and whitespace are stripped`() {
        val q = PairLink.parse("  \"aster://pair?net=home&secret=s3cr3t\"  ")
        assertTrue(q is PairLink.Parsed.EasyTier)
        assertEquals("home", (q as PairLink.Parsed.EasyTier).network)

        val d = PairLink.parse(" 'http://127.0.0.1:8787/' ")
        assertTrue(d is PairLink.Parsed.Direct)
        assertEquals("http://127.0.0.1:8787", (d as PairLink.Parsed.Direct).baseUrl)
    }

    @Test
    fun `clipboard junk fails cleanly with ParseException`() {
        // Quote-only, emoji and other non-URL clipboard content must surface a
        // readable error in the pair card — never a crash.
        assertThrows(PairLink.ParseException::class.java) { PairLink.parse("\"\"\"\"") }
        assertThrows(PairLink.ParseException::class.java) { PairLink.parse("''") }
        assertThrows(PairLink.ParseException::class.java) { PairLink.parse("💥💥💥") }
        assertThrows(PairLink.ParseException::class.java) { PairLink.parse("\"\"") }
    }
}
