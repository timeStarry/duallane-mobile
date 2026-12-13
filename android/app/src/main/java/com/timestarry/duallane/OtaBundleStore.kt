package com.timestarry.duallane

import java.io.File

data class OtaBundleState(
    val version: String,
    val bundleId: String,
    val sha256: String,
    val minNativeVersionCode: Int,
    val nativeVersionCodeAtInstall: Int,
    val verified: Boolean,
    val bootAttempts: Int,
)

internal fun isOtaDigest(value: String): Boolean =
    value.length == 64 && value.all { it in '0'..'9' || it in 'a'..'f' }

// The on-disk selection is for the next page. Lazy imports and bootstrap
// metadata must continue to resolve against the page that is already running.
internal class OtaBundleStore(
    private val bundles: File,
    private val read: () -> OtaBundleState?,
    private val write: (OtaBundleState) -> Unit,
    private val erase: () -> Unit,
) {
    @Volatile
    var active: OtaBundleState? = null
        private set

    fun activeWwwDir(): File? = active?.let { File(bundles, "${it.sha256}/www").takeIf(File::isDirectory) }

    @Synchronized
    fun prepareBoot(version: String, code: Int) {
        val next = read()
        if (next == null) {
            active = null
            return
        }
        if (!isOtaDigest(next.sha256) || code < next.minNativeVersionCode ||
            (code > next.nativeVersionCodeAtInstall && compareSemver(version, next.version) >= 0) ||
            !hasEntry(next.sha256) || (!next.verified && next.bootAttempts >= 2)
        ) {
            clear()
            return
        }
        active = if (next.verified) next else next.copy(bootAttempts = next.bootAttempts + 1).also(write)
    }

    @Synchronized
    fun stage(stagingDir: File, state: OtaBundleState) {
        val sha = state.sha256
        require(isOtaDigest(sha))
        val destination = File(bundles, sha)
        val selected = read()
        if (sha == active?.sha256 || sha == selected?.sha256) {
            // Never remove files still used by a WebView or reset the rollback
            // budget by re-downloading an identical archive.
            check(hasEntry(sha)) { "热更资源目录不完整" }
            check(sha == selected?.sha256) { "已有其他待应用的界面更新" }
            return
        }

        bundles.mkdirs()
        if (destination.exists()) destination.deleteRecursively()
        check(stagingDir.renameTo(destination)) { "写入热更资源目录失败" }
        try {
            write(state)
        } catch (failure: Exception) {
            destination.deleteRecursively()
            throw failure
        }
        prune(sha, active?.sha256)
    }

    @Synchronized
    fun markHealthy() {
        val running = active ?: return
        val selected = read()
        if (!running.verified || running.bootAttempts != 0) {
            val healthy = running.copy(verified = true, bootAttempts = 0)
            if (selected?.sha256 == running.sha256) write(healthy)
            active = healthy
        }
        // A late acknowledgement from A must neither verify nor prune B.
        prune(running.sha256, selected?.sha256)
    }

    @Synchronized
    fun clear() {
        active = null
        erase()
        runCatching { bundles.deleteRecursively() }
    }

    private fun hasEntry(sha: String): Boolean {
        val index = File(bundles, "$sha/www/index.html")
        return index.isFile && index.length() > 0
    }

    private fun prune(keep: String, other: String?) {
        for (dir in bundles.listFiles().orEmpty()) {
            if (dir.name != keep && dir.name != other) runCatching { dir.deleteRecursively() }
        }
    }

    private fun compareSemver(a: String, b: String): Int {
        val pa = a.trim().removePrefix("v").substringBefore('-').split('.').map { it.toIntOrNull() ?: 0 }
        val pb = b.trim().removePrefix("v").substringBefore('-').split('.').map { it.toIntOrNull() ?: 0 }
        val maxLen = maxOf(pa.size, pb.size, 3)
        for (i in 0 until maxLen) {
            val va = pa.getOrElse(i) { 0 }
            val vb = pb.getOrElse(i) { 0 }
            if (va > vb) return 1
            if (va < vb) return -1
        }
        return 0
    }
}
