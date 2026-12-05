package com.aster.mobile

import com.aster.mobile.net.ApiException
import com.aster.mobile.net.PikoApiClient
import com.aster.mobile.net.PikoSseClient
import com.aster.mobile.net.ServerEvent
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Unit tests for background → foreground network recovery:
 * 1. PikoApiClient retries idempotent GET once after stale-socket IOException / timeout,
 *    and NEVER retries non-GET mutations or HTTP 4xx/5xx ApiExceptions.
 * 2. PikoSseClient.nudgeReconnect() cancels a stalled socket immediately and reloads the
 *    durable cursor saved by AsterKeepAliveService while backgrounded.
 */
class BackgroundReconnectAndNotifyTest {

    private fun readHttpRequestLines(socket: Socket): List<String> {
        val reader = BufferedReader(InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8))
        val lines = mutableListOf<String>()
        while (true) {
            val line = reader.readLine() ?: break
            if (line.isEmpty()) break
            lines.add(line)
        }
        return lines
    }

    private fun writeJsonResponse(socket: Socket, statusLine: String, body: String) {
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        val headers = buildString {
            append("HTTP/1.1 ").append(statusLine).append("\r\n")
            append("Content-Type: application/json\r\n")
            append("Content-Length: ").append(bytes.size).append("\r\n")
            append("Connection: close\r\n\r\n")
        }
        val out = socket.getOutputStream()
        out.write(headers.toByteArray(StandardCharsets.UTF_8))
        out.write(bytes)
        out.flush()
    }

    @Test
    fun `PikoApiClient GET retries once after stale socket reset and succeeds`() = runBlocking {
        val attempts = AtomicInteger(0)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val worker = Thread {
            try {
                while (!server.isClosed) {
                    val sock = server.accept()
                    val n = attempts.incrementAndGet()
                    try {
                        readHttpRequestLines(sock)
                        if (n == 1) {
                            // Simulate half-open socket killed by Android Doze / EasyTier NAT sleep.
                            sock.close()
                        } else {
                            writeJsonResponse(sock, "200 OK", """{"ok":true,"version":"0.6.4"}""")
                            sock.close()
                            break
                        }
                    } catch (_: Exception) {
                        runCatching { sock.close() }
                    }
                }
            } catch (_: Exception) {
                // server closed
            }
        }
        worker.isDaemon = true
        worker.start()

        try {
            val client = OkHttpClient.Builder()
                .connectTimeout(2, TimeUnit.SECONDS)
                .readTimeout(2, TimeUnit.SECONDS)
                .retryOnConnectionFailure(false) // Verify PikoApiClient's own GET retry layer.
                .build()
            val api = PikoApiClient("http://127.0.0.1:${server.localPort}", client)
            val health = api.health()
            assertTrue(health.ok)
            assertEquals("0.6.4", health.version)
            assertEquals(2, attempts.get())
        } finally {
            server.close()
            worker.join(2_000)
        }
    }

    @Test
    fun `PikoApiClient GET retries once after SocketTimeoutException`() = runBlocking {
        val attempts = AtomicInteger(0)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val heldSockets = CopyOnWriteArrayList<Socket>()
        val worker = Thread {
            try {
                while (!server.isClosed) {
                    val sock = server.accept()
                    val n = attempts.incrementAndGet()
                    Thread {
                        try {
                            readHttpRequestLines(sock)
                            if (n == 1) {
                                // Stall beyond readTimeout to trigger SocketTimeoutException.
                                heldSockets.add(sock)
                                Thread.sleep(2_500)
                                runCatching { sock.close() }
                            } else {
                                writeJsonResponse(sock, "200 OK", """{"providers":[],"connections":[]}""")
                                sock.close()
                            }
                        } catch (_: Exception) {
                            runCatching { sock.close() }
                        }
                    }.apply { isDaemon = true; start() }
                    if (n >= 2) break
                }
            } catch (_: Exception) {
                // server closed
            }
        }
        worker.isDaemon = true
        worker.start()

        try {
            val client = OkHttpClient.Builder()
                .connectTimeout(2, TimeUnit.SECONDS)
                .readTimeout(400, TimeUnit.MILLISECONDS)
                .retryOnConnectionFailure(false)
                .build()
            val api = PikoApiClient("http://127.0.0.1:${server.localPort}", client)
            val connectors = api.listConnectors()
            assertTrue(connectors.providers.isEmpty())
            assertEquals(2, attempts.get())
        } finally {
            heldSockets.forEach { runCatching { it.close() } }
            server.close()
            worker.join(2_000)
        }
    }

    @Test
    fun `PikoApiClient POST does not retry on IOException`() = runBlocking {
        val attempts = AtomicInteger(0)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val worker = Thread {
            try {
                while (!server.isClosed) {
                    val sock = server.accept()
                    attempts.incrementAndGet()
                    runCatching { readHttpRequestLines(sock) }
                    runCatching { sock.close() }
                }
            } catch (_: Exception) {
                // server closed
            }
        }
        worker.isDaemon = true
        worker.start()

        try {
            val client = OkHttpClient.Builder()
                .connectTimeout(2, TimeUnit.SECONDS)
                .readTimeout(2, TimeUnit.SECONDS)
                .retryOnConnectionFailure(false)
                .build()
            val api = PikoApiClient("http://127.0.0.1:${server.localPort}", client)
            try {
                api.abort("req-1")
                fail("Expected IOException for reset POST")
            } catch (_: IOException) {
                // expected
            }
            assertEquals(1, attempts.get())
        } finally {
            server.close()
            worker.join(2_000)
        }
    }

    @Test
    fun `PikoApiClient GET does not retry on HTTP 500 ApiException`() = runBlocking {
        val attempts = AtomicInteger(0)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val worker = Thread {
            try {
                val sock = server.accept()
                attempts.incrementAndGet()
                readHttpRequestLines(sock)
                writeJsonResponse(
                    sock,
                    "500 Internal Server Error",
                    """{"error":{"code":"INTERNAL","message":"boom"}}""",
                )
                sock.close()
            } catch (_: Exception) {
                // ignore
            }
        }
        worker.isDaemon = true
        worker.start()

        try {
            val api = PikoApiClient("http://127.0.0.1:${server.localPort}")
            try {
                api.listConnectors()
                fail("Expected ApiException on HTTP 500")
            } catch (e: ApiException) {
                assertEquals("INTERNAL", e.code)
                assertEquals(500, e.httpStatus)
            }
            assertEquals(1, attempts.get())
        } finally {
            server.close()
            worker.join(2_000)
        }
    }

    @Test
    fun `PikoApiClient quickHealthCheck reports true when healthy and false when unhealthy`() = runBlocking {
        val okFlag = AtomicInteger(1)
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val worker = Thread {
            try {
                repeat(2) {
                    val sock = server.accept()
                    readHttpRequestLines(sock)
                    if (okFlag.get() == 1) {
                        writeJsonResponse(sock, "200 OK", """{"ok":true,"version":"0.6.4"}""")
                    } else {
                        writeJsonResponse(sock, "503 Service Unavailable", """{"ok":false}""")
                    }
                    sock.close()
                }
            } catch (_: Exception) {
                // ignore
            }
        }
        worker.isDaemon = true
        worker.start()

        try {
            val api = PikoApiClient("http://127.0.0.1:${server.localPort}")
            assertTrue(api.quickHealthCheck())
            okFlag.set(0)
            assertFalse(api.quickHealthCheck())
        } finally {
            server.close()
            worker.join(2_000)
        }
    }

    @Test
    fun `PikoSseClient nudgeReconnect wakes stalled socket and reloads updated cursor`() {
        val storedCursor = AtomicLong(10L)
        val requestLines = CopyOnWriteArrayList<String>()
        val lastEventHeaders = CopyOnWriteArrayList<String>()
        val firstOpened = CountDownLatch(1)
        val secondEventReceived = CountDownLatch(1)
        val receivedEvents = CopyOnWriteArrayList<Pair<ServerEvent, Long>>()
        val openSockets = CopyOnWriteArrayList<Socket>()

        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val acceptCount = AtomicInteger(0)
        val serverThread = Thread {
            try {
                while (!server.isClosed) {
                    val sock = server.accept()
                    openSockets.add(sock)
                    val n = acceptCount.incrementAndGet()
                    Thread {
                        try {
                            val lines = readHttpRequestLines(sock)
                            if (lines.isNotEmpty()) requestLines.add(lines[0])
                            val lastIdHeader = lines.firstOrNull {
                                it.startsWith("Last-Event-ID:", ignoreCase = true)
                            }.orEmpty()
                            lastEventHeaders.add(lastIdHeader)

                            val out = sock.getOutputStream()
                            val header = "HTTP/1.1 200 OK\r\n" +
                                "Content-Type: text/event-stream\r\n" +
                                "Cache-Control: no-cache\r\n\r\n"
                            out.write(header.toByteArray(StandardCharsets.UTF_8))
                            out.write(": heartbeat\n\n".toByteArray(StandardCharsets.UTF_8))
                            out.flush()

                            if (n == 1) {
                                firstOpened.countDown()
                                // Hold socket open silently (simulating dead/stalled NAT socket).
                                Thread.sleep(20_000)
                            } else {
                                val frame = "event: skills.changed\nid: 43\ndata: {}\n\n"
                                out.write(frame.toByteArray(StandardCharsets.UTF_8))
                                out.flush()
                                Thread.sleep(5_000)
                            }
                        } catch (_: Exception) {
                            // closed/cancelled by client nudge
                        } finally {
                            runCatching { sock.close() }
                        }
                    }.apply { isDaemon = true; start() }
                    if (n >= 2) break
                }
            } catch (_: Exception) {
                // server closed
            }
        }
        serverThread.isDaemon = true
        serverThread.start()

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val sseClient = PikoSseClient(
            baseUrlProvider = { "http://127.0.0.1:${server.localPort}" },
            cursorStore = object : PikoSseClient.CursorStore {
                override fun load(): Long = storedCursor.get()
                override fun save(id: Long) {
                    storedCursor.accumulateAndGet(id) { cur, next -> maxOf(cur, next) }
                }
            },
            onEvent = { ev, id ->
                receivedEvents.add(ev to id)
                if (id == 43L) secondEventReceived.countDown()
            },
            client = OkHttpClient.Builder()
                .connectTimeout(2, TimeUnit.SECONDS)
                .readTimeout(30, TimeUnit.SECONDS)
                .build(),
        )

        try {
            sseClient.start(scope)
            assertTrue("First SSE stream should open", firstOpened.await(3, TimeUnit.SECONDS))

            // Simulate AsterKeepAliveService advancing the durable cursor while backgrounded.
            storedCursor.set(42L)
            val nudgeStarted = System.currentTimeMillis()
            sseClient.nudgeReconnect(force = true)

            assertTrue(
                "SSE should reconnect immediately after nudgeReconnect and deliver event 43",
                secondEventReceived.await(4, TimeUnit.SECONDS),
            )
            val elapsed = System.currentTimeMillis() - nudgeStarted
            assertTrue("Reconnect should be immediate (< 4000ms), took ${elapsed}ms", elapsed < 4_000L)

            assertTrue(requestLines.size >= 2)
            assertTrue("First connect should use cursor 10: ${requestLines[0]}", requestLines[0].contains("?after=10"))
            assertTrue("Second connect should reload cursor 42: ${requestLines[1]}", requestLines[1].contains("?after=42"))
            assertTrue(
                "Second connect should send Last-Event-ID: 42, got ${lastEventHeaders[1]}",
                lastEventHeaders[1].contains("42"),
            )
            assertEquals(43L, storedCursor.get())
            assertTrue(receivedEvents.any { it.first is ServerEvent.SkillsChanged && it.second == 43L })
        } finally {
            sseClient.stop()
            scope.cancel()
            openSockets.forEach { runCatching { it.close() } }
            server.close()
            serverThread.join(2_000)
        }
    }
}
