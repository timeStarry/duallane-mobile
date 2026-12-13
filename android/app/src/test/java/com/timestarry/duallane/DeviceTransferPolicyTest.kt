package com.timestarry.duallane

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element

class DeviceTransferPolicyTest {
    @Test
    fun noPlatformBackupModeExportsPrivateAppData() {
        val parser = DocumentBuilderFactory.newInstance().apply { isNamespaceAware = true }.newDocumentBuilder()
        val main = File("src/main")
        val manifest = parser.parse(File(main, "AndroidManifest.xml"))
        val app = manifest.getElementsByTagName("application").item(0) as Element
        val android = "http://schemas.android.com/apk/res/android"
        assertEquals("false", app.getAttributeNS(android, "allowBackup"))
        val resource = app.getAttributeNS(android, "dataExtractionRules")
        assertTrue("Android 12+ requires explicit transfer rules", resource.startsWith("@xml/"))
        val policy = parser.parse(File(main, "res/${resource.removePrefix("@")}.xml"))
        // WebView storage lives under the app root. Preferences, app files and
        // databases have distinct backup domains, including before unlock.
        val domains = setOf(
            "root", "file", "database", "sharedpref", "external",
            "device_root", "device_file", "device_database", "device_sharedpref",
        )
        for (mode in listOf("cloud-backup", "device-transfer")) {
            val sections = policy.getElementsByTagName(mode)
            assertEquals(mode, 1, sections.length)
            val rules = (sections.item(0) as Element).getElementsByTagName("exclude")
            val excluded = (0 until rules.length).map { rules.item(it) as Element }
                .filter { it.getAttribute("path") in setOf(".", "./") }
                .map { it.getAttribute("domain") }.toSet()
            assertTrue("$mode missing ${domains - excluded}", excluded.containsAll(domains))
        }
    }
}
