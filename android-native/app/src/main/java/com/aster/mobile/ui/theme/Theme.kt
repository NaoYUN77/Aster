package com.aster.mobile.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

/** "Radical Calm" dark palette — mirrors the web client's tokens exactly. */
object PikoColors {
    val Background = Color(0xFF0B0B0D)
    val Card = Color(0xFF141418)
    val Bubble = Color(0xFF1C1C22)
    val Input = Color(0xFF1C1C22)
    val Border = Color(0xFF27272E)
    val Text = Color(0xFFF4F4F5)
    val TextDim = Color(0xFF9CA3AF)
    val TextFaint = Color(0xFF6B7280)
    val Online = Color(0xFF34D399)
    val Amber = Color(0xFFF59E0B)
    val Danger = Color(0xFFF87171)
    val Accent = Color(0xFF5858EB)
    val CodeBg = Color(0xFF101014)
}

private val scheme = darkColorScheme(
    primary = PikoColors.Accent,
    onPrimary = PikoColors.Text,
    secondary = PikoColors.Bubble,
    onSecondary = PikoColors.Text,
    background = PikoColors.Background,
    onBackground = PikoColors.Text,
    surface = PikoColors.Card,
    onSurface = PikoColors.Text,
    surfaceVariant = PikoColors.Bubble,
    onSurfaceVariant = PikoColors.TextDim,
    outline = PikoColors.Border,
    error = PikoColors.Danger,
)

@Composable
fun PikoTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = scheme, content = content)
}
