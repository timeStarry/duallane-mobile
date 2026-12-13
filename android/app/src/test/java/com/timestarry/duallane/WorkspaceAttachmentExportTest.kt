package com.timestarry.duallane

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class WorkspaceAttachmentExportTest {
    @Test
    fun workspaceExportOnlyBuildsAFixedDownloadRoute() {
        assertEquals("/api/workspace/files/att_1-a/download", workspaceDownloadPath("att_1-a"))
        for (id in listOf("", "..", "/file", "a\\b", "a#b", "a?b", "x%2fy", "https://invalid.test", "a\n")) {
            assertNull(workspaceDownloadPath(id))
        }
    }

    @Test
    fun errorsAndRedirectsCannotBeSavedAsAttachments() {
        checkWorkspaceDownloadResponse(200, "attachment; filename=\"文档.pdf\"")
        for (status in listOf(200, 204, 206, 301, 302, 401, 403, 404, 409, 410, 426, 429, 500)) {
            val error = assertThrows(WorkspaceExportFailure::class.java) {
                checkWorkspaceDownloadResponse(status, if (status == 200) "inline" else "attachment")
            }
            assertTrue(error.userMessage.isNotBlank())
            if (status == 409) assertTrue(error.userMessage.contains("额度"))
            if (status == 403) assertTrue(error.userMessage.contains("权限"))
        }
    }

    @Test
    fun streamsLargeAttachmentsAndChecksTheReportedSize() {
        val size = 13 * 1024 * 1024 + 23
        var remaining = size
        var written = 0
        val input = object : InputStream() {
            override fun read() = error("use buffered reads")
            override fun read(bytes: ByteArray, off: Int, len: Int): Int {
                if (remaining == 0) return -1
                val count = minOf(remaining, len)
                remaining -= count
                return count
            }
        }
        val output = object : OutputStream() {
            override fun write(value: Int) = error("use buffered writes")
            override fun write(bytes: ByteArray, off: Int, len: Int) {
                assertTrue(len <= 64 * 1024)
                written += len
            }
        }
        copyWorkspaceDownload(input, output, size.toLong()) { true }
        assertEquals(size, written)
        for (expected in listOf(0L, 4L)) {
            assertThrows(WorkspaceExportFailure::class.java) {
                copyWorkspaceDownload(ByteArrayInputStream(ByteArray(1)), ByteArrayOutputStream(), expected) { true }
            }
        }
        copyWorkspaceDownload(ByteArrayInputStream(ByteArray(0)), ByteArrayOutputStream(), 0) { true }
    }

    @Test
    fun identityChangeDuringReadStopsBeforeWritingTheChunk() {
        var current = true
        val input = object : ByteArrayInputStream(ByteArray(128)) {
            override fun read(bytes: ByteArray, off: Int, len: Int): Int {
                current = false
                return super.read(bytes, off, len)
            }
        }
        val output = ByteArrayOutputStream()
        assertThrows(WorkspaceExportFailure::class.java) {
            copyWorkspaceDownload(input, output, -1) { current }
        }
        assertEquals(0, output.size())
    }
}
