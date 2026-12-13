package com.timestarry.duallane

/**
 * One transport can outlive its WebView. Let Go replay from each subscriber's own
 * cursor, with current membership and recall projections. Frames for an earlier
 * hello (including a native background hello) must not advance the new UI.
 * All calls, including send, run under RealtimeHub's workspace lock.
 */
internal class WorkspaceHandshake(private val send: (Long, String) -> Unit) {
    private data class Hello(val socketId: String, val lastSeq: Long, val frame: String)

    private var awaiting = false
    private var owner: String? = null
    private var queued: Hello? = null

    var started = false
        private set

    var subscriber: String? = null
        set(value) {
            field = value
            // Still consume any in-flight acknowledgement, even after detach.
            owner = null
            queued = null
        }

    fun disconnected() {
        started = false
        awaiting = false
        owner = null
        queued = null
    }

    fun hello(socketId: String?, lastSeq: Long, frame: String) {
        if (socketId == null) {
            if (started) return
        } else {
            if (socketId != subscriber) return
            if (awaiting) {
                queued = Hello(socketId, lastSeq, frame)
                return
            }
        }
        started = true
        awaiting = true
        owner = socketId
        send(lastSeq, frame)
    }

    /** Call after the native cursor has consumed this frame, before forwarding it. */
    fun recipient(type: String): String? {
        if (type != "ready" && type != "sync.required") return if (awaiting) null else owner
        awaiting = false
        queued?.let { pending ->
            queued = null
            hello(pending.socketId, pending.lastSeq, pending.frame)
            return null
        }
        val recipient = owner
        if (type == "sync.required") owner = null
        return recipient
    }
}
