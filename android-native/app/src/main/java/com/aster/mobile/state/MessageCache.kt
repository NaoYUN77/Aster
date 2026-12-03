package com.aster.mobile.state

import android.content.Context
import android.content.SharedPreferences
import com.aster.mobile.net.PikoJson
import com.aster.mobile.net.UiMessage
import kotlinx.serialization.encodeToString

/**
 * Stale-while-revalidate first-frame cache: persists the newest ~40 server messages
 * so a cold launch paints the conversation instantly, then the network refresh
 * silently replaces it. Lives in its own SharedPreferences file, independent of the
 * `aster_easytier` / `aster_keepalive` files the reused Java assets own.
 */
class MessageCache(context: Context) {

    private val prefs: SharedPreferences =
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun load(limit: Int = MAX_MESSAGES): List<UiMessage> {
        val raw = prefs.getString(KEY_MESSAGES, null) ?: return emptyList()
        return runCatching { PikoJson.decodeFromString<List<UiMessage>>(raw) }
            .getOrNull()
            ?.takeLast(limit)
            .orEmpty()
    }

    fun save(messages: List<UiMessage>) {
        val tail = messages.takeLast(MAX_MESSAGES)
        prefs.edit().putString(KEY_MESSAGES, PikoJson.encodeToString(tail)).apply()
    }

    fun clear() {
        prefs.edit().remove(KEY_MESSAGES).apply()
    }

    companion object {
        private const val PREFS_NAME = "piko_chat_cache"
        private const val KEY_MESSAGES = "messages"
        private const val MAX_MESSAGES = 40
    }
}
