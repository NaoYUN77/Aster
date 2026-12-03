package com.aster.mobile.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.ui.theme.Piko

/** Screen top bar shared by native tabs: title + trailing widgets over a hairline. */
@Composable
fun ScreenHeader(title: String, trailing: @Composable RowScope.() -> Unit = {}) {
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier
                .fillMaxWidth()
                .background(Piko.stage)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(title, color = Piko.foreground, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            Spacer(Modifier.width(12.dp))
            trailing()
        }
        Box(Modifier.fillMaxWidth().height(1.dp).background(Piko.hairline))
    }
}

/** Radical Calm grouped section card (matches web `Section`). */
@Composable
fun PanelCard(
    icon: ImageVector,
    title: String,
    badge: String? = null,
    right: (@Composable RowScope.() -> Unit)? = null,
    content: @Composable () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = Piko.card,
        border = BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(icon, null, tint = Piko.textMuted, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(8.dp))
                Text(title, color = Piko.foreground, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                badge?.let {
                    Spacer(Modifier.width(8.dp))
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = Piko.shell,
                        border = BorderStroke(1.dp, Piko.hairline),
                    ) {
                        Text(
                            it,
                            color = Piko.textMuted,
                            fontSize = 10.5.sp,
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                        )
                    }
                }
                Spacer(Modifier.weight(1f))
                right?.invoke(this)
            }
            Spacer(Modifier.height(14.dp))
            content()
        }
    }
}

/** Tiny rounded chip label (statuses, scopes, transport types). */
@Composable
fun MiniChip(text: String, color: androidx.compose.ui.graphics.Color = Piko.textSecondary) {
    Surface(
        shape = RoundedCornerShape(999.dp),
        color = Piko.chip,
        border = BorderStroke(1.dp, Piko.chipBorder),
    ) {
        Text(
            text,
            color = color,
            fontSize = 10.5.sp,
            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
            maxLines = 1,
        )
    }
}

@Composable
fun StatusDot(color: androidx.compose.ui.graphics.Color, size: androidx.compose.ui.unit.Dp = 6.dp) {
    Box(Modifier.size(size).clip(CircleShape).background(color))
}

/** Full-area loading / empty / error states shared by the native tabs. */
@Composable
fun CenteredState(
    loading: Boolean,
    error: String?,
    empty: Boolean,
    emptyText: String,
    onRetry: () -> Unit,
) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        when {
            loading -> CircularProgressIndicator(
                color = Piko.textMuted,
                strokeWidth = 2.dp,
                modifier = Modifier.size(28.dp),
            )
            error != null -> Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text(error, color = Piko.destructive, fontSize = 13.sp)
                Spacer(Modifier.height(10.dp))
                PikoPillButton("重试", PillStyle.Outline, onClick = onRetry)
            }
            empty -> Text(emptyText, color = Piko.textMuted, fontSize = 13.sp)
        }
    }
}

/** Flat progress bar: hairline-rounded track + primary fill. */
@Composable
fun ThinProgressBar(
    fraction: Float,
    modifier: Modifier = Modifier,
    trackColor: androidx.compose.ui.graphics.Color = Piko.shell,
    fillColor: androidx.compose.ui.graphics.Color = Piko.foreground,
) {
    Box(
        modifier
            .height(6.dp)
            .clip(RoundedCornerShape(999.dp))
            .background(trackColor)
            .border(1.dp, Piko.hairline, RoundedCornerShape(999.dp)),
    ) {
        Box(
            Modifier
                .fillMaxWidth(fraction.coerceIn(0f, 1f))
                .height(6.dp)
                .clip(RoundedCornerShape(999.dp))
                .background(fillColor),
        )
    }
}
