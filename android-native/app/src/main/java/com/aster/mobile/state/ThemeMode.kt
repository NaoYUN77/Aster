package com.aster.mobile.state

/**
 * UI theme preference — mirrors `web/src/store/theme.ts` (`piko.theme` storage key,
 * dark default, `system` resolves via the platform dark flag). Pure Kotlin so the
 * storage/resolve matrix is unit-testable on the JVM.
 */
enum class ThemeMode(val storageKey: String) {
    DARK("dark"),
    LIGHT("light"),
    SYSTEM("system");

    companion object {
        const val PREFS_NAME = "aster_ui"
        const val KEY_THEME_MODE = "theme_mode"
        const val KEY_NOTIF_BANNER_DISMISSED = "notif_banner_dismissed"

        /** Radical Calm is dark-first; anything unrecognised falls back to dark. */
        fun fromStorage(raw: String?): ThemeMode =
            entries.firstOrNull { it.storageKey == raw } ?: DARK

        /** Resolve to the concrete palette — SYSTEM follows the platform dark flag. */
        fun resolveDark(mode: ThemeMode, systemDark: Boolean): Boolean = when (mode) {
            DARK -> true
            LIGHT -> false
            SYSTEM -> systemDark
        }
    }
}
