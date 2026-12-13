package com.timestarry.duallane

import java.util.ArrayDeque

/** Called under RealtimeHub's workspace lock, including when the WebView is detached. */
internal class WorkspaceReplayCursor(initial: Long, private val persist: (Long) -> Unit) {
    var value = initial
        private set
    var syncRequired = false
        private set
    private var proposedSeq: Long? = null

    fun requireSync() {
        syncRequired = true
        proposedSeq = null
    }

    fun sentHello(clientSeq: Long) {
        proposedSeq = clientSeq.coerceAtLeast(0L)
    }

    fun disconnected() {
        // The proposed snapshot belonged to this socket. The gap belongs to the login.
        proposedSeq = null
    }

    fun ready(currentSeq: Long, replayCount: Long?) {
        val proposed = proposedSeq
        proposedSeq = null
        if (syncRequired && proposed == null) return
        // A successful hello can validate a lower snapshot after server data is restored.
        // The server's high-water mark is safe only with an explicitly empty replay.
        val rebase = proposed != null && proposed <= currentSeq && (syncRequired || currentSeq < value)
        syncRequired = false
        val accepted = if (replayCount == 0L) currentSeq else proposed ?: return
        if (accepted >= 0L && accepted != value && (rebase || accepted > value)) {
            value = accepted
            persist(value)
        }
    }

    fun advance(delivered: Long) {
        if (syncRequired || delivered <= value) return
        value = delivered
        persist(value)
    }

    fun reset() {
        proposedSeq = null
        syncRequired = false
        value = 0L
        persist(value)
    }
}

data class NotificationContextSnapshot(
    val currentUserId: String = "",
    val currentUserDisplayName: String = "我",
    val muteMap: Map<String, String> = emptyMap(),
    val memberNames: Map<String, String> = emptyMap(),
    val convTitles: Map<String, String> = emptyMap(),
    val convKinds: Map<String, String> = emptyMap(),
    val cacheSessionId: String? = null,
)

internal data class UnreadMessageLine(
    val messageId: String,
    val senderId: String,
    val senderName: String,
    val text: String,
    val timestampMs: Long,
)

// Android's JSONObject.NULL is an object whose optString representation is "null".
internal fun workspaceString(field: Any?): String = (field as? String)?.trim().orEmpty()

internal fun invalidatesNotification(type: String, recalledAt: Any?, deletedAt: Any?, hidden: Boolean): Boolean {
    if (type == "message.recalled") return true
    if (type != "message.created" && type != "message.edited") return false
    return hidden || workspaceString(recalledAt).isNotEmpty() || workspaceString(deletedAt).isNotEmpty()
}

internal data class WorkspaceNotificationMessage(
    val id: String,
    val senderId: String,
    val kind: String = "user",
    val creationSeq: Long = 0L,
    val lastReadSeq: Long = 0L,
    val lastReadMessageId: String = "",
    val unreadCount: Int = -1,
    val hidden: Boolean = false,
    val recalledAt: Any? = null,
    val deletedAt: Any? = null,
    val topicId: String = "",
    val threadRootId: String = "",
    val alsoSendToChannel: Boolean? = null,
)

/** One login can outlive many socket attempts. Replace this entire state only on an identity change. */
internal class WorkspaceReplayState(
    private val owner: NativeRequestSession?,
    initialSeq: Long,
    persist: (Long) -> Unit,
) {
    val cursor = WorkspaceReplayCursor(initialSeq, persist)
    val unreadLines = mutableMapOf<String, ArrayDeque<UnreadMessageLine>>()
    private val notified = linkedSetOf<Pair<String, String>>()
    private val removedConversations = mutableSetOf<String>()
    private val lastReadSeq = mutableMapOf<String, Long>()
    var context = NotificationContextSnapshot()
        private set

    fun belongsTo(session: NativeRequestSession?) = owner == session

    fun acceptContext(session: NativeRequestSession, snapshot: NotificationContextSnapshot): Boolean {
        if (session.sessionId == null || !belongsTo(session) || snapshot.currentUserId.isBlank()) return false
        if (snapshot.cacheSessionId != null && snapshot.cacheSessionId != session.sessionId) return false
        if (context.currentUserId.isNotEmpty() && snapshot.currentUserId != context.currentUserId) return false
        context = snapshot
        return true
    }

    /** A restored server head invalidates read positions and notifications from the previous timeline. */
    fun ready(currentSeq: Long, replayCount: Long?): Boolean {
        val previous = cursor.value
        cursor.ready(currentSeq, replayCount)
        if (cursor.value >= previous) return false
        if (currentSeq < 0L || currentSeq >= previous) return false
        lastReadSeq.clear()
        unreadLines.clear()
        return true
    }

    fun record(seq: Long): Boolean {
        if (cursor.syncRequired || seq <= cursor.value) return false
        cursor.advance(seq)
        return true
    }

    fun changeMembership(convId: String, memberId: String, removed: Boolean): Boolean {
        if (convId.isBlank() || memberId.isBlank() || memberId != context.currentUserId) return false
        if (removed) {
            removedConversations.add(convId)
            unreadLines.remove(convId)
            lastReadSeq.remove(convId)
        } else {
            removedConversations.remove(convId)
        }
        return true
    }

    fun markRead(convId: String, readerId: String, seq: Long): Boolean {
        if (convId.isBlank() || readerId.isBlank() || readerId != context.currentUserId) return false
        if (seq > (lastReadSeq[convId] ?: 0L)) lastReadSeq[convId] = seq
        return true
    }

    fun appendNotification(convId: String, line: UnreadMessageLine): List<UnreadMessageLine> {
        val queue = unreadLines.getOrPut(convId) { ArrayDeque() }
        if (queue.size >= MAX_MESSAGING_LINES) queue.removeFirst()
        queue.addLast(line)
        return queue.toList()
    }

    /** True means rebuild or cancel the existing OS notification for this conversation. */
    fun invalidateNotification(session: NativeRequestSession, convId: String, messageId: String): Boolean {
        if (!belongsTo(session) || session.sessionId == null || convId.isBlank()) return false
        if (messageId.isBlank()) {
            unreadLines.remove(convId)
            return true
        }
        remember(convId, messageId)
        // The notification may belong to an earlier process whose in-memory queue was lost.
        val queue = unreadLines[convId] ?: return true
        if (!queue.removeIf { it.messageId == messageId }) return false
        if (queue.isEmpty()) unreadLines.remove(convId)
        return true
    }

    fun shouldNotify(convId: String, message: WorkspaceNotificationMessage?): Boolean {
        if (context.currentUserId.isBlank() || convId.isBlank() || convId in removedConversations) return false
        if (message == null || message.id.isBlank() || message.senderId == context.currentUserId) return false
        if (message.kind == "system" || message.topicId.isNotEmpty()) return false
        // Go omits the flag on replies already projected into the channel.
        if (message.threadRootId.isNotEmpty() && message.alsoSendToChannel == false) return false
        if (invalidatesNotification("message.created", message.recalledAt, message.deletedAt, message.hidden)) return false
        if (message.unreadCount == 0 || message.id == message.lastReadMessageId) return false
        val readThrough = maxOf(message.lastReadSeq, lastReadSeq[convId] ?: 0L)
        if (message.creationSeq > 0L && message.creationSeq <= readThrough) return false
        return remember(convId, message.id)
    }

    private fun remember(convId: String, messageId: String): Boolean {
        if (!notified.add(convId to messageId)) return false
        if (notified.size > MAX_NOTIFIED_MESSAGES) notified.remove(notified.first())
        return true
    }

    private companion object {
        const val MAX_NOTIFIED_MESSAGES = 160
        const val MAX_MESSAGING_LINES = 5
    }
}
