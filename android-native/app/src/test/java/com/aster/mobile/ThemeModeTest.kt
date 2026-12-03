package com.aster.mobile

import com.aster.mobile.state.ThemeMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Radical Calm dual-theme contract: dark is the default for anything
 * unrecognised, SYSTEM resolves through the platform dark flag — same matrix as
 * `web/src/store/theme.ts`.
 */
class ThemeModeTest {

    @Test
    fun `fromStorage parses known keys`() {
        assertEquals(ThemeMode.DARK, ThemeMode.fromStorage("dark"))
        assertEquals(ThemeMode.LIGHT, ThemeMode.fromStorage("light"))
        assertEquals(ThemeMode.SYSTEM, ThemeMode.fromStorage("system"))
    }

    @Test
    fun `fromStorage falls back to dark`() {
        assertEquals(ThemeMode.DARK, ThemeMode.fromStorage(null))
        assertEquals(ThemeMode.DARK, ThemeMode.fromStorage(""))
        assertEquals(ThemeMode.DARK, ThemeMode.fromStorage("neon"))
    }

    @Test
    fun `storage keys round-trip`() {
        ThemeMode.entries.forEach {
            assertEquals(it, ThemeMode.fromStorage(it.storageKey))
        }
    }

    @Test
    fun `resolveDark matrix`() {
        assertTrue(ThemeMode.resolveDark(ThemeMode.DARK, systemDark = false))
        assertTrue(ThemeMode.resolveDark(ThemeMode.DARK, systemDark = true))
        assertFalse(ThemeMode.resolveDark(ThemeMode.LIGHT, systemDark = true))
        assertFalse(ThemeMode.resolveDark(ThemeMode.LIGHT, systemDark = false))
        assertTrue(ThemeMode.resolveDark(ThemeMode.SYSTEM, systemDark = true))
        assertFalse(ThemeMode.resolveDark(ThemeMode.SYSTEM, systemDark = false))
    }
}
