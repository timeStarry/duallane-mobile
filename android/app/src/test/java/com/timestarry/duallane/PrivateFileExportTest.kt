package com.timestarry.duallane

import org.junit.Assert.assertEquals
import org.junit.Test

class PrivateFileExportTest {
    @Test
    fun destinationNameHasNoPathsControlsOrBidiOverrides() {
        assertEquals("report.pdf", privateFileName("../data\\report\u202e.\npdf"))
        assertEquals("直连文件", privateFileName(".."))
        assertEquals(120, privateFileName("x".repeat(400)).length)
    }

    @Test
    fun base64LimitIncludesPadding() {
        assertEquals(11184812, PRIVATE_FILE_MAX_BASE64)
    }
}
