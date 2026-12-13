package com.timestarry.duallane

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WorkspaceReconnectPolicyTest {
    private val policy = WorkspaceReconnectPolicy()

    @Test
    fun foregroundRejectsAdditionalNativeDialsAfterUiStopsRetrying() {
        for (keepAlive in listOf(true, false)) {
            assertTrue(policy.mayDial(true, keepAlive, "current", "current"))
            assertFalse(policy.mayDial(true, keepAlive, "old", "current"))
            assertFalse(policy.mayDial(true, keepAlive, null, "current"))
            assertFalse(policy.mayDial(true, keepAlive, null, null))
            assertNull(policy.backgroundDelayMs(true, keepAlive, immediate = false))
            assertNull(policy.backgroundDelayMs(true, keepAlive, immediate = true))
        }
    }

    @Test
    fun pendingRetryCannotOutliveResumeOrRevokedKeepAlive() {
        assertEquals(1500L, policy.backgroundDelayMs(false, true, immediate = false))
        assertFalse(policy.mayDial(true, true, null, null))
        assertFalse(policy.mayDial(false, false, null, null))
        assertNull(policy.backgroundDelayMs(false, false, immediate = true))
        assertFalse(policy.mayDial(false, true, "current", "current"))
        assertTrue(policy.mayDial(false, true, null, "current"))
    }

    @Test
    fun backgroundBackoffCapsAndResetsOnNetworkRecoveryOrSessionChange() {
        assertEquals(
            listOf(1500L, 3000L, 6000L, 15000L, 30000L, 30000L),
            List(6) { policy.backgroundDelayMs(false, true, immediate = false) },
        )
        assertEquals(0L, policy.backgroundDelayMs(false, true, immediate = true))
        assertEquals(1500L, policy.backgroundDelayMs(false, true, immediate = false))
        policy.reset()
        assertEquals(1500L, policy.backgroundDelayMs(false, true, immediate = false))
    }
}
