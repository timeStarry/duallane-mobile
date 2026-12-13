package com.timestarry.duallane

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

class RealtimeHub private constructor(private val appContext: Context) {

    val tokenVault: TokenVault = TokenVault(appContext, ::notifySessionExpired)
    val networkGateway: NetworkGateway = NetworkGateway(appContext, tokenVault)
    val appUpdateManager: AppUpdateManager = AppUpdateManager(appContext, networkGateway)
    val ioExecutor: ExecutorService = Executors.newCachedThreadPool()

    private val reconnectScheduler: ScheduledExecutorService =
        Executors.newSingleThreadScheduledExecutor { runnable ->
            Thread(runnable, "duallane-ws-reconnect").apply { isDaemon = true }
        }

    private val wsClient: OkHttpClient = networkGateway.httpClient.newBuilder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .build()

    private val workspaceLock = Any()
    private var workspaceSocket: WebSocket? = null
    // Each capture is a distinct attempt. The replay state belongs to the login by value.
    private var workspaceAttempt: NativeRequestSession? = null
    private var replay = WorkspaceReplayState(null, 0L) {}
    private var workspaceConnecting: Boolean = false
    private var workspaceOpen: Boolean = false
    private var workspaceExplicitlyStopped: Boolean = false
    private var workspaceUpgradeRequired: Boolean = false
    private val reconnectPolicy = WorkspaceReconnectPolicy()
    private var reconnectFuture: ScheduledFuture<*>? = null
    private val cursor get() = replay.cursor
    private val lastKnownSeq: Long get() = cursor.value
    private val workspaceHandshake = WorkspaceHandshake { seq, frame ->
        workspaceSocket?.let { ws ->
            if (ws.send(frame)) cursor.sentHello(seq) else ws.cancel()
        }
    }

    private val ephemeralSockets = ConcurrentHashMap<String, WebSocket>()
    private val pendingEphemeral = mutableMapOf<String, Any>()

    @Volatile
    var isUiForeground: Boolean = false
        private set

    @Volatile
    private var uiEmitter: ((socketId: String, eventType: String, payload: String) -> Unit)? = null

    init {
        ensureNotificationChannel()
        withWorkspaceSession(checkCredentials = true) { current ->
            if (current == null) clearWorkspaceNotificationsLocked()
        }
        registerNetworkCallback()
    }

    // Always lock the hub before the vault. A concurrent token rotation must not split a
    // session check from its cursor/context write or posting a notification.
    private inline fun <T> withWorkspaceSession(
        checkCredentials: Boolean = false,
        action: (NativeRequestSession?) -> T,
    ): T = synchronized(workspaceLock) {
        synchronized(tokenVault) {
            val current = if (checkCredentials && !tokenVault.isAuthenticated()) {
                null
            } else {
                tokenVault.captureSession().takeIf { it.sessionId != null }
            }
            if (!replay.belongsTo(current)) replaceWorkspaceSessionLocked(current)
            action(current)
        }
    }

    private fun notifySessionExpired(ended: NativeRequestSession) {
        // TokenVault calls this while locked. Acquire the hub lock only after
        // dispatch so the hub -> vault lock order cannot be inverted.
        ioExecutor.execute {
            withWorkspaceSession { current ->
                if (current != null || tokenVault.getApiOrigin() != ended.origin) return@withWorkspaceSession
                val notice = JSONObject()
                    .put("apiOrigin", ended.origin)
                    .put("cacheSessionId", ended.sessionId)
                uiEmitter?.invoke("", "session.expired", notice.toString())
                PushKeepAliveService.stopService(appContext)
            }
        }
    }

    private fun replaceWorkspaceSessionLocked(current: NativeRequestSession?) {
        closeWorkspaceSocketLocked("session_changed")
        workspaceHandshake.subscriber = null
        workspaceUpgradeRequired = false
        reconnectPolicy.reset()
        if (current == null || !replay.belongsTo(null)) clearWorkspaceNotificationsLocked()
        replay = if (current == null) {
            WorkspaceReplayState(null, 0L) {}
        } else {
            // Login/expiry clears the old preference keys in TokenVault. Never write
            // the previous cursor (even zero) into the next login's preferences.
            WorkspaceReplayState(current, tokenVault.getLastWorkspaceSeq(), tokenVault::setLastWorkspaceSeq).also {
                it.acceptContext(current, parseNotificationContext(tokenVault.getNotificationContextJson()))
            }
        }
    }

    fun attachUiBridge(emitter: (socketId: String, eventType: String, payload: String) -> Unit) {
        uiEmitter = emitter
    }

    fun detachUiBridge(emitter: (socketId: String, eventType: String, payload: String) -> Unit) {
        if (uiEmitter !== emitter) {
            return
        }
        uiEmitter = null
        isUiForeground = false
        closeEphemeralSockets()
        withWorkspaceSession(checkCredentials = true) { current ->
            workspaceHandshake.subscriber = null
            if (current == null || !tokenVault.isKeepAliveEnabled()) {
                closeWorkspaceSocketLocked("ui_destroyed")
            }
        }
    }

    fun setUiForegroundState(foreground: Boolean) {
        synchronized(workspaceLock) {
            if (isUiForeground == foreground) return
            isUiForeground = foreground
            if (foreground) {
                reconnectFuture?.cancel(false)
                reconnectFuture = null
                reconnectPolicy.reset()
                return
            }
        }
        // The WebView may have exhausted its retries before leaving the foreground.
        scheduleWorkspaceReconnect(immediate = true)
    }

    fun syncNotificationContext(rawJson: String) {
        val captured = tokenVault.captureSession()
        val parsed = parseNotificationContext(rawJson)
        withWorkspaceSession { current ->
            if (current == captured && replay.acceptContext(captured, parsed)) {
                tokenVault.setNotificationContextJson(rawJson)
            }
        }
    }

    fun clearConversationNotification(convId: String) {
        val clean = convId.trim()
        if (clean.isEmpty()) return
        synchronized(workspaceLock) {
            replay.unreadLines.remove(clean)
            runCatching { NotificationManagerCompat.from(appContext).cancel(notificationIdForConv(clean)) }
        }
    }

    private fun clearWorkspaceNotificationsLocked() {
        // Include notifications left by a previous process, without cancelling the keep-alive service.
        val manager = appContext.getSystemService(NotificationManager::class.java) ?: return
        runCatching {
            for (item in manager.activeNotifications) {
                if (item.notification.channelId == CHANNEL_MESSAGES) manager.cancel(item.tag, item.id)
            }
        }
        for (convId in replay.unreadLines.keys) runCatching { manager.cancel(notificationIdForConv(convId)) }
    }

    fun ensureWorkspaceConnected() = connectWorkspaceIfNeeded(requester = null)

    private fun connectWorkspaceIfNeeded(requester: String?) {
        val session = withWorkspaceSession(checkCredentials = true) { current ->
            if (workspaceUpgradeRequired || current == null) return
            if (!reconnectPolicy.mayDial(isUiForeground, tokenVault.isKeepAliveEnabled(), requester, workspaceHandshake.subscriber)) return
            workspaceExplicitlyStopped = false
            if (workspaceOpen || workspaceConnecting) return
            reconnectFuture?.cancel(false)
            reconnectFuture = null
            workspaceConnecting = true
            workspaceAttempt = current
            current
        }
        ioExecutor.execute { openWorkspaceSocketInternal(session) }
    }

    fun connect(socketId: String, path: String, authenticated: Boolean) {
        if (isWorkspacePath(path, authenticated)) {
            var alreadyOpen = false
            withWorkspaceSession { current ->
                if (current == null) return
                workspaceHandshake.subscriber = socketId
                workspaceExplicitlyStopped = false
                workspaceUpgradeRequired = false
                alreadyOpen = workspaceOpen && workspaceSocket != null
            }
            if (alreadyOpen) {
                uiEmitter?.invoke(socketId, "open", "")
                return
            }
            connectWorkspaceIfNeeded(socketId)
            return
        }
        connectEphemeral(socketId, path, authenticated)
    }

    fun send(socketId: String, data: String) {
        val handledAsWorkspace = synchronized(workspaceLock) {
            if (socketId != workspaceHandshake.subscriber) {
                false
            } else {
                withWorkspaceSession { current ->
                    if (current != null && socketId == workspaceHandshake.subscriber) handleWorkspaceClientSendLocked(socketId, data)
                }
                true
            }
        }
        if (!handledAsWorkspace) {
            ephemeralSockets[socketId]?.send(data)
        }
    }

    fun close(socketId: String) {
        var toCloseWs: WebSocket? = null
        synchronized(workspaceLock) {
            if (socketId == workspaceHandshake.subscriber) {
                workspaceHandshake.subscriber = null
                val keepBackground = withWorkspaceSession(checkCredentials = true) { current ->
                    current != null && tokenVault.isKeepAliveEnabled()
                }
                if (isUiForeground || !keepBackground) {
                    toCloseWs = detachWorkspaceSocketLocked()
                }
                toCloseWs?.let { runCatching { it.close(1000, "client_closed") } }
                return
            }
        }
        val eph = synchronized(ephemeralSockets) {
            pendingEphemeral.remove(socketId)
            ephemeralSockets.remove(socketId)
        } ?: return
        runCatching { eph.close(1000, "client_closed") }
    }

    fun shutdownForLogoutOrOriginChange() {
        closeEphemeralSockets()
        withWorkspaceSession {
            workspaceExplicitlyStopped = true
            cursor.reset()
            replaceWorkspaceSessionLocked(null)
        }
        PushKeepAliveService.stopService(appContext)
    }

    private fun closeEphemeralSockets() {
        val sockets = synchronized(ephemeralSockets) {
            pendingEphemeral.clear()
            ephemeralSockets.values.toList().also { ephemeralSockets.clear() }
        }
        for (ws in sockets) runCatching { ws.close(1000, "ui_closed") }
    }

    private fun closeWorkspaceSocketLocked(reason: String) {
        reconnectFuture?.cancel(false)
        reconnectFuture = null
        val ws = detachWorkspaceSocketLocked()
        ws?.let { runCatching { it.close(1000, reason) } }
    }

    private fun detachWorkspaceSocketLocked(): WebSocket? {
        val ws = workspaceSocket
        workspaceSocket = null
        workspaceAttempt = null
        workspaceConnecting = false
        workspaceOpen = false
        workspaceHandshake.disconnected()
        cursor.disconnected()
        return ws
    }

    private fun handleWorkspaceClientSendLocked(socketId: String, data: String) {
        val ws = workspaceSocket ?: return
        if (!workspaceOpen) return

        val trimmed = data.trim()
        if (trimmed.startsWith("{")) {
            val json = runCatching { JSONObject(trimmed) }.getOrNull()
            if (json?.optString("type") == "hello") {
                workspaceHandshake.hello(socketId, json.optLong("lastSeq", 0L), data)
                return
            }
        }
        ws.send(data)
    }

    private fun sendNativeHelloLocked() {
        val seq = lastKnownSeq
        val frame = JSONObject()
            .put("type", "hello")
            .put("version", 1)
            .put("lastSeq", seq)
            .toString()
        workspaceHandshake.hello(null, seq, frame)
    }

    private fun openWorkspaceSocketInternal(session: NativeRequestSession) {
        try {
            val token = networkGateway.getValidAccessToken(false, session)
            if (token.isNullOrBlank()) {
                withWorkspaceSession(checkCredentials = true) { current ->
                    if (current == null) {
                        PushKeepAliveService.stopService(appContext)
                    } else if (workspaceAttempt === session) {
                        detachWorkspaceSocketLocked()
                        scheduleWorkspaceReconnect(immediate = false)
                    }
                }
                return
            }

            val origin = session.origin
            val wsOrigin = toWsOrigin(origin)
            val request = Request.Builder()
                .url("$wsOrigin/ws/workspace")
                .header("Origin", origin)
                .header("Authorization", "Bearer $token")
                .header("X-DualLane-Native-Version-Code", tokenVault.bundledConfig.versionCode.toString())
                .build()

            val listener = object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    val jsSid = withWorkspaceSession {
                        if (workspaceExplicitlyStopped || workspaceAttempt !== session || workspaceSocket !== webSocket) {
                            runCatching { webSocket.close(1000, "stopped") }
                            return
                        }
                        workspaceConnecting = false
                        workspaceOpen = true
                        reconnectPolicy.reset()
                        reconnectFuture?.cancel(false)
                        reconnectFuture = null
                        val subscriber = workspaceHandshake.subscriber
                        if (uiEmitter == null || subscriber == null || (!isUiForeground && !cursor.syncRequired)) {
                            sendNativeHelloLocked()
                        } else {
                            // A suspended WebView may never answer open. A late UI hello
                            // still receives its own server replay on the same socket.
                            reconnectScheduler.schedule({
                                withWorkspaceSession {
                                    if (workspaceSocket === webSocket && workspaceOpen && !workspaceHandshake.started) {
                                        sendNativeHelloLocked()
                                    }
                                }
                            }, 600L, TimeUnit.MILLISECONDS)
                        }
                        subscriber
                    }
                    if (jsSid != null) uiEmitter?.invoke(jsSid, "open", "")
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    val frame = runCatching { JSONObject(text) }.getOrNull() ?: return
                    withWorkspaceSession {
                        if (webSocket !== workspaceSocket || workspaceAttempt !== session) return
                        val type = frame.optString("type")
                        when (type) {
                            "ready" -> {
                                val restored = replay.ready(
                                    frame.optLong("currentSeq", -1L), frame.optLong("replayCount", -1L),
                                )
                                if (restored) clearWorkspaceNotificationsLocked()
                            }
                            "sync.required" -> cursor.requireSync()
                            "event" -> {
                                val seq = frame.optJSONObject("event")?.optLong("seq", 0L) ?: 0L
                                handleNotificationSideEffects(frame, session, replay.record(seq))
                            }
                            else -> handleNotificationSideEffects(frame, session, !cursor.syncRequired)
                        }
                        workspaceHandshake.recipient(type)?.let { uiEmitter?.invoke(it, "message", text) }
                    }
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    runCatching { webSocket.close(code, reason) }
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    handleWorkspaceDisconnect(
                        session = session,
                        rejectedToken = token,
                        webSocket = webSocket,
                        reason = reason.ifBlank { "closed" },
                        errorMsg = null,
                        httpCode = null,
                    )
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    handleWorkspaceDisconnect(
                        session = session,
                        rejectedToken = token,
                        webSocket = webSocket,
                        reason = "failure",
                        errorMsg = t.message ?: "socket_failure",
                        httpCode = response?.code,
                    )
                }
            }

            withWorkspaceSession {
                if (workspaceExplicitlyStopped || workspaceAttempt !== session) return
                // Register before any OkHttp callback can observe the socket.
                workspaceSocket = wsClient.newWebSocket(request, listener)
            }
        } catch (err: Throwable) {
            var jsSid: String? = null
            withWorkspaceSession {
                if (workspaceAttempt !== session) return
                detachWorkspaceSocketLocked()
                jsSid = workspaceHandshake.subscriber
                workspaceHandshake.subscriber = null
            }
            if (jsSid != null) {
                uiEmitter?.invoke(jsSid!!, "error", err.message ?: "connect_failed")
                uiEmitter?.invoke(jsSid!!, "close", "connect_failed")
            }
            scheduleWorkspaceReconnect(immediate = false)
        }
    }

    private fun handleWorkspaceDisconnect(
        session: NativeRequestSession,
        rejectedToken: String,
        webSocket: WebSocket,
        reason: String,
        errorMsg: String?,
        httpCode: Int?,
    ) {
        var jsSid: String? = null
        withWorkspaceSession(checkCredentials = true) {
            if (webSocket !== workspaceSocket || workspaceAttempt !== session) return
            detachWorkspaceSocketLocked()
            jsSid = workspaceHandshake.subscriber
            workspaceHandshake.subscriber = null
            if (httpCode == 426) workspaceUpgradeRequired = true
        }

        if (httpCode == 401) {
            ioExecutor.execute {
                try {
                    networkGateway.getValidAccessToken(true, session, rejectedToken)
                } finally {
                    withWorkspaceSession { current ->
                        if (current == null) PushKeepAliveService.stopService(appContext)
                    }
                }
            }
        }

        if (jsSid != null) {
            if (httpCode == 426) {
                uiEmitter?.invoke(jsSid!!, "error", "mobile.native_upgrade_required")
            } else if (!errorMsg.isNullOrBlank()) {
                uiEmitter?.invoke(jsSid!!, "error", errorMsg)
            }
            uiEmitter?.invoke(jsSid!!, "close", reason)
        }

        scheduleWorkspaceReconnect(immediate = false)
    }

    private fun scheduleWorkspaceReconnect(immediate: Boolean) {
        withWorkspaceSession(checkCredentials = true) { current ->
            if (workspaceExplicitlyStopped || workspaceUpgradeRequired || current == null) return
            if (workspaceOpen || workspaceConnecting) return
            val delayMs = reconnectPolicy.backgroundDelayMs(
                isUiForeground, tokenVault.isKeepAliveEnabled(), immediate
            ) ?: return
            reconnectFuture?.cancel(false)
            reconnectFuture = reconnectScheduler.schedule(
                { ensureWorkspaceConnected() },
                delayMs,
                TimeUnit.MILLISECONDS
            )
        }
    }

    private fun registerNetworkCallback() {
        runCatching {
            val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                ?: return
            cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    scheduleWorkspaceReconnect(immediate = true)
                }

                override fun onLost(network: Network) {
                    // Wait for onAvailable or OkHttp ping failure to trigger clean reconnect
                }
            })
        }
    }

    private fun connectEphemeral(socketId: String, path: String, authenticated: Boolean) {
        val session = tokenVault.captureSession()
        val attempt = Any()
        synchronized(ephemeralSockets) {
            pendingEphemeral[socketId] = attempt
            ephemeralSockets.remove(socketId)?.cancel()
        }
        fun current() = if (authenticated) tokenVault.isCurrentSession(session) else tokenVault.getApiOrigin() == session.origin
        ioExecutor.execute {
            try {
                val token = if (authenticated) networkGateway.getValidAccessToken(false, session) else null
                if (authenticated && token.isNullOrBlank()) throw IllegalStateException("unauthenticated")
                val reqBuilder = Request.Builder()
                    .url(toWsOrigin(session.origin) + path)
                    .header("Origin", session.origin)
                if (!token.isNullOrBlank()) reqBuilder.header("Authorization", "Bearer $token")

                val listener = object : WebSocketListener() {
                    private fun owns(socket: WebSocket) = synchronized(ephemeralSockets) {
                        ephemeralSockets[socketId] === socket && current()
                    }

                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        if (owns(webSocket)) uiEmitter?.invoke(socketId, "open", "") else webSocket.cancel()
                    }

                    override fun onMessage(webSocket: WebSocket, text: String) {
                        if (owns(webSocket)) uiEmitter?.invoke(socketId, "message", text)
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        runCatching { webSocket.close(code, reason) }
                    }

                    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                        if (!synchronized(ephemeralSockets) { ephemeralSockets.remove(socketId, webSocket) }) return
                        uiEmitter?.invoke(socketId, "close", reason)
                    }

                    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                        if (!synchronized(ephemeralSockets) { ephemeralSockets.remove(socketId, webSocket) }) return
                        if (authenticated && response?.code == 401) {
                            networkGateway.getValidAccessToken(true, session, token)
                        }
                        uiEmitter?.invoke(socketId, "error", "socket_failure")
                        uiEmitter?.invoke(socketId, "close", "failure")
                    }
                }
                synchronized(ephemeralSockets) {
                    if (pendingEphemeral[socketId] !== attempt) return@execute
                    if (!current()) throw IllegalStateException("session_changed")
                    ephemeralSockets[socketId] = wsClient.newWebSocket(reqBuilder.build(), listener)
                    pendingEphemeral.remove(socketId)
                }
            } catch (_: Throwable) {
                if (!synchronized(ephemeralSockets) { pendingEphemeral.remove(socketId, attempt) }) return@execute
                uiEmitter?.invoke(socketId, "error", "connect_failed")
                uiEmitter?.invoke(socketId, "close", "connect_failed")
            }
        }
    }

    private fun handleNotificationSideEffects(frame: JSONObject, session: NativeRequestSession, fresh: Boolean) {
        val topType = frame.optString("type")
        val eventObj = (if (topType == "event") frame.optJSONObject("event") else frame) ?: return
        val evType = eventObj.optString("type")
        if (evType.isBlank()) return

        val payload = eventObj.optJSONObject("payload")
            ?: eventObj.optJSONObject("data")
            ?: eventObj

        val ctx = replay.context
        val convId = workspaceString(payload.opt("conversationId"))
            .ifBlank { workspaceString(eventObj.opt("conversationId")) }
        val userId = workspaceString(payload.opt("userId"))

        // Replayed creations are projected again by the server and may now be withdrawn.
        // Invalidate even if the sequence was already seen, the UI is visible, or alerts are muted.
        val message = payload.optJSONObject("message")
        val invalidated = invalidatesNotification(
            evType, message?.opt("recalledAt"), message?.opt("deletedAt"),
            message?.optBoolean("hiddenByCurrentUser", false) == true,
        )
        if (invalidated) {
            val conversationId = workspaceString(message?.opt("conversationId")).ifBlank { convId }
            val messageId = workspaceString(message?.opt("id"))
                .ifBlank { workspaceString(payload.opt("messageId")) }
                .ifBlank {
                    val targetType = workspaceString(eventObj.opt("targetType"))
                    if (targetType.isBlank() || targetType == "message") workspaceString(eventObj.opt("targetId")) else ""
                }
            if (replay.invalidateNotification(session, conversationId, messageId)) {
                refreshConversationNotification(conversationId, ctx)
            }
            return
        }
        if (!fresh) return

        if (evType == "conversation.member_removed" || evType == "conversation.member_added") {
            // "self" identifies a voluntary departure, not necessarily the current viewer.
            val memberId = userId.ifBlank {
                if (eventObj.optString("targetType") == "user") workspaceString(eventObj.opt("targetId")) else ""
            }
            val removed = evType == "conversation.member_removed"
            if (replay.changeMembership(convId, memberId, removed) && removed) {
                clearConversationNotification(convId)
            }
            return
        }

        if (evType == "conversation.read") {
            val readerId = userId.ifBlank { workspaceString(eventObj.opt("actorId")) }
            val remainingUnread = if (payload.has("unreadCount")) payload.optInt("unreadCount", 0) else 0
            if (replay.markRead(convId, readerId, payload.optLong("lastReadSeq", 0L)) && remainingUnread <= 0) {
                clearConversationNotification(convId)
            }
            return
        }

        if (evType == "message.created" && !isUiForeground) {
            maybePostBackgroundNotification(eventObj, payload, ctx)
        }
    }

    private fun maybePostBackgroundNotification(
        eventObj: JSONObject,
        payload: JSONObject,
        ctx: NotificationContextSnapshot,
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                appContext,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return
        }

        runCatching {
            val msg = payload.optJSONObject("message") ?: return
            val conversation = payload.optJSONObject("conversation")
            val convId = workspaceString(msg.opt("conversationId"))
                .ifBlank { workspaceString(payload.opt("conversationId")) }
                .ifBlank { workspaceString(eventObj.opt("conversationId")) }
            if (convId.isEmpty()) return

            val kind = workspaceString(msg.opt("kind")).ifBlank { "user" }
            val authorObj = msg.optJSONObject("author")
            val senderObj = msg.optJSONObject("sender")
            val senderId = workspaceString(msg.opt("authorId"))
                .ifBlank { workspaceString(msg.opt("senderId")) }
                .ifBlank { workspaceString(authorObj?.opt("id")) }
                .ifBlank { workspaceString(senderObj?.opt("id")) }
            val projection = WorkspaceNotificationMessage(
                id = workspaceString(msg.opt("id")),
                senderId = senderId,
                kind = kind,
                creationSeq = msg.optLong("creationSeq", eventObj.optLong("seq", 0L)),
                lastReadSeq = conversation?.optLong("lastReadSeq", 0L) ?: 0L,
                lastReadMessageId = workspaceString(conversation?.opt("lastReadMessageId")),
                unreadCount = conversation?.optInt("unreadCount", -1) ?: -1,
                hidden = msg.optBoolean("hiddenByCurrentUser", false),
                recalledAt = msg.opt("recalledAt"),
                deletedAt = msg.opt("deletedAt"),
                topicId = workspaceString(msg.opt("topicId")).ifBlank { workspaceString(payload.opt("topicId")) },
                threadRootId = workspaceString(msg.opt("threadRootId")),
                alsoSendToChannel = msg.opt("alsoSendToChannel") as? Boolean,
            )
            if (!replay.shouldNotify(convId, projection)) return

            val contentObj = msg.optJSONObject("content")
            val blocksArr = contentObj?.optJSONArray("blocks") ?: msg.optJSONArray("blocks")
            val rawText = workspaceString(msg.opt("plainText"))
                .ifBlank { workspaceString(msg.opt("text")) }
                .ifBlank { workspaceString(contentObj?.opt("plainText")) }

            // Respect per-conversation mute level ("all" | "mentions" | "muted")
            val level = workspaceString(conversation?.opt("notificationLevel"))
                .ifBlank { ctx.muteMap[convId] ?: "all" }
            if (level == "muted") {
                return
            }
            if (level == "mentions") {
                val conversationType = workspaceString(conversation?.opt("type"))
                    .ifBlank { ctx.convKinds[convId].orEmpty() }
                val mentioned = matchesWorkspaceNotificationMention(
                    viewerId = ctx.currentUserId,
                    allowBroadcast = conversationType.isEmpty() || conversationType == "group",
                    plainText = rawText,
                    blockCount = blocksArr?.length(),
                    forwarded = msg.opt("forwarded") == true,
                ) { index, key -> blocksArr?.optJSONObject(index)?.opt(key) }
                if (!mentioned) return
            }

            val senderName = resolveSenderDisplayName(msg, authorObj, senderObj, senderId, kind, ctx)
            val preview = buildSanitizedPreview(msg, rawText, blocksArr, ctx)

            val line = UnreadMessageLine(
                messageId = projection.id,
                senderId = senderId.ifBlank { senderName },
                senderName = senderName,
                text = preview,
                timestampMs = System.currentTimeMillis(),
            )
            postConversationNotification(convId, replay.appendNotification(convId, line), ctx, silent = false)
        }
    }

    private fun refreshConversationNotification(convId: String, ctx: NotificationContextSnapshot) {
        val lines = replay.unreadLines[convId]?.toList().orEmpty()
        // Updating a notification the user has already dismissed would create a new alert.
        val active = lines.isNotEmpty() && ctx.muteMap[convId] != "muted" && runCatching {
            val manager = appContext.getSystemService(NotificationManager::class.java)
            manager?.activeNotifications?.any {
                it.id == notificationIdForConv(convId) && it.notification.channelId == CHANNEL_MESSAGES
            } == true
        }.getOrDefault(false)
        if (!active) {
            clearConversationNotification(convId)
            return
        }
        postConversationNotification(convId, lines, ctx, silent = true)
    }

    private fun postConversationNotification(
        convId: String,
        snapshotLines: List<UnreadMessageLine>,
        ctx: NotificationContextSnapshot,
        silent: Boolean,
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(appContext, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            clearConversationNotification(convId)
            return
        }
        runCatching {
            val latest = snapshotLines.last()

            val mePerson = Person.Builder()
                .setName(ctx.currentUserDisplayName.ifBlank { "我" })
                .setKey(ctx.currentUserId.ifBlank { "me" })
                .build()

            val isGroup = ctx.convKinds[convId] == "group" ||
                (ctx.convTitles[convId] != null && ctx.convKinds[convId] != "direct")
            val convTitle = ctx.convTitles[convId]?.takeIf { it.isNotBlank() }

            val messagingStyle = NotificationCompat.MessagingStyle(mePerson)
                .setGroupConversation(isGroup)
            if (isGroup && convTitle != null) {
                messagingStyle.setConversationTitle(convTitle)
            }
            for (item in snapshotLines) {
                val p = Person.Builder()
                    .setName(item.senderName.ifBlank { "成员" })
                    .setKey(item.senderId.ifBlank { "peer" })
                    .build()
                messagingStyle.addMessage(item.text, item.timestampMs, p)
            }

            val deepLinkUri = Uri.parse(
                "com.timestarry.duallane://open?conversation=${Uri.encode(convId)}"
            )
            val openIntent = Intent(
                Intent.ACTION_VIEW,
                deepLinkUri,
                appContext,
                MainActivity::class.java
            ).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val notifId = notificationIdForConv(convId)
            val pendingIntent = PendingIntent.getActivity(
                appContext,
                notifId,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val collapsedTitle = if (isGroup && convTitle != null) convTitle else latest.senderName
            val collapsedText = if (isGroup) "${latest.senderName}: ${latest.text}" else latest.text

            val notification = NotificationCompat.Builder(appContext, CHANNEL_MESSAGES)
                .setSmallIcon(R.drawable.ic_stat_duallane)
                .setContentTitle(collapsedTitle)
                .setContentText(collapsedText)
                .setStyle(messagingStyle)
                .setNumber(snapshotLines.size)
                .setWhen(latest.timestampMs)
                .setOnlyAlertOnce(silent)
                .setSilent(silent)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent)
                .build()

            NotificationManagerCompat.from(appContext).notify(notifId, notification)
        }.onFailure {
            if (silent) clearConversationNotification(convId)
        }
    }

    private fun resolveSenderDisplayName(
        msg: JSONObject,
        authorObj: JSONObject?,
        senderObj: JSONObject?,
        senderId: String,
        kind: String,
        ctx: NotificationContextSnapshot,
    ): String {
        if (senderId.isNotEmpty()) {
            ctx.memberNames[senderId]?.takeIf { it.isNotBlank() && !it.startsWith("__duallane_") }?.let {
                return it
            }
        }
        val candidates = listOf(
            workspaceString(msg.opt("authorRemark")),
            workspaceString(msg.opt("authorNickname")),
            workspaceString(msg.opt("authorName")),
            workspaceString(msg.opt("authorDisplayName")),
            workspaceString(authorObj?.opt("displayName")),
            workspaceString(senderObj?.opt("displayName")),
            workspaceString(msg.opt("senderName")),
        )
        for (c in candidates) {
            val trimmed = c.trim()
            if (trimmed.isNotEmpty() && !trimmed.startsWith("__duallane_")) {
                return trimmed
            }
        }
        return if (kind == "bot") "机器人" else "DualLane 新消息"
    }

    private fun buildSanitizedPreview(
        msg: JSONObject,
        rawText: String,
        blocksArr: JSONArray?,
        ctx: NotificationContextSnapshot,
    ): String {
        if (blocksArr != null && blocksArr.length() == 1) {
            val first = blocksArr.optJSONObject(0)
            if (first?.optString("type") == "emoji") {
                return "[表情]"
            }
            if (first?.optString("type") == "emote_collection") {
                return "[表情包分享]"
            }
        }

        // Rebuild text from blocks if synthetic @__duallane_* handle appears
        var working = rawText
        if (working.contains("__duallane_") && blocksArr != null && blocksArr.length() > 0) {
            val sb = StringBuilder()
            for (i in 0 until blocksArr.length()) {
                val b = blocksArr.optJSONObject(i) ?: continue
                when (b.optString("type")) {
                    "text" -> sb.append(b.optString("text"))
                    "mention" -> {
                        val uid = b.optString("userId")
                        val rawLabel = b.optString("label").removePrefix("@").trim()
                        val name = when {
                            uid == "all" || rawLabel == "所有人" -> "所有人"
                            ctx.memberNames[uid]?.isNotBlank() == true -> ctx.memberNames[uid]!!
                            rawLabel.isNotEmpty() && !rawLabel.startsWith("__duallane_") -> rawLabel
                            else -> "机器人"
                        }
                        sb.append("@").append(name)
                    }
                    "link" -> sb.append(b.optString("label").ifBlank { b.optString("url") })
                    "emoji" -> sb.append("[表情]")
                    "emote_collection" -> sb.append("[表情包分享]")
                }
            }
            val rebuilt = sb.toString().trim()
            if (rebuilt.isNotEmpty()) {
                working = rebuilt
            }
        }

        val sanitized = working
            .replace(SYNTHETIC_BOT_HANDLE_REGEX, "@机器人")
            .replace(PACK_SHARE_TOKEN_REGEX, "[表情包分享]")
            .replace(STICKER_SHORTCODE_REGEX, "[表情]")
            .trim()

        if (sanitized.isNotEmpty()) {
            return sanitized.take(120)
        }

        val attachments = msg.optJSONArray("attachments")
        if (attachments != null && attachments.length() > 0) {
            val firstMime = attachments.optJSONObject(0)?.optString("mimeType").orEmpty()
            return if (firstMime.startsWith("image/")) "[图片]" else "[文件]"
        }
        if (msg.optJSONObject("card") != null) {
            return "[交互卡片]"
        }
        return "发来一条新消息"
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = appContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                ?: return
            val channel = NotificationChannel(
                CHANNEL_MESSAGES,
                "会话新消息",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "DualLane 共享空间新消息提醒"
                enableVibration(true)
            }
            mgr.createNotificationChannel(channel)
        }
    }

    private fun notificationIdForConv(convId: String): Int {
        val h = convId.hashCode()
        if (h == 0 || h == 1001) return 2002
        return h
    }

    private fun isWorkspacePath(path: String, authenticated: Boolean): Boolean {
        return authenticated && path.startsWith("/ws/workspace")
    }

    private fun toWsOrigin(origin: String): String {
        return when {
            origin.startsWith("https://") -> "wss://" + origin.removePrefix("https://")
            origin.startsWith("http://") -> "ws://" + origin.removePrefix("http://")
            else -> origin
        }
    }

    companion object {
        private const val CHANNEL_MESSAGES = "duallane_messages"

        private val SYNTHETIC_BOT_HANDLE_REGEX = Regex("@__duallane_[A-Za-z0-9_-]+")
        private val PACK_SHARE_TOKEN_REGEX = Regex("\\[duallane-pack:[A-Za-z0-9_-]+\\]")
        private val STICKER_SHORTCODE_REGEX = Regex("\\[[a-zA-Z0-9_-]+:[a-zA-Z0-9_-]+\\]")

        @Volatile
        private var instance: RealtimeHub? = null

        fun getInstance(context: Context): RealtimeHub {
            return instance ?: synchronized(this) {
                instance ?: RealtimeHub(context.applicationContext).also { instance = it }
            }
        }

        fun parseNotificationContext(rawJson: String?): NotificationContextSnapshot {
            if (rawJson.isNullOrBlank()) return NotificationContextSnapshot()
            return runCatching {
                val obj = JSONObject(rawJson)
                val uid = workspaceString(obj.opt("currentUserId"))
                val uname = workspaceString(obj.opt("currentUserDisplayName")).ifBlank { "我" }

                val muteMap = HashMap<String, String>()
                obj.optJSONObject("muteMap")?.let { mObj ->
                    val keys = mObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        val v = mObj.optString(k).trim()
                        if (k.isNotEmpty() && (v == "all" || v == "mentions" || v == "muted")) {
                            muteMap[k] = v
                        }
                    }
                }

                val memberNames = HashMap<String, String>()
                obj.optJSONObject("memberNames")?.let { nObj ->
                    val keys = nObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        val v = nObj.optString(k).trim()
                        if (k.isNotEmpty() && v.isNotEmpty()) {
                            memberNames[k] = v
                        }
                    }
                }

                val convTitles = HashMap<String, String>()
                obj.optJSONObject("convTitles")?.let { tObj ->
                    val keys = tObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        val v = tObj.optString(k).trim()
                        if (k.isNotEmpty() && v.isNotEmpty()) {
                            convTitles[k] = v
                        }
                    }
                }

                val convKinds = HashMap<String, String>()
                obj.optJSONObject("convKinds")?.let { kObj ->
                    val keys = kObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        val v = kObj.optString(k).trim()
                        if (k.isNotEmpty() && v.isNotEmpty()) {
                            convKinds[k] = v
                        }
                    }
                }

                NotificationContextSnapshot(
                    currentUserId = uid,
                    currentUserDisplayName = uname,
                    muteMap = muteMap,
                    memberNames = memberNames,
                    convTitles = convTitles,
                    convKinds = convKinds,
                    cacheSessionId = if (obj.has("cacheSessionId")) workspaceString(obj.opt("cacheSessionId")) else null,
                )
            }.getOrDefault(NotificationContextSnapshot())
        }
    }
}

class RealtimeManager(
    private val hub: RealtimeHub,
    private val emitWsEvent: (socketId: String, eventType: String, payload: String) -> Unit,
) {
    init {
        hub.attachUiBridge(emitWsEvent)
    }

    var isForeground: Boolean
        get() = hub.isUiForeground
        set(value) {
            hub.setUiForegroundState(value)
        }

    fun connect(socketId: String, path: String, authenticated: Boolean) {
        hub.connect(socketId, path, authenticated)
    }

    fun send(socketId: String, data: String) {
        hub.send(socketId, data)
    }

    fun close(socketId: String) {
        hub.close(socketId)
    }

    fun detachUi() {
        hub.detachUiBridge(emitWsEvent)
    }

    fun shutdownOnLogout() {
        hub.shutdownForLogoutOrOriginChange()
    }

    fun syncNotificationContext(json: String) {
        hub.syncNotificationContext(json)
    }

    fun clearConversationNotification(convId: String) {
        hub.clearConversationNotification(convId)
    }
}
