package com.aster.mobile.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.theme.PikoColors

/**
 * First-run pairing: paste an `aster://pair?...` link or a loopback/direct base
 * URL. Prefills the last stored target so a failed auto-reconnect never strands
 * the user on a blank form.
 */
@Composable
fun PairScreen(
    ui: PikoViewModel.UiState,
    savedTarget: String,
    onPair: (String) -> Unit,
    onDismissError: () -> Unit,
) {
    var input by remember { mutableStateOf(savedTarget) }
    val clipboard = LocalClipboardManager.current
    val connecting = ui.connection == PikoViewModel.ConnectionState.CONNECTING

    Surface(Modifier.fillMaxSize(), color = PikoColors.Background) {
        Column(
            Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(28.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.Center,
        ) {
            Surface(
                shape = CircleShape,
                color = PikoColors.Card,
                modifier = Modifier.size(88.dp),
            ) {
                PikoLogo(Modifier.padding(16.dp))
            }
            Spacer(Modifier.height(20.dp))
            Text("Piko", color = PikoColors.Text, fontSize = 26.sp)
            Spacer(Modifier.height(6.dp))
            Text(
                "粘贴配对链接，或本机/环回服务器地址",
                color = PikoColors.TextDim,
                fontSize = 14.sp,
                textAlign = TextAlign.Center,
            )
            Spacer(Modifier.height(28.dp))

            OutlinedTextField(
                value = input,
                onValueChange = { input = it },
                modifier = Modifier.fillMaxWidth(),
                placeholder = {
                    Text(
                        "aster://pair?… 或 http://127.0.0.1:8787",
                        color = PikoColors.TextFaint,
                        fontSize = 13.sp,
                    )
                },
                singleLine = false,
                minLines = 2,
                shape = RoundedCornerShape(14.dp),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = PikoColors.Input,
                    unfocusedContainerColor = PikoColors.Input,
                    focusedBorderColor = PikoColors.Border,
                    unfocusedBorderColor = PikoColors.Border,
                    focusedTextColor = PikoColors.Text,
                    unfocusedTextColor = PikoColors.Text,
                ),
            )
            Spacer(Modifier.height(10.dp))
            OutlinedButton(
                onClick = {
                    // Clipboard can be empty, non-text, or throw on some ROMs.
                    val clip = runCatching { clipboard.getText()?.text?.trim() }
                        .getOrNull().orEmpty()
                    if (clip.isNotEmpty()) input = clip
                },
                modifier = Modifier.fillMaxWidth().height(44.dp),
                shape = RoundedCornerShape(14.dp),
                colors = ButtonDefaults.outlinedButtonColors(contentColor = PikoColors.TextDim),
            ) {
                Text("粘贴剪贴板", fontSize = 14.sp)
            }
            Spacer(Modifier.height(14.dp))

            Button(
                onClick = { onPair(input) },
                enabled = !connecting && input.isNotBlank(),
                modifier = Modifier.fillMaxWidth().height(48.dp),
                shape = RoundedCornerShape(14.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = PikoColors.Bubble,
                    contentColor = PikoColors.Text,
                    disabledContainerColor = PikoColors.Card,
                    disabledContentColor = PikoColors.TextFaint,
                ),
            ) {
                if (connecting) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(18.dp),
                        color = PikoColors.Online,
                        strokeWidth = 2.dp,
                    )
                    Spacer(Modifier.size(10.dp))
                    Text("正在连接…")
                } else {
                    Text("测试并连接")
                }
            }

            if (connecting) {
                Spacer(Modifier.height(12.dp))
                Text(
                    when (ui.connectPhase) {
                        PikoViewModel.ConnectPhase.TUNNEL -> "正在建立 EasyTier 加密私网隧道…"
                        else -> "正在检查服务就绪…"
                    },
                    color = PikoColors.TextFaint,
                    fontSize = 12.sp,
                    textAlign = TextAlign.Center,
                )
            }

            ui.error?.let { err ->
                Spacer(Modifier.height(14.dp))
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = PikoColors.Card,
                ) {
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            err,
                            color = PikoColors.Amber,
                            fontSize = 13.sp,
                            modifier = Modifier.weight(1f),
                        )
                        if (input.isNotBlank()) {
                            TextButton(onClick = { onPair(input) }) {
                                Text("重试连接", color = PikoColors.Online)
                            }
                        }
                        TextButton(onClick = onDismissError) { Text("关闭", color = PikoColors.TextDim) }
                    }
                }
            }
        }
    }
}
