package com.aster.mobile.net

/**
 * Post-tunnel health-check pacing. The HTTP server inside the EasyTier mesh
 * needs a beat to come up — and first-handshake NAT traversal on mobile data
 * can take a while — so we probe 15 times over ~18s before giving up.
 *
 * Pure JVM so the schedule is unit-testable.
 */
object HealthProbe {

    const val ATTEMPTS = 15

    /** Inter-probe delays: 600ms stepping +150ms, capped at 1400ms (~18.5s total). */
    fun delaysMs(): List<Long> =
        (0 until ATTEMPTS).map { minOf(600L + it * 150L, 1400L) }
}
