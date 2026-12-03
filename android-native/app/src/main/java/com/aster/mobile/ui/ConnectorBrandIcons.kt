package com.aster.mobile.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.dp
import com.aster.mobile.ui.theme.LocalPikoColors
import com.aster.mobile.ui.theme.Piko
import com.aster.mobile.ui.theme.PikoDarkColors

/** Connector ids the app ships — order matches the flat list in ConnectorsScreen. */
val CONNECTOR_IDS: List<Pair<String, String>> = listOf(
    "github" to "GitHub",
    "gmail" to "Gmail",
    "google_calendar" to "Google Calendar",
    "google_drive" to "Google Drive",
    "outlook" to "Outlook",
    "linear" to "Linear",
    "notion" to "Notion",
    "feishu" to "飞书",
    "slack" to "Slack",
    "discord" to "Discord",
    "spotify" to "Spotify",
)

/**
 * 36dp hairline-bordered brand tile — every glyph is hand-drawn on a Compose
 * [Canvas] (zero image assets). GitHub inverts with the theme so the mark keeps
 * high contrast on obsidian (#F4F4F5) and daylight (#181717) alike.
 */
@Composable
fun ConnectorBrandIcon(provider: String, modifier: Modifier = Modifier) {
    val dark = LocalPikoColors.current === PikoDarkColors
    Box(
        modifier
            .size(36.dp)
            .clip(RoundedCornerShape(10.dp))
            .border(1.dp, Piko.border, RoundedCornerShape(10.dp))
            .background(Piko.card),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.size(21.dp)) {
            drawBrandGlyph(provider, dark)
        }
    }
}

private fun DrawScope.drawBrandGlyph(provider: String, dark: Boolean) {
    val s = size.minDimension
    when (provider) {
        "github" -> drawGitHub(s, dark)
        "gmail" -> drawGmail(s)
        "google_calendar" -> drawGoogleCalendar(s)
        "google_drive" -> drawGoogleDrive(s)
        "outlook" -> drawOutlook(s)
        "linear" -> drawLinear(s)
        "notion" -> drawNotion(s, dark)
        "feishu" -> drawFeishu(s)
        "slack" -> drawSlack(s)
        "discord" -> drawDiscord(s)
        "spotify" -> drawSpotify(s)
        else -> drawGenericLink(s, if (dark) Color(0xFF8B8B94) else Color(0xFF71717A))
    }
}

private fun DrawScope.drawGitHub(s: Float, dark: Boolean) {
    val ink = if (dark) Color(0xFFF4F4F5) else Color(0xFF181717)
    // Octocat head silhouette: ear tips → rounded skull → neck flare.
    val p = Path().apply {
        moveTo(0.16f * s, 0.62f * s)
        // left ear
        cubicTo(0.16f * s, 0.45f * s, 0.20f * s, 0.34f * s, 0.24f * s, 0.18f * s)
        cubicTo(0.30f * s, 0.19f * s, 0.36f * s, 0.24f * s, 0.41f * s, 0.28f * s)
        // crown
        cubicTo(0.46f * s, 0.26f * s, 0.54f * s, 0.26f * s, 0.59f * s, 0.28f * s)
        // right ear
        cubicTo(0.64f * s, 0.24f * s, 0.70f * s, 0.19f * s, 0.76f * s, 0.18f * s)
        cubicTo(0.80f * s, 0.34f * s, 0.84f * s, 0.45f * s, 0.84f * s, 0.62f * s)
        // skull + neck
        cubicTo(0.84f * s, 0.74f * s, 0.78f * s, 0.82f * s, 0.68f * s, 0.85f * s)
        cubicTo(0.69f * s, 0.88f * s, 0.69f * s, 0.91f * s, 0.68f * s, 0.94f * s)
        lineTo(0.32f * s, 0.94f * s)
        cubicTo(0.31f * s, 0.91f * s, 0.31f * s, 0.88f * s, 0.32f * s, 0.85f * s)
        cubicTo(0.22f * s, 0.82f * s, 0.16f * s, 0.74f * s, 0.16f * s, 0.62f * s)
        close()
    }
    drawPath(p, ink)
    // Tail curl on the left.
    drawArc(
        ink,
        startAngle = 80f,
        sweepAngle = 140f,
        useCenter = false,
        topLeft = Offset(0.04f * s, 0.66f * s),
        size = Size(0.26f * s, 0.26f * s),
        style = Stroke(width = 0.075f * s, cap = StrokeCap.Round),
    )
}

private fun DrawScope.drawGmail(s: Float) {
    val w = 0.085f * s
    val cap = StrokeCap.Round
    // Left rail blue, right rail green.
    drawLine(
        Color(0xFF4285F4), Offset(0.10f * s, 0.20f * s), Offset(0.10f * s, 0.84f * s),
        strokeWidth = w, cap = cap,
    )
    drawLine(
        Color(0xFF34A853), Offset(0.90f * s, 0.20f * s), Offset(0.90f * s, 0.84f * s),
        strokeWidth = w, cap = cap,
    )
    // Red M diagonals.
    drawLine(
        Color(0xFFEA4335), Offset(0.10f * s, 0.20f * s), Offset(0.50f * s, 0.52f * s),
        strokeWidth = w, cap = cap,
    )
    drawLine(
        Color(0xFFEA4335), Offset(0.90f * s, 0.20f * s), Offset(0.50f * s, 0.52f * s),
        strokeWidth = w, cap = cap,
    )
    // Yellow feet tucked under the M.
    drawLine(
        Color(0xFFFBBC04), Offset(0.10f * s, 0.84f * s), Offset(0.26f * s, 0.72f * s),
        strokeWidth = w, cap = cap,
    )
    drawLine(
        Color(0xFFFBBC04), Offset(0.90f * s, 0.84f * s), Offset(0.74f * s, 0.72f * s),
        strokeWidth = w, cap = cap,
    )
}

private fun DrawScope.drawGoogleCalendar(s: Float) {
    val w = 0.10f * s
    // Four Google-colored frame edges.
    drawLine(Color(0xFF4285F4), Offset(0.30f * s, 0.14f * s), Offset(0.84f * s, 0.14f * s), w, StrokeCap.Round)
    drawLine(Color(0xFF34A853), Offset(0.14f * s, 0.30f * s), Offset(0.14f * s, 0.86f * s), w, StrokeCap.Round)
    drawLine(Color(0xFFFBBC04), Offset(0.16f * s, 0.88f * s), Offset(0.86f * s, 0.88f * s), w, StrokeCap.Round)
    drawLine(Color(0xFFEA4335), Offset(0.86f * s, 0.32f * s), Offset(0.86f * s, 0.72f * s), w, StrokeCap.Round)
    // Rounded corner joins.
    drawArc(
        Color(0xFF4285F4), -180f, 90f, false,
        topLeft = Offset(0.14f * s, 0.14f * s), size = Size(0.30f * s, 0.30f * s),
        style = Stroke(width = w),
    )
    drawArc(
        Color(0xFFEA4335), -90f, 90f, false,
        topLeft = Offset(0.72f * s, 0.14f * s), size = Size(0.28f * s, 0.34f * s),
        style = Stroke(width = w),
    )
    // Date grid: 2x2 dots.
    val r = 0.075f * s
    drawCircle(Color(0xFF4285F4), r, Offset(0.40f * s, 0.50f * s))
    drawCircle(Color(0xFF34A853), r, Offset(0.62f * s, 0.50f * s))
    drawCircle(Color(0xFFEA4335), r, Offset(0.40f * s, 0.70f * s))
    drawCircle(Color(0xFFFBBC04), r, Offset(0.62f * s, 0.70f * s))
}

private fun DrawScope.drawGoogleDrive(s: Float) {
    val w = 0.14f * s
    // Three beams forming the Drive triangle: yellow left, green right, blue base.
    drawLine(
        Color(0xFFFBBC04), Offset(0.50f * s, 0.14f * s), Offset(0.12f * s, 0.82f * s),
        strokeWidth = w, cap = StrokeCap.Round,
    )
    drawLine(
        Color(0xFF34A853), Offset(0.50f * s, 0.14f * s), Offset(0.88f * s, 0.82f * s),
        strokeWidth = w, cap = StrokeCap.Round,
    )
    drawLine(
        Color(0xFF4285F4), Offset(0.12f * s, 0.82f * s), Offset(0.88f * s, 0.82f * s),
        strokeWidth = w, cap = StrokeCap.Round,
    )
}

private fun DrawScope.drawOutlook(s: Float) {
    val blue = Color(0xFF0078D4)
    // Blue envelope tile.
    drawRoundRect(blue, topLeft = Offset(0.12f * s, 0.16f * s), size = Size(0.76f * s, 0.68f * s),
        cornerRadius = androidx.compose.ui.geometry.CornerRadius(0.10f * s))
    // Envelope flap.
    drawLine(Color(0xFF28A8EA), Offset(0.14f * s, 0.20f * s), Offset(0.50f * s, 0.52f * s), 0.07f * s)
    drawLine(Color(0xFF28A8EA), Offset(0.86f * s, 0.20f * s), Offset(0.50f * s, 0.52f * s), 0.07f * s)
    // White "O" badge.
    drawCircle(Color.White, 0.16f * s, Offset(0.50f * s, 0.50f * s), style = Stroke(width = 0.07f * s))
}

private fun DrawScope.drawLinear(s: Float) {
    val ink = Color(0xFF5E6AD2)
    val st = Stroke(width = 0.09f * s, cap = StrokeCap.Round)
    // Concentric quarter-arcs opening bottom-left → the Linear mark.
    drawArc(ink, 170f, 110f, false, Offset(0.30f * s, 0.30f * s), Size(0.60f * s, 0.60f * s), style = st)
    drawArc(ink, 170f, 110f, false, Offset(0.44f * s, 0.44f * s), Size(0.46f * s, 0.46f * s), style = st)
    drawArc(ink, 170f, 110f, false, Offset(0.58f * s, 0.58f * s), Size(0.30f * s, 0.30f * s), style = st)
    drawLine(ink, Offset(0.10f * s, 0.90f * s), Offset(0.24f * s, 0.76f * s), 0.09f * s, StrokeCap.Round)
}

private fun DrawScope.drawNotion(s: Float, dark: Boolean) {
    val ink = if (dark) Color(0xFFF4F4F5) else Color(0xFF111113)
    val w = 0.12f * s
    val cap = StrokeCap.Round
    drawLine(ink, Offset(0.22f * s, 0.16f * s), Offset(0.22f * s, 0.84f * s), w, cap)
    drawLine(ink, Offset(0.22f * s, 0.18f * s), Offset(0.78f * s, 0.82f * s), w, cap)
    drawLine(ink, Offset(0.78f * s, 0.16f * s), Offset(0.78f * s, 0.84f * s), w, cap)
}

private fun DrawScope.drawFeishu(s: Float) {
    val blue = Color(0xFF3370FF)
    val teal = Color(0xFF00D6B9)
    // Two interleaved wing arcs — the Feishu bird in flight.
    drawArc(teal, 195f, 130f, false, Offset(0.08f * s, 0.14f * s), Size(0.62f * s, 0.62f * s),
        style = Stroke(width = 0.11f * s, cap = StrokeCap.Round))
    drawArc(blue, 15f, 140f, false, Offset(0.30f * s, 0.28f * s), Size(0.62f * s, 0.62f * s),
        style = Stroke(width = 0.11f * s, cap = StrokeCap.Round))
    drawArc(teal, 200f, 90f, false, Offset(0.20f * s, 0.44f * s), Size(0.40f * s, 0.40f * s),
        style = Stroke(width = 0.11f * s, cap = StrokeCap.Round))
}

private fun DrawScope.drawSlack(s: Float) {
    val w = 0.13f * s
    val cap = StrokeCap.Round
    // Four colored dashes in the hashtag pinwheel.
    drawLine(Color(0xFF36C5F0), Offset(0.20f * s, 0.20f * s), Offset(0.20f * s, 0.50f * s), w, cap)
    drawLine(Color(0xFF2EB67D), Offset(0.50f * s, 0.20f * s), Offset(0.80f * s, 0.20f * s), w, cap)
    drawLine(Color(0xFFECB22E), Offset(0.20f * s, 0.80f * s), Offset(0.50f * s, 0.80f * s), w, cap)
    drawLine(Color(0xFFE01E5A), Offset(0.80f * s, 0.50f * s), Offset(0.80f * s, 0.80f * s), w, cap)
    // Crossing bars.
    drawLine(Color(0xFF36C5F0), Offset(0.12f * s, 0.42f * s), Offset(0.58f * s, 0.42f * s), w, cap)
    drawLine(Color(0xFF2EB67D), Offset(0.58f * s, 0.12f * s), Offset(0.58f * s, 0.58f * s), w, cap)
    drawLine(Color(0xFFECB22E), Offset(0.42f * s, 0.42f * s), Offset(0.42f * s, 0.88f * s), w, cap)
    drawLine(Color(0xFFE01E5A), Offset(0.42f * s, 0.58f * s), Offset(0.88f * s, 0.58f * s), w, cap)
}

private fun DrawScope.drawDiscord(s: Float) {
    val blurple = Color(0xFF5865F2)
    // Clyde head: wide rounded shape + two eyes + smile cut.
    val p = Path().apply {
        moveTo(0.12f * s, 0.30f * s)
        cubicTo(0.30f * s, 0.18f * s, 0.70f * s, 0.18f * s, 0.88f * s, 0.30f * s)
        cubicTo(0.94f * s, 0.46f * s, 0.94f * s, 0.62f * s, 0.90f * s, 0.76f * s)
        cubicTo(0.74f * s, 0.86f * s, 0.26f * s, 0.86f * s, 0.10f * s, 0.76f * s)
        cubicTo(0.06f * s, 0.62f * s, 0.06f * s, 0.46f * s, 0.12f * s, 0.30f * s)
        close()
    }
    drawPath(p, blurple)
    drawCircle(Color.White, 0.07f * s, Offset(0.36f * s, 0.56f * s))
    drawCircle(Color.White, 0.07f * s, Offset(0.64f * s, 0.56f * s))
}

private fun DrawScope.drawSpotify(s: Float) {
    val green = Color(0xFF1DB954)
    drawCircle(green, 0.42f * s, Offset(0.5f * s, 0.5f * s))
    val st = Stroke(width = 0.075f * s, cap = StrokeCap.Round)
    val ink = Color(0xFF0B0B0D)
    // Three sound-wave arcs, longest on top.
    drawArc(ink, 200f, 140f, false, Offset(0.18f * s, 0.16f * s), Size(0.64f * s, 0.64f * s), style = st)
    drawArc(ink, 200f, 140f, false, Offset(0.24f * s, 0.28f * s), Size(0.52f * s, 0.52f * s), style = st)
    drawArc(ink, 200f, 140f, false, Offset(0.30f * s, 0.40f * s), Size(0.40f * s, 0.40f * s), style = st)
}

private fun DrawScope.drawGenericLink(s: Float, ink: Color) {
    val st = Stroke(width = 0.10f * s, cap = StrokeCap.Round)
    drawArc(ink, 135f, 270f, false, Offset(0.14f * s, 0.28f * s), Size(0.34f * s, 0.34f * s), style = st)
    drawArc(ink, -45f, 270f, false, Offset(0.52f * s, 0.42f * s), Size(0.34f * s, 0.34f * s), style = st)
}
