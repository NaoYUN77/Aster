package com.aster.mobile

import com.aster.mobile.net.HealthProbe
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class HealthProbeTest {

    @Test
    fun `probes 15 times within roughly 18 seconds`() {
        val delays = HealthProbe.delaysMs()
        assertEquals(HealthProbe.ATTEMPTS, delays.size)
        assertEquals(15, delays.size)
        val total = delays.sum()
        assertTrue("total budget ~18s, was $total", total in 16_000..21_000)
    }

    @Test
    fun `delays are positive, non-decreasing and capped`() {
        val delays = HealthProbe.delaysMs()
        assertTrue(delays.all { it > 0 })
        assertTrue(delays.zipWithNext().all { (a, b) -> b >= a })
        assertTrue(delays.all { it <= 2_000 })
    }
}
