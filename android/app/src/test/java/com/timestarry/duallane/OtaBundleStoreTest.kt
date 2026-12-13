package com.timestarry.duallane

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class OtaBundleStoreTest {
    @get:Rule val files = TemporaryFolder()
    private var selected: OtaBundleState? = null
    private val store by lazy {
        OtaBundleStore(File(files.root, "bundles"), { selected }, { selected = it }, { selected = null })
    }

    private fun stage(id: String, version: String = "1.2.1") {
        val dir = files.newFolder()
        val www = File(dir, "www").also { it.mkdirs() }
        File(www, "index.html").writeText(id)
        File(www, "lazy-$id.js").writeText(id)
        store.stage(dir, OtaBundleState(version, id, id.repeat(64), 10200, 10200, false, 0))
    }

    private fun boot() = store.prepareBoot("1.2.0", 10200)

    @Test fun builtinKeepsServingUntilNavigationEvenAfterDownload() {
        stage("a")
        store.markHealthy()
        assertNull(store.active)
        assertNull(store.activeWwwDir())
        assertFalse(selected!!.verified)
        boot()
        assertEquals("a", store.active!!.bundleId)
        assertEquals(1, selected!!.bootAttempts)
    }

    @Test fun lateAcknowledgementAndLazyImportsBelongToTheRunningPage() {
        stage("a")
        boot()
        val previous = store.activeWwwDir()!!
        stage("b", "1.2.2")
        store.markHealthy()
        assertEquals("a", File(store.activeWwwDir()!!, "lazy-a.js").readText())
        assertTrue(store.active!!.verified)
        assertEquals("b", selected!!.bundleId)
        assertFalse(selected!!.verified)
        assertEquals(0, selected!!.bootAttempts)
        boot()
        assertEquals("b", File(store.activeWwwDir()!!, "lazy-b.js").readText())
        assertTrue(previous.exists())
        store.markHealthy()
        assertFalse(previous.exists())
        assertTrue(selected!!.verified)
        assertEquals(0, selected!!.bootAttempts)
    }

    @Test fun identicalDownloadsDoNotRemoveInUseFilesOrResetBootAttempts() {
        stage("a")
        boot()
        val marker = File(store.activeWwwDir()!!, "in-use").also { it.writeText("running") }
        stage("a")
        assertTrue(marker.isFile)
        assertEquals(1, selected!!.bootAttempts)
        boot()
        stage("a")
        assertEquals(2, selected!!.bootAttempts)
        boot()
        assertNull(selected)
        assertNull(store.activeWwwDir())
    }

    @Test fun aNewCandidateSupersedesOnlyTheQueuedBundle() {
        stage("a")
        boot()
        store.markHealthy()
        stage("b", "1.2.2")
        stage("c", "1.2.3")
        assertEquals("a", store.active!!.bundleId)
        assertEquals("c", selected!!.bundleId)
        assertEquals(2, File(files.root, "bundles").listFiles()!!.size)
        boot()
        assertEquals("c", store.active!!.bundleId)
    }

    @Test fun missingFilesAndNativeVersionChangesRecoverToApk() {
        stage("a")
        store.prepareBoot("1.1.0", 10100)
        assertNull(selected)
        assertNull(store.active)
        stage("a")
        store.prepareBoot("1.2.1", 10201)
        assertNull(selected)
        assertNull(store.active)
        stage("a")
        boot()
        File(store.activeWwwDir()!!, "index.html").delete()
        boot()
        assertNull(selected)
        assertNull(store.activeWwwDir())
    }
}
