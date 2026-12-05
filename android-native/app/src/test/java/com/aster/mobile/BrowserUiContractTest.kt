package com.aster.mobile

import com.aster.mobile.ui.BrowserPrimaryAction
import com.aster.mobile.ui.browser.ContainBox
import com.aster.mobile.ui.browserPrimaryActionLabel
import com.aster.mobile.ui.resolveBrowserPrimaryAction
import com.aster.mobile.ui.shouldShowDockedBrowserStrip
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Browser handoff/takeover UX contract:
 * - the primary pill is a pure function of (mode, pendingHandoff) — a pending
 *   handoff always wins over the raw mode so the button never inverts;
 * - ContainBox.toRemote maps letterboxed stage taps into remote viewport pixels.
 */
class BrowserUiContractTest {

    @Test
    fun `pending handoff always resolves to hand back to agent`() {
        assertEquals(
            BrowserPrimaryAction.HAND_BACK_HANDOFF,
            resolveBrowserPrimaryAction("awaiting_human", hasPendingHandoff = true),
        )
        assertEquals(
            BrowserPrimaryAction.HAND_BACK_HANDOFF,
            resolveBrowserPrimaryAction("agent_running", hasPendingHandoff = true),
        )
        assertEquals(
            BrowserPrimaryAction.HAND_BACK_HANDOFF,
            resolveBrowserPrimaryAction("human_takeover", hasPendingHandoff = true),
        )
    }

    @Test
    fun `human takeover without handoff resolves to hand back`() {
        assertEquals(
            BrowserPrimaryAction.HAND_BACK_TAKEOVER,
            resolveBrowserPrimaryAction("human_takeover", hasPendingHandoff = false),
        )
    }

    @Test
    fun `agent-driven modes without handoff resolve to take over`() {
        assertEquals(
            BrowserPrimaryAction.TAKE_OVER,
            resolveBrowserPrimaryAction("agent_running", hasPendingHandoff = false),
        )
        assertEquals(
            BrowserPrimaryAction.TAKE_OVER,
            resolveBrowserPrimaryAction("awaiting_human", hasPendingHandoff = false),
        )
        assertEquals(
            BrowserPrimaryAction.TAKE_OVER,
            resolveBrowserPrimaryAction("idle", hasPendingHandoff = false),
        )
    }

    @Test
    fun `docked strip hides while a handoff is pending and returns after`() {
        assertTrue(shouldShowDockedBrowserStrip(browserActive = true, hasPendingHandoff = false))
        assertFalse(shouldShowDockedBrowserStrip(browserActive = true, hasPendingHandoff = true))
        assertFalse(shouldShowDockedBrowserStrip(browserActive = false, hasPendingHandoff = false))
        assertFalse(shouldShowDockedBrowserStrip(browserActive = false, hasPendingHandoff = true))
    }

    @Test
    fun `primary action labels`() {
        assertEquals("交回 Agent 接管", browserPrimaryActionLabel(BrowserPrimaryAction.HAND_BACK_HANDOFF))
        assertEquals("交回 Agent 接管", browserPrimaryActionLabel(BrowserPrimaryAction.HAND_BACK_TAKEOVER))
        assertEquals("人工接管", browserPrimaryActionLabel(BrowserPrimaryAction.TAKE_OVER))
    }

    @Test
    fun `compact 16-10 stage maps center and edge taps to remote viewport`() {
        // Embedded handoff-card stage: 360x225 is an exact 16:10 contain fit of a
        // 1280x800 remote page — no letterbox.
        val center = ContainBox.toRemote(180f, 112.5f, 360f, 225f, 1280f, 800f)
        assertEquals(640, checkNotNull(center).first)
        assertEquals(400, center.second)

        val edge = ContainBox.toRemote(359f, 224f, 360f, 225f, 1280f, 800f)
        assertEquals(1276, checkNotNull(edge).first)
        assertEquals(796, edge.second)
    }

    @Test
    fun `portrait phone stage letterboxes and maps taps to remote viewport`() {
        // Portrait full-sheet stage 1080x1600 with a 1280x800 remote frame:
        // scale = 1080/1280 = 0.84375 → drawn box (0, 462.5, 1080, 675),
        // letterboxed top and bottom.
        val box = ContainBox.compute(1080f, 1600f, 1280f, 800f)
        assertEquals(0f, box.left, 0.01f)
        assertEquals(462.5f, box.top, 0.01f)
        assertEquals(1080f, box.width, 0.01f)
        assertEquals(675f, box.height, 0.01f)

        // Center of the stage maps to the center of the remote page.
        val center = ContainBox.toRemote(540f, 800f, 1080f, 1600f, 1280f, 800f)
        assertEquals(640, checkNotNull(center).first)
        assertEquals(400, center.second)

        // A tap just inside the drawn box edge maps near the frame edge.
        val edge = ContainBox.toRemote(1079f, 1136f, 1080f, 1600f, 1280f, 800f)
        assertEquals(1278, checkNotNull(edge).first)
        assertEquals(798, edge.second)

        // Taps in the top and bottom letterbox bands forward nothing.
        assertNull(ContainBox.toRemote(540f, 100f, 1080f, 1600f, 1280f, 800f))
        assertNull(ContainBox.toRemote(540f, 1500f, 1080f, 1600f, 1280f, 800f))
    }
}
