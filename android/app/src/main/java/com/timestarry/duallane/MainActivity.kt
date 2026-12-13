package com.timestarry.duallane

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.ActionMode
import android.view.View
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import java.io.File
import java.util.concurrent.ExecutorService
import kotlin.math.roundToInt

class MainActivity : ComponentActivity() {

    private lateinit var ioExecutor: ExecutorService
    private lateinit var tokenVault: TokenVault
    private lateinit var networkGateway: NetworkGateway
    private lateinit var realtimeManager: RealtimeManager
    private lateinit var appUpdateManager: AppUpdateManager
    private lateinit var nativeBridge: NativeBridge

    private var webView: WebView? = null
    @Volatile private var webSelection: ActionMode? = null
    private var isPageLoaded = false
    private var pendingDeepLink: String? = null
    private var pendingPickerCallback: ((List<Uri>) -> Unit)? = null
    private var pendingExportCallback: ((Uri?) -> Unit)? = null
    private var pendingInstallApk: File? = null

    private var lastSafeTopPx = 0
    private var lastSafeBottomPx = 0
    private var lastImePx = 0

    private val backPressedCallback = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            nativeBridge.emitBackPressed()
        }
    }

    private val pickSingleImage = registerForActivityResult(
        ActivityResultContracts.PickVisualMedia()
    ) { uri ->
        val cb = pendingPickerCallback
        pendingPickerCallback = null
        cb?.invoke(if (uri != null) listOf(uri) else emptyList())
    }

    private val pickMultipleImages = registerForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(9)
    ) { uris ->
        val cb = pendingPickerCallback
        pendingPickerCallback = null
        cb?.invoke(uris)
    }

    private val pickSingleFile = registerForActivityResult(
        ActivityResultContracts.OpenDocument()
    ) { uri ->
        val cb = pendingPickerCallback
        pendingPickerCallback = null
        cb?.invoke(if (uri != null) listOf(uri) else emptyList())
    }

    private val pickMultipleFiles = registerForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        val cb = pendingPickerCallback
        pendingPickerCallback = null
        cb?.invoke(uris)
    }

    private val createExportDocument = registerForActivityResult(
        ActivityResultContracts.CreateDocument("application/octet-stream")
    ) { uri ->
        val cb = pendingExportCallback
        pendingExportCallback = null
        cb?.invoke(uri?.takeIf { it.scheme == "content" })
    }

    private val notificationPrompt = NotificationPermissionPrompt()
    private val requestNotificationPermission = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        notificationPrompt.finish(granted)
        if (isPageLoaded) nativeBridge.emitAppResumed()
    }

    private val requestInstallPackagesLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) {
        val pending = pendingInstallApk
        if (pending != null && pending.isFile) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || packageManager.canRequestPackageInstalls()) {
                pendingInstallApk = null
                launchPackageInstallerIntent(pending)
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)

        val hub = RealtimeHub.getInstance(applicationContext)
        ioExecutor = hub.ioExecutor
        tokenVault = hub.tokenVault
        networkGateway = hub.networkGateway
        appUpdateManager = hub.appUpdateManager
        appUpdateManager.prepareBootState()
        realtimeManager = RealtimeManager(
            hub = hub,
            emitWsEvent = { socketId, eventType, payload ->
                nativeBridge.emitWsEvent(socketId, eventType, payload)
            }
        )
        realtimeManager.isForeground = true
        nativeBridge = NativeBridge(
            activity = this,
            webViewProvider = { webView },
            networkGateway = networkGateway,
            realtimeManager = realtimeManager,
            appUpdateManager = appUpdateManager,
            ioExecutor = ioExecutor,
        )

        onBackPressedDispatcher.addCallback(this, backPressedCallback)

        val builtInAssetsHandler = WebViewAssetLoader.AssetsPathHandler(this)
        val assetLoader = WebViewAssetLoader.Builder()
            .setDomain("appassets.androidplatform.net")
            .addPathHandler("/assets/www/") { relPath ->
                val activeOtaDir = appUpdateManager.getActiveWwwDir()
                if (activeOtaDir != null) {
                    WebViewAssetLoader.InternalStoragePathHandler(this, activeOtaDir).handle(relPath)
                        ?: builtInAssetsHandler.handle("www/$relPath")
                } else {
                    builtInAssetsHandler.handle("www/$relPath")
                }
            }
            .addPathHandler("/assets/", builtInAssetsHandler)
            .build()

        val initialDark = isSystemDarkMode()
        val initialBgHex = if (initialDark) "#0B1017" else "#EEF2F6"

        val wv = WebView(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor(initialBgHex))
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            overScrollMode = View.OVER_SCROLL_NEVER

            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
                mediaPlaybackRequiresUserGesture = false
                textZoom = 100
                cacheMode = WebSettings.LOAD_DEFAULT
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            }

            addJavascriptInterface(nativeBridge, "DualLaneNative")

            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? {
                    val uri = request.url
                    val path = uri?.path.orEmpty()
                    if (
                        uri?.host == "appassets.androidplatform.net" &&
                        (path == "/assets/beacon-avatar.png" || path == "/assets/echo-avatar.svg")
                    ) {
                        return networkGateway.interceptWebViewRequest(uri)
                    }
                    val assetResp = assetLoader.shouldInterceptRequest(uri)
                    if (assetResp != null) return assetResp
                    return networkGateway.interceptWebViewRequest(uri)
                }

                override fun shouldOverrideUrlLoading(
                    view: WebView,
                    request: WebResourceRequest,
                ): Boolean {
                    val uri = request.url ?: return false
                    if (uri.host == "appassets.androidplatform.net") {
                        return false
                    }
                    if (uri.scheme == "com.timestarry.duallane") {
                        handleIncomingUri(uri)
                        return true
                    }
                    openExternalBrowserUrl(uri.toString())
                    return true
                }

                override fun onPageFinished(view: WebView, url: String?) {
                    super.onPageFinished(view, url)
                    isPageLoaded = true
                    dispatchCurrentInsets()
                    pendingDeepLink?.let { queued ->
                        pendingDeepLink = null
                        nativeBridge.emitDeepLink(queued)
                    }
                }
            }
        }

        webView = wv
        setContentView(wv)
        applySystemBarsAppearance(initialDark, initialBgHex)
        installWindowInsetsListeners(wv)

        handleIntentIfPresent(intent)
        startOtaWatchdog()
        wv.loadUrl(START_ASSET_URL)

        if (tokenVault.isAuthenticated()) {
            PushKeepAliveService.syncServiceState(applicationContext)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntentIfPresent(intent)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        val isDark = (newConfig.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        if (isPageLoaded) {
            nativeBridge.emitSystemTheme(if (isDark) "dark" else "light")
        }
    }

    fun isSystemDarkMode(): Boolean {
        return (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    }

    override fun onResume() {
        super.onResume()
        realtimeManager.isForeground = true
        webView?.onResume()
        if (isPageLoaded) {
            nativeBridge.emitAppResumed()
        }
    }

    override fun onPause() {
        realtimeManager.isForeground = false
        webView?.onPause()
        super.onPause()
    }

    override fun onActionModeStarted(mode: ActionMode) {
        super.onActionModeStarted(mode)
        if (mode.type == ActionMode.TYPE_FLOATING && webView?.hasFocus() == true) {
            webSelection = mode
        }
    }

    override fun onActionModeFinished(mode: ActionMode) {
        if (webSelection === mode) webSelection = null
        super.onActionModeFinished(mode)
    }

    internal fun dismissWebSelection() {
        // A deferred close for an old editor must not end a new selection.
        val pending = webSelection ?: return
        runOnUiThread {
            if (pending === webSelection && !isDestroyed) pending.finish()
        }
    }

    override fun onDestroy() {
        webSelection = null
        pendingPickerCallback = null
        pendingExportCallback = null
        realtimeManager.detachUi()
        webView?.apply {
            removeJavascriptInterface("DualLaneNative")
            destroy()
        }
        webView = null
        super.onDestroy()
    }

    private fun handleIntentIfPresent(intent: Intent?) {
        val data = intent?.data ?: return
        handleIncomingUri(data)
    }

    private fun handleIncomingUri(uri: Uri) {
        if (uri.scheme == "com.timestarry.duallane" && uri.host == "oauth") {
            val session = networkGateway.tokenVault.captureSession()
            if (session.sessionId != null) return
            ioExecutor.execute {
                try {
                    networkGateway.completeGitHubOAuth(uri, session)
                    PushKeepAliveService.syncServiceState(applicationContext)
                    nativeBridge.emitOAuthResult(true, "")
                } catch (err: Throwable) {
                    nativeBridge.emitOAuthResult(false, err.message ?: "GitHub 授权换取凭证失败")
                }
            }
            return
        }

        val serialized = uri.toString()
        if (isPageLoaded) {
            nativeBridge.emitDeepLink(serialized)
        } else {
            pendingDeepLink = serialized
        }
    }

    private fun installWindowInsetsListeners(targetView: View) {
        ViewCompat.setOnApplyWindowInsetsListener(targetView) { _, windowInsets ->
            updateFromWindowInsets(windowInsets)
            WindowInsetsCompat.CONSUMED
        }

        ViewCompat.setWindowInsetsAnimationCallback(
            targetView,
            object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
                override fun onProgress(
                    insets: WindowInsetsCompat,
                    runningAnimations: MutableList<WindowInsetsAnimationCompat>,
                ): WindowInsetsCompat {
                    updateFromWindowInsets(insets)
                    return insets
                }
            }
        )
    }

    private fun updateFromWindowInsets(windowInsets: WindowInsetsCompat) {
        val sysBars = windowInsets.getInsets(
            WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        )
        val ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime())
        val density = resources.displayMetrics.density.coerceAtLeast(1f)

        val safeTopCss = (sysBars.top / density).roundToInt().coerceAtLeast(0)
        val safeBottomCss = (sysBars.bottom / density).roundToInt().coerceAtLeast(0)
        val rawImeBottom = (ime.bottom - sysBars.bottom).coerceAtLeast(0)
        val imeCss = (rawImeBottom / density).roundToInt().coerceAtLeast(0)

        if (safeTopCss != lastSafeTopPx || safeBottomCss != lastSafeBottomPx || imeCss != lastImePx) {
            lastSafeTopPx = safeTopCss
            lastSafeBottomPx = safeBottomCss
            lastImePx = imeCss
            dispatchCurrentInsets()
        }
    }

    private fun dispatchCurrentInsets() {
        if (!isPageLoaded) return
        nativeBridge.emitInsets(lastSafeTopPx, lastSafeBottomPx, lastImePx)
    }

    fun applySystemBarsAppearance(isDarkTheme: Boolean, bgHex: String) {
        val parsedColor = runCatching { Color.parseColor(bgHex) }.getOrNull()
        if (parsedColor != null) {
            window.decorView.setBackgroundColor(parsedColor)
            webView?.setBackgroundColor(parsedColor)
        }
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.isAppearanceLightStatusBars = !isDarkTheme
        controller.isAppearanceLightNavigationBars = !isDarkTheme
    }

    fun setJsCanGoBack(canGoBack: Boolean) {
        backPressedCallback.isEnabled = canGoBack
    }

    fun launchMediaPicker(mode: String, multiple: Boolean, callback: (List<Uri>) -> Unit) {
        if (pendingPickerCallback != null) {
            callback(emptyList())
            return
        }
        pendingPickerCallback = callback
        try {
            if (mode == "image") {
                val req = PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)
                if (multiple) {
                    pickMultipleImages.launch(req)
                } else {
                    pickSingleImage.launch(req)
                }
            } else {
                val types = arrayOf("*/*")
                if (multiple) {
                    pickMultipleFiles.launch(types)
                } else {
                    pickSingleFile.launch(types)
                }
            }
        } catch (_: Throwable) {
            pendingPickerCallback = null
            callback(emptyList())
        }
    }

    fun chooseExportDestination(name: String, callback: (Uri?) -> Unit) {
        check(pendingExportCallback == null) { "请先完成上一个文件的保存" }
        pendingExportCallback = callback
        try {
            createExportDocument.launch(privateFileName(name))
        } catch (err: Exception) {
            pendingExportCallback = null
            throw err
        }
    }

    fun openOAuthCustomTab(url: String) {
        val uri = Uri.parse(url)
        try {
            val customTabs = CustomTabsIntent.Builder()
                .setShowTitle(true)
                .build()
            customTabs.launchUrl(this, uri)
        } catch (_: Throwable) {
            openExternalBrowserUrl(url)
        }
    }

    fun openExternalBrowserUrl(url: String) {
        runCatching {
            val uri = Uri.parse(url)
            val customTabs = CustomTabsIntent.Builder()
                .setShowTitle(true)
                .build()
            customTabs.launchUrl(this, uri)
        }.onFailure {
            runCatching {
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            }
        }
    }

    fun reloadForOtaUpdate() {
        isPageLoaded = false
        appUpdateManager.prepareBootState()
        startOtaWatchdog()
        webView?.apply {
            clearCache(false)
            loadUrl(START_ASSET_URL)
        }
    }

    fun requestInstallApk(apkFile: File): String {
        if (!apkFile.isFile || apkFile.length() <= 128L) {
            throw IllegalStateException("未找到已下载的安装包文件")
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
            pendingInstallApk = apkFile
            val permIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:$packageName")
            )
            requestInstallPackagesLauncher.launch(permIntent)
            return "permission_requested"
        }
        pendingInstallApk = null
        launchPackageInstallerIntent(apkFile)
        return "launched"
    }

    private fun launchPackageInstallerIntent(apkFile: File) {
        val contentUri = FileProvider.getUriForFile(
            this,
            "$packageName.fileprovider",
            apkFile
        )
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(contentUri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        startActivity(installIntent)
    }

    private fun startOtaWatchdog() {
        appUpdateManager.startBootWatchdogIfNeeded {
            isPageLoaded = false
            webView?.apply {
                clearCache(true)
                loadUrl(START_ASSET_URL)
            }
        }
    }

    fun isNotificationsGranted(): Boolean {
        val appEnabled = NotificationManagerCompat.from(this).areNotificationsEnabled()
        if (!appEnabled) return false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
        }
        return true
    }

    fun isIgnoringBatteryOptimizations(): Boolean {
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
        return pm.isIgnoringBatteryOptimizations(packageName)
    }

    @SuppressLint("BatteryLife")
    fun requestIgnoreBatteryOptimizations() {
        if (isIgnoringBatteryOptimizations()) return
        runCatching {
            val intent = Intent(
                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:$packageName")
            )
            startActivity(intent)
        }.onFailure {
            runCatching {
                startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            }
        }
    }

    private fun canPromptForNotifications(): Boolean =
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED

    fun notificationSettingsOnly(): Boolean = notificationPrompt.settingsOnly(canPromptForNotifications())

    fun requestNotificationPermissionOrSettings() {
        when (notificationPrompt.begin(canPromptForNotifications(), isNotificationsGranted())) {
            NotificationPermissionPrompt.Action.IGNORE -> return
            NotificationPermissionPrompt.Action.SETTINGS -> openAppNotificationSettings()
            NotificationPermissionPrompt.Action.REQUEST -> {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    runCatching {
                        requestNotificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
                    }.onFailure {
                        notificationPrompt.finish(granted = false)
                        if (isPageLoaded) nativeBridge.emitAppResumed()
                    }
                }
            }
        }
    }

    private fun openAppNotificationSettings() {
        runCatching {
            val settingsIntent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
            }
            startActivity(settingsIntent)
        }.onFailure {
            runCatching {
                startActivity(
                    Intent(
                        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:$packageName")
                    )
                )
            }
        }
    }

    companion object {
        private const val START_ASSET_URL = "https://appassets.androidplatform.net/assets/www/index.html"
    }
}
