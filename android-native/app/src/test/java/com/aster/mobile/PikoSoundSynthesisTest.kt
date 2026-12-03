package com.aster.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs

/**
 * The synthesized cue waveforms are the app-visible product — pin their length
 * (~0.36s / ~0.58s), audible non-silence and clip-free headroom so a refactor of
 * the harmonics or envelope can't ship a silent or harsh bell.
 */
class PikoSoundSynthesisTest {

    @Test
    fun `reply done renders a 360ms rising ding-dong`() {
        val pcm = PikoSynthesis.render(PikoSynthesis.SoundCue.REPLY_DONE)
        val expectedMs = 150 + 45 + 165
        assertEquals(expectedMs * PikoSynthesis.SAMPLE_RATE / 1000, pcm.size)
        // ~0.36s wall time.
        assertTrue(pcm.size in (0.34 * PikoSynthesis.SAMPLE_RATE).toInt()..(0.38 * PikoSynthesis.SAMPLE_RATE).toInt())
    }

    @Test
    fun `attention renders a 580ms triple strike`() {
        val pcm = PikoSynthesis.render(PikoSynthesis.SoundCue.ATTENTION)
        val expectedMs = 150 + 30 + 150 + 30 + 220
        assertEquals(expectedMs * PikoSynthesis.SAMPLE_RATE / 1000, pcm.size)
    }

    @Test
    fun `error renders a 360ms low double knock`() {
        val pcm = PikoSynthesis.render(PikoSynthesis.SoundCue.ERROR)
        val expectedMs = 160 + 40 + 160
        assertEquals(expectedMs * PikoSynthesis.SAMPLE_RATE / 1000, pcm.size)
    }

    @Test
    fun `every cue is non-silent and peaks inside the loud band`() {
        for (cue in PikoSynthesis.SoundCue.values()) {
            val pcm = PikoSynthesis.render(cue)
            val peak = pcm.maxOf { abs(it.toInt()) }
            assertTrue("$cue must be audible", peak > Short.MAX_VALUE / 4)
            // Peak amplitude budget 0.65–0.80 of full scale.
            assertTrue(
                "$cue peak $peak outside 0.60–0.82 band",
                peak in (Short.MAX_VALUE * 0.60).toInt()..(Short.MAX_VALUE * 0.82).toInt(),
            )
        }
    }

    @Test
    fun `no sample ever clips at the rails`() {
        for (cue in PikoSynthesis.SoundCue.values()) {
            val pcm = PikoSynthesis.render(cue)
            assertTrue(pcm.none { it == Short.MAX_VALUE || it == Short.MIN_VALUE })
        }
    }

    @Test
    fun `notes are separated by silence`() {
        // The 45ms gap between the two REPLY_DONE notes must render as zeros.
        val pcm = PikoSynthesis.render(PikoSynthesis.SoundCue.REPLY_DONE)
        val gapStart = 150 * PikoSynthesis.SAMPLE_RATE / 1000
        val gapLen = 45 * PikoSynthesis.SAMPLE_RATE / 1000
        assertTrue((gapStart until gapStart + gapLen).all { pcm[it] == 0.toShort() })
    }
}
