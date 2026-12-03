package com.aster.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.ClickableText
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.ui.markdown.MarkdownBlocks
import com.aster.mobile.ui.theme.Piko

/**
 * Pure-JVM: index just past a bare `http(s)://` URL that starts at [start].
 * Runs to whitespace, then strips trailing prose punctuation so
 * `(见 https://a.b/c).` keeps the bracket outside the link.
 */
internal fun bareUrlEnd(text: String, start: Int): Int {
    var end = start
    while (end < text.length && !text[end].isWhitespace()) end++
    // ASCII + common CJK closers — Chinese prose ends URLs with 。）》」 etc.
    while (end > start && text[end - 1] in ".,;:!?)]}>\"'）。，；：！？、）》」』】") end--
    return end
}

/** Inline markdown → AnnotatedString: **bold**, *italic* / _italic_, `code`, [text](url). */
fun inlineMarkdown(
    text: String,
    linkTag: String = "url",
    codeBg: Color = Color(0xFF111114),
    codeColor: Color = Color(0xFFF4F4F5),
    linkColor: Color = Color(0xFF7EB8FF),
): AnnotatedString = buildAnnotatedString {
    var i = 0
    val n = text.length
    while (i < n) {
        when {
            text.startsWith("**", i) -> {
                val end = text.indexOf("**", i + 2)
                if (end > i + 2) {
                    withStyle(SpanStyle(fontWeight = FontWeight.Bold)) {
                        append(inlineMarkdown(text.substring(i + 2, end), linkTag, codeBg, codeColor, linkColor))
                    }
                    i = end + 2
                } else { append(text[i]); i += 1 }
            }
            text.startsWith("`", i) -> {
                val end = text.indexOf('`', i + 1)
                if (end > i + 1) {
                    withStyle(
                        SpanStyle(
                            fontFamily = FontFamily.Monospace,
                            background = codeBg,
                            color = codeColor,
                        )
                    ) { append(" ${text.substring(i + 1, end)} ") }
                    i = end + 1
                } else { append(text[i]); i += 1 }
            }
            text.startsWith("[", i) -> {
                val close = text.indexOf("](", i)
                val urlEnd = if (close > 0) text.indexOf(')', close + 2) else -1
                if (close > i && urlEnd > close + 2) {
                    val label = text.substring(i + 1, close)
                    val url = text.substring(close + 2, urlEnd)
                    if (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("mailto:")) {
                        pushStringAnnotation(linkTag, url)
                        withStyle(
                            SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline)
                        ) { append(label) }
                        pop()
                    } else {
                        append(label)
                    }
                    i = urlEnd + 1
                } else { append(text[i]); i += 1 }
            }
            text.startsWith("http://", i) || text.startsWith("https://", i) -> {
                val end = bareUrlEnd(text, i)
                if (end > i + "http://".length) {
                    val url = text.substring(i, end)
                    pushStringAnnotation(linkTag, url)
                    withStyle(
                        SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline)
                    ) { append(url) }
                    pop()
                    i = end
                } else { append(text[i]); i += 1 }
            }
            (text[i] == '*' || text[i] == '_') -> {
                val marker = text[i]
                val end = text.indexOf(marker, i + 1)
                if (end > i + 1 && !text.startsWith("**", i)) {
                    withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                        append(inlineMarkdown(text.substring(i + 1, end), linkTag, codeBg, codeColor, linkColor))
                    }
                    i = end + 1
                } else { append(text[i]); i += 1 }
            }
            else -> { append(text[i]); i += 1 }
        }
    }
}

/** Clickable markdown text (links open via UriHandler). */
@Composable
fun MarkdownText(text: String, fontSize: Int = 15, color: Color = Color.Unspecified, modifier: Modifier = Modifier) {
    val uriHandler = LocalUriHandler.current
    val fg = if (color == Color.Unspecified) Piko.foreground else color
    val annotated = inlineMarkdown(text, codeBg = Piko.codeBg, codeColor = Piko.foreground, linkColor = Piko.link)
    ClickableText(
        text = annotated,
        modifier = modifier,
        style = androidx.compose.ui.text.TextStyle(
            color = fg,
            fontSize = fontSize.sp,
            lineHeight = (fontSize + 6).sp,
        ),
        onClick = { offset ->
            annotated.getStringAnnotations("url", offset, offset).firstOrNull()?.let {
                runCatching { uriHandler.openUri(it.item) }
            }
        },
    )
}

/** Render one parsed block (immutable — reused by streaming commit-frontier items). */
@Composable
fun MarkdownBlockView(block: MarkdownBlocks.Block) {
    when (block) {
        is MarkdownBlocks.Block.Heading -> Text(
            inlineMarkdown(block.text, codeBg = Piko.codeBg, codeColor = Piko.foreground, linkColor = Piko.link),
            color = Piko.foreground,
            fontSize = (22 - block.level * 1.5f).sp,
            fontWeight = FontWeight.Bold,
            modifier = Modifier.padding(vertical = 4.dp),
        )
        is MarkdownBlocks.Block.Paragraph -> MarkdownText(block.text)
        is MarkdownBlocks.Block.Quote -> Row {
            androidx.compose.foundation.layout.Box(
                Modifier.widthIn(min = 3.dp).background(Piko.border)
            )
            MarkdownText(block.text, color = Piko.textMuted, modifier = Modifier.padding(start = 10.dp))
        }
        is MarkdownBlocks.Block.Code -> CodeBlockView(block.language, block.code)
        is MarkdownBlocks.Block.Bullets -> Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            block.items.forEach { item ->
                Row {
                    Text("•", color = Piko.textMuted, modifier = Modifier.padding(end = 8.dp))
                    MarkdownText(item, modifier = Modifier.weight(1f))
                }
            }
        }
        is MarkdownBlocks.Block.Numbered -> Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            block.items.forEachIndexed { idx, item ->
                Row {
                    Text("${idx + 1}.", color = Piko.textMuted, modifier = Modifier.padding(end = 8.dp))
                    MarkdownText(item, modifier = Modifier.weight(1f))
                }
            }
        }
        MarkdownBlocks.Block.Divider -> androidx.compose.foundation.layout.Box(
            Modifier.fillMaxWidth().padding(vertical = 8.dp).height(1.dp).background(Piko.border)
        )
    }
}


@Composable
fun CodeBlockView(language: String, code: String) {
    val clipboard = LocalClipboardManager.current
    Column(
        Modifier.fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(Piko.codeBg),
    ) {
        Row(
            Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp, top = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                language.ifBlank { "code" },
                color = Piko.textMuted,
                fontSize = 11.sp,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = { clipboard.setText(AnnotatedString(code)) }) {
                Icon(
                    Icons.Outlined.ContentCopy,
                    contentDescription = "复制代码",
                    tint = Piko.textMuted,
                    modifier = Modifier.widthIn(max = 16.dp),
                )
            }
        }
        Text(
            code,
            color = Piko.foreground,
            fontFamily = FontFamily.Monospace,
            fontSize = 12.5.sp,
            lineHeight = 18.sp,
            modifier = Modifier.fillMaxWidth().padding(12.dp),
        )
    }
}

/** Full-document renderer for final/history messages. */
@Composable
fun MarkdownView(text: String, modifier: Modifier = Modifier) {
    val blocks = MarkdownBlocks.parse(text)
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        blocks.forEach { MarkdownBlockView(it) }
        if (blocks.isEmpty()) MarkdownText(text)
    }
}
