package com.aster.mobile

import com.aster.mobile.net.deriveProviderIdentity
import com.aster.mobile.net.isSecondaryProviderApi
import com.aster.mobile.net.providerApiLabel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The add-provider sheet derives `id`/`label` from the base URL alone —
 * these tests pin the slug rules so a bad URL can never produce a blank
 * or colliding provider id.
 */
class ProviderIdentityTest {

    @Test
    fun `https url with deep path keeps clean hostname`() {
        val (id, label) = deriveProviderIdentity("https://api.z.ai/api/coding/paas/v4", emptySet())
        assertEquals("api.z.ai", label)
        assertEquals("api-z-ai", id)
    }

    @Test
    fun `localhost keeps its port`() {
        val (id, label) = deriveProviderIdentity("http://127.0.0.1:11434/v1", emptySet())
        assertEquals("127.0.0.1:11434", label)
        assertEquals("127-0-0-1-11434", id)
    }

    @Test
    fun `bare host without scheme still parses`() {
        val (id, label) = deriveProviderIdentity("open.bigmodel.cn/api/paas/v4", emptySet())
        assertEquals("open.bigmodel.cn", label)
        assertEquals("open-bigmodel-cn", id)
    }

    @Test
    fun `duplicate ids get numeric suffixes`() {
        val (id2, _) = deriveProviderIdentity("https://api.z.ai/v1", setOf("api-z-ai"))
        assertEquals("api-z-ai-2", id2)
        val (id3, _) = deriveProviderIdentity("https://api.z.ai/v1", setOf("api-z-ai", "api-z-ai-2"))
        assertEquals("api-z-ai-3", id3)
    }

    @Test
    fun `empty and malformed urls fall back to provider`() {
        assertEquals("provider" to "provider", deriveProviderIdentity("", emptySet()))
        assertEquals("provider" to "provider", deriveProviderIdentity("   ", emptySet()))
        assertEquals("provider" to "provider", deriveProviderIdentity("http://", emptySet()))
        assertEquals("provider" to "provider", deriveProviderIdentity("::::", emptySet()))
    }

    @Test
    fun `long hostnames stay within the slug limit`() {
        val (id, label) = deriveProviderIdentity(
            "https://a-very-long-hostname-for-the-gateway.example.com/v1",
            emptySet(),
        )
        assertEquals("a-very-long-hostname-for-the-gateway.example.com", label)
        assertTrue(id.length <= 24)
        assertFalse(id.endsWith("-"))
        assertTrue(id.matches(Regex("[a-z0-9-]+")))
    }

    @Test
    fun `api labels map to compact display names`() {
        assertEquals("Chat Completions", providerApiLabel("openai-completions"))
        assertEquals("Responses", providerApiLabel("openai-responses"))
        assertEquals("Anthropic", providerApiLabel("anthropic-messages"))
        assertEquals("Gemini", providerApiLabel("google-generative-ai"))
        assertEquals("custom-wire", providerApiLabel("custom-wire"))
    }

    @Test
    fun `secondary apis live behind the fold`() {
        assertFalse(isSecondaryProviderApi("openai-completions"))
        assertFalse(isSecondaryProviderApi("openai-responses"))
        assertFalse(isSecondaryProviderApi(""))
        assertTrue(isSecondaryProviderApi("anthropic-messages"))
        assertTrue(isSecondaryProviderApi("google-generative-ai"))
    }
}
