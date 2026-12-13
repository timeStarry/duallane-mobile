package com.timestarry.duallane

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WorkspaceReplayCursorTest {
    private val login = NativeRequestSession("https://a.test", "login-a", 1L)
    private val viewer = NotificationContextSnapshot(currentUserId = "me", cacheSessionId = "login-a")
    private val message = WorkspaceNotificationMessage("m1", "peer", creationSeq = 12L)

    private fun line(id: String, text: String) = UnreadMessageLine(id, "peer", "成员", text, 100L)

    @Test
    fun createdRecalledCreatedNeverReusesTheWithdrawnPreview() {
        val cache = WorkspaceReplayState(login, 0L) {}
        cache.acceptContext(login, viewer)
        assertTrue(cache.shouldNotify("group", message))
        cache.appendNotification("group", line("m1", "已撤回正文"))
        assertTrue(cache.invalidateNotification(login, "group", "m1"))
        assertFalse(cache.unreadLines.containsKey("group"))
        assertFalse(cache.shouldNotify("group", message.copy(creationSeq = 15L)))
        assertTrue(cache.shouldNotify("group", message.copy(id = "m2", creationSeq = 16L)))
        val shown = cache.appendNotification("group", line("m2", "后续消息"))
        assertEquals(listOf("后续消息"), shown.map { it.text })
    }

    @Test
    fun recallRebuildsOnlyTheAffectedGroupAndDoesNotReviveDismissedOrUnknownRows() {
        val cache = WorkspaceReplayState(login, 0L) {}
        cache.acceptContext(login, viewer)
        cache.appendNotification("group", line("m1", "保留一"))
        cache.appendNotification("group", line("m2", "撤回"))
        cache.appendNotification("group", line("m3", "保留二"))
        cache.appendNotification("other", line("m2", "不同群"))
        assertFalse(cache.invalidateNotification(login.copy(generation = 2L), "group", "m2"))
        assertFalse(cache.invalidateNotification(login.copy(sessionId = "different"), "group", ""))
        assertEquals(3, cache.unreadLines["group"]?.size)
        assertTrue(cache.invalidateNotification(login.copy(), "group", "m2"))
        assertEquals(listOf("m1", "m3"), cache.unreadLines["group"]?.map { it.messageId })
        assertFalse(cache.invalidateNotification(login, "group", "m2"))
        assertTrue(cache.invalidateNotification(login, "group", "m3"))
        assertEquals("保留一", cache.unreadLines["group"]?.last()?.text)
        assertTrue(cache.invalidateNotification(login, "group", ""))
        assertFalse(cache.unreadLines.containsKey("group"))
        assertEquals("不同群", cache.unreadLines["other"]?.last()?.text)
        // An OS notification can survive process death even when the queue no longer exists.
        assertTrue(cache.invalidateNotification(login, "cold", "unknown"))
    }

    @Test
    fun replayedCreationCanInvalidateAnEarlierNotificationEvenForAnAlreadyDeliveredSequence() {
        val cache = WorkspaceReplayState(login, 0L) {}
        cache.acceptContext(login, viewer)
        assertTrue(cache.record(12L))
        cache.appendNotification("group", line("m1", "原文"))
        assertFalse(cache.record(12L))
        assertTrue(invalidatesNotification("message.created", "2026-01-01T00:00:00Z", null, false))
        assertTrue(cache.invalidateNotification(login, "group", "m1"))
        assertFalse(cache.shouldNotify("group", message))
        assertTrue(invalidatesNotification("message.recalled", null, null, false))
        assertTrue(invalidatesNotification("message.edited", null, "2026-01-01T00:00:00Z", false))
        assertTrue(invalidatesNotification("message.created", null, null, true))
        val jsonNull = object { override fun toString() = "null" }
        assertFalse(invalidatesNotification("message.created", jsonNull, jsonNull, false))
        assertFalse(invalidatesNotification("conversation.read", "other field", null, false))
    }

    @Test
    fun syncRequiredWaitsForAnAcknowledgedHelloAndAcceptsAnAuthoritativeRollback() {
        val saved = mutableListOf<Long>()
        val cache = WorkspaceReplayState(login, 80L) { saved.add(it) }
        val cursor = cache.cursor
        cache.cursor.requireSync()
        assertTrue(cursor.syncRequired)
        assertFalse(cache.record(81L))
        cursor.sentHello(12L)
        assertTrue(saved.isEmpty())
        cache.cursor.requireSync()
        assertEquals(80L, cursor.value)
        assertTrue(cursor.syncRequired)
        cursor.sentHello(15L)
        cursor.ready(21L, 2L)
        assertEquals(listOf(15L), saved)
        assertFalse(cursor.syncRequired)
        assertTrue(cache.record(17L))
        assertTrue(cache.record(21L))
        assertEquals(listOf(15L, 17L, 21L), saved)
    }

    @Test
    fun restoringAnOlderServerHeadDropsObsoleteReadPositionsAndNotificationText() {
        val cache = WorkspaceReplayState(login, 80L) {}
        cache.acceptContext(login, viewer)
        cache.markRead("group", "me", 70L)
        cache.appendNotification("group", line("old", "旧快照"))
        cache.cursor.requireSync()
        cache.cursor.sentHello(11L)
        assertTrue(cache.ready(11L, 0L))
        assertEquals(11L, cache.cursor.value)
        assertTrue(cache.unreadLines.isEmpty())
        assertTrue(cache.shouldNotify("group", message.copy(creationSeq = 12L)))
        cache.appendNotification("group", line("new", "新快照"))
        cache.cursor.sentHello(11L)
        assertFalse(cache.ready(13L, 1L))
        assertEquals("新快照", cache.unreadLines["group"]?.last()?.text)
    }

    @Test
    fun aFailedHelloDoesNotPersistAnUnconfirmedSnapshotOrLeaveTheNextSocketStuck() {
        val saved = mutableListOf<Long>()
        val cache = WorkspaceReplayState(login, 7L) { saved.add(it) }
        val cursor = cache.cursor
        assertTrue(cache.record(10L))
        cache.cursor.requireSync()
        cursor.sentHello(45L)
        cursor.disconnected()
        assertEquals(listOf(10L), saved)
        assertTrue(cursor.syncRequired)
        cursor.sentHello(45L)
        cursor.ready(50L, 0L)
        assertEquals(listOf(10L, 50L), saved)
        assertFalse(cursor.syncRequired)
    }

    @Test
    fun cacheLifetimeFollowsLoginEvenWithoutAnActiveSocket() {
        val saved = mutableListOf<Long>()
        val first = WorkspaceReplayState(login, 10L) { saved.add(it) }
        assertTrue(first.acceptContext(login, viewer))
        assertTrue(first.record(12L))
        first.unreadLines["group"] = java.util.ArrayDeque()
        assertTrue(first.shouldNotify("group", message))

        // Separate captures and socket attempts still share the same login.
        assertTrue(first.belongsTo(login.copy()))
        assertFalse(first.record(12L))
        assertFalse(first.shouldNotify("group", message))
        assertEquals(12L, first.cursor.value)
        assertEquals(listOf(12L), saved)

        val next = login.copy(sessionId = "login-b", generation = 2L)
        for (other in listOf(next, login.copy(origin = "https://b.test"), login.copy(generation = 2L), null)) {
            assertFalse(first.belongsTo(other))
            val replacement = WorkspaceReplayState(other, 0L) { saved.add(it) }
            assertTrue(replacement.unreadLines.isEmpty())
            assertEquals(0L, replacement.cursor.value)
            assertEquals("", replacement.context.currentUserId)
            assertFalse(replacement.acceptContext(login, viewer))
        }
        assertEquals(listOf(12L), saved)
    }

    @Test
    fun contextCanArriveBeforeConnectButNotAfterItsLoginHasChanged() {
        val cache = WorkspaceReplayState(login, 8L) {}
        assertTrue(cache.acceptContext(login.copy(), viewer))
        assertTrue(cache.belongsTo(login.copy()))
        assertFalse(cache.acceptContext(login.copy(origin = "https://b.test"), viewer))
        assertFalse(cache.acceptContext(login, viewer.copy(cacheSessionId = "login-b")))
        assertFalse(cache.acceptContext(login, viewer.copy(cacheSessionId = "")))
        assertFalse(cache.acceptContext(login, viewer.copy(currentUserId = "other")))
        assertFalse(cache.acceptContext(login, viewer.copy(currentUserId = "")))
        assertEquals(viewer, cache.context)
        assertTrue(cache.acceptContext(login, viewer.copy(cacheSessionId = null)))
        assertFalse(WorkspaceReplayState(null, 0L) {}.acceptContext(login, viewer))
    }

    @Test
    fun notificationRequiresAVisibleUnreadProjectedMessage() {
        val cache = WorkspaceReplayState(login, 0L) {}
        assertFalse(cache.shouldNotify("group", message))
        cache.acceptContext(login, viewer)
        assertFalse(cache.shouldNotify("group", null))
        assertFalse(cache.shouldNotify("", message))
        val rejected = listOf(
            message.copy(id = ""), message.copy(senderId = "me"), message.copy(kind = "system"),
            message.copy(hidden = true), message.copy(recalledAt = "2026-01-02T00:00:00Z"),
            message.copy(deletedAt = "2026-01-02T00:00:00Z"), message.copy(topicId = "topic"),
            message.copy(threadRootId = "thread", alsoSendToChannel = false),
            message.copy(lastReadSeq = 12L), message.copy(lastReadSeq = 18L),
            message.copy(lastReadMessageId = "m1"), message.copy(unreadCount = 0),
        )
        for (item in rejected) assertFalse(cache.shouldNotify("group", item))
        val jsonNull = object { override fun toString() = "null" }
        assertTrue(cache.shouldNotify("group", message.copy(
            recalledAt = jsonNull, deletedAt = jsonNull, lastReadSeq = 11L, unreadCount = 1,
        )))
        assertFalse(cache.shouldNotify("group", message.copy(creationSeq = 20L)))
        assertTrue(cache.shouldNotify("group", message.copy(id = "m2", kind = "bot", senderId = "")))
        assertTrue(cache.shouldNotify("group", message.copy(id = "m3", threadRootId = "thread")))
        assertTrue(cache.shouldNotify("group", message.copy(id = "m4", threadRootId = "t", alsoSendToChannel = true)))
    }

    @Test
    fun readBoundariesCannotGoBackwardsOrCrossViewersAndConversations() {
        val cache = WorkspaceReplayState(login, 0L) {}
        cache.acceptContext(login, viewer)
        assertFalse(cache.markRead("group", "peer", 100L))
        assertTrue(cache.markRead("group", "me", 13L))
        assertTrue(cache.markRead("group", "me", 10L))
        assertFalse(cache.shouldNotify("group", message))
        assertTrue(cache.shouldNotify("other", message))
        assertTrue(cache.shouldNotify("group", message.copy(id = "m2", creationSeq = 14L)))
    }

    @Test
    fun membershipLossClearsOnlyTheRemovedViewersConversationAndBlocksNewAlerts() {
        val cache = WorkspaceReplayState(login, 0L) {}
        cache.acceptContext(login, viewer)
        cache.record(12L)
        cache.unreadLines["group"] = java.util.ArrayDeque()
        cache.unreadLines["other"] = java.util.ArrayDeque()
        assertFalse(cache.changeMembership("group", "peer", removed = true))
        assertTrue(cache.unreadLines.containsKey("group"))
        assertTrue(cache.changeMembership("group", "me", removed = true))
        assertFalse(cache.unreadLines.containsKey("group"))
        assertTrue(cache.unreadLines.containsKey("other"))
        assertEquals(12L, cache.cursor.value)
        assertFalse(cache.shouldNotify("group", message))
        assertTrue(cache.shouldNotify("other", message))
        cache.changeMembership("group", "me", removed = false)
        assertTrue(cache.shouldNotify("group", message.copy(id = "m2")))
    }

    @Test
    fun interruptionResumesAfterTheLastDeliveredFrame() {
        val saved = mutableListOf<Long>()
        val cursor = WorkspaceReplayCursor(10L) { saved.add(it) }
        cursor.ready(30L, 2L)
        assertEquals(10L, cursor.value)
        cursor.advance(20L)
        assertEquals(listOf(20L), saved)

        val reconnect = WorkspaceReplayCursor(saved.last()) { saved.add(it) }
        reconnect.ready(30L, 1L)
        reconnect.advance(20L)
        reconnect.advance(26L)
        reconnect.ready(30L, 0L)
        assertEquals(listOf(20L, 26L, 30L), saved)
    }

    @Test
    fun unknownReplaySizeAndStaleSequencesDoNotChangeTheCursor() {
        val saved = mutableListOf<Long>()
        val cursor = WorkspaceReplayCursor(17L) { saved.add(it) }
        cursor.ready(50L, null)
        cursor.ready(50L, -1L)
        cursor.ready(12L, 0L)
        cursor.advance(0L)
        assertEquals(emptyList<Long>(), saved)
        cursor.reset()
        assertEquals(0L, cursor.value)
        assertEquals(listOf(0L), saved)
    }
}
