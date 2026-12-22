package com.boobox.reader

import android.annotation.SuppressLint
import android.graphics.Color
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.TypedValue
import android.view.Gravity
import android.view.InputDevice
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import org.json.JSONObject

/**
 * Android 端浏览器数据通道。
 *
 * 主应用 WebView 始终保持在本应用页面（不销毁前端 JS 上下文）；需要以真实浏览器上下文
 * 抓取站点数据时，通过主页面里的 JS 桥 __BBAndroidFetch 启动一个隐藏 WebView：
 *   1. 隐藏 WebView 先打开目标站点首页（同源上下文 + 共享系统 Cookie）；
 *   2. 在页面内执行 fetch（由 Rust 生成脚本），经 __BBNativeFetch 桥把结果交回 Kotlin；
 *   3. 若站点返回 Turnstile 人机验证门禁页：把门禁 HTML 写入隐藏 WebView、显示为验证叠层，
 *      在标准尺寸挂件上自动模拟触摸点击；用户也可以直接手动点。验证通过（页面重载或 Cookie 变化）后
 *      隐藏叠层并重试一次 fetch；
 *   4. 最终 payload 通过主页面回调 window.__bbAndroidFetchResult 交回 Rust 的 guard_fetch_result 命令。
 */
class AndroidBrowserBridge(private val activity: MainActivity) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private var mainWebView: WebView? = null
    private var overlay: FrameLayout? = null
    private var hidden: WebView? = null
    private var cancelButton: TextView? = null
    private var active: FetchTask? = null
    private var pollRunnable: Runnable? = null
    private var overallTimeout: Runnable? = null
    private var fetchTimeout: Runnable? = null

    private class FetchTask(
        val id: Long,
        val host: String,
        val origin: String,
        val fetchScript: String,
        val probeScript: String,
        val timeoutMs: Long,
    ) {
        var stage: String = "LOADING"
        var gateTried: Boolean = false
        var sawChallenge: Boolean = false
        var gateStarted: Long = 0L
        var lastClick: Long = 0L
        var attempts: Int = 0
        var baselineCookie: String = ""
        var originSawChallenge: Boolean = false
        var originClickStarted: Long = 0L
        var originLastClick: Long = 0L
        var originAttempts: Int = 0
    }

    private inner class MainJsInterface {
        @JavascriptInterface
        fun start(requestJson: String) {
            mainHandler.post { startRequest(requestJson) }
        }

        @JavascriptInterface
        fun cancel(id: Long) {
            mainHandler.post {
                val task = active
                if (task != null && task.id == id) {
                    finishError(task, "已取消浏览器请求")
                }
            }
        }
    }

    private inner class HiddenJsInterface(private val task: FetchTask) {
        @JavascriptInterface
        fun bridge(kind: String, json: String) {
            mainHandler.post {
                if (active === task) {
                    handleBridge(task, kind, json)
                }
            }
        }
    }

    fun attachMain(webView: WebView) {
        mainWebView = webView
        try {
            webView.addJavascriptInterface(MainJsInterface(), "__BBAndroidFetch")
        } catch (_: Throwable) {
        }
    }

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), activity.resources.displayMetrics).toInt()

    @SuppressLint("SetJavaScriptEnabled")
    private fun startRequest(requestJson: String) {
        val obj = try {
            JSONObject(requestJson)
        } catch (_: Throwable) {
            return
        }
        val id = obj.optLong("id", 0L)
        val host = obj.optString("host", "")
        val origin = obj.optString("origin", "")
        val fetchScript = obj.optString("fetchScript", "")
        val probeScript = obj.optString("probeScript", "")
        val timeoutMs = obj.optLong("timeoutMs", 45_000L)
        active?.let { cleanupOnly() }
        if (origin.isEmpty() || fetchScript.isEmpty()) {
            deliverError(id, "浏览器通道参数不完整")
            return
        }
        val task = FetchTask(id, host, origin, fetchScript, probeScript, timeoutMs)
        active = task
        try {
            if (obj.optBoolean("render")) {
                renderChapter(task)
                return
            }
            createHiddenWebView(task)
        } catch (e: Throwable) {
            finishError(task, "创建浏览器通道失败：${e.message ?: e.javaClass.simpleName}")
            return
        }
        armOverallTimeout(task, timeoutMs + 125_000L)
        // 初始首页加载兜底：若 onPageFinished 因异常未触发，超时后直接尝试 fetch
        mainHandler.postDelayed({
            if (active === task && task.stage == "LOADING") {
                evalFetch(task)
            }
        }, 15_000L)
        hidden?.loadUrl(task.origin)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun renderChapter(task: FetchTask) {
        val uri = Uri.parse(task.origin)
        if (uri.scheme !in listOf("https", "http") || uri.host == null || uri.userInfo != null) {
            finishError(task, "无效的章节地址")
            return
        }
        task.stage = "RENDER"
        // No JavaScript interface is exposed to chapter pages.
        val view = WebView(activity)
        hidden = view
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        val root = FrameLayout(activity)
        overlay = root
        root.visibility = View.INVISIBLE
        root.addView(view, -1, -1)
        activity.addContentView(root, ViewGroup.LayoutParams(-1, -1))
        var reason = "页面尚未就绪"
        val poll = object : Runnable {
            override fun run() {
                if (active !== task) return
                view.evaluateJavascript(task.fetchScript) { raw ->
                    if (active !== task) return@evaluateJavascript
                    val result = runCatching { JSONObject(raw) }.getOrNull()
                    if (result != null && result.has("ok")) {
                        result.put("id", task.id)
                        finishPayload(task, result)
                    } else {
                        reason = result?.optString("pending", reason) ?: reason
                        mainHandler.postDelayed(this, 250)
                    }
                }
            }
        }
        view.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(v: WebView, request: android.webkit.WebResourceRequest): Boolean {
                val target = request.url
                if (sameOrigin(uri, target)) return false
                if (request.isForMainFrame) {
                    finishError(task, "章节跳转到其他来源（${target.scheme}://${target.authority}），已停止读取")
                }
                return true
            }
            override fun onReceivedHttpError(v: WebView, request: android.webkit.WebResourceRequest, response: android.webkit.WebResourceResponse) {
                if (request.isForMainFrame) finishError(task, "动态章节 HTTP " + response.statusCode)
            }
        }
        overallTimeout = Runnable { finishError(task, "动态正文渲染超时：$reason") }
        mainHandler.postDelayed(overallTimeout!!, task.timeoutMs.coerceIn(1000L, 120000L))
        view.loadUrl(task.origin)
        mainHandler.postDelayed(poll, 250)
    }

    private fun sameOrigin(a: Uri, b: Uri): Boolean {
        if (!a.scheme.equals(b.scheme, ignoreCase = true) || a.host != b.host) return false
        val fallback = if (a.scheme.equals("https", ignoreCase = true)) 443 else 80
        return (a.port.takeIf { it >= 0 } ?: fallback) == (b.port.takeIf { it >= 0 } ?: fallback)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createHiddenWebView(task: FetchTask) {
        val root = FrameLayout(activity)
        root.setBackgroundColor(Color.WHITE)
        root.visibility = View.INVISIBLE

        val wv = WebView(activity)
        val settings = wv.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        // 不使用宽视口缩放，保证页面 CSS 像素与 WebView 视图像素只差一个屏幕密度，便于坐标点击
        settings.useWideViewPort = false
        settings.loadWithOverviewMode = false
        settings.javaScriptCanOpenWindowsAutomatically = false
        try {
            settings.setSupportZoom(false)
        } catch (_: Throwable) {
        }
        wv.setBackgroundColor(Color.WHITE)

        root.addView(wv, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        val btn = TextView(activity)
        btn.text = "✕ 取消验证"
        btn.setTextColor(Color.WHITE)
        btn.setBackgroundColor(0xAA000000.toInt())
        btn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
        btn.setPadding(dp(14), dp(9), dp(14), dp(9))
        btn.visibility = View.GONE
        btn.setOnClickListener { finishError(task, "已取消人机验证") }
        val blp = FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP or Gravity.END)
        blp.setMargins(0, dp(36), dp(14), 0)
        root.addView(btn, blp)

        activity.addContentView(root, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        overlay = root
        hidden = wv
        cancelButton = btn

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(wv, true)

        wv.addJavascriptInterface(HiddenJsInterface(task), "__BBNativeFetch")
        wv.webChromeClient = WebChromeClient()
        wv.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                mainHandler.post { onPageFinished(task, url ?: "") }
            }
        }
    }

    private fun onPageFinished(task: FetchTask, url: String) {
        if (active !== task) return
        if (url.startsWith("about:") || url.startsWith("data:")) return
        when (task.stage) {
            "LOADING", "RETRY" -> {
                // 等页面脚本与 Cloudflare 自动检查稳定后再检查首页状态
                mainHandler.postDelayed({
                    if (active === task && (task.stage == "LOADING" || task.stage == "RETRY")) {
                        checkOrigin(task)
                    }
                }, 700L)
            }
            "ORIGIN" -> {
                if (task.originSawChallenge) {
                    // 首页 Cloudflare 挑战自动重载完成
                    task.originSawChallenge = false
                    cancelButton?.visibility = View.GONE
                    overlay?.visibility = View.INVISIBLE
                    try {
                        CookieManager.getInstance().flush()
                    } catch (_: Throwable) {
                    }
                    mainHandler.postDelayed({
                        if (active === task && task.stage == "ORIGIN") evalFetch(task)
                    }, 800L)
                } else {
                    mainHandler.postDelayed({
                        if (active === task && task.stage == "ORIGIN") checkOrigin(task)
                    }, 600L)
                }
            }
            "GATE" -> {
                // 门禁页验证完成后 Turnstile 回调会 location.reload() 回到站点首页
                onGateVerified(task)
            }
        }
    }

    /** 先探测首页是否仍处于 Cloudflare 挑战页，确认通过后再执行 fetch。 */
    private fun checkOrigin(task: FetchTask) {
        if (active !== task) return
        val wv = hidden ?: return
        task.stage = "ORIGIN"
        injectShim(wv)
        wv.evaluateJavascript(task.probeScript, null)
        // 若探针没有上报挑战，兜底直接开始 fetch
        mainHandler.postDelayed({
            if (active === task && task.stage == "ORIGIN" && !task.originSawChallenge) {
                evalFetch(task)
            }
        }, 1200L)
    }

    private fun handleOriginProbe(task: FetchTask, probe: JSONObject) {
        val challenge = probe.optBoolean("challenge", false)
        val href = probe.optString("href", "")
        if (challenge) {
            task.originSawChallenge = true
            val root = overlay ?: return
            cancelButton?.visibility = View.VISIBLE
            root.visibility = View.VISIBLE
            root.bringToFront()
            if (task.originClickStarted == 0L) {
                reportVerificationWait(task, true)
                task.originClickStarted = System.currentTimeMillis()
                task.originLastClick = 0L
                task.originAttempts = 0
                task.gateStarted = task.originClickStarted
                task.baselineCookie = try {
                    CookieManager.getInstance().getCookie(task.origin) ?: ""
                } catch (_: Throwable) {
                    ""
                }
                startGatePolling(task)
            }
            val now = System.currentTimeMillis()
            val rect = probe.optJSONObject("rect")
            if (rect != null && task.originAttempts < 3 && now - task.originClickStarted > 5000L &&
                (task.originLastClick == 0L || now - task.originLastClick > 8000L)) {
                val w = rect.optDouble("w", 0.0)
                val h = rect.optDouble("h", 0.0)
                if (w in 180.0..420.0 && h in 45.0..110.0) {
                    tapRect(task, rect)
                    task.originAttempts += 1
                    task.originLastClick = now
                }
            }
            return
        }
        if (task.originSawChallenge && isLanded(task, href, false)) {
            onGateVerified(task)
        }
    }

    private fun evalFetch(task: FetchTask) {
        if (active !== task) return
        val wv = hidden ?: return
        task.stage = "FETCH"
        cancelFetchTimeout()
        injectShim(wv)
        wv.evaluateJavascript(task.fetchScript, null)
        val ft = Runnable {
            if (active === task && task.stage == "FETCH") {
                finishError(task, "浏览器通道请求超时")
            }
        }
        fetchTimeout = ft
        mainHandler.postDelayed(ft, task.timeoutMs)
    }

    private fun armOverallTimeout(task: FetchTask, delayMs: Long) {
        cancelOverallTimeout()
        val r = Runnable {
            if (active === task) {
                finishError(task, "浏览器通道获取超时")
            }
        }
        overallTimeout = r
        mainHandler.postDelayed(r, delayMs)
    }

    private fun cancelOverallTimeout() {
        overallTimeout?.let { mainHandler.removeCallbacks(it) }
        overallTimeout = null
    }

    private fun cancelFetchTimeout() {
        fetchTimeout?.let { mainHandler.removeCallbacks(it) }
        fetchTimeout = null
    }

    private fun stopPoll() {
        pollRunnable?.let { mainHandler.removeCallbacks(it) }
        pollRunnable = null
    }

    private fun injectShim(wv: WebView) {
        val shim = """(function(){try{var post=function(kind,payload){try{window.__BBNativeFetch.bridge(kind,JSON.stringify(payload||{}));}catch(e){}};window.__TAURI_INTERNALS__={invoke:function(cmd,args){try{if(cmd==='plugin:bbguard|guard_fetch_result'){post('fetch',args&&args.payload);}else if(cmd==='plugin:bbguard|guard_probe'){post('probe',args&&args.payload);}}catch(e){}return Promise.resolve();}};}catch(e){}})();"""
        wv.evaluateJavascript(shim, null)
    }

    private fun handleBridge(task: FetchTask, kind: String, json: String) {
        val obj = try {
            JSONObject(json)
        } catch (_: Throwable) {
            return
        }
        if (kind == "probe") {
            if (task.stage == "GATE") {
                handleGateProbe(task, obj)
            } else if (task.stage == "ORIGIN") {
                handleOriginProbe(task, obj)
            }
            return
        }
        if (kind != "fetch") {
            return
        }
        if (task.stage != "FETCH") return
        cancelFetchTimeout()
        if (!obj.optBoolean("ok", false)) {
            finishPayload(task, obj)
            return
        }
        val text = obj.optString("text", "")
        if (isSiteGate(text)) {
            if (!task.gateTried) {
                enterGate(task, text)
            } else {
                finishError(task, "站点人机验证未通过，请完成验证后重试")
            }
            return
        }
        finishPayload(task, obj)
    }

    private fun isSiteGate(text: String): Boolean {
        if (text.length > 60_000) return false
        val lower = text.lowercase()
        val turnstile = lower.contains("challenges.cloudflare.com/turnstile") ||
            lower.contains("cf-turnstile") ||
            lower.contains("onloadturnstilecallback")
        if (turnstile && (lower.contains("turnstile.render") ||
                lower.contains("onloadturnstilecallback") ||
                text.contains("verify.php") ||
                text.contains("#cfts"))) {
            return true
        }
        // Cloudflare 标准挑战页（Just a moment / Checking your browser 等）
        if (text.length > 200 && (lower.contains("just a moment") ||
                lower.contains("checking your browser") ||
                lower.contains("cf-chl") ||
                lower.contains("challenge-platform") ||
                lower.contains("cf_chl_opt"))) {
            return true
        }
        return false
    }

    private fun enterGate(task: FetchTask, gateHtml: String) {
        val wv = hidden ?: return
        val root = overlay ?: return
        task.gateTried = true
        reportVerificationWait(task, true)
        task.stage = "GATE"
        task.sawChallenge = false
        task.gateStarted = System.currentTimeMillis()
        task.lastClick = 0L
        task.attempts = 0
        task.baselineCookie = try {
            CookieManager.getInstance().getCookie(task.origin) ?: ""
        } catch (_: Throwable) {
            ""
        }
        cancelFetchTimeout()
        cancelButton?.visibility = View.VISIBLE
        root.visibility = View.VISIBLE
        root.bringToFront()

        val quoted = JSONObject.quote(gateHtml)
        val display = "(function(){try{document.open();document.write($quoted);document.close();window.scrollTo(0,0);}catch(e){}})();"
        wv.evaluateJavascript(display, null)
        mainHandler.postDelayed({
            if (active === task && task.stage == "GATE") {
                injectShim(wv)
                wv.evaluateJavascript(task.probeScript, null)
                startGatePolling(task)
            }
        }, 600L)
    }

    private fun startGatePolling(task: FetchTask) {
        stopPoll()
        val r = object : Runnable {
            override fun run() {
                val inGate = task.stage == "GATE"
                val inOrigin = task.stage == "ORIGIN" && task.originSawChallenge
                if (active !== task || (!inGate && !inOrigin)) return
                val wv = hidden ?: return
                val elapsed = System.currentTimeMillis() - task.gateStarted
                if (elapsed > 120_000L) {
                    finishError(task, "站点人机验证超时，请重试并完成验证")
                    return
                }
                injectShim(wv)
                wv.evaluateJavascript(task.probeScript, null)
                // Cookie 变化兜底：Turnstile 回调写入 Cookie 后即使重载失败也可视为通过
                if (task.sawChallenge && elapsed > 2500L) {
                    val now = try {
                        CookieManager.getInstance().getCookie(task.origin) ?: ""
                    } catch (_: Throwable) {
                        task.baselineCookie
                    }
                    if (now != task.baselineCookie) {
                        onGateVerified(task)
                        return
                    }
                }
                mainHandler.postDelayed(this, 500L)
            }
        }
        pollRunnable = r
        mainHandler.postDelayed(r, 500L)
    }

    private fun handleGateProbe(task: FetchTask, probe: JSONObject) {
        val challenge = probe.optBoolean("challenge", false)
        if (challenge) task.sawChallenge = true
        val href = probe.optString("href", "")
        val landed = isLanded(task, href, challenge)
        if (task.sawChallenge && landed) {
            onGateVerified(task)
            return
        }
        val now = System.currentTimeMillis()
        val rect = probe.optJSONObject("rect")
        if (challenge && rect != null && task.attempts < 3 &&
            now - task.gateStarted > 5000L &&
            (task.lastClick == 0L || now - task.lastClick > 8000L)
        ) {
            val w = rect.optDouble("w", 0.0)
            val h = rect.optDouble("h", 0.0)
            if (w in 180.0..420.0 && h in 45.0..110.0) {
                tapRect(task, rect)
                task.attempts += 1
                task.lastClick = now
            }
        }
    }

    private fun isLanded(task: FetchTask, href: String, challenge: Boolean): Boolean {
        if (challenge || href.isEmpty()) return false
        val uri = try {
            Uri.parse(href)
        } catch (_: Throwable) {
            return false
        }
        val h = (uri.host ?: "").lowercase()
        if (h.isEmpty()) return false
        val target = task.host.lowercase()
        return h == target || h.endsWith(".$target") || target.endsWith(".$h")
    }

    /** 在标准尺寸的 Turnstile 挂件左上复选框处模拟一次触摸（CSS 像素 → WebView 物理像素）。 */
    private fun tapRect(task: FetchTask, rect: JSONObject) {
        val wv = hidden ?: return
        try {
            val target: View = wv
            val density = activity.resources.displayMetrics.density
            val x = ((rect.optDouble("x", 0.0) + 30.0) * density).toFloat()
            val y = ((rect.optDouble("y", 0.0) + rect.optDouble("h", 65.0) / 2.0) * density).toFloat()
            val downTime = SystemClock.uptimeMillis()
            val down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, x, y, 0)
            val up = MotionEvent.obtain(downTime, downTime + 90L, MotionEvent.ACTION_UP, x, y, 0)
            down.source = InputDevice.SOURCE_TOUCHSCREEN
            up.source = InputDevice.SOURCE_TOUCHSCREEN
            target.dispatchTouchEvent(down)
            target.dispatchTouchEvent(up)
            down.recycle()
            up.recycle()
        } catch (_: Throwable) {
        }
    }

    private fun reportVerificationWait(task: FetchTask, waiting: Boolean) {
        deliverToMain(JSONObject().put("id", task.id).put("verificationWait", waiting))
    }

    private fun onGateVerified(task: FetchTask) {
        if (active !== task) return
        reportVerificationWait(task, false)
        if (task.stage == "ORIGIN") {
            stopPoll()
            task.originSawChallenge = false
            task.originClickStarted = 0L
            cancelButton?.visibility = View.GONE
            overlay?.visibility = View.INVISIBLE
            try {
                CookieManager.getInstance().flush()
            } catch (_: Throwable) {
            }
            mainHandler.postDelayed({
                if (active === task && task.stage == "ORIGIN") evalFetch(task)
            }, 900L)
            return
        }
        if (task.stage != "GATE") return
        stopPoll()
        task.stage = "RETRY"
        cancelButton?.visibility = View.GONE
        overlay?.visibility = View.INVISIBLE
        try {
            CookieManager.getInstance().flush()
        } catch (_: Throwable) {
        }
        val wv = hidden ?: return
        // 验证后统一重新加载站点首页（带上刚写入的 Cookie），再重试原始 fetch
        mainHandler.postDelayed({
            if (active === task && task.stage == "RETRY") {
                wv.loadUrl(task.origin)
            }
        }, 250L)
        mainHandler.postDelayed({
            if (active === task && task.stage == "RETRY") {
                evalFetch(task)
            }
        }, 3500L)
    }

    private fun finishError(task: FetchTask, message: String) {
        val p = JSONObject()
        p.put("id", task.id)
        p.put("ok", false)
        p.put("error", message)
        finishPayload(task, p)
    }

    private fun deliverError(id: Long, message: String) {
        val p = JSONObject()
        p.put("id", id)
        p.put("ok", false)
        p.put("error", message)
        deliverToMain(p)
    }

    private fun finishPayload(task: FetchTask, payload: JSONObject) {
        if (active !== task) return
        val id = payload.optLong("id", task.id)
        payload.put("id", id)
        cleanupOnly()
        deliverToMain(payload)
    }

    private fun deliverToMain(payload: JSONObject) {
        val wv = mainWebView ?: return
        val script = "(function(){try{var p=${payload.toString()};if(window.__bbAndroidFetchResult){window.__bbAndroidFetchResult(p.id,p);}}catch(e){}})();"
        wv.post { try { wv.evaluateJavascript(script, null) } catch (_: Throwable) {} }
    }

    private fun cleanupOnly() {
        stopPoll()
        cancelOverallTimeout()
        cancelFetchTimeout()
        active = null
        val root = overlay
        val wv = hidden
        overlay = null
        hidden = null
        cancelButton = null
        try {
            if (root != null) {
                root.removeAllViews()
                (root.parent as? ViewGroup)?.removeView(root)
            }
        } catch (_: Throwable) {
        }
        try {
            if (wv != null) {
                wv.stopLoading()
                wv.loadUrl("about:blank")
                wv.removeJavascriptInterface("__BBNativeFetch")
                wv.destroy()
            }
        } catch (_: Throwable) {
        }
    }
}
