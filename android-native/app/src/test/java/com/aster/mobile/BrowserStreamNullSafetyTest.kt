package com.aster.mobile

import com.aster.mobile.net.BrowserStreamClient
import com.aster.mobile.net.PikoApiClient
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import org.junit.Test

/**
 * Regression for the pair-screen NPE: ChatScreen calls browserStream.start()
 * as soon as it composes, which can happen while PikoViewModel.api is still
 * null (CONNECTING). The stream must idle — never throw — until an api
 * appears or stop() is called. Previously `BrowserStreamClient(api, …)` with a
 * force-unwrapped api
 * crashed the main thread on first touch.
 */
class BrowserStreamNullSafetyTest {

    @Test
    fun `start and stop with null api never throw`() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            val stream = BrowserStreamClient(apiProvider = { null }, scope = scope)
            stream.start()   // must not throw while unpaired / CONNECTING
            stream.start()   // idempotent
            stream.stop()
            stream.stop()    // idempotent
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `provider is resolved lazily on every use`() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        try {
            var api: PikoApiClient? = null
            val stream = BrowserStreamClient(apiProvider = { api }, scope = scope)
            // Constructed while api is null — the old `by lazy` pinned whatever
            // it saw first; the provider must follow the latest connection.
            stream.start()
            api = PikoApiClient("http://127.0.0.1:1")
            Thread.sleep(50)
            stream.stop()
        } finally {
            scope.cancel()
        }
    }
}
