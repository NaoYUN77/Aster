package com.aster.mobile

import com.aster.mobile.state.ChatItem
import com.aster.mobile.state.Conversation
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * PR #138 parity: consecutive tool rows collapse into one capsule attached to the
 * assistant reply that follows them; tool rows with no reply yet keep a
 * standalone capsule. Mirrors `groupMessagesWithTrailingTools` in the web client.
 */
class ToolGroupingTest {

    private fun user(id: String, t: Long) =
        ChatItem(id = id, role = "user", text = "hi", createdAt = t, status = "complete")

    private fun assistant(id: String, t: Long) =
        ChatItem(id = id, role = "assistant", text = "ok", createdAt = t, status = "complete")

    private fun tool(id: String, name: String, t: Long, failed: Boolean = false) =
        ChatItem(id = id, role = "tool", text = "", createdAt = t, status = "complete", toolName = name, toolFailed = failed)

    @Test
    fun `consecutive tools attach to following assistant reply`() {
        val grouped = Conversation.groupMessagesWithTrailingTools(
            listOf(
                user("u1", 1),
                tool("t1", "read_file", 2),
                tool("t2", "write_file", 3),
                assistant("a1", 4),
            )
        )
        assertEquals(2, grouped.size)
        assertEquals("u1", grouped[0].message.id)
        assertTrue(grouped[0].trailingTools.isEmpty())
        assertEquals("a1", grouped[1].message.id)
        assertEquals(listOf("read_file", "write_file"), grouped[1].trailingTools.map { it.name })
    }

    @Test
    fun `orphan trailing tools keep standalone capsule`() {
        val grouped = Conversation.groupMessagesWithTrailingTools(
            listOf(user("u1", 1), tool("t1", "exec", 2), tool("t2", "exec", 3))
        )
        assertEquals(2, grouped.size)
        assertEquals("t1", grouped[1].message.id)
        assertEquals(2, grouped[1].trailingTools.size)
    }

    @Test
    fun `user message between tools and reply flushes orphan group`() {
        val grouped = Conversation.groupMessagesWithTrailingTools(
            listOf(
                tool("t1", "read_file", 1),
                user("u1", 2),
                assistant("a1", 3),
            )
        )
        assertEquals(3, grouped.size)
        assertEquals("t1", grouped[0].message.id)
        assertEquals(1, grouped[0].trailingTools.size)
        assertTrue(grouped[2].trailingTools.isEmpty())
    }

    @Test
    fun `failed flag survives grouping`() {
        val grouped = Conversation.groupMessagesWithTrailingTools(
            listOf(tool("t1", "exec", 1, failed = true), assistant("a1", 2))
        )
        assertTrue(grouped[0].trailingTools[0].failed)
    }

    @Test
    fun `formatTime renders HHmm and rejects invalid stamps`() {
        assertEquals("", Conversation.formatTime(0))
        assertEquals("", Conversation.formatTime(-5))
        val stamp = Conversation.formatTime(1_700_000_000_000)
        assertTrue(stamp.matches(Regex("\\d{2}:\\d{2}")))
    }
}
