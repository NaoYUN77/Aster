package com.aster.mobile

import com.aster.mobile.ui.browser.ContainBox
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ContainBoxTest {

    @Test
    fun `wider stage letterboxes top and bottom`() {
        // stage 400x400, frame 1280x800 → scale 0.3125 → 400x250 centered
        val box = ContainBox.compute(400f, 400f, 1280f, 800f)
        assertEquals(0f, box.left, 0.01f)
        assertEquals(75f, box.top, 0.01f)
        assertEquals(400f, box.width, 0.01f)
        assertEquals(250f, box.height, 0.01f)
    }

    @Test
    fun `taller stage letterboxes left and right`() {
        // stage 100x400, frame 800x400 → scale 0.125 → 100x50 centered vertically
        val box = ContainBox.compute(100f, 400f, 800f, 400f)
        assertEquals(100f, box.width, 0.01f)
        assertEquals(175f, box.top, 0.01f)
        assertEquals(50f, box.height, 0.01f)
    }

    @Test
    fun `touch inside maps to remote pixels`() {
        // frame 1280x800 in 400x400 stage: box = (0,75,400,250)
        val remote = ContainBox.toRemote(200f, 200f, 400f, 400f, 1280f, 800f)
        assertEquals(640, checkNotNull(remote).first)
        assertEquals(400, remote.second)
    }

    @Test
    fun `letterbox taps return null`() {
        // y=10 sits in the top letterbox (box starts at 75)
        assertNull(ContainBox.toRemote(200f, 10f, 400f, 400f, 1280f, 800f))
        // stage 400x100 vs frame 800x400: box = (100,0,200,100) → x=10 is in the letterbox
        assertNull(ContainBox.toRemote(10f, 50f, 400f, 100f, 800f, 400f))
    }

    @Test
    fun `degenerate inputs never divide by zero`() {
        val box = ContainBox.compute(0f, 0f, 0f, 0f)
        assertEquals(0f, box.width, 0.01f)
        assertNull(ContainBox.toRemote(0f, 0f, 0f, 0f, 100f, 100f))
    }
}
