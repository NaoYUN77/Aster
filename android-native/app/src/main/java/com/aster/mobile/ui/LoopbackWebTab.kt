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
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.aster.mobile.ui.theme.Piko
import com.aster.mobile.ui.theme.PikoDarkColors
import com.aster.mobile.ui.theme.LocalPikoColors

/**
 * Loopback WebView fallback tab: loads the server-self-hosted web SPA from
 * `http://127.0.0.1:<port>/<path>` so every cold-path page (connectors, usage,
 * model/provider config) stays fully functional with zero native porting.
 * The palette-matching background + `piko.theme` localStorage seed are injected
 * before content paints to kill flashes and keep Radical Calm in both themes.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun LoopbackWebTab(baseUrl: String, path: String, title: String, dark: Boolean? = null) {
    val darkTheme = dark ?: (LocalPikoColors.current === PikoDarkColors)
    val bgHex = if (darkTheme) "#0B0B0D" else "#FFFFFF"
    if (baseUrl.isBlank()) {
        Box(Modifier.fillMaxSize().background(Piko.stage)) {
            Text(
                "连接后可用",
                color = Piko.textSecondary,
                fontSize = 14.sp,
                modifier = Modifier.align(Alignment.Center),
            )
        }
        return
    }
    val url = baseUrl.trimEnd('/') + path
    Column(Modifier.fillMaxSize().background(Piko.stage)) {
        AndroidView(
            modifier = Modifier.fillMaxSize(),
            factory = { ctx ->
                WebView(ctx).apply {
                    setBackgroundColor(AndroidColor.parseColor(bgHex))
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
                                "try{localStorage.setItem('piko.theme','${if (darkTheme) "dark" else "light"}')}catch(e){};" +
                                    "document.documentElement.style.background='$bgHex';" +
                                    "document.body.style.background='$bgHex';",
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
