package com.aster.mobile

import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.shouldShowPairScreen
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Regression for the CONNECTING routing hole: tapping 「测试并连接」 flipped
 * PikoRoot to ChatScreen on the next frame while api was still null. The pair
 * form must stay up (spinner + phase text) until CONNECTED, unless an existing
 * session (SWR cache / live baseUrl) makes the chat safe to show.
 */
class PikoRootRoutingTest {

    private fun route(
        connection: PikoViewModel.ConnectionState,
        baseUrl: String = "",
        hasCachedMessages: Boolean = false,
    ) = shouldShowPairScreen(connection, baseUrl, hasCachedMessages)

    @Test
    fun `unpaired and error always show the pair screen`() {
        assertTrue(route(PikoViewModel.ConnectionState.UNPAIRED))
        assertTrue(route(PikoViewModel.ConnectionState.UNPAIRED, "http://127.0.0.1:8787", true))
        assertTrue(route(PikoViewModel.ConnectionState.ERROR))
        assertTrue(route(PikoViewModel.ConnectionState.ERROR, "http://127.0.0.1:8787", true))
    }

    @Test
    fun `connecting without a session stays on the pair screen`() {
        assertTrue(route(PikoViewModel.ConnectionState.CONNECTING))
    }

    @Test
    fun `connecting with an existing session opens chat instantly`() {
        // SWR cached messages → 秒开 + 顶部「连接中」胶囊。
        assertFalse(route(PikoViewModel.ConnectionState.CONNECTING, hasCachedMessages = true))
        // baseUrl already live in this process (re-pair / reconnect).
        assertFalse(route(PikoViewModel.ConnectionState.CONNECTING, "http://127.0.0.1:8787"))
        assertFalse(route(PikoViewModel.ConnectionState.CONNECTING, "http://127.0.0.1:8787", true))
    }

    @Test
    fun `connected never shows the pair screen`() {
        assertFalse(route(PikoViewModel.ConnectionState.CONNECTED))
        assertFalse(route(PikoViewModel.ConnectionState.CONNECTED, "http://127.0.0.1:8787", true))
    }
}
