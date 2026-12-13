package com.timestarry.duallane

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CacheSessionTest {
    @Test
    fun aMissingCiphertextNeverStartsAPartialWrite() {
        for (failed in listOf("access", "refresh")) {
            var committed = false
            val saved = commitEncryptedPair("access", "refresh", { if (it == failed) "" else "encrypted" }) { _, _ ->
                committed = true
                true
            }
            assertFalse(saved)
            assertFalse(committed)
        }
    }

    @Test
    fun onlyOneCommitReceivesBothCiphertextsAndDeterminesSuccess() {
        for (result in listOf(false, true)) {
            var commits = 0
            val saved = commitEncryptedPair("access", "refresh", { "protected-$it" }) { access, refresh ->
                commits++
                assertEquals("protected-access", access)
                assertEquals("protected-refresh", refresh)
                result
            }
            assertEquals(result, saved)
            assertEquals(1, commits)
        }
    }

    @Test
    fun refreshKeepsTheSameLocalCacheOwnerButNewLoginRotates() {
        val login = cacheSessionIdForWrite()
        assertTrue(login.isNotBlank())
        assertEquals(login, cacheSessionIdForWrite(refreshOf = login))
        assertNotEquals(login, cacheSessionIdForWrite())
    }

    @Test
    fun upgradedSessionDoesNotUseAnEmptyMarker() {
        assertTrue(cacheSessionIdForWrite(refreshOf = null).isNotBlank())
        assertTrue(cacheSessionIdForWrite(refreshOf = " ").isNotBlank())
    }

    @Test
    fun expiryIsCheckedOnEveryHitEvenForVerifiedCiphertext() {
        val verifier = CacheSessionVerifier { "readable" }
        assertFalse(verifier.allowsCache(null, 200L, 100L))
        assertFalse(verifier.allowsCache("", 200L, 100L))
        assertTrue(verifier.allowsCache("stored", 200L, 100L))
        assertFalse(verifier.allowsCache("stored", 200L, 200L))
        assertTrue(verifier.allowsCache("legacy", 0L, 100L))
    }

    @Test
    fun copiedOrUnreadableRefreshCannotUnlockMediaFromAnotherInstallation() {
        var readable = true
        var checks = 0
        val verifier = CacheSessionVerifier { ciphertext ->
            checks++
            if (ciphertext == "local" && readable) "readable" else null
        }
        assertFalse(verifier.allowsCache("copied", 200L, 100L))
        assertEquals("readable", verifier.readRefresh("local"))
        repeat(30) { assertTrue(verifier.allowsCache("local", 200L, 100L)) }
        assertEquals(2, checks)
        assertFalse(verifier.allowsCache("copied", 200L, 100L))
        readable = false
        assertFalse(verifier.allowsCache("local", 200L, 100L))
        readable = true
        assertTrue(verifier.allowsCache("local", 200L, 100L))
        verifier.invalidate()
        readable = false
        assertFalse(verifier.allowsCache("local", 200L, 100L))
    }
}
