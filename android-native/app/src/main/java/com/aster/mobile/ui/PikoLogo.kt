package com.aster.mobile.ui

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import com.aster.mobile.ui.theme.LocalPikoColors
import com.aster.mobile.ui.theme.Piko
import com.aster.mobile.ui.theme.PikoDarkColors

enum class PikoLogoMode { Idle, Thinking, Busy, Approval }

/**
 * Crisp vector Piko logo — a native port of `web/src/components/PikoLogo.tsx`
 * (viewBox 0 0 32 32): an open orbit ring, dark core, and two capsule eyes.
 * Drawn on a Canvas so it stays sharp at any density; no tinted bitmaps.
 */
@Composable
fun PikoLogo(
    modifier: Modifier = Modifier,
    mode: PikoLogoMode = PikoLogoMode.Idle,
    orbitColor: Color = Color.Unspecified,
) {
    // Web parity (PikoLogo.tsx): the orbit is a neutral monochrome ring
    // (stroke=currentColor → textSecondary), never green — online state is only
    // carried by the separate status dot. Approval switches the whole mark amber.
    val accent = when {
        mode == PikoLogoMode.Approval -> Piko.attention
        orbitColor == Color.Unspecified -> Piko.textSecondary
        else -> orbitColor
    }
    val dark = LocalPikoColors.current === PikoDarkColors
    val eyeColor = when {
        mode == PikoLogoMode.Approval -> Piko.attention
        dark -> Color.White
        else -> Piko.foreground
    }
    val spin by rememberInfiniteTransition(label = "pikoOrbit").animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(
            tween(
                durationMillis = when (mode) {
                    PikoLogoMode.Busy -> 1400
                    PikoLogoMode.Thinking -> 3000
                    else -> 6000
                },
                easing = LinearEasing,
            )
        ),
        label = "pikoOrbitSpin",
    )

    // Draw-scope lambdas are not composable — resolve palette values up front.
    val core = Piko.composer
    val coreStroke = Piko.border
    Canvas(modifier) {
        val s = size.minDimension / 32f
        val c = center

        // Orbit ring: r=13, 1.8 stroke, dash 56/18 with rounded caps → open arc gap.
        rotate(spin, pivot = c) {
            drawCircle(
                color = accent,
                radius = 13f * s,
                center = c,
                style = Stroke(
                    width = 1.8f * s,
                    cap = StrokeCap.Round,
                    pathEffect = PathEffect.dashPathEffect(floatArrayOf(56f * s, 18f * s)),
                ),
            )
        }

        // Core: composer fill + border hairline (theme-aware port of #141418/#30303a).
        drawCircle(color = core, radius = 9.2f * s, center = c)
        drawCircle(
            color = coreStroke,
            radius = 9.2f * s,
            center = c,
            style = Stroke(width = 1f * s),
        )

        // Capsule eyes: 2.7×6.2 rects (rx=1.35) at x=11.6 / x=17.7, y=12.8.
        val eyeSize = Size(2.7f * s, 6.2f * s)
        val eyeRadius = CornerRadius(1.35f * s)
        drawRoundRect(
            color = eyeColor,
            topLeft = Offset(c.x - 4.4f * s, c.y - 3.2f * s),
            size = eyeSize,
            cornerRadius = eyeRadius,
        )
        drawRoundRect(
            color = eyeColor,
            topLeft = Offset(c.x + 1.7f * s, c.y - 3.2f * s),
            size = eyeSize,
            cornerRadius = eyeRadius,
        )
    }
}
