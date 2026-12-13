package com.timestarry.duallane

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WorkspaceHandshakeTest {
    private val sent = mutableListOf<Pair<Long, String>>()
    private val cursor = WorkspaceReplayCursor(100L) {}
    private val session = WorkspaceHandshake { seq, frame ->
        cursor.sentHello(seq)
        sent.add(seq to frame)
    }

    @Test
    fun backgroundAcknowledgementDoesNotSkipTenMissingEventsInTheWebView() {
        session.hello(null, 100L, "native")
        session.subscriber = "ui"
        session.hello("ui", 90L, "resume")
        assertEquals(listOf(100L to "native"), sent)
        cursor.ready(100L, 0L)
        assertNull(session.recipient("ready"))
        assertEquals(listOf(100L to "native", 90L to "resume"), sent)
        assertNull(session.recipient("event"))
        cursor.ready(100L, 10L)
        assertEquals("ui", session.recipient("ready"))
        for (seq in 91L..100L) {
            cursor.advance(seq)
            assertEquals("ui", session.recipient("event"))
        }
        assertEquals(100L, cursor.value)
    }

    @Test
    fun alreadyOpenTransportHoldsBackEventsUntilTheNewSubscribersOwnHandshake() {
        session.hello(null, 100L, "native")
        assertNull(session.recipient("ready"))
        session.subscriber = "next"
        assertNull(session.recipient("event"))
        session.hello("next", 90L, "resume")
        assertNull(session.recipient("event"))
        assertEquals("next", session.recipient("ready"))
        assertEquals("next", session.recipient("event"))
        assertEquals("next", session.recipient("sync.required"))
        assertNull(session.recipient("event"))
        session.hello("next", 105L, "snapshot")
        assertEquals("next", session.recipient("ready"))
    }

    @Test
    fun swapAndDetachDiscardSupersededHellosWithoutPoisoningTheNextLogin() {
        session.subscriber = "old"
        session.hello("old", 20L, "old")
        session.subscriber = "abandoned"
        session.hello("abandoned", 30L, "abandoned")
        session.subscriber = "current"
        session.hello("old", 40L, "late")
        session.hello("current", 50L, "current")
        assertNull(session.recipient("sync.required"))
        assertEquals(listOf(20L to "old", 50L to "current"), sent)
        session.subscriber = null
        assertNull(session.recipient("ready"))
        assertNull(session.recipient("event"))
        session.disconnected()
        assertFalse(session.started)
        session.subscriber = "other"
        session.hello("other", 1L, "fresh")
        assertTrue(session.started)
        session.hello(null, 100L, "late fallback")
        assertEquals(3, sent.size)
        assertEquals("other", session.recipient("ready"))
    }

    @Test
    fun aLostSocketDropsTheQueuedHelloAndAllowsOneNewHandshake() {
        session.hello(null, 100L, "background")
        session.subscriber = "ui"
        session.hello("ui", 90L, "old resume")
        session.disconnected()
        session.hello("ui", 91L, "reconnected")
        assertEquals("ui", session.recipient("ready"))
        assertEquals(listOf(100L to "background", 91L to "reconnected"), sent)
    }
}
