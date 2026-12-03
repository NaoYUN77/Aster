package com.aster.mobile.ui

import android.annotation.SuppressLint
import android.graphics.Color as AndroidColor
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.aster.mobile.ui.theme.PikoColors

/**
 * Loopback WebView fallback tab: loads the server-self-hosted web SPA from
 * `http://127.0.0.1:<port>/<path>` so every cold-path page (connectors, usage,
 * model/provider config) stays fully functional with zero native porting.
 * A dark background is injected before content paints to kill white flashes.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun LoopbackWebTab(baseUrl: String, path: String, title: String) {
    if (baseUrl.isBlank()) {
        Box(Modifier.fillMaxSize().background(PikoColors.Background)) {
            Text(
                "连接后可用",
                color = PikoColors.TextDim,
                fontSize = 14.sp,
                modifier = Modifier.align(Alignment.Center),
            )
        }
        return
    }
    val url = baseUrl.trimEnd('/') + path
    Column(Modifier.fillMaxSize().background(PikoColors.Background)) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { ctx ->
                WebView(ctx).apply {
                    setBackgroundColor(AndroidColor.parseColor("#0B0B0D"))
                    settings.javaScriptEnabled = true
                    settings.domStorageEnabled = true
                    settings.mediaPlaybackRequiresUserGesture = true
                    webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(
                            view: WebView,
                            request: WebResourceRequest,
                        ): Boolean {
                            // Keep navigation inside the loopback origin only.
                            val host = request.url.host
                            return !(host == "127.0.0.1" || host == "localhost")
                        }

                        override fun onPageFinished(view: WebView, url: String) {
                            view.evaluateJavascript(
                                "document.documentElement.style.background='#0B0B0D';" +
                                    "document.body.style.background='#0B0B0D';",
                                null,
                            )
                        }
                    }
                    loadUrl(url)
                }
            },
            update = { view ->
                if (view.url != url) view.loadUrl(url)
            },
        )
    }
}
