package com.aster.mobile.ui.browser

/**
 * object-contain geometry for the remote-browser viewport — a 1:1 port of
 * `computeContainBox` in `web/src/features/browser/BrowserViewport.tsx`.
 * Pure Kotlin for JVM unit tests.
 */
data class DrawnBox(val left: Float, val top: Float, val width: Float, val height: Float)

object ContainBox {

    /** Centered contain-fit box of frame (frameW×frameH) inside stage (stageW×stageH). */
    fun compute(stageW: Float, stageH: Float, frameW: Float, frameH: Float): DrawnBox {
        if (stageW <= 0f || stageH <= 0f || frameW <= 0f || frameH <= 0f) {
            return DrawnBox(0f, 0f, stageW, stageH)
        }
        val scale = minOf(stageW / frameW, stageH / frameH)
        val width = frameW * scale
        val height = frameH * scale
        return DrawnBox(
            left = (stageW - width) / 2f,
            top = (stageH - height) / 2f,
            width = width,
            height = height,
        )
    }

    /**
     * Translate a stage-local touch point into remote viewport pixels, clamped to the
     * frame. Returns null when the point lands in the letterbox (no input forwarded).
     */
    fun toRemote(
        stageX: Float,
        stageY: Float,
        stageW: Float,
        stageH: Float,
        frameW: Float,
        frameH: Float,
    ): Pair<Int, Int>? {
        val box = compute(stageW, stageH, frameW, frameH)
        if (box.width <= 0f || box.height <= 0f) return null
        val rx = (stageX - box.left) / box.width * frameW
        val ry = (stageY - box.top) / box.height * frameH
        if (rx < 0f || ry < 0f || rx >= frameW || ry >= frameH) return null
        return rx.toInt() to ry.toInt()
    }
}
