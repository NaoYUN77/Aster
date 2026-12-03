package com.aster.mobile

import com.aster.mobile.ui.markdown.MarkdownBlocks
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownBlocksTest {

    @Test
    fun `blank lines split committed blocks`() {
        val f = MarkdownBlocks.splitFrontier("one\n\ntwo\n\nthree still typing")
        assertEquals(listOf("one", "two"), f.committed)
        assertEquals("three still typing", f.tail)
    }

    @Test
    fun `unclosed fence keeps everything in the tail`() {
        val text = "para\n\n```kotlin\nval x = 1\n\nmore code\n"
        val f = MarkdownBlocks.splitFrontier(text)
        assertEquals(listOf("para"), f.committed)
        assertTrue(f.tail.contains("```kotlin"))
        assertTrue(f.tail.contains("more code"))
    }

    @Test
    fun `closed fence commits the code block`() {
        val text = "before\n\n```kotlin\nval x = 1\n```\n\nafter"
        val blocks = MarkdownBlocks.parse(text)
        assertEquals(3, blocks.size)
        assertTrue(blocks[0] is MarkdownBlocks.Block.Paragraph)
        val code = blocks[1] as MarkdownBlocks.Block.Code
        assertEquals("kotlin", code.language)
        assertEquals("val x = 1", code.code)
        assertEquals(MarkdownBlocks.Block.Paragraph("after"), blocks[2])
    }

    @Test
    fun `headings bullets numbered and quote parse`() {
        assertEquals(
            MarkdownBlocks.Block.Heading(2, "Title"),
            MarkdownBlocks.parseBlock("## Title"),
        )
        val bullets = MarkdownBlocks.parseBlock("- a\n- b")
        assertEquals(MarkdownBlocks.Block.Bullets(listOf("a", "b")), bullets)
        val numbered = MarkdownBlocks.parseBlock("1. a\n2. b")
        assertEquals(MarkdownBlocks.Block.Numbered(listOf("a", "b")), numbered)
        assertEquals(MarkdownBlocks.Block.Quote("hi"), MarkdownBlocks.parseBlock("> hi"))
        assertEquals(MarkdownBlocks.Block.Divider, MarkdownBlocks.parseBlock("---"))
    }

    @Test
    fun `mixed document parses to ordered blocks`() {
        val doc = "# H\n\npara one\n\n- item\n\n```\ncode\n```\n\ntail para"
        val blocks = MarkdownBlocks.parse(doc)
        assertTrue(blocks[0] is MarkdownBlocks.Block.Heading)
        assertTrue(blocks.any { it is MarkdownBlocks.Block.Bullets })
        assertTrue(blocks.any { it is MarkdownBlocks.Block.Code })
        assertEquals(MarkdownBlocks.Block.Paragraph("tail para"), blocks.last())
    }

    @Test
    fun `fence without language and unterminated tail stay safe`() {
        val blocks = MarkdownBlocks.parse("```\npartial code")
        assertEquals(1, blocks.size)
        val code = blocks[0] as MarkdownBlocks.Block.Code
        assertEquals("", code.language)
        assertEquals("partial code", code.code)
    }
}
