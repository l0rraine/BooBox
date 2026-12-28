package com.boobox.reader

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.util.Log
import android.view.ActionMode
import android.view.KeyEvent
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : TauriActivity() {
  private var browserBridge: AndroidBrowserBridge? = null
  private var ttsBridge: SystemTtsBridge? = null
  @Volatile internal var listeningSurface: ListeningSurface? = null
    private set
  private var mainWebView: WebView? = null
  /** 朗读进行中：切后台/熄屏时不能让 WebView 暂停 JS（否则当前段播完就没人续下一段） */
  private var activityPaused = false
  @Volatile internal var spectrumForeground = false
    private set
  private var ttsKeepAlive: Boolean = false
  private var webAudioPlaying = false
  /** 后台任务队列运行期间：锁屏/切后台时仍保持 WebView、CPU 和前台服务运行。 */
  private var backgroundTaskKeepAlive: Boolean = false
  private var downloadingUpdate = false
  private var backgroundTaskWakeLock: PowerManager.WakeLock? = null
  /** 当前是否已在书架首页：此时关闭回调，让系统直接处理返回手势。 */
  private var backAtRoot = false
  private var networkCallback: android.net.ConnectivityManager.NetworkCallback? = null
  private var wifiConnected = false
  private var readerVisible = false
  private data class RefreshPreference(val modeId: Int, val rate: Float, val webRate: Float?)
  private var savedRefresh: RefreshPreference? = null

  @Volatile var readerTurning = false
    private set
  private var downX = 0f
  private var downY = 0f
  // 低刷切换时下一次 vsync 可能晚几十毫秒，先把起拖坐标交给 WebView。
  // 只在升频初段关闭输入合批，稳定后恢复 Android 的触摸重采样。
  private var earlyInput = false
  private val restoreInput = Runnable {
    if (earlyInput && Build.VERSION.SDK_INT >= 30) {
      earlyInput = false
      window.decorView.requestUnbufferedDispatch(android.view.InputDevice.SOURCE_CLASS_NONE)
    }
  }

  private fun finishEarlyInput() {
    if (!earlyInput) return
    window.decorView.removeCallbacks(restoreInput)
    restoreInput.run()
  }

  private val releaseRefresh = Runnable {
    readerTurning = false
    updateReaderRefreshRate()
  }

  private fun beginReaderRefresh() {
    window.decorView.removeCallbacks(releaseRefresh)
    if (!readerTurning) {
      readerTurning = true
      updateReaderRefreshRate()
    }
  }

  // 按下即预热。停住选字不会一直占用高刷，之后开始横拖可重新申请。
  override fun dispatchTouchEvent(event: android.view.MotionEvent): Boolean {
    if (readerVisible && !activityPaused) {
      val view = window.decorView
      when (event.actionMasked) {
        android.view.MotionEvent.ACTION_DOWN -> {
          downX = event.x
          downY = event.y
          if (!readerTurning && Build.VERSION.SDK_INT >= 30 && event.isFromSource(android.view.InputDevice.SOURCE_TOUCHSCREEN)) {
            earlyInput = true
            view.requestUnbufferedDispatch(android.view.InputDevice.SOURCE_CLASS_POINTER)
            view.postDelayed(restoreInput, 48L)
          }
          beginReaderRefresh()
          view.postDelayed(releaseRefresh, 350L)
        }
        android.view.MotionEvent.ACTION_MOVE -> {
          val dx = kotlin.math.abs(event.x - downX)
          if (dx > 2f || kotlin.math.abs(event.y - downY) > 2f) {
            beginReaderRefresh()
            view.postDelayed(releaseRefresh, 600L)
          }
        }
        android.view.MotionEvent.ACTION_UP, android.view.MotionEvent.ACTION_CANCEL -> if (readerTurning) {
          finishEarlyInput()
          view.removeCallbacks(releaseRefresh)
          view.postDelayed(releaseRefresh, 400L)
        }
      }
    }
    return super.dispatchTouchEvent(event)
  }
  @Suppress("DEPRECATION")
  private fun updateReaderRefreshRate() {
    try {
      val params = window.attributes
      if (!readerVisible || activityPaused || !readerTurning) {
        finishEarlyInput()
        window.decorView.removeCallbacks(releaseRefresh)
        if (!spectrumForeground && ttsKeepAlive) {
          if (savedRefresh == null) {
            val rate = if (Build.VERSION.SDK_INT >= 35) mainWebView?.requestedFrameRate else null
            savedRefresh = RefreshPreference(params.preferredDisplayModeId, params.preferredRefreshRate, rate)
          }
          params.preferredDisplayModeId = 0
          params.preferredRefreshRate = 1f
          window.attributes = params
          if (Build.VERSION.SDK_INT >= 35) mainWebView?.requestedFrameRate = 1f
          return
        }
        val previous = savedRefresh ?: return
        params.preferredRefreshRate = previous.rate
        params.preferredDisplayModeId = previous.modeId
        window.attributes = params
        if (Build.VERSION.SDK_INT >= 35 && previous.webRate != null) {
          mainWebView?.requestedFrameRate = previous.webRate
        }
        savedRefresh = null
        return
      }
      if (savedRefresh != null) return
      val screen = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) display ?: return
                   else windowManager.defaultDisplay
      val current = screen.mode
      val target = screen.supportedModes.asSequence()
        .filter { it.physicalWidth == current.physicalWidth && it.physicalHeight == current.physicalHeight }
        .filter { it.refreshRate.isFinite() && it.refreshRate > 60.5f }
        .maxByOrNull { it.refreshRate } ?: return
      val web = mainWebView
      val webRate = if (Build.VERSION.SDK_INT >= 35) web?.requestedFrameRate else null
      savedRefresh = RefreshPreference(params.preferredDisplayModeId, params.preferredRefreshRate, webRate)
      // 指定同分辨率、可无缝切换的模式。其余设备只提示期望帧率。
      val seamless = Build.VERSION.SDK_INT >= 31 && (current.modeId == target.modeId ||
        current.alternativeRefreshRates.any { kotlin.math.abs(it - target.refreshRate) < 0.5f })
      if (seamless) {
        params.preferredDisplayModeId = target.modeId
      } else {
        params.preferredRefreshRate = target.refreshRate
      }
      window.attributes = params
      if (Build.VERSION.SDK_INT >= 35) web?.requestedFrameRate = target.refreshRate
    } catch (e: RuntimeException) {
      Log.w("BooBox", "无法更新阅读窗口刷新率", e)
    }
  }

  /**
   * 阅读页选字时禁止系统自带的 ActionMode 工具条（复制/翻译等）：
   * 清空菜单并隐藏悬浮条，保留系统选区和拖动手柄，由页面内自绘工具条接管。
   */
  override fun onActionModeStarted(mode: ActionMode?) {
    super.onActionModeStarted(mode)
    if (mode == null || !readerVisible) return
    // 不能调用 invalidate()，否则 WebView 会立刻重新填充系统菜单。
    // 先清空并隐藏；系统可能在本次回调后再弹一次，下一帧再清一次兜底。
    val hide = Runnable {
      try {
        if (mode.menu.size() > 0) mode.menu.clear()
        mode.hide(0L)
      } catch (_: Throwable) {
      }
    }
    hide.run()
    mainWebView?.postDelayed(hide, 80L)
  }

  /**
   * 站内返回。非书架页交给前端按站内历史/页面层级返回；
   * 前端认为无路可退时，再交还系统（退出应用）。
   */
  private val backCallback = object : OnBackPressedCallback(true) {
    override fun handleOnBackPressed() {
      val webView = mainWebView
      if (webView == null) {
        handBackToSystem()
        return
      }
      webView.evaluateJavascript(
        "(function(){try{return window.__BBAndroidBack ? window.__BBAndroidBack() === true : false}catch(e){return false}})()"
      ) { result ->
        if (result != "true") handBackToSystem()
      }
    }
  }

  /**
   * WebView 默认会把 KEYCODE_BACK 当作自身历史后退直接消费，
   * 导致前端弹层返回拦截永远收不到事件。这里统一交给 onBackPressedDispatcher，
   * 由前端决定是关闭弹层还是后退一级页面。
   */
  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (event.keyCode == KeyEvent.KEYCODE_BACK) {
      if (event.action == KeyEvent.ACTION_UP && event.repeatCount == 0 && !event.isCanceled) {
        onBackPressedDispatcher.onBackPressed()
      }
      return true
    }
    return super.dispatchKeyEvent(event)
  }

  private fun handBackToSystem() {
    backCallback.isEnabled = false
    onBackPressedDispatcher.onBackPressed()
    backCallback.isEnabled = !backAtRoot
  }

  /**
   * 前端期望的状态栏状态。
   *
   * 默认 false（显示）。只有阅读页在用户打开「隐藏状态栏」后才会置 true，
   * 离开阅读页时由前端复位，所以书架、搜索等页面始终正常显示状态栏。
   */
  private var statusBarHidden: Boolean = false

  /**
   * 状态栏下方是否为浅色背景。
   *
   * edge-to-edge 下状态栏本身透明，颜色完全由 WebView 顶部留白区决定；
   * 图标明暗必须跟着这个背景走，否则深色图标压在深色留白上会彻底看不见（表现为“状态栏黑黑一条、什么都没有”）。
   */
  private var statusBarLightBackground: Boolean = false

  override fun onCreate(savedInstanceState: Bundle?) {
    browserBridge = AndroidBrowserBridge(this)
    ttsBridge = SystemTtsBridge(this)
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    onBackPressedDispatcher.addCallback(this, backCallback)
    // 背景延伸到屏幕顶部，文字和菜单由 WebView 按安全区域避让
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      window.attributes = window.attributes.apply {
        layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }
    applyStatusBar()
    preloadOnnxRuntime()
    registerWifiTrigger()
  }

  /**
   * 连上 WiFi 时通知前端检查一次云端同步。
   *
   * 只覆盖 App 存活期间——进程被杀后没有任何回调能救你，这是 Android 的现实。
   * 本地数据由前端 5 分钟轮询兜底，云端只是异地副本，不值得为它引入 WorkManager + 拉起 Activity。
   */
  private fun registerWifiTrigger() {
    try {
      val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as android.net.ConnectivityManager
      val request = android.net.NetworkRequest.Builder()
        .addTransportType(android.net.NetworkCapabilities.TRANSPORT_WIFI)
        .build()
      val callback = object : android.net.ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: android.net.Network) {
          wifiConnected = true
          runJs("(function(){try{window.__BBAndroidWifi&&window.__BBAndroidWifi()}catch(e){}})()")
        }
        override fun onLost(network: android.net.Network) {
          wifiConnected = false
        }
      }
      cm.registerNetworkCallback(request, callback)
      networkCallback = callback
    } catch (t: Throwable) {
      Log.w("BooBox", "WiFi 触发注册失败", t)
    }
  }

  private fun unregisterWifiTrigger() {
    try {
      val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as android.net.ConnectivityManager
      networkCallback?.let { cm.unregisterNetworkCallback(it) }
    } catch (_: Throwable) {
    }
    networkCallback = null
  }

  /**
   * 提前把 onnxruntime 装进进程。
   *
   * Rust 侧（ort 的 load-dynamic）在朗读时才 dlopen("libonnxruntime.so")，
   * 在部分机型/WebView 进程上这一步会长时间阻塞，表现为朗读一直停在「准备中」。
   * 这里由 Java 在启动时后台加载一次，之后 Rust 的 dlopen 命中已加载的库会立即返回。
   */
  private fun preloadOnnxRuntime() {
    Thread({
      val t0 = System.currentTimeMillis()
      try {
        System.loadLibrary("onnxruntime")
        Log.i("BooBoxTts", "onnxruntime preloaded in ${System.currentTimeMillis() - t0}ms")
      } catch (t: Throwable) {
        Log.w("BooBoxTts", "onnxruntime preload failed after ${System.currentTimeMillis() - t0}ms: $t")
      }
    }, "onnx-preload").start()
  }

  private fun updateForeground(focused: Boolean) {
    val foreground = focused && !activityPaused
    if (!foreground) readerTurning = false
    if (spectrumForeground != foreground) {
      spectrumForeground = foreground
      listeningSurface?.foreground(foreground)
      runJs("window.dispatchEvent(new Event('boobox-foreground'))")
    }
    updateReaderRefreshRate()
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    // 系统弹窗、下拉通知栏等会让状态栏重新出现，失焦回来后需要按当前期望状态再应用一次
    if (hasFocus) applyStatusBar()
    updateForeground(hasFocus)
  }

  /**
   * 朗读期间切后台或熄屏：
   * 1) WryActivity.onPause 会调用 mWebView.onPause() 冻结 JS，导致当前音频播完后
   *    onended 不触发、下一段不会合成。这里在朗读进行中立刻把 WebView 恢复运行。
   * 2) 播放服务持有 CPU 锁，后台由原生定期检查是否错过音频结束事件。
   */
  override fun onPause() {
    activityPaused = true
    updateForeground(false)
    schedulePlaybackCheck()
    if (backgroundTaskKeepAlive) acquireBackgroundTaskWakeLock()
    super.onPause()
    if (ttsKeepAlive || backgroundTaskKeepAlive || downloadingUpdate) {
      try {
        mainWebView?.resumeTimers()
        mainWebView?.onResume()
      } catch (_: Throwable) {
      }
    }
  }

  override fun onResume() {
    super.onResume()
    activityPaused = false
    updateForeground(hasWindowFocus())
    schedulePlaybackCheck()
    releaseBackgroundTaskWakeLock()
    if (ttsKeepAlive || backgroundTaskKeepAlive) {
      try {
        mainWebView?.resumeTimers()
        mainWebView?.onResume()
      } catch (_: Throwable) {
      }
    }
  }

  private fun setTtsKeepAlive(active: Boolean) {
    if (ttsKeepAlive == active) return
    ttsKeepAlive = active
    updateReaderRefreshRate()
    if (active) {
      ReadingService.command = { action ->
        runJs("window.dispatchEvent(new CustomEvent('boobox-media',{detail:'$action'}))")
      }
    } else {
      webAudioPlaying = false
      ReadingService.command = null
      ReadingService.publish(null)
    }
    val intent = Intent(this, ReadingService::class.java)
    try {
      if (!active) stopService(intent)
      else if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent)
      else startService(intent)
    } catch (e: RuntimeException) {
      Log.w("BooBox", "无法切换后台朗读服务", e)
    }
    schedulePlaybackCheck()
    if (active) {
      try {
        mainWebView?.resumeTimers()
        mainWebView?.onResume()
      } catch (_: Throwable) {
      }
    }
  }

  // 锁屏时 WebView 的定时器和 ended 回调都可能延迟。仅检查已结束的音频，不自动恢复暂停。
  private val playbackHandler = android.os.Handler(android.os.Looper.getMainLooper())
  private val playbackCheck = object : Runnable {
    override fun run() {
      if (!activityPaused || !ttsKeepAlive || !webAudioPlaying) return
      runJs("window.dispatchEvent(new Event('boobox-playback-check'))")
      playbackHandler.postDelayed(this, 4000L)
    }
  }

  private fun schedulePlaybackCheck() {
    playbackHandler.removeCallbacks(playbackCheck)
    if (activityPaused && ttsKeepAlive && webAudioPlaying) playbackHandler.postDelayed(playbackCheck, 4000L)
  }

  /**
   * 后台任务队列由前端统一管理。队列非空期间连续持有，不能在相邻任务之间释放：
   * 应用进入后台后无法再次启动前台服务。
   *
   * 与朗读一样：任务没有固定结束时间，第一次挂前台服务时持有无超时唤醒锁，
   * 由队列清空/App 退出时释放；不能用 dataSync 的 6 小时限额或 12 小时唤醒锁，
   * 否则正常运行中的长队列会被系统提前停掉。
   */
  private fun setBackgroundTaskKeepAlive(active: Boolean) {
    if (active && backgroundTaskKeepAlive == active) return
    backgroundTaskKeepAlive = active
    val intent = Intent(this, BackgroundTaskService::class.java)
    try {
      if (!active) stopService(intent)
      else if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent)
      else startService(intent)
    } catch (e: RuntimeException) {
      Log.w("BooBox", "无法切换后台任务保活服务", e)
    }
    if (active) {
      if (activityPaused) acquireBackgroundTaskWakeLock()
      try {
        mainWebView?.resumeTimers()
        mainWebView?.onResume()
      } catch (_: Throwable) {
      }
    } else {
      releaseBackgroundTaskWakeLock()
    }
  }

  private fun acquireBackgroundTaskWakeLock() {
    try {
      if (backgroundTaskWakeLock?.isHeld == true) return
      val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
      val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "BooBox:background-task")
      lock.setReferenceCounted(false)
      lock.acquire()
      backgroundTaskWakeLock = lock
    } catch (_: Throwable) {
    }
  }

  private fun releaseBackgroundTaskWakeLock() {
    try {
      if (backgroundTaskWakeLock?.isHeld == true) backgroundTaskWakeLock?.release()
    } catch (_: Throwable) {
    }
    backgroundTaskWakeLock = null
  }

  /**
   * 前端通过 window.__BBAndroidUi 调用。
   *
   * 只负责显隐 + 上报高度：WebView 铺满全屏（edge-to-edge）后状态栏会直接压在内容上，
   * 而 Tauri 的 Android WebView 里 env(safe-area-inset-top) 恒为 0，前端拿不到安全区高度，
   * 所以由原生把高度报给前端，前端统一在根节点留白。
   */
  private fun updateMessage(message: String) {
    runOnUiThread { android.widget.Toast.makeText(this, message, android.widget.Toast.LENGTH_LONG).show() }
  }

  @Suppress("DEPRECATION")
  private fun installVerifiedUpdate() {
    val file = java.io.File(cacheDir, "updates/BooBox-update.apk")
    Thread {
      try {
        val flags = android.content.pm.PackageManager.GET_SIGNATURES
        val installed = packageManager.getPackageInfo(packageName, flags)
        val next = packageManager.getPackageArchiveInfo(file.absolutePath, flags)
        if (next == null || next.packageName != packageName || next.versionCode <= installed.versionCode ||
            next.signatures.isNullOrEmpty() || !next.signatures.contentEquals(installed.signatures)) {
          updateMessage("安装包版本或签名不匹配，请重新下载")
          return@Thread
        }
        runOnUiThread {
          try {
            // 交给系统安装器处理未知来源权限：Android 17 QPR2 起会在安装流程中
            // 内嵌「仅限这一次 / 始终允许 / 不允许」弹窗；旧版系统也会由安装器
            // 引导授权。不要提前跳到设置页，否则会绕过系统弹窗。
            val uri = androidx.core.content.FileProvider.getUriForFile(this, "$packageName.fileprovider", file)
            startActivity(Intent(Intent.ACTION_VIEW)
              .setDataAndType(uri, "application/vnd.android.package-archive")
              .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
          } catch (_: Exception) {
            updateMessage("无法启动系统安装程序")
          }
        }
      } catch (_: Exception) {
        updateMessage("无法验证安装包，请重新下载")
      }
    }.start()
  }

  private fun removeListeningSurface() {
    val view = listeningSurface ?: return
    listeningSurface = null
    (view.parent as? android.view.ViewGroup)?.removeView(view)
    view.close()
  }

  private inner class UiJsInterface {
    @JavascriptInterface
    fun listeningBall(state: String) {
      runOnUiThread {
        if (state.isEmpty()) { removeListeningSurface(); return@runOnUiThread }
        val web = mainWebView ?: return@runOnUiThread
        if (android.net.Uri.parse(web.url ?: return@runOnUiThread).host != "tauri.localhost") return@runOnUiThread
        try {
          val parent = findViewById<android.view.ViewGroup>(android.R.id.content)
          val view = listeningSurface ?: ListeningSurface(this@MainActivity).also {
            it.foreground(spectrumForeground)
            listeningSurface = it
            parent.addView(it, 1, 1)
          }
          view.update(org.json.JSONObject(state), parent, web)
        } catch (error: Exception) {
          Log.w("BooBox", "悬浮球回退到网页绘制", error)
          removeListeningSurface()
          runJs("window.dispatchEvent(new Event('boobox-ball-error'))")
        }
      }
    }

    @JavascriptInterface
    fun listeningCover(data: String) {
      if (data.length <= 200000) runOnUiThread { listeningSurface?.cover(data) }
    }

    @JavascriptInterface
    fun listeningLevels(data: String, seconds: Double) {
      if (data.length <= 2000000) runOnUiThread { listeningSurface?.levels(data, seconds) }
    }

    @JavascriptInterface
    fun listeningTime(seconds: Double, playing: Boolean) {
      runOnUiThread { listeningSurface?.sync(seconds, playing) }
    }

    @JavascriptInterface
    fun setUpdateActive(active: Boolean) {
      runOnUiThread {
        val origin = android.net.Uri.parse(mainWebView?.url ?: return@runOnUiThread)
        if (origin.host != "tauri.localhost") return@runOnUiThread
        val intent = Intent(this@MainActivity, UpdateService::class.java)
        try {
          if (!active) stopService(intent)
          else if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent)
          else startService(intent)
          downloadingUpdate = active
          if (!active && activityPaused && !ttsKeepAlive && !backgroundTaskKeepAlive) mainWebView?.onPause()
        } catch (e: Exception) {
          Log.w("BooBoxUi", "Update service unavailable", e)
        }
      }
    }

    @JavascriptInterface
    fun installUpdate() {
      runOnUiThread {
        val origin = android.net.Uri.parse(mainWebView?.url ?: return@runOnUiThread)
        if (origin.host == "tauri.localhost") installVerifiedUpdate()
      }
    }

    @JavascriptInterface
    fun setStatusBarHidden(hidden: Boolean) {
      runOnUiThread {
        statusBarHidden = hidden
        applyStatusBar()
      }
    }

    /** 状态栏下方背景是否为浅色：决定图标用深色还是浅色。 */
    @JavascriptInterface
    fun setStatusBarLightBackground(light: Boolean) {
      runOnUiThread {
        statusBarLightBackground = light
        applyStatusBar()
      }
    }

    /** 状态栏高度（物理像素）。前端按 devicePixelRatio 换算成 CSS 像素。 */
    @JavascriptInterface
    fun statusBarHeight(): Int = statusBarHeightPx()

    @JavascriptInterface
    fun publishListening(title: String, chapter: String, playing: Boolean, previous: Boolean, next: Boolean, systemTts: Boolean) {
      runOnUiThread {
        if (!ttsKeepAlive || android.net.Uri.parse(mainWebView?.url ?: return@runOnUiThread).host != "tauri.localhost") return@runOnUiThread
        webAudioPlaying = playing && !systemTts
        schedulePlaybackCheck()
        ReadingService.publish(ReadingService.Track(title, chapter, playing, previous, next, systemTts))
      }
    }

    /** 朗读开始/停止时由前端通知：期间保持 WebView 运行并持有 WakeLock。 */
    @JavascriptInterface
    fun setTtsKeepAlive(active: Boolean) {
      runOnUiThread { this@MainActivity.setTtsKeepAlive(active) }
    }

    /** 后台任务队列开始/清空时由前端通知，期间允许锁屏继续执行。 */
    @JavascriptInterface
    fun setBackgroundTaskKeepAlive(active: Boolean) {
      runOnUiThread {
        val origin = android.net.Uri.parse(mainWebView?.url ?: return@runOnUiThread)
        if (origin.host != "tauri.localhost") return@runOnUiThread
        this@MainActivity.setBackgroundTaskKeepAlive(active)
      }
    }

    /** 更新常驻通知里的当前任务、进度和阶段。 */
    @JavascriptInterface
    fun updateBackgroundTaskStatus(title: String, detail: String, done: Int, total: Int) {
      runOnUiThread {
        val origin = android.net.Uri.parse(mainWebView?.url ?: return@runOnUiThread)
        if (origin.host != "tauri.localhost") return@runOnUiThread
        BackgroundTaskService.update(this@MainActivity, title, detail, done, total)
      }
    }

    /** 用系统浏览器打开外部链接（只接受 http/https，且只允许主页面调用）。 */
    @JavascriptInterface
    fun openUrl(url: String) {
      runOnUiThread {
        try {
          val uri = android.net.Uri.parse(url)
          val scheme = uri.scheme?.lowercase()
          if (scheme != "http" && scheme != "https") return@runOnUiThread
          val origin = android.net.Uri.parse(mainWebView?.url ?: return@runOnUiThread)
          if (origin.host != "tauri.localhost") return@runOnUiThread
          startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: Exception) {
          Log.w("BooBoxUi", "openUrl failed", e)
        }
      }
    }

    /** 由前端路由通知：书架首页由系统处理返回，其余页面由站内逐级返回。 */
    @JavascriptInterface
    fun setBackAtRoot(atRoot: Boolean) {
      runOnUiThread {
        backAtRoot = atRoot
        backCallback.isEnabled = !atRoot
      }
    }

    /** 当前是否连着 WiFi。连 WiFi 时自动同步不受「使用流量自动同步」开关限制。 */
    @JavascriptInterface
    fun isWifiConnected(): Boolean = wifiConnected

    @JavascriptInterface
    fun isSpectrumForeground(): Boolean = spectrumForeground

    @JavascriptInterface
    fun requestPageRefresh() {
      runOnUiThread {
        if (!readerVisible || activityPaused || !hasWindowFocus()) return@runOnUiThread
        beginReaderRefresh()
        window.decorView.postDelayed(releaseRefresh, 400L)
      }
    }

    @JavascriptInterface
    fun setReaderVisible(active: Boolean) {
      runOnUiThread {
        readerVisible = active
        if (!active) readerTurning = false
        updateReaderRefreshRate()
      }
    }
  }

  /** 按 [statusBarHidden] 应用状态栏显隐。隐藏后仍可下拉临时唤出，松开后自动收回。 */
  private fun applyStatusBar() {
    val controller = WindowCompat.getInsetsController(window, window.decorView)
    // 图标明暗跟背景走：浅色背景 → 深色图标；深色背景 → 浅色图标
    controller.isAppearanceLightStatusBars = statusBarLightBackground
    controller.isAppearanceLightNavigationBars = statusBarLightBackground
    if (statusBarHidden) {
      controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      controller.hide(WindowInsetsCompat.Type.statusBars())
    } else {
      controller.show(WindowInsetsCompat.Type.statusBars())
    }
  }

  /**
   * 状态栏高度（物理像素）。
   *
   * 优先取当前窗口 insets；edge-to-edge 下 insets 可能已被消费或尚未派发，
   * 所以退回系统 `status_bar_height` 资源——这个值在所有 ROM 上都稳定可读。
   */
  private fun statusBarHeightPx(): Int {
    val wv = mainWebView
    if (wv != null) {
      val fromInsets = ViewCompat.getRootWindowInsets(wv)
        ?.getInsets(WindowInsetsCompat.Type.statusBars() or WindowInsetsCompat.Type.displayCutout())
        ?.top ?: 0
      if (fromInsets > 0) return fromInsets
    }
    val id = resources.getIdentifier("status_bar_height", "dimen", "android")
    val fallback = if (id > 0) resources.getDimensionPixelSize(id) else 0
    Log.i("BooBoxUi", "statusBarHeight=$fallback (res id=$id)")
    return fallback
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    mainWebView = webView
    // Wry 的 setWebView 刚注册了一个「WebView 历史后退」的 OnBackPressedCallback。
    // OnBackPressedDispatcher 按后注册先执行，它排在我们 onCreate 注册的 backCallback
    // 前面，Android 15+/预测性返回 会绕过前端拦截器直接 WebView.goBack()（半高弹层
    // 一点返回就退回书架）。把 backCallback 重新挂到栈顶，让系统返回统一先走前端。
    backCallback.remove()
    onBackPressedDispatcher.addCallback(this, backCallback)
    browserBridge?.attachMain(webView)
    try {
      webView.addJavascriptInterface(UiJsInterface(), "__BBAndroidUi")
    } catch (_: Throwable) {
    }
    // 朗读需要「一段播完自动播下一段」，没有用户手势的那种 play() 会被默认策略拦掉
    try {
      webView.settings.mediaPlaybackRequiresUserGesture = false
    } catch (_: Throwable) {
    }

    try {
      ttsBridge?.let { webView.addJavascriptInterface(it, "__BBTts") }
    } catch (_: Throwable) {
    }
  }

  /** 在主 WebView 里执行一段 JS（在 UI 线程排队）。原生回调前端统一走这里。 */
  fun runJs(script: String) {
    val wv = mainWebView ?: return
    wv.post {
      try {
        wv.evaluateJavascript(script, null)
      } catch (_: Throwable) {
      }
    }
  }

  override fun onDestroy() {
    removeListeningSurface()
    unregisterWifiTrigger()
    setTtsKeepAlive(false)
    setBackgroundTaskKeepAlive(false)
    try {
      ttsBridge?.shutdown()
    } catch (_: Throwable) {
    }
    super.onDestroy()
  }
}
