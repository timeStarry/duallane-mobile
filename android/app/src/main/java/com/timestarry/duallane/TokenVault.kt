package com.timestarry.duallane

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.edit
import org.json.JSONObject
import java.security.KeyStore
import java.time.Instant
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class BundledAppConfig(
    val defaultApiOrigin: String,
    val appVersion: String,
    val versionCode: Int,
)

// Local cache ownership only. This identifier is independent of credentials.
internal fun cacheSessionIdForWrite(refreshOf: String? = null): String =
    refreshOf?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()

internal inline fun commitEncryptedPair(
    accessToken: String,
    refreshToken: String,
    encrypt: (String) -> String,
    commit: (String, String) -> Boolean,
): Boolean {
    if (accessToken.isBlank() || refreshToken.isBlank()) return false
    val access = encrypt(accessToken).takeIf { it.isNotBlank() } ?: return false
    val refresh = encrypt(refreshToken).takeIf { it.isNotBlank() } ?: return false
    return commit(access, refresh)
}

// TokenVault holds its lock while checking the device key. Retain only the
// verified ciphertext so a gallery page does not decrypt once per thumbnail.
internal class CacheSessionVerifier(private val decrypt: (String) -> String?) {
    private var verifiedCiphertext: String? = null

    fun readRefresh(ciphertext: String?): String? {
        val refresh = ciphertext?.takeIf { it.isNotBlank() }?.let(decrypt)?.takeIf { it.isNotBlank() }
        verifiedCiphertext = if (refresh == null) null else ciphertext
        return refresh
    }

    fun allowsCache(ciphertext: String?, expiresAt: Long, now: Long): Boolean {
        if (ciphertext.isNullOrBlank() || (expiresAt > 0L && now >= expiresAt)) {
            invalidate()
            return false
        }
        return ciphertext == verifiedCiphertext || readRefresh(ciphertext) != null
    }

    fun invalidate() {
        verifiedCiphertext = null
    }
}

class TokenVault(
    private val appContext: Context,
    private val onExpired: (NativeRequestSession) -> Unit = {},
) : SessionCredentials {

    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val cacheVerifier = CacheSessionVerifier(::decryptString)
    private var credentialsBlocked = false
    private var loginNotice: Boolean? = null
    private var generation = 0L
    val bundledConfig: BundledAppConfig = loadBundledConfig()

    private fun loadBundledConfig(): BundledAppConfig {
        val origin = runCatching {
            val raw = appContext.assets.open("app.config").bufferedReader().use { it.readText() }
            JSONObject(raw).optJSONObject("extra")?.optString("apiOrigin")
                ?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }
        }.getOrNull() ?: DEFAULT_API_ORIGIN
        // A stale asset or a failed config read must not advertise another APK.
        return BundledAppConfig(origin, BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE)
    }

    @Synchronized
    fun getApiOrigin(): String {
        val custom = prefs.getString(KEY_CUSTOM_ORIGIN, null)?.trim()?.trimEnd('/')
        return if (!custom.isNullOrEmpty()) custom else bundledConfig.defaultApiOrigin
    }

    @Synchronized
    fun setApiOrigin(origin: String) {
        val normalized = origin.trim().trimEnd('/')
        val current = getApiOrigin()
        if (normalized != current) {
            check(clearSession(nextOrigin = normalized)) { "无法保存服务器地址，请检查设备存储空间" }
            return
        }
        prefs.edit().putString(KEY_CUSTOM_ORIGIN, normalized).apply()
    }

    @Synchronized
    fun isAuthenticated(): Boolean {
        val refresh = getRefreshToken()
        if (refresh.isNullOrBlank()) return false
        val refreshExp = prefs.getLong(KEY_REFRESH_EXP_MS, 0L)
        if (refreshExp > 0L && System.currentTimeMillis() >= refreshExp) {
            // Startup can check expiry on the UI thread. Expired credentials
            // cannot unlock a session even if this cleanup has not reached disk.
            clearSession(durable = false)
            return false
        }
        return true
    }

    @Synchronized
    fun hasLoginNotice(): Boolean = loginNotice ?: prefs.getBoolean(KEY_LOGIN_NOTICE, false)

    @Synchronized
    fun acknowledgeLoginNotice(expectedOrigin: String) {
        if (!hasLoginNotice() || expectedOrigin != getApiOrigin()) return
        loginNotice = false
        // A storage failure can itself be the reason for this notice.
        runCatching { prefs.edit().remove(KEY_LOGIN_NOTICE).apply() }
    }

    @Synchronized
    override fun getAccessToken(): String? =
        if (credentialsBlocked) null else decryptString(prefs.getString(KEY_ACCESS_TOKEN, null))

    @Synchronized
    override fun getAccessTokenExpiresAtMs(): Long = prefs.getLong(KEY_ACCESS_EXP_MS, 0L)

    @Synchronized
    override fun getRefreshToken(): String? =
        if (credentialsBlocked) null else cacheVerifier.readRefresh(prefs.getString(KEY_REFRESH_TOKEN, null))

    @Synchronized
    override fun captureSession() = NativeRequestSession(getApiOrigin(), getCacheSessionId(), generation)

    @Synchronized
    fun isCurrentSession(session: NativeRequestSession) = captureSession() == session

    @Synchronized
    fun getCacheSessionId(): String? {
        if (credentialsBlocked) return null
        val encryptedRefresh = prefs.getString(KEY_REFRESH_TOKEN, null)
        val refreshExpiry = prefs.getLong(KEY_REFRESH_EXP_MS, 0L)
        if (!cacheVerifier.allowsCache(encryptedRefresh, refreshExpiry, System.currentTimeMillis())) return null
        val previous = prefs.getString(KEY_CACHE_SESSION_ID, null)
        if (!previous.isNullOrBlank()) return previous
        // An authenticated install upgraded from a host without cache markers.
        return cacheSessionIdForWrite().also { marker ->
            prefs.edit { putString(KEY_CACHE_SESSION_ID, marker) }
        }
    }

    @Synchronized
    override fun commitTokens(
        accessToken: String,
        refreshToken: String,
        accessExpiresIso: String?,
        refreshExpiresIso: String?,
        refreshOf: String?,
    ): Boolean {
        val now = System.currentTimeMillis()
        val accessExpMs = parseIsoMs(accessExpiresIso) ?: (now + 14L * 60L * 1000L)
        val refreshExpMs = parseIsoMs(refreshExpiresIso) ?: (now + 30L * 24L * 3600L * 1000L)

        val saved = commitEncryptedPair(accessToken, refreshToken, ::encryptString) { accessEnc, refreshEnc ->
            prefs.edit().apply {
                remove(KEY_LOGIN_NOTICE)
                if (refreshOf == null) {
                    // A successful sign-in supersedes any browser flow in progress.
                    remove(KEY_PKCE_VERIFIER)
                    remove(KEY_PKCE_STATE)
                    remove(KEY_NOTIFICATION_CONTEXT)
                    remove(KEY_LAST_WORKSPACE_SEQ)
                }
                putString(KEY_CACHE_SESSION_ID, cacheSessionIdForWrite(refreshOf))
                putString(KEY_ACCESS_TOKEN, accessEnc)
                putString(KEY_REFRESH_TOKEN, refreshEnc)
                putLong(KEY_ACCESS_EXP_MS, accessExpMs)
                putLong(KEY_REFRESH_EXP_MS, refreshExpMs)
            }.commit()
        }
        if (saved) {
            if (refreshOf == null) generation++
            cacheVerifier.invalidate()
            credentialsBlocked = false
            loginNotice = false
        }
        return saved
    }

    @Synchronized
    override fun clearTokens(showLoginNotice: Boolean) {
        clearSession(showLoginNotice = showLoginNotice)
    }

    private fun clearSession(
        durable: Boolean = true,
        nextOrigin: String? = null,
        showLoginNotice: Boolean = false,
    ): Boolean {
        val ended = if (showLoginNotice || !durable) {
            prefs.getString(KEY_CACHE_SESSION_ID, null)?.let { NativeRequestSession(getApiOrigin(), it, generation) }
        } else null
        generation++
        cacheVerifier.invalidate()
        loginNotice = showLoginNotice
        val cleared = try {
            val editor = prefs.edit()
                .remove(KEY_CACHE_SESSION_ID)
                .remove(KEY_ACCESS_TOKEN)
                .remove(KEY_REFRESH_TOKEN)
                .remove(KEY_ACCESS_EXP_MS)
                .remove(KEY_REFRESH_EXP_MS)
                .remove(KEY_PKCE_VERIFIER)
                .remove(KEY_PKCE_STATE)
                .remove(KEY_NOTIFICATION_CONTEXT)
                .remove(KEY_LAST_WORKSPACE_SEQ)
            if (showLoginNotice) editor.putBoolean(KEY_LOGIN_NOTICE, true) else editor.remove(KEY_LOGIN_NOTICE)
            if (nextOrigin != null) editor.putString(KEY_CUSTOM_ORIGIN, nextOrigin)
            if (durable) editor.commit() else {
                editor.apply()
                true
            }
        } catch (_: Exception) {
            false
        }
        // Even if the preferences could not be edited, do not reuse this login.
        credentialsBlocked = !cleared
        if (ended != null) onExpired(ended)
        return cleared
    }

    @Synchronized
    fun isKeepAliveEnabled(): Boolean = prefs.getBoolean(KEY_KEEP_ALIVE_ENABLED, true)

    @Synchronized
    fun setKeepAliveEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_KEEP_ALIVE_ENABLED, enabled).apply()
    }

    @Synchronized
    fun getNotificationContextJson(): String? = prefs.getString(KEY_NOTIFICATION_CONTEXT, null)

    @Synchronized
    fun setNotificationContextJson(json: String) {
        prefs.edit().putString(KEY_NOTIFICATION_CONTEXT, json).apply()
    }

    @Synchronized
    fun getLastWorkspaceSeq(): Long = prefs.getLong(KEY_LAST_WORKSPACE_SEQ, 0L)

    @Synchronized
    fun setLastWorkspaceSeq(seq: Long) {
        if (seq >= 0L) {
            prefs.edit().putLong(KEY_LAST_WORKSPACE_SEQ, seq).apply()
        }
    }

    @Synchronized
    fun savePkceChallenge(verifier: String, state: String) {
        prefs.edit()
            .putString(KEY_PKCE_VERIFIER, encryptString(verifier))
            .putString(KEY_PKCE_STATE, state)
            .apply()
    }

    @Synchronized
    fun consumePkceVerifier(expectedState: String): String? {
        val storedState = prefs.getString(KEY_PKCE_STATE, null)
        if (!captureSession().matchesPendingLogin(storedState, expectedState)) return null
        val verifier = decryptString(prefs.getString(KEY_PKCE_VERIFIER, null))
        prefs.edit()
            .remove(KEY_PKCE_STATE)
            .remove(KEY_PKCE_VERIFIER)
            .apply()
        return verifier
    }

    private fun parseIsoMs(iso: String?): Long? {
        if (iso.isNullOrBlank()) return null
        return runCatching { Instant.parse(iso.trim()).toEpochMilli() }.getOrNull()
    }

    private fun getOrCreateSecretKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry
        if (existing != null) {
            return existing.secretKey
        }
        val keyGenerator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES,
            ANDROID_KEYSTORE
        )
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        keyGenerator.init(spec)
        return keyGenerator.generateKey()
    }

    private fun encryptString(plainText: String): String {
        return try {
            val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateSecretKey())
            val iv = cipher.iv
            val cipherBytes = cipher.doFinal(plainText.toByteArray(Charsets.UTF_8))
            val ivB64 = Base64.encodeToString(iv, Base64.NO_WRAP)
            val ctB64 = Base64.encodeToString(cipherBytes, Base64.NO_WRAP)
            "$ivB64:$ctB64"
        } catch (_: Throwable) {
            ""
        }
    }

    private fun decryptString(serialized: String?): String? {
        if (serialized.isNullOrBlank()) return null
        val parts = serialized.split(':', limit = 2)
        if (parts.size != 2) return null
        return try {
            val iv = Base64.decode(parts[0], Base64.NO_WRAP)
            val cipherBytes = Base64.decode(parts[1], Base64.NO_WRAP)
            val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
            cipher.init(
                Cipher.DECRYPT_MODE,
                getOrCreateSecretKey(),
                GCMParameterSpec(128, iv)
            )
            String(cipher.doFinal(cipherBytes), Charsets.UTF_8)
        } catch (_: Throwable) {
            null
        }
    }

    companion object {
        private const val PREFS_NAME = "duallane_secure_vault"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "duallane_master_key_v1"
        private const val AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding"
        private const val DEFAULT_API_ORIGIN = "https://duallane.tsio.top"

        private const val KEY_CUSTOM_ORIGIN = "custom_api_origin"
        private const val KEY_CACHE_SESSION_ID = "cache_session_id"
        private const val KEY_LOGIN_NOTICE = "login_notice"
        private const val KEY_ACCESS_TOKEN = "enc_access_token"
        private const val KEY_REFRESH_TOKEN = "enc_refresh_token"
        private const val KEY_ACCESS_EXP_MS = "access_exp_ms"
        private const val KEY_REFRESH_EXP_MS = "refresh_exp_ms"
        private const val KEY_PKCE_VERIFIER = "enc_pkce_verifier"
        private const val KEY_PKCE_STATE = "pkce_state"
        private const val KEY_KEEP_ALIVE_ENABLED = "keep_alive_enabled"
        private const val KEY_NOTIFICATION_CONTEXT = "notification_context_json"
        private const val KEY_LAST_WORKSPACE_SEQ = "last_workspace_seq"
    }
}
