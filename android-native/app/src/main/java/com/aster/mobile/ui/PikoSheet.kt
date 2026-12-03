package com.aster.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowInsetsControllerCompat
import com.aster.mobile.ui.theme.LocalPikoColors
import com.aster.mobile.ui.theme.Piko
import com.aster.mobile.ui.theme.PikoDarkColors

/**
 * App-wide bottom sheet wrapper: identical to [ModalBottomSheet] but re-asserts
 * the light/dark system-bar icon contrast on the *dialog* window — a bare
 * `ModalBottomSheet` spawns a new Dialog whose window doesn't inherit the
 * activity's `enableEdgeToEdge` style, so the status-bar clock/battery icons
 * fell back to dark-on-dark and became unreadable (real-device bug).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PikoBottomSheet(
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    val view = LocalView.current
    val dark = LocalPikoColors.current === PikoDarkColors
    ModalBottomSheet(
        onDismissRequest = onDismissRequest,
        containerColor = Piko.stage,
        modifier = modifier,
    ) {
        SideEffect {
            val window = (view.parent as? DialogWindowProvider)?.window ?: return@SideEffect
            val controller = WindowInsetsControllerCompat(window, view)
            controller.isAppearanceLightStatusBars = !dark
            controller.isAppearanceLightNavigationBars = !dark
        }
        content()
    }
}

/**
 * Radical Calm segmented capsule switch — `[ A | B ]` pill row used by the
 * settings header, connectors tabs and usage range picker.
 */
@Composable
fun SegmentedCapsule(
    options: List<String>,
    selected: Int,
    onSelect: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier
            .clip(RoundedCornerShape(999.dp))
            .border(1.dp, Piko.border, RoundedCornerShape(999.dp))
            .background(Piko.shell)
            .padding(2.dp),
    ) {
        options.forEachIndexed { i, label ->
            val active = selected == i
            androidx.compose.foundation.layout.Box(
                Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(if (active) Piko.primary else androidx.compose.ui.graphics.Color.Transparent)
                    .clickable { onSelect(i) }
                    .padding(horizontal = 12.dp, vertical = 5.dp),
            ) {
                Text(
                    label,
                    color = if (active) Piko.primaryForeground else Piko.textSecondary,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                )
            }
        }
    }
}
