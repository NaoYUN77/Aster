package com.aster.mobile.ui.markdown

/**
 * Block-level markdown splitter + parser.
 *
 * The "commit frontier" strategy for streaming: scan the live text for closed block
 * boundaries (blank lines outside fenced code); committed blocks are parsed once into
 * immutable [MarkdownBlock]s and never re-parsed — only the open tail re-renders.
 * Pure Kotlin, unit-testable without Android.
 */
object MarkdownBlocks {

    sealed interface Block {
        data class Heading(val level: Int, val text: String) : Block
        data class Paragraph(val text: String) : Block
        data class Code(val language: String, val code: String) : Block
        data class Bullets(val items: List<String>) : Block
        data class Numbered(val items: List<String>) : Block
        data class Quote(val text: String) : Block
        data object Divider : Block
    }

    /** Result of frontier splitting: closed raw blocks + the still-open tail. */
    data class Frontier(val committed: List<String>, val tail: String)

    /**
     * Split raw markdown at blank-line boundaries that sit OUTSIDE fenced code blocks.
     * A fence opened but not yet closed keeps everything after it in the tail so the
     * code block is parsed exactly once when it completes.
     */
    fun splitFrontier(text: String): Frontier {
        if (text.isBlank()) return Frontier(emptyList(), text)
        val committed = ArrayList<String>()
        val current = StringBuilder()
        var inFence = false
        var i = 0
        val lines = text.split('\n')
        while (i < lines.size) {
            val line = lines[i]
            val trimmed = line.trim()
            if (trimmed.startsWith("```")) {
                inFence = !inFence
                current.append(line).append('\n')
                i += 1
                continue
            }
            if (!inFence && trimmed.isEmpty()) {
                // Blank line: block boundary. Flush pending non-blank run.
                val block = current.toString().trimEnd('\n')
                if (block.isNotBlank()) committed += block
                current.setLength(0)
                i += 1
                continue
            }
            current.append(line).append('\n')
            i += 1
        }
        return Frontier(committed, current.toString().trimEnd('\n'))
    }

    /** Parse a single committed raw block (no internal blank lines) into a [Block]. */
    fun parseBlock(raw: String): Block {
        val trimmedStart = raw.trimStart()
        if (trimmedStart.startsWith("```")) {
            val lines = raw.split('\n')
            val lang = lines.first().trim().removePrefix("```").trim()
            val end = if (lines.size > 1 && lines.last().trim() == "```") lines.size - 1 else lines.size
            val body = lines.subList(1, end).joinToString("\n")
            return Block.Code(lang, body)
        }
        val heading = Regex("^(#{1,6})\\s+(.*)$").find(trimmedStart)
        if (heading != null) {
            return Block.Heading(
                heading.groupValues[1].length.coerceIn(1, 6),
                heading.groupValues[2].trim(),
            )
        }
        if (trimmedStart == "---" || trimmedStart == "***" || trimmedStart == "___") {
            return Block.Divider
        }
        val lines = raw.split('\n').filter { it.isNotBlank() }
        if (lines.isNotEmpty() && lines.all { it.trimStart().startsWith(">") }) {
            return Block.Quote(
                lines.joinToString("\n") { it.trimStart().removePrefix(">").trim() },
            )
        }
        val bulletRe = Regex("^\\s*[-*+]\\s+(.*)$")
        if (lines.size >= 1 && lines.all { bulletRe.matches(it) }) {
            return Block.Bullets(lines.mapNotNull { bulletRe.matchEntire(it)?.groupValues?.get(1)?.trim() })
        }
        val numRe = Regex("^\\s*\\d+[.)]\\s+(.*)$")
        if (lines.size >= 1 && lines.all { numRe.matches(it) }) {
            return Block.Numbered(lines.mapNotNull { numRe.matchEntire(it)?.groupValues?.get(1)?.trim() })
        }
        return Block.Paragraph(raw.trim())
    }

    /** Parse an entire (complete) document — used for history messages & final live text. */
    fun parse(text: String): List<Block> {
        if (text.isBlank()) return emptyList()
        val out = ArrayList<Block>()
        val frontier = splitFrontier(text)
        for (raw in frontier.committed) out += parseBlock(raw)
        if (frontier.tail.isNotBlank()) {
            // The tail may itself hold multiple already-closed constructs (a closed
            // fence + trailing paragraph); split it once more on fence transitions.
            for (raw in splitTailSegments(frontier.tail)) {
                if (raw.isNotBlank()) out += parseBlock(raw)
            }
        }
        return out
    }

    /**
     * The tail is everything after the last blank line, but it can still contain a
     * closed fence followed by more text — split at fence-close boundaries so each
     * piece parses independently.
     */
    private fun splitTailSegments(tail: String): List<String> {
        val segments = ArrayList<String>()
        val current = StringBuilder()
        var inFence = false
        var justClosedFence = false
        for (line in tail.split('\n')) {
            val trimmed = line.trim()
            if (justClosedFence && trimmed.isNotEmpty() && !trimmed.startsWith("```")) {
                val seg = current.toString().trimEnd('\n')
                if (seg.isNotBlank()) segments += seg
                current.setLength(0)
                justClosedFence = false
            }
            if (trimmed.startsWith("```")) {
                if (inFence) {
                    inFence = false
                    justClosedFence = true
                } else {
                    inFence = true
                }
            }
            current.append(line).append('\n')
        }
        val seg = current.toString().trimEnd('\n')
        if (seg.isNotBlank()) segments += seg
        return segments
    }
}
