package com.timestarry.duallane

import android.content.Context
import android.net.Uri
import android.util.Base64
import android.webkit.WebResourceResponse
import okhttp3.Cache
import okhttp3.Dispatcher
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit

data class PickedMediaEntry(
    val selectedBy: NativeRequestSession,
    val id: String,
    val uri: Uri,
    val name: String,
    val mimeType: String,
    val size: Long,
)

internal class WorkspaceExportFailure(val userMessage: String) : Exception(userMessage)

private val attachmentIdPattern = Regex("[A-Za-z0-9_-]+")

internal fun workspaceDownloadPath(id: String): String? =
    if (id.matches(attachmentIdPattern)) "/api/workspace/files/$id/download" else null

internal fun checkWorkspaceDownloadResponse(status: Int, disposition: String?) {
    if (status == 200 && disposition?.substringBefore(';')?.trim().equals("attachment", ignoreCase = true)) return
    throw WorkspaceExportFailure(when (status) {
        401 -> "登录已过期，请重新登录后保存"
        403 -> "没有此附件的下载权限"
        404, 410 -> "附件已失效或不存在"
        409 -> "下载额度不足，请稍后再试"
        426 -> "请先更新 Android 安装包"
        429 -> "请求过于频繁，请稍后重试"
        else -> "无法下载完整附件，请稍后重试"
    })
}

internal fun copyWorkspaceDownload(
    input: InputStream,
    output: OutputStream,
    expectedSize: Long,
    isCurrent: () -> Boolean,
) {
    val buffer = ByteArray(64 * 1024)
    var written = 0L
    fun checkIdentity() {
        if (!isCurrent()) throw WorkspaceExportFailure("登录状态已改变，请重新打开附件")
    }
    checkIdentity()
    while (true) {
        val count = input.read(buffer)
        checkIdentity()
        if (count < 0) break
        written += count
        if (expectedSize >= 0 && written > expectedSize) throw WorkspaceExportFailure("附件大小不符，请重新保存")
        output.write(buffer, 0, count)
    }
    if (expectedSize >= 0 && written != expectedSize) throw WorkspaceExportFailure("附件未下载完整，请重试")
}

internal fun mobileRefreshRequest(origin: String, body: RequestBody): Request = Request.Builder()
    .url("$origin/api/auth/mobile/refresh")
    // The server may have consumed the refresh token before the response was lost.
    .post(object : RequestBody() {
        override fun isOneShot() = true
        override fun contentType() = body.contentType()
        override fun contentLength() = body.contentLength()
        override fun writeTo(sink: BufferedSink) = body.writeTo(sink)
    })
    .header("Accept", "application/json")
    .build()

class NetworkGateway(
    private val appContext: Context,
    val tokenVault: TokenVault,
) {
    private val secureRandom = SecureRandom()
    val mediaDiskCache = MediaDiskCache(appContext)

    val httpClient: OkHttpClient = OkHttpClient.Builder()
        .dispatcher(
            Dispatcher().apply {
                maxRequests = 64
                maxRequestsPerHost = 24
            }
        )
        .cache(Cache(File(appContext.cacheDir, "duallane_http_cache"), 64L * 1024L * 1024L))
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(35, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

    // Credential-bearing requests may neither be replayed via redirects nor
    // served from the shared public HTTP cache.
    private val sessionClient = httpClient.newBuilder()
        .cache(null)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()
    private val tokenRefresh = SessionTokenRefresh(tokenVault, ::refreshSession)

    fun getValidAccessToken(
        forceRefresh: Boolean = false,
        session: NativeRequestSession = tokenVault.captureSession(),
        rejectedToken: String? = null,
    ): String? = tokenRefresh.access(session, forceRefresh, rejectedToken)

    private fun requireCurrent(session: NativeRequestSession) {
        check(tokenVault.isCurrentSession(session)) { "登录状态已改变，请重新操作" }
    }

    private fun refreshSession(origin: String, refreshToken: String): RefreshOutcome {
        val payload = JSONObject().put("refreshToken", refreshToken).toString()
        val req = mobileRefreshRequest(origin, payload.toRequestBody(JSON_MEDIA_TYPE))
        sessionClient.newCall(req).execute().use { res ->
            if (res.code == 401 || res.code == 403) return RefreshOutcome.Rejected
            if (!res.isSuccessful) return RefreshOutcome.Unavailable
            val json = JSONObject(res.body?.string().orEmpty())
            val access = json.optString("accessToken")
            val refresh = json.optString("refreshToken")
            if (access.isBlank() || refresh.isBlank()) return RefreshOutcome.Invalid
            return RefreshOutcome.Success(
                access, refresh,
                json.optString("accessTokenExpiresAt", ""),
                json.optString("refreshTokenExpiresAt", ""),
            )
        }
    }

    fun startGitHubOAuth(inviteCode: String, session: NativeRequestSession): String {
        val verifier = randomUrlSafeVerifier(64)
        val challenge = sha256Base64Url(verifier)
        val state = randomHex(16)
        synchronized(tokenVault) {
            requireCurrent(session)
            tokenVault.savePkceChallenge(verifier, state)
        }

        val bodyJson = JSONObject().apply {
            put("codeChallenge", challenge)
            put("redirectUri", MOBILE_REDIRECT_URI)
            put("state", state)
            if (inviteCode.isNotBlank()) {
                put("inviteCode", inviteCode.trim())
            }
        }

        val req = Request.Builder()
            .url("${session.origin}/api/auth/mobile/github/start")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .header("Accept", "application/json")
            .build()

        sessionClient.newCall(req).execute().use { res ->
            val raw = res.body?.string().orEmpty()
            requireCurrent(session)
            if (!res.isSuccessful) {
                throw IllegalStateException(extractApiErrorMessage(raw, "发起 GitHub 登录失败 (${res.code})"))
            }
            val json = JSONObject(raw)
            val authUrl = json.optString("authorizationUrl")
            if (authUrl.isBlank()) {
                throw IllegalStateException("服务端未返回授权跳转地址")
            }
            return authUrl
        }
    }

    fun completeGitHubOAuth(callbackUri: Uri, session: NativeRequestSession) {
        val oauthError = callbackUri.getQueryParameter("error")
        if (!oauthError.isNullOrBlank()) {
            val desc = callbackUri.getQueryParameter("error_description") ?: oauthError
            throw IllegalStateException("授权未完成：$desc")
        }

        val code = callbackUri.getQueryParameter("code")
            ?: throw IllegalStateException("缺少授权码 code")
        val state = callbackUri.getQueryParameter("state")
            ?: throw IllegalStateException("缺少安全校验参数 state")

        val verifier = synchronized(tokenVault) {
            requireCurrent(session)
            tokenVault.consumePkceVerifier(state)
        }
            ?: throw IllegalStateException("登录状态校验已过期，请重试")

        val bodyJson = JSONObject().apply {
            put("code", code)
            put("codeVerifier", verifier)
            put("redirectUri", MOBILE_REDIRECT_URI)
        }

        val req = Request.Builder()
            .url("${session.origin}/api/auth/mobile/github/exchange")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .header("Accept", "application/json")
            .build()

        sessionClient.newCall(req).execute().use { res ->
            val raw = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw IllegalStateException(extractApiErrorMessage(raw, "换取登录凭证失败 (${res.code})"))
            }
            val json = JSONObject(raw)
            val accessToken = json.optString("accessToken")
            val refreshToken = json.optString("refreshToken")
            if (accessToken.isBlank() || refreshToken.isBlank()) {
                throw IllegalStateException("凭证响应缺少有效令牌")
            }
            saveLogin(session, json, accessToken, refreshToken)
        }
    }

    fun loginWithEmailCode(email: String, challengeId: String, code: String, session: NativeRequestSession): JSONObject {
        requireCurrent(session)
        val bodyJson = JSONObject().apply {
            put("email", email.trim())
            put("challengeId", challengeId.trim())
            put("code", code.trim())
            put("client", "mobile")
        }

        val req = Request.Builder()
            .url("${session.origin}/api/v1/auth/email/verify")
            .post(bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE))
            .header("Accept", "application/json")
            .build()

        sessionClient.newCall(req).execute().use { res ->
            val raw = res.body?.string().orEmpty()
            if (!res.isSuccessful) {
                throw IllegalStateException(extractApiErrorMessage(raw, "验证码登录失败 (${res.code})"))
            }
            val json = JSONObject(raw)
            val accessToken = json.optString("accessToken")
            val refreshToken = json.optString("refreshToken")
            if (accessToken.isBlank() || refreshToken.isBlank()) {
                throw IllegalStateException("凭证响应缺少有效令牌")
            }
            saveLogin(session, json, accessToken, refreshToken)
            return JSONObject().put("ok", true)
        }
    }

    private fun saveLogin(session: NativeRequestSession, json: JSONObject, accessToken: String, refreshToken: String) {
        synchronized(tokenVault) {
            requireCurrent(session)
            val saved = tokenVault.saveTokens(
                accessToken = accessToken,
                refreshToken = refreshToken,
                accessExpiresIso = json.optString("accessTokenExpiresAt", ""),
                refreshExpiresIso = json.optString("refreshTokenExpiresAt", ""),
            )
            check(saved) { "无法在设备上安全保存登录状态，请检查存储空间后重试" }
        }
    }

    fun logout(executor: Executor) {
        // Detach synchronously. A queued logout must never clear or revoke a
        // subsequent login, even if the server selection changes in between.
        val (origin, refreshToken) = synchronized(tokenVault) {
            val captured = tokenVault.getApiOrigin() to tokenVault.getRefreshToken()
            tokenVault.clearTokens()
            captured
        }
        if (refreshToken.isNullOrBlank()) return
        executor.execute {
            runCatching {
                val payload = JSONObject().put("refreshToken", refreshToken).toString()
                val req = Request.Builder()
                    .url("$origin/api/auth/mobile/logout")
                    .post(payload.toRequestBody(JSON_MEDIA_TYPE))
                    .build()
                sessionClient.newCall(req).execute().close()
            }
        }
    }

    fun executeApiCall(
        method: String,
        path: String,
        headersJson: String,
        bodyText: String,
        session: NativeRequestSession = tokenVault.captureSession(),
    ): JSONObject {
        val isAbsolute = path.startsWith("http://") || path.startsWith("https://")
        val targetUrl = if (isAbsolute) path else "${session.origin}$path"
        val shouldAttachAuth = !isAbsolute && path.startsWith("/api/") && !path.startsWith("/api/p2p/")
        val token = if (shouldAttachAuth) getValidAccessToken(false, session) else null
        if (shouldAttachAuth) requireCurrent(session)
        var response = performSingleHttpCall(
            method = method,
            targetUrl = targetUrl,
            headersJson = headersJson,
            bodyText = bodyText,
            bearerToken = token,
        )

        if (response.optInt("status") == 401 && shouldAttachAuth && token != null) {
            val refreshed = getValidAccessToken(true, session, token)
            if (!refreshed.isNullOrBlank()) {
                requireCurrent(session)
                response = performSingleHttpCall(
                    method = method,
                    targetUrl = targetUrl,
                    headersJson = headersJson,
                    bodyText = bodyText,
                    bearerToken = refreshed,
                )
            }
        }
        if (response.optBoolean("ok") && method.equals("DELETE", ignoreCase = true) && path.contains("/avatar")) {
            mediaDiskCache.invalidateMatching { it.contains("/avatar") }
        }
        return response
    }

    private fun performSingleHttpCall(
        method: String,
        targetUrl: String,
        headersJson: String,
        bodyText: String,
        bearerToken: String?,
    ): JSONObject {
        val upperMethod = method.uppercase()
        val parsedHeaders = runCatching { JSONObject(headersJson) }.getOrNull() ?: JSONObject()
        val contentTypeStr = parsedHeaders.optString("Content-Type")
            .ifBlank { parsedHeaders.optString("content-type") }
            .ifBlank { "application/json; charset=utf-8" }

        val reqBody = when {
            upperMethod == "GET" || upperMethod == "HEAD" -> null
            bodyText.isNotEmpty() -> bodyText.toRequestBody(contentTypeStr.toMediaTypeOrNull())
            upperMethod == "POST" || upperMethod == "PUT" || upperMethod == "PATCH" ->
                ByteArray(0).toRequestBody(null)
            else -> null
        }

        val builder = Request.Builder()
            .url(targetUrl)
            .method(upperMethod, reqBody)
            .header("Accept", "application/json")

        val keys = parsedHeaders.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            val v = parsedHeaders.optString(k)
            if (k.isNotBlank() && v.isNotBlank()) {
                builder.header(k, v)
            }
        }
        if (!bearerToken.isNullOrBlank()) {
            builder.header("Authorization", "Bearer $bearerToken")
        }
        if (targetUrl.startsWith("${tokenVault.getApiOrigin()}/api/")) {
            builder.header("X-DualLane-Native-Version-Code", tokenVault.bundledConfig.versionCode.toString())
        }

        val client = if (bearerToken.isNullOrBlank()) httpClient else sessionClient
        client.newCall(builder.build()).execute().use { res ->
            val respText = res.body?.string().orEmpty()
            return JSONObject().apply {
                put("status", res.code)
                put("ok", res.isSuccessful)
                put("bodyText", respText)
            }
        }
    }

    private data class ResolvedMediaTarget(
        val targetUrl: String,
        val cacheKey: String,
        val needsAuth: Boolean,
        val cacheable: Boolean,
        val immutable: Boolean,
        val staleAfterMs: Long,
        val session: NativeRequestSession?,
    )

    private fun classifyWebViewTarget(url: Uri, session: NativeRequestSession): ResolvedMediaTarget? {
        val host = url.host?.lowercase() ?: return null
        if (host == "avatars.githubusercontent.com") {
            val rawUrl = url.toString()
            return ResolvedMediaTarget(
                targetUrl = rawUrl,
                cacheKey = "ext:$rawUrl",
                needsAuth = false,
                cacheable = true,
                immutable = false,
                staleAfterMs = 30L * 60L * 1000L,
                session = null,
            )
        }
        if (host != "appassets.androidplatform.net") return null
        val path = url.encodedPath ?: return null
        val isSystemBotAsset = path == "/assets/beacon-avatar.png" || path == "/assets/echo-avatar.svg"
        if (!path.startsWith("/api/") && !path.startsWith("/emotes/") && !isSystemBotAsset) {
            return null
        }

        val query = url.encodedQuery
        val fullPath = if (query.isNullOrBlank()) path else "$path?$query"
        val apiOrigin = session.origin
        val targetUrl = "$apiOrigin$fullPath"
        val needsAuth = path.startsWith("/api/") && !path.startsWith("/api/p2p/")

        val isBuiltInEmote = path.startsWith("/emotes/")
        val isCustomEmote = path.startsWith("/api/workspace/emotes/")
        val isChatPreview = path.startsWith("/api/workspace/files/") && path.endsWith("/preview")
        val isAvatarPath =
            path.startsWith("/api/workspace/avatars/") ||
                (path.startsWith("/api/v1/bots/") && path.endsWith("/avatar"))
        val hasExplicitVersion = !url.getQueryParameter("v").isNullOrBlank()

        val cacheable = isBuiltInEmote || isCustomEmote || isChatPreview || isAvatarPath || isSystemBotAsset
        val immutable = isBuiltInEmote || isCustomEmote || isChatPreview || (isAvatarPath && hasExplicitVersion)
        val staleAfterMs = when {
            immutable -> Long.MAX_VALUE
            isSystemBotAsset -> 24L * 3600L * 1000L
            else -> 10L * 60L * 1000L
        }

        return ResolvedMediaTarget(
            targetUrl = targetUrl,
            cacheKey = session.mediaCacheKey(fullPath, needsAuth) ?: return null,
            needsAuth = needsAuth,
            cacheable = cacheable,
            immutable = immutable,
            staleAfterMs = staleAfterMs,
            session = session.takeIf { needsAuth },
        )
    }

    private fun buildCachedWebResourceResponse(hit: CachedMediaHit, target: ResolvedMediaTarget): WebResourceResponse {
        target.session?.let { requireCurrent(it) }
        val headers = mutableMapOf(
            "Access-Control-Allow-Origin" to "*",
            "Cache-Control" to if (target.needsAuth) "private, no-store" else "public, max-age=604800",
            "Content-Length" to hit.byteSize.toString(),
        )
        if (!hit.etag.isNullOrBlank()) {
            headers["ETag"] = hit.etag
        }
        return WebResourceResponse(
            hit.mimeType,
            null,
            200,
            "OK",
            headers,
            hit.openStream(),
        )
    }

    private fun revalidateCachedMedia(target: ResolvedMediaTarget, existingEtag: String?) {
        fetchMedia(target, existingEtag).use { res ->
            if (res.code == 304) {
                mediaDiskCache.touchFetchedAt(target.cacheKey)
                return
            }
            if (!res.isSuccessful) return
            val contentType = (res.header("Content-Type") ?: "application/octet-stream")
                .substringBefore(';')
                .trim()
                .ifBlank { "application/octet-stream" }
            if (!contentType.startsWith("image/")) return
            val bytes = res.body?.bytes() ?: return
            if (bytes.isNotEmpty() && bytes.size <= 16 * 1024 * 1024) {
                mediaDiskCache.put(
                    cacheKey = target.cacheKey,
                    urlHint = target.targetUrl,
                    mimeType = contentType,
                    etag = res.header("ETag"),
                    bytes = bytes,
                )
            }
        }
    }

    fun prefetchMediaUrls(rawUrls: List<String>) {
        val session = tokenVault.captureSession()
        val origin = session.origin
        for (raw in rawUrls) {
            val cleaned = raw.trim()
            if (cleaned.isEmpty()) continue
            val syntheticUri = when {
                cleaned.startsWith("https://avatars.githubusercontent.com/") -> Uri.parse(cleaned)
                cleaned.startsWith("/") -> Uri.parse("https://appassets.androidplatform.net$cleaned")
                cleaned.startsWith(origin) -> {
                    val rel = cleaned.removePrefix(origin)
                    if (rel.startsWith("/")) Uri.parse("https://appassets.androidplatform.net$rel") else null
                }
                else -> null
            } ?: continue

            val target = classifyWebViewTarget(syntheticUri, session) ?: continue
            if (!target.cacheable) continue
            if (mediaDiskCache.get(target.cacheKey) != null) continue

            mediaDiskCache.schedulePrefetch {
                synchronized(mediaDiskCache.keyLock(target.cacheKey)) {
                    if (mediaDiskCache.get(target.cacheKey) != null) return@synchronized
                    fetchMedia(target).use { res ->
                        if (!res.isSuccessful) return@use
                        val contentType = (res.header("Content-Type") ?: "application/octet-stream")
                            .substringBefore(';')
                            .trim()
                            .ifBlank { "application/octet-stream" }
                        if (!contentType.startsWith("image/")) return@use
                        val bytes = res.body?.bytes() ?: return@use
                        if (bytes.isNotEmpty() && bytes.size <= 16 * 1024 * 1024) {
                            mediaDiskCache.put(
                                cacheKey = target.cacheKey,
                                urlHint = target.targetUrl,
                                mimeType = contentType,
                                etag = res.header("ETag"),
                                bytes = bytes,
                            )
                        }
                    }
                }
            }
        }
    }

    fun interceptWebViewRequest(url: Uri): WebResourceResponse? {
        val target = classifyWebViewTarget(url, tokenVault.captureSession()) ?: return null

        return try {
            if (target.cacheable) {
                synchronized(mediaDiskCache.keyLock(target.cacheKey)) {
                    mediaDiskCache.get(target.cacheKey)?.let { hit ->
                        if (!target.immutable && System.currentTimeMillis() - hit.fetchedAtMs > target.staleAfterMs) {
                            mediaDiskCache.scheduleRevalidateOnce(target.cacheKey) {
                                revalidateCachedMedia(target, hit.etag)
                            }
                        }
                        return buildCachedWebResourceResponse(hit, target)
                    }
                    fetchMedia(target).use { r ->
                        val contentTypeHeader = r.header("Content-Type") ?: "application/octet-stream"
                        val mimeType = contentTypeHeader.substringBefore(';').trim().ifBlank { "application/octet-stream" }
                        val charset = contentTypeHeader.substringAfter("charset=", "").trim().ifBlank { null }
                        val bytes = r.body?.bytes() ?: ByteArray(0)
                        val etag = r.header("ETag")
                        target.session?.let { requireCurrent(it) }

                        if (r.isSuccessful && mimeType.startsWith("image/") && bytes.isNotEmpty() && bytes.size <= 16 * 1024 * 1024) {
                            mediaDiskCache.put(
                                cacheKey = target.cacheKey,
                                urlHint = target.targetUrl,
                                mimeType = mimeType,
                                etag = etag,
                                bytes = bytes,
                            )
                            val headers = mutableMapOf(
                                "Access-Control-Allow-Origin" to "*",
                                "Cache-Control" to if (target.needsAuth) "private, no-store" else "public, max-age=604800",
                                "Content-Length" to bytes.size.toString(),
                            )
                            if (!etag.isNullOrBlank()) headers["ETag"] = etag
                            return WebResourceResponse(
                                mimeType,
                                charset,
                                200,
                                "OK",
                                headers,
                                ByteArrayInputStream(bytes),
                            )
                        }

                        val responseHeaders = mutableMapOf(
                            "Access-Control-Allow-Origin" to "*",
                        )
                        r.header("Cache-Control")?.let { responseHeaders["Cache-Control"] = it }
                        if (target.needsAuth) responseHeaders["Cache-Control"] = "private, no-store"
                        r.header("Content-Disposition")?.let { responseHeaders["Content-Disposition"] = it }
                        if (!etag.isNullOrBlank()) responseHeaders["ETag"] = etag
                        val reason = r.message.ifBlank { if (r.isSuccessful) "OK" else "Error" }
                        return WebResourceResponse(
                            mimeType,
                            charset,
                            r.code.coerceIn(100, 599),
                            reason,
                            responseHeaders,
                            ByteArrayInputStream(bytes),
                        )
                    }
                }
            }

            val res = fetchMedia(target)

            val contentTypeHeader = res.header("Content-Type") ?: "application/octet-stream"
            val mimeType = contentTypeHeader.substringBefore(';').trim().ifBlank { "application/octet-stream" }
            val charset = contentTypeHeader.substringAfter("charset=", "").trim().ifBlank { null }

            val responseHeaders = mutableMapOf(
                "Access-Control-Allow-Origin" to "https://appassets.androidplatform.net",
            )
            res.header("Cache-Control")?.let { responseHeaders["Cache-Control"] = it }
            if (target.needsAuth) responseHeaders["Cache-Control"] = "private, no-store"
            res.header("Content-Disposition")?.let { responseHeaders["Content-Disposition"] = it }
            res.header("ETag")?.let { responseHeaders["ETag"] = it }

            val bodyStream = res.body?.byteStream() ?: ByteArrayInputStream(ByteArray(0))
            val reason = res.message.ifBlank { if (res.isSuccessful) "OK" else "Error" }

            WebResourceResponse(
                mimeType,
                charset,
                res.code.coerceIn(100, 599),
                reason,
                responseHeaders,
                bodyStream,
            )
        } catch (_: Throwable) {
            WebResourceResponse(
                "text/plain",
                "utf-8",
                502,
                "Bad Gateway",
                mapOf("Access-Control-Allow-Origin" to "*"),
                ByteArrayInputStream(ByteArray(0)),
            )
        }
    }

    private fun fetchMedia(target: ResolvedMediaTarget, etag: String? = null): okhttp3.Response {
        val session = target.session ?: return executeRawGet(target.targetUrl, null, etag)
        return fetchProtectedResource(target.targetUrl, session, etag)
    }

    private fun fetchProtectedResource(targetUrl: String, session: NativeRequestSession, etag: String?): okhttp3.Response {
        val token = getValidAccessToken(false, session) ?: throw IllegalStateException("登录状态已失效")
        requireCurrent(session)
        var response = executeRawGet(targetUrl, token, etag)
        if (response.code == 401) {
            response.close()
            val refreshed = getValidAccessToken(true, session, token) ?: throw IllegalStateException("登录状态已失效")
            requireCurrent(session)
            response = executeRawGet(targetUrl, refreshed, etag)
        }
        if (!tokenVault.isCurrentSession(session)) {
            response.close()
            throw IllegalStateException("登录状态已改变")
        }
        return response
    }

    fun saveWorkspaceAttachment(attachmentId: String, destination: Uri, session: NativeRequestSession) {
        val path = workspaceDownloadPath(attachmentId) ?: throw WorkspaceExportFailure("附件标识无效")
        if (destination.scheme != "content") throw WorkspaceExportFailure("请选择有效的保存位置")
        requireCurrent(session)
        fetchProtectedResource(session.origin + path, session, null).use { response ->
            checkWorkspaceDownloadResponse(response.code, response.header("Content-Disposition"))
            val body = response.body ?: throw WorkspaceExportFailure("无法读取附件")
            requireCurrent(session)
            val resolver = appContext.contentResolver
            val stream = resolver.openOutputStream(destination, "wt") ?: throw WorkspaceExportFailure("无法写入所选位置")
            try {
                stream.use { output ->
                    copyWorkspaceDownload(body.byteStream(), output, body.contentLength()) {
                        tokenVault.isCurrentSession(session)
                    }
                }
                requireCurrent(session)
            } catch (err: Exception) {
                // The system just created this document. Avoid leaving partial
                // contents on failure, without deleting any provider files.
                runCatching { resolver.openOutputStream(destination, "wt")?.close() }
                throw err
            }
        }
    }

    private fun executeRawGet(targetUrl: String, bearerToken: String?, ifNoneMatch: String?): okhttp3.Response {
        val builder = Request.Builder().url(targetUrl).get()
        if (targetUrl.startsWith("${tokenVault.getApiOrigin()}/api/")) {
            builder.header("X-DualLane-Native-Version-Code", tokenVault.bundledConfig.versionCode.toString())
        }
        if (!bearerToken.isNullOrBlank()) {
            builder.header("Authorization", "Bearer $bearerToken")
        }
        if (!ifNoneMatch.isNullOrBlank()) {
            builder.header("If-None-Match", ifNoneMatch)
        }
        val client = if (bearerToken.isNullOrBlank()) httpClient else sessionClient
        return client.newCall(builder.build()).execute()
    }

    private fun requireWorkspaceSelection(media: PickedMediaEntry, session: NativeRequestSession) {
        requireCurrent(session)
        check(session.canUploadSelection(media.selectedBy)) { "登录状态已改变，请重新选择文件" }
    }

    fun uploadConversationFile(conversationId: String, media: PickedMediaEntry, session: NativeRequestSession): JSONObject {
        requireWorkspaceSelection(media, session)
        val reserveBody = JSONObject().apply {
            put("fileName", media.name)
            put("mimeType", media.mimeType)
            put("byteSize", media.size)
            put("visibility", "conversation")
            put("conversationId", conversationId)
        }
        val reserveResp = executeApiCall(
            session = session,
            method = "POST",
            path = "/api/workspace/files/uploads/reserve",
            headersJson = "{}",
            bodyText = reserveBody.toString(),
        )
        val reserveJson = runCatching { JSONObject(reserveResp.optString("bodyText")) }.getOrNull() ?: JSONObject()
        if (!reserveResp.optBoolean("ok") || reserveJson.optString("status") == "rejected") {
            throw IllegalStateException(
                extractApiErrorMessage(reserveResp.optString("bodyText"), "文件上传配额不足或初始化失败")
            )
        }

        val uploadObj = reserveJson.optJSONObject("upload")
            ?: throw IllegalStateException("未获取到上传会话标识")
        val uploadId = uploadObj.optString("id")
        if (uploadId.isBlank()) throw IllegalStateException("上传会话 ID 为空")

        val mode = uploadObj.optString("mode", "single")
        val partCount = uploadObj.optInt("partCount", 1)
        val partSize = uploadObj.optInt("partSize", 4 * 1024 * 1024).coerceAtLeast(256 * 1024)

        var finalAttachment = reserveJson.optJSONObject("attachment")
        var finalUsedToday: Long? = if (reserveJson.has("usedToday")) reserveJson.optLong("usedToday") else null
        val encodedUploadId = URLEncoder.encode(uploadId, "UTF-8")

        if (mode == "chunked" && partCount > 1) {
            val input = appContext.contentResolver.openInputStream(media.uri)
                ?: throw IllegalStateException("无法读取所选文件")
            input.use { stream ->
                for (partNumber in 1..partCount) {
                    val buffer = readChunkExactOrEof(stream, partSize)
                    val shaHex = sha256Hex(buffer)
                    executeBinaryUpload(
                        session = session,
                        method = "PUT",
                        path = "/api/workspace/files/uploads/$encodedUploadId/parts/$partNumber",
                        contentType = "application/octet-stream",
                        bytes = buffer,
                        extraHeaders = mapOf("X-Content-SHA256" to shaHex),
                    )
                }
            }
            val completeResp = executeApiCall(
                session = session,
                method = "POST",
                path = "/api/workspace/files/uploads/$encodedUploadId/complete",
                headersJson = "{}",
                bodyText = "",
            )
            if (!completeResp.optBoolean("ok")) {
                throw IllegalStateException("分片文件合并失败")
            }
            val completeJson = runCatching { JSONObject(completeResp.optString("bodyText")) }.getOrNull()
            completeJson?.optJSONObject("attachment")?.let { finalAttachment = it }
            if (completeJson?.has("usedToday") == true) {
                finalUsedToday = completeJson.optLong("usedToday")
            }
        } else {
            val bytes = readAllMediaBytes(media.uri, 64L * 1024L * 1024L)
            val putJson = executeBinaryUpload(
                session = session,
                method = "PUT",
                path = "/api/workspace/files/uploads/$encodedUploadId/content",
                contentType = "application/octet-stream",
                bytes = bytes,
            )
            putJson.optJSONObject("attachment")?.let { finalAttachment = it }
            if (putJson.has("usedToday")) {
                finalUsedToday = putJson.optLong("usedToday")
            }
        }

        val attId = finalAttachment?.optString("id").orEmpty()
        if (attId.isBlank()) throw IllegalStateException("上传完成但未返回附件 ID")

        val encodedAttId = URLEncoder.encode(attId, "UTF-8")
        val finalMime = finalAttachment?.optString("mimeType").takeUnless { it.isNullOrBlank() } ?: media.mimeType
        val downloadUrl = "/api/workspace/files/$encodedAttId/download"
        val previewUrl = if (finalMime.startsWith("image/")) {
            "/api/workspace/files/$encodedAttId/preview"
        } else {
            downloadUrl
        }

        return JSONObject().apply {
            put("id", attId)
            put("fileName", finalAttachment?.optString("fileName").takeUnless { it.isNullOrBlank() } ?: media.name)
            put("mimeType", finalMime)
            put("byteSize", finalAttachment?.optLong("byteSize", media.size) ?: media.size)
            put("url", previewUrl)
            put("downloadUrl", downloadUrl)
            if (finalUsedToday != null) {
                put("usedToday", finalUsedToday)
            }
        }
    }

    fun uploadConversationBytes(
        conversationId: String,
        fileName: String,
        mimeType: String,
        bytes: ByteArray,
        session: NativeRequestSession,
    ): JSONObject {
        val reserveBody = JSONObject().apply {
            put("fileName", fileName)
            put("mimeType", mimeType)
            put("byteSize", bytes.size.toLong())
            put("visibility", "conversation")
            put("conversationId", conversationId)
        }
        val reserveResp = executeApiCall(
            session = session,
            method = "POST",
            path = "/api/workspace/files/uploads/reserve",
            headersJson = "{}",
            bodyText = reserveBody.toString(),
        )
        val reserveJson = runCatching { JSONObject(reserveResp.optString("bodyText")) }.getOrNull() ?: JSONObject()
        if (!reserveResp.optBoolean("ok") || reserveJson.optString("status") == "rejected") {
            throw IllegalStateException(
                extractApiErrorMessage(reserveResp.optString("bodyText"), "文件上传配额不足或初始化失败")
            )
        }
        val uploadObj = reserveJson.optJSONObject("upload")
            ?: throw IllegalStateException("未获取到上传会话标识")
        val uploadId = uploadObj.optString("id")
        if (uploadId.isBlank()) throw IllegalStateException("上传会话 ID 为空")

        val mode = uploadObj.optString("mode", "single")
        val partCount = uploadObj.optInt("partCount", 1)
        val partSize = uploadObj.optInt("partSize", 4 * 1024 * 1024).coerceAtLeast(256 * 1024)
        var finalAttachment = reserveJson.optJSONObject("attachment")
        var finalUsedToday: Long? = if (reserveJson.has("usedToday")) reserveJson.optLong("usedToday") else null
        val encodedUploadId = URLEncoder.encode(uploadId, "UTF-8")

        if (mode == "chunked" && partCount > 1) {
            ByteArrayInputStream(bytes).use { stream ->
                for (partNumber in 1..partCount) {
                    val buffer = readChunkExactOrEof(stream, partSize)
                    val shaHex = sha256Hex(buffer)
                    executeBinaryUpload(
                        session = session,
                        method = "PUT",
                        path = "/api/workspace/files/uploads/$encodedUploadId/parts/$partNumber",
                        contentType = "application/octet-stream",
                        bytes = buffer,
                        extraHeaders = mapOf("X-Content-SHA256" to shaHex),
                    )
                }
            }
            val completeResp = executeApiCall(
                session = session,
                method = "POST",
                path = "/api/workspace/files/uploads/$encodedUploadId/complete",
                headersJson = "{}",
                bodyText = "",
            )
            if (!completeResp.optBoolean("ok")) {
                throw IllegalStateException("分片文件合并失败")
            }
            val completeJson = runCatching { JSONObject(completeResp.optString("bodyText")) }.getOrNull()
            completeJson?.optJSONObject("attachment")?.let { finalAttachment = it }
            if (completeJson?.has("usedToday") == true) {
                finalUsedToday = completeJson.optLong("usedToday")
            }
        } else {
            val putJson = executeBinaryUpload(
                session = session,
                method = "PUT",
                path = "/api/workspace/files/uploads/$encodedUploadId/content",
                contentType = "application/octet-stream",
                bytes = bytes,
            )
            putJson.optJSONObject("attachment")?.let { finalAttachment = it }
            if (putJson.has("usedToday")) {
                finalUsedToday = putJson.optLong("usedToday")
            }
        }

        val attId = finalAttachment?.optString("id").orEmpty()
        if (attId.isBlank()) throw IllegalStateException("上传完成但未返回附件 ID")
        val encodedAttId = URLEncoder.encode(attId, "UTF-8")
        val finalMime = finalAttachment?.optString("mimeType").takeUnless { it.isNullOrBlank() } ?: mimeType
        val downloadUrl = "/api/workspace/files/$encodedAttId/download"
        val previewUrl = if (finalMime.startsWith("image/")) {
            "/api/workspace/files/$encodedAttId/preview"
        } else {
            downloadUrl
        }
        return JSONObject().apply {
            put("id", attId)
            put("fileName", finalAttachment?.optString("fileName").takeUnless { it.isNullOrBlank() } ?: fileName)
            put("mimeType", finalMime)
            put("byteSize", finalAttachment?.optLong("byteSize", bytes.size.toLong()) ?: bytes.size.toLong())
            put("url", previewUrl)
            put("downloadUrl", downloadUrl)
            if (finalUsedToday != null) {
                put("usedToday", finalUsedToday)
            }
        }
    }

    fun uploadCustomEmote(
        media: PickedMediaEntry,
        collectionId: String,
        addToLibrary: Boolean,
        session: NativeRequestSession,
    ): JSONObject {
        requireWorkspaceSelection(media, session)
        val bytes = readAllMediaBytes(media.uri, 10L * 1024L * 1024L)
        val queryParts = mutableListOf<String>()
        if (collectionId.isNotBlank()) {
            queryParts.add("collectionId=${URLEncoder.encode(collectionId, "UTF-8")}")
            if (!addToLibrary) {
                queryParts.add("addToLibrary=false")
            }
        }
        val qs = if (queryParts.isEmpty()) "" else "?${queryParts.joinToString("&")}"
        val encodedName = URLEncoder.encode(media.name, "UTF-8").replace("+", "%20")

        return executeBinaryUpload(
            session = session,
            method = "POST",
            path = "/api/workspace/me/emotes$qs",
            contentType = media.mimeType.ifBlank { "image/png" },
            bytes = bytes,
            extraHeaders = mapOf("X-DualLane-File-Name" to encodedName),
        )
    }

    fun uploadBinaryAvatar(targetPath: String, media: PickedMediaEntry, session: NativeRequestSession): JSONObject {
        requireWorkspaceSelection(media, session)
        val bytes = readAllMediaBytes(media.uri, 8L * 1024L * 1024L)
        val out = executeBinaryUpload(
            session = session,
            method = "PUT",
            path = targetPath,
            contentType = media.mimeType.ifBlank { "image/png" },
            bytes = bytes,
        )
        mediaDiskCache.invalidateMatching { it.contains("/avatar") }
        return out
    }

    fun readAllMediaBytes(uri: Uri, maxBytes: Long): ByteArray {
        val input = appContext.contentResolver.openInputStream(uri)
            ?: throw IllegalStateException("无法读取所选文件")
        input.use { stream ->
            val out = java.io.ByteArrayOutputStream()
            val buf = ByteArray(16 * 1024)
            var total = 0L
            while (true) {
                val n = stream.read(buf)
                if (n <= 0) break
                total += n
                if (total > maxBytes) {
                    throw IllegalStateException("文件超出大小限制")
                }
                out.write(buf, 0, n)
            }
            return out.toByteArray()
        }
    }

    private fun executeBinaryUpload(
        session: NativeRequestSession,
        method: String,
        path: String,
        contentType: String,
        bytes: ByteArray,
        extraHeaders: Map<String, String> = emptyMap(),
    ): JSONObject {
        val url = "${session.origin}$path"
        val token = getValidAccessToken(false, session) ?: throw IllegalStateException("登录状态已失效")
        requireCurrent(session)
        var res = performBinaryCall(method, url, contentType, bytes, token, extraHeaders)
        if (res.first == 401) {
            val refreshed = getValidAccessToken(true, session, token) ?: throw IllegalStateException("登录状态已失效")
            requireCurrent(session)
            res = performBinaryCall(method, url, contentType, bytes, refreshed, extraHeaders)
        }
        requireCurrent(session)
        if (res.first !in 200..299) {
            throw IllegalStateException(extractApiErrorMessage(res.second, "上传请求失败 (${res.first})"))
        }
        return runCatching { JSONObject(res.second) }.getOrElse { JSONObject() }
    }

    private fun performBinaryCall(
        method: String,
        url: String,
        contentType: String,
        bytes: ByteArray,
        bearerToken: String?,
        extraHeaders: Map<String, String>,
    ): Pair<Int, String> {
        val builder = Request.Builder()
            .url(url)
            .method(method.uppercase(), bytes.toRequestBody(contentType.toMediaTypeOrNull()))
            .header("Accept", "application/json")
        if (!bearerToken.isNullOrBlank()) {
            builder.header("Authorization", "Bearer $bearerToken")
        }
        for ((k, v) in extraHeaders) {
            builder.header(k, v)
        }
        builder.header("X-DualLane-Native-Version-Code", tokenVault.bundledConfig.versionCode.toString())
        sessionClient.newCall(builder.build()).execute().use { resp ->
            return resp.code to resp.body?.string().orEmpty()
        }
    }

    private fun readChunkExactOrEof(stream: java.io.InputStream, maxLen: Int): ByteArray {
        val out = java.io.ByteArrayOutputStream(minOf(maxLen, 64 * 1024))
        val buf = ByteArray(16 * 1024)
        var remaining = maxLen
        while (remaining > 0) {
            val read = stream.read(buf, 0, minOf(buf.size, remaining))
            if (read <= 0) break
            out.write(buf, 0, read)
            remaining -= read
        }
        return out.toByteArray()
    }

    private fun extractApiErrorMessage(rawBody: String, fallback: String): String {
        if (rawBody.isBlank()) return fallback
        return runCatching {
            val json = JSONObject(rawBody)
            json.optJSONObject("error")?.optString("message")?.takeIf { it.isNotBlank() }
                ?: json.optString("message").takeIf { it.isNotBlank() }
                ?: fallback
        }.getOrDefault(fallback)
    }

    private fun randomUrlSafeVerifier(length: Int): String {
        val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
        val sb = StringBuilder(length)
        for (i in 0 until length) {
            sb.append(alphabet[secureRandom.nextInt(alphabet.length)])
        }
        return sb.toString()
    }

    private fun randomHex(byteCount: Int): String {
        val bytes = ByteArray(byteCount)
        secureRandom.nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }

    private fun sha256Base64Url(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.US_ASCII))
        return Base64.encodeToString(
            digest,
            Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP
        )
    }

    private fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        return digest.joinToString("") { "%02x".format(it) }
    }

    companion object {
        const val MOBILE_REDIRECT_URI = "com.timestarry.duallane://oauth"
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaTypeOrNull()
    }
}
