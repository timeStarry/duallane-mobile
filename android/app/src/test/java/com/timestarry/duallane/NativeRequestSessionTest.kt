package com.timestarry.duallane

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import okio.Buffer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeRequestSessionTest {
    @Test fun mediaSelectionBelongsToTheLoginThatOpenedThePicker() {
        val login = NativeRequestSession("https://a.invalid", "first", 1)
        assertTrue(login.canUploadSelection(login.copy()))
        assertFalse(login.copy(origin = "https://b.invalid").canUploadSelection(login))
        assertFalse(login.copy(sessionId = "second").canUploadSelection(login))
        assertFalse(login.copy(generation = 2).canUploadSelection(login))
        val guest = login.copy(sessionId = null)
        assertFalse(guest.canUploadSelection(guest))
        assertFalse(login.canUploadSelection(guest))
    }

    @Test fun delayedOAuthCannotReplaceAnEmailLoginOrConsumeANewerChallenge() {
        val guest = NativeRequestSession("https://a.invalid", null, 1)
        assertTrue(guest.matchesPendingLogin("pending", "pending"))
        assertFalse(guest.matchesPendingLogin("newer", "stale"))
        assertFalse(guest.matchesPendingLogin(null, "pending"))
        assertFalse(guest.matchesPendingLogin("", ""))
        assertFalse(guest.copy(sessionId = "email", generation = 2).matchesPendingLogin("pending", "pending"))
    }

    private class Vault : SessionCredentials {
        var session = NativeRequestSession("https://a.invalid", "first", 1)
        var access: String? = "first-access"
        var refresh: String? = "first-refresh"
        var saves = 0
        var clears = 0
        var failSave = false
        var commitResult = true
        var loginNotice = false

        override fun captureSession() = session
        override fun getAccessToken() = access
        override fun getRefreshToken() = refresh
        override fun getAccessTokenExpiresAtMs() = Long.MAX_VALUE
        override fun clearTokens(showLoginNotice: Boolean) {
            loginNotice = showLoginNotice
            session = session.copy(sessionId = null, generation = session.generation + 1)
            access = null
            refresh = null
            clears++
        }

        override fun commitTokens(
            accessToken: String,
            refreshToken: String,
            accessExpiresIso: String?,
            refreshExpiresIso: String?,
            refreshOf: String?,
        ): Boolean {
            check(refreshOf == null || refreshOf == session.sessionId)
            access = accessToken
            refresh = refreshToken
            saves++
            if (failSave) throw IllegalStateException("credential storage unavailable")
            return commitResult
        }

        fun login(origin: String) = synchronized(this) {
            session = NativeRequestSession(origin, "second", session.generation + 1)
            access = "second-access"
            refresh = "second-refresh"
        }
    }

    @Test
    fun onlyTheRefreshRequestUsesAOneShotBody() {
        val payload = "{}".toRequestBody("application/json; charset=utf-8".toMediaType())
        val request = mobileRefreshRequest("https://a.invalid", payload)
        val body = requireNotNull(request.body)
        assertEquals("/api/auth/mobile/refresh", request.url.encodedPath)
        assertTrue(body.isOneShot())
        assertFalse(payload.isOneShot())
        assertEquals(payload.contentType(), body.contentType())
        assertEquals(payload.contentLength(), body.contentLength())
        val buffer = Buffer()
        body.writeTo(buffer)
        assertEquals("{}", buffer.readUtf8())
    }

    @Test
    fun logoutAndReloginInvalidateBlockedRefreshAndQueuedRetries() {
        val executor = Executors.newFixedThreadPool(2)
        try {
            for (next in listOf(null, "https://a.invalid", "https://b.invalid")) {
                for (outcome in listOf(
                    RefreshOutcome.Rejected, RefreshOutcome.Unavailable,
                    RefreshOutcome.Success("rotated-access", "rotated-refresh", null, null),
                )) {
                    val vault = Vault()
                    val original = vault.captureSession()
                    val started = CountDownLatch(1)
                    val resume = CountDownLatch(1)
                    val exchanges = AtomicInteger()
                    val gateway = SessionTokenRefresh(vault) { origin, _ ->
                        assertEquals(original.origin, origin)
                        exchanges.incrementAndGet()
                        started.countDown()
                        assertTrue(resume.await(10, TimeUnit.SECONDS))
                        outcome
                    }
                    val prior = executor.submit<String?> { gateway.access(original, true, "first-access") }
                    assertTrue(started.await(10, TimeUnit.SECONDS))
                    val queued = executor.submit<String?> { gateway.access(original, true, "first-access") }
                    synchronized(vault) {
                        vault.clearTokens()
                        if (next != null) vault.login(next)
                    }
                    resume.countDown()
                    assertNull(prior.get(10, TimeUnit.SECONDS))
                    assertNull(queued.get(10, TimeUnit.SECONDS))
                    assertNull(gateway.access(original, false))
                    assertEquals(1, exchanges.get())
                    assertEquals(1, vault.clears)
                    assertEquals(0, vault.saves)
                    assertFalse(vault.loginNotice)
                    assertTrue(if (next == null) vault.access == null else vault.access == "second-access")
                }
            }
        } finally {
            executor.shutdownNow()
        }
    }

    @Test
    fun concurrentRejectionsReuseOneRefreshOnlyForTheSameLogin() {
        val vault = Vault()
        val original = vault.captureSession()
        val exchanges = AtomicInteger()
        val gateway = SessionTokenRefresh(vault) { _, _ ->
            exchanges.incrementAndGet()
            RefreshOutcome.Success("renewed-access", "renewed-refresh", null, null)
        }
        val executor = Executors.newFixedThreadPool(4)
        try {
            val results = List(8) {
                executor.submit<Boolean> { gateway.access(original, true, "first-access") == "renewed-access" }
            }
            for (result in results) assertTrue(result.get(10, TimeUnit.SECONDS))
            assertEquals(1, exchanges.get())
            assertEquals(1, vault.saves)
            assertEquals(original, vault.captureSession())
            vault.login(original.origin)
            assertNull(gateway.access(original, true, "first-access"))
            assertEquals(1, exchanges.get())
        } finally {
            executor.shutdownNow()
        }
    }

    @Test
    fun aFailedWriteCannotReturnNewAccessOrLetAWaitingRequestReuseTheSession() {
        val vault = Vault().apply { failSave = true }
        val original = vault.captureSession()
        val exchanges = AtomicInteger()
        val gateway = SessionTokenRefresh(vault) { _, _ ->
            exchanges.incrementAndGet()
            RefreshOutcome.Success("rotated-access", "rotated-refresh", null, null)
        }
        assertNull(gateway.access(original, true, "first-access"))
        assertNull(gateway.access(original, false))
        assertEquals(1, exchanges.get())
        assertEquals(1, vault.clears)
        assertNull(vault.captureSession().sessionId)
        assertNull(vault.access)
        assertNull(vault.refresh)
        assertTrue(vault.loginNotice)
    }

    @Test
    fun aNegativeCommitResultRejectsBothLoginAndRefresh() {
        val vault = Vault().apply { commitResult = false }
        assertFalse(vault.saveTokens("login-access", "login-refresh", null, null))
        assertNull(vault.captureSession().sessionId)
        assertEquals(1, vault.clears)
        assertFalse(vault.loginNotice)
        vault.login("https://a.invalid")
        val gateway = SessionTokenRefresh(vault) { _, _ ->
            RefreshOutcome.Success("rotated-access", "rotated-refresh", null, null)
        }
        assertNull(gateway.access(vault.captureSession(), true, "second-access"))
        assertNull(vault.captureSession().sessionId)
        assertEquals(2, vault.clears)
        assertTrue(vault.loginNotice)
    }

    @Test
    fun onlyTheActiveSessionMayBeClearedByARejection() {
        val vault = Vault()
        val original = vault.captureSession()
        val gateway = SessionTokenRefresh(vault) { _, _ -> RefreshOutcome.Rejected }
        assertNull(gateway.access(original, true))
        assertEquals(1, vault.clears)
        assertTrue(vault.loginNotice)
        assertNull(gateway.access(vault.captureSession(), false))
        vault.clearTokens()
        assertFalse(vault.loginNotice)
    }

    @Test
    fun anUnavailableOrIncompleteRefreshDoesNotReportARejectedLogin() {
        for (outcome in listOf(RefreshOutcome.Unavailable, RefreshOutcome.Invalid)) {
            val vault = Vault()
            val original = vault.captureSession()
            val gateway = SessionTokenRefresh(vault) { _, _ -> outcome }
            gateway.access(original, true, "first-access")
            assertEquals(original, vault.captureSession())
            assertEquals(0, vault.clears)
            assertFalse(vault.loginNotice)
        }
    }

    @Test
    fun privateMediaUsesSessionAndOriginButPublicAssetsKeepTheirKeys() {
        val a = Vault().captureSession()
        val b = a.copy(sessionId = "other")
        val path = "/api/workspace/files/file/preview"
        assertNotEquals(a.mediaCacheKey(path, true), b.mediaCacheKey(path, true))
        assertNotEquals(a.mediaCacheKey(path, true), a.copy(origin = "https://b.invalid").mediaCacheKey(path, true))
        assertNull(a.copy(sessionId = null).mediaCacheKey(path, true))
        assertEquals(a.mediaCacheKey("/emotes/asset", false), b.mediaCacheKey("/emotes/asset", false))
        assertFalse(a.mediaCacheKey(path, true).isNullOrBlank())
    }
}
