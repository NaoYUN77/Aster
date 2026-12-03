package com.aster.mobile

import com.aster.mobile.net.PairLink
import com.aster.mobile.ui.Format
import com.aster.mobile.ui.bareUrlEnd
import com.aster.mobile.ui.inlineMarkdown
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pure-JVM coverage for the helpers behind the native tabs & settings UI. */
class NativeTabsFormatTest {

    /* ---------- Format ---------- */

    @Test
    fun `compactTokens matches web breakpoints`() {
        assertEquals("0", Format.compactTokens(0))
        assertEquals("999", Format.compactTokens(999))
        assertEquals("1.2K", Format.compactTokens(1234))
        assertEquals("150K", Format.compactTokens(150_000))
        assertEquals("2.34M", Format.compactTokens(2_340_000))
        assertEquals("1.5B", Format.compactTokens(1_500_000_000))
    }

    @Test
    fun `percent and usd guard bad inputs`() {
        assertEquals("—", Format.percent(null))
        assertEquals("—", Format.percent(Double.NaN))
        assertEquals("50%", Format.percent(0.5))
        assertEquals("12.5%", Format.percent(0.125))
        assertEquals("—", Format.usd(null))
        assertEquals("—", Format.usd(0.0))
        assertEquals("$0.0042", Format.usd(0.0042))
        assertEquals("$1.50", Format.usd(1.5))
        assertEquals("$25.0", Format.usd(25.0))
    }

    @Test
    fun `isoShort extracts MM-dd HH-mm`() {
        assertEquals("—", Format.isoShort(null))
        assertEquals("—", Format.isoShort(""))
        assertEquals("01-02 03:04", Format.isoShort("2025-01-02T03:04:55Z"))
        assertEquals("not a date", Format.isoShort("not a date".take(16)))
    }

    @Test
    fun `routineScheduleLabel renders each kind`() {
        assertEquals("每天 09:00", Format.routineScheduleLabel("daily", "09:00", emptyList(), null))
        assertEquals(
            "每周一、三 09:00",
            Format.routineScheduleLabel("weekly", "09:00", listOf(1, 3), null),
        )
        assertEquals("每 30 分钟", Format.routineScheduleLabel("every", null, emptyList(), 30))
        assertEquals("自定义日程", Format.routineScheduleLabel("", null, emptyList(), null))
    }

    @Test
    fun `parseBudgetInput parses suffixes and clears`() {
        assertNull(Format.parseBudgetInput(""))
        assertNull(Format.parseBudgetInput("  "))
        assertNull(Format.parseBudgetInput("0"))
        assertEquals(500_000L, Format.parseBudgetInput("500k"))
        assertEquals(1_500_000L, Format.parseBudgetInput("1.5M"))
        assertEquals(300_000L, Format.parseBudgetInput("300,000"))
        assertEquals(Format.INVALID_BUDGET, Format.parseBudgetInput("abc"))
        assertEquals(Format.INVALID_BUDGET, Format.parseBudgetInput("-5"))
    }

    /* ---------- bare URL linkification ---------- */

    @Test
    fun `bareUrlEnd stops at whitespace and trims prose punctuation`() {
        val text = "见 https://example.com/a?x=1 其余"
        val start = text.indexOf("https://")
        assertEquals("https://example.com/a?x=1", text.substring(start, bareUrlEnd(text, start)))

        val wrapped = "（见 https://a.b/c）。"
        val s2 = wrapped.indexOf("https://")
        assertEquals("https://a.b/c", wrapped.substring(s2, bareUrlEnd(wrapped, s2)))
    }

    @Test
    fun `inlineMarkdown annotates bare urls and md links`() {
        val bare = inlineMarkdown("check https://a.b/c now")
        val hits = bare.getStringAnnotations("url", 0, bare.length)
        assertEquals(1, hits.size)
        assertEquals("https://a.b/c", hits[0].item)

        val linked = inlineMarkdown("see [文档](https://docs.x/y) please")
        val hits2 = linked.getStringAnnotations("url", 0, linked.length)
        assertEquals(1, hits2.size)
        assertEquals("https://docs.x/y", hits2[0].item)

        // Non-http scheme is not linkified — no annotation emitted.
        val unsafe = inlineMarkdown("[x](javascript:alert(1))")
        assertTrue(unsafe.getStringAnnotations("url", 0, unsafe.length).isEmpty())
    }

    /* ---------- pair link preview ---------- */

    @Test
    fun `previewLine formats recognized pair links`() {
        assertEquals(
            "已识别配对链接 · 网络 home · 10.0.0.1:8787",
            PairLink.previewLine(
                "aster://pair?net=home&secret=s3&target=10.0.0.1:8787"
            ),
        )
        // Falls back to the peer endpoint when target is absent.
        assertEquals(
            "已识别配对链接 · 网络 home · tcp://1.2.3.4:11010",
            PairLink.previewLine("aster://pair?net=home&secret=s3&peer=tcp://1.2.3.4:11010"),
        )
        // Embedded in pasted banner text still parses.
        val banner = "复制此链接：\n  aster://pair?net=lab&secret=s&target=10.1.2.3:8787\n已过期请重新生成"
        assertEquals("已识别配对链接 · 网络 lab · 10.1.2.3:8787", PairLink.previewLine(banner))
    }

    @Test
    fun `previewLine returns null for non pair input`() {
        assertNull(PairLink.previewLine(""))
        assertNull(PairLink.previewLine("http://127.0.0.1:8787"))
        assertNull(PairLink.previewLine("aster://pair?secret=only")) // no net
        assertNull(PairLink.previewLine("aster://pair?net=x&secret=s")) // no target/peer
    }
}
