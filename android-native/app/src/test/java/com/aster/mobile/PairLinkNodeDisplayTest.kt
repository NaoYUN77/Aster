package com.aster.mobile

import com.aster.mobile.net.PairLink
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Settings pairing card must surface the real mesh endpoint — the EasyTier peer
 * `host:port` and network name — and must never render the local loopback
 * forwarder or leak the pair-link secret.
 */
class PairLinkNodeDisplayTest {

    private val link = "aster://pair?net=aster-6DuU7j2h0Aob&secret=hush-hush&peer=tcp://43.138.154.136:11010&target=10.144.144.1:8787"
    private val tunnelBase = "http://127.0.0.1:18787"

    @Test
    fun `easytier link shows peer host port and network`() {
        val n = PairLink.displayNode(link, tunnelBase)
        assertEquals("43.138.154.136:11010", n.primary)
        assertEquals("aster-6DuU7j2h0Aob", n.network)
    }

    @Test
    fun `missing peer falls back to target`() {
        val noPeer = "aster://pair?net=mesh&secret=x&target=10.9.9.9:8787"
        val n = PairLink.displayNode(noPeer, tunnelBase)
        assertEquals("10.9.9.9:8787", n.primary)
        assertEquals("mesh", n.network)
    }

    @Test
    fun `udp transport prefix is stripped too`() {
        val udp = "aster://pair?net=n&secret=x&peer=udp://8.8.8.8:11010"
        assertEquals("8.8.8.8:11010", PairLink.displayNode(udp, tunnelBase).primary)
    }

    @Test
    fun `multi peer list uses the first endpoint`() {
        val multi = "aster://pair?net=n&secret=x&peer=tcp://1.1.1.1:1,tcp://2.2.2.2:2"
        assertEquals("1.1.1.1:1", PairLink.displayNode(multi, tunnelBase).primary)
    }

    @Test
    fun `direct https base shows host and port`() {
        val n = PairLink.displayNode(null, "https://piko.example.com:8787/")
        assertEquals("piko.example.com:8787", n.primary)
        assertNull(n.network)
    }

    @Test
    fun `secret and loopback never leak into the display`() {
        val n = PairLink.displayNode(link, tunnelBase)
        assertFalse(n.primary.contains("secret", ignoreCase = true))
        assertFalse(n.primary.contains("hush"))
        assertFalse(n.primary.contains("127.0.0.1"))
        assertFalse(n.network.orEmpty().contains("hush"))
    }

    @Test
    fun `garbage and empty inputs degrade to a blank primary`() {
        assertEquals("", PairLink.displayNode(null, "").primary)
        assertNull(PairLink.displayNode("not-a-link", "not a url").network)
        // A pair link with neither peer nor target shows nothing — never the
        // loopback forwarder address.
        assertEquals("", PairLink.displayNode("aster://pair?secret=x", tunnelBase).primary)
    }
}
