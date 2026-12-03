package com.aster.mobile

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import java.util.concurrent.Executors
import kotlin.math.PI
import kotlin.math.min
import kotlin.math.sin

/**
 * Pure-JVM PCM synthesizer for the in-app cue sounds — no audio resources, no
 * network. Every cue is a short multi-harmonic bell: fundamental + softened 2x/3x
 * partials under a clean ADSR envelope, peak amplitude held at 0.70 so the phone
 * speaker stays loud and crisp without clipping.
 *
 * Kept Android-free so [PikoSoundSynthesisTest] pins the waveform math directly.
 */
object PikoSynthesis {

    const val SAMPLE_RATE = 44_100

    /** Peak amplitude (fraction of full scale) — 0.70 lands inside the 0.65–0.80 spec band. */
    const val PEAK = 0.70

    enum class SoundCue { REPLY_DONE, ATTENTION, ERROR }

    /** One scored note: frequency in Hz, then sustain time and trailing silence, both in ms. */
    private data class Note(val freqHz: Double, val holdMs: Int, val gapMs: Int)

    private val REPLY_DONE_NOTES = listOf(
        Note(659.25, 150, 45),   // E5
        Note(987.77, 165, 0),    // B5 — crisp rising ding-dong, ~0.36s total
    )

    private val ATTENTION_NOTES = listOf(
        Note(783.99, 150, 30),   // G5
        Note(987.77, 150, 30),   // B5
        Note(1318.51, 220, 0),   // E6 — three bright strikes, ~0.58s total
    )

    private val ERROR_NOTES = listOf(
        Note(220.00, 160, 40),   // A3
        Note(164.81, 160, 0),    // E3 — two low knocks, ~0.36s total
    )

    /** Total rendered length in samples for a cue (notes + gaps). */
    fun sampleCount(cue: SoundCue): Int {
        val notes = when (cue) {
            SoundCue.REPLY_DONE -> REPLY_DONE_NOTES
            SoundCue.ATTENTION -> ATTENTION_NOTES
            SoundCue.ERROR -> ERROR_NOTES
        }
        return notes.sumOf { it.holdMs + it.gapMs } * SAMPLE_RATE / 1000
    }

    /**
     * Render a cue to 16-bit mono PCM at [SAMPLE_RATE]. Per-note ADSR keeps the
     * attack instantaneous but click-free; the release tail fades each note so
     * stacked strikes never smear. Output is pre-scaled to [PEAK] — no clipping.
     */
    fun render(cue: SoundCue): ShortArray {
        val notes = when (cue) {
            SoundCue.REPLY_DONE -> REPLY_DONE_NOTES
            SoundCue.ATTENTION -> ATTENTION_NOTES
            SoundCue.ERROR -> ERROR_NOTES
        }
        val out = ShortArray(sampleCount(cue))
        var offset = 0
        for (note in notes) {
            val hold = note.holdMs * SAMPLE_RATE / 1000
            renderNote(note.freqHz, out, offset, hold)
            offset += hold + note.gapMs * SAMPLE_RATE / 1000
        }
        return out
    }

    /** Measured max of `sin θ + 0.42·sin 2θ + 0.20·sin 3θ` over θ (≈ θ=0.86) — the
     *  harmonic sum's true crest, so normalizing by it lands the cue at PEAK exactly. */
    private const val HARMONIC_MAX = 1.28

    private fun renderNote(freqHz: Double, out: ShortArray, offset: Int, count: Int) {
        val attack = min(count / 4, (SAMPLE_RATE * 8 / 1000))           // ~8ms snap
        val release = min(count / 2, (SAMPLE_RATE * 55 / 1000))         // ~55ms tail
        val omega = 2.0 * PI * freqHz / SAMPLE_RATE
        val scale = Short.MAX_VALUE * PEAK
        for (i in 0 until count) {
            val t = i.toDouble()
            // Fundamental + two softened partials → bell-like, not a flat sine beep.
            val raw = sin(omega * t) + 0.42 * sin(2.0 * omega * t) + 0.20 * sin(3.0 * omega * t)
            val env = when {
                i < attack -> i.toDouble() / attack
                i >= count - release -> (count - i).toDouble() / release
                else -> 1.0
            }
            val v = raw / HARMONIC_MAX * env * scale
            out[offset + i] = v.toInt().toShort()
        }
    }
}

/**
 * Foreground cue player + haptics: synthesized [AudioTrack] bells on the
 * notification stream plus two-pulse vibration for attention-level cues.
 *
 * Preferences live in `aster_keepalive` next to the keep-alive service config:
 * `soundEnabled` mirrors into [AsterKeepAliveService]'s `muted` flag so turning
 * foreground sound off also silences background channel notifications.
 */
class PikoSoundPlayer(context: Context) {

    private val app = context.applicationContext
    private val prefs = app.getSharedPreferences(AsterKeepAliveService.PREFS_NAME, Context.MODE_PRIVATE)
    private val executor = Executors.newSingleThreadExecutor()

    var soundEnabled: Boolean
        get() = prefs.getBoolean(PREF_SOUND_ENABLED, true)
        set(value) {
            prefs.edit()
                .putBoolean(PREF_SOUND_ENABLED, value)
                .putBoolean(AsterKeepAliveService.PREF_MUTED, !value)
                .apply()
        }

    var hapticsEnabled: Boolean
        get() = prefs.getBoolean(PREF_HAPTICS_ENABLED, true)
        set(value) {
            prefs.edit().putBoolean(PREF_HAPTICS_ENABLED, value).apply()
        }

    /** Live SSE cue — honors the user's sound/haptic toggles. */
    fun play(cue: PikoSynthesis.SoundCue) = playInternal(cue, preview = false)

    /** Settings 「试听」: always audible (explicit user tap), vibration still honors its toggle. */
    fun preview(cue: PikoSynthesis.SoundCue) = playInternal(cue, preview = true)

    private fun playInternal(cue: PikoSynthesis.SoundCue, preview: Boolean) {
        if (soundEnabled || preview) {
            executor.execute { playPcm(PikoSynthesis.render(cue)) }
        }
        if (hapticsEnabled) vibrate(cue)
    }

    private fun playPcm(samples: ShortArray) {
        val track = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setSampleRate(PikoSynthesis.SAMPLE_RATE)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .build()
            )
            .setBufferSizeInBytes(samples.size * 2)
            .setTransferMode(AudioTrack.MODE_STATIC)
            .build()
        try {
            track.write(samples, 0, samples.size)
            track.play()
            // Static mode plays asynchronously; hold the thread for the cue
            // duration so release() never truncates the tail.
            Thread.sleep(samples.size * 1000L / PikoSynthesis.SAMPLE_RATE + 60)
        } finally {
            try {
                track.stop()
            } catch (ignored: Exception) {}
            track.release()
        }
    }

    private fun vibrator(): Vibrator? {
        val v = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            (app.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            app.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
        return v?.takeIf { it.hasVibrator() }
    }

    private fun vibrate(cue: PikoSynthesis.SoundCue) {
        if (cue == PikoSynthesis.SoundCue.REPLY_DONE) return
        val v = vibrator() ?: return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                // 双脉冲: buzz-pause-buzz so 审批/接管 cues are unmistakable in-pocket.
                val effect = when (cue) {
                    PikoSynthesis.SoundCue.ATTENTION ->
                        VibrationEffect.createWaveform(longArrayOf(0, 170, 110, 210), -1)
                    else ->
                        VibrationEffect.createOneShot(140, VibrationEffect.DEFAULT_AMPLITUDE)
                }
                v.vibrate(effect)
            } else if (cue == PikoSynthesis.SoundCue.ATTENTION) {
                @Suppress("DEPRECATION")
                v.vibrate(longArrayOf(0, 170, 110, 210), -1)
            } else {
                @Suppress("DEPRECATION")
                v.vibrate(140)
            }
        } catch (ignored: Exception) {}
    }

    fun close() {
        executor.shutdown()
    }

    companion object {
        const val PREF_SOUND_ENABLED = "soundEnabled"
        const val PREF_HAPTICS_ENABLED = "hapticsEnabled"
    }
}
