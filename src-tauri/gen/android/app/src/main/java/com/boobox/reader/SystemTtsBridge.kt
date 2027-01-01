package com.boobox.reader

import android.content.Intent
import android.media.AudioAttributes
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import android.webkit.JavascriptInterface
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

/**
 * Android 系统 TTS 桥（window.__BBTts）。
 *
 * 前端把系统引擎当成一个和 hojo40 / mimo 并列的朗读方式：只负责「这一句从哪开始念」，
 * 合成与播放全部交给系统 [TextToSpeech]。所有 TTS 对象只在主线程上碰；JS bridge 线程
 * 调进来的方法一律 post 到主线程执行。
 *
 * 对前端暴露：
 *   - info()                          → 当前状态快照 JSON（ready / error / engine / voices）
 *   - speak(id, text, voice, rate, offset) → 开始朗读；offset 为从该字符位置续读
 *   - stop()                          → 停止当前朗读（pause / 切歌都走它）
 *   - offsetOf(id)                    → 该句最近一次 onRangeStart 的字位（暂停续读用）
 * 朗读进度通过 window.__bbTtsEvent({id,type:"start"|"done"|"error",message?}) 回推。
 */
class SystemTtsBridge(private val activity: MainActivity) {
    private val main = Handler(Looper.getMainLooper())
    private var tts: TextToSpeech? = null

    @Volatile private var spectrumEnabled = false

    @JavascriptInterface
    fun setSpectrumEnabled(enabled: Boolean) {
        spectrumEnabled = enabled
    }

    @Volatile private var ready = false
    @Volatile private var initError: String? = null
    @Volatile private var infoCache: String = ""
    @Volatile private var speakingId: String? = null
    private data class Speech(val id: String, val text: String, val voice: String, val rate: Float, val pitch: Float)
    private val pending = java.util.ArrayDeque<Speech>()
    private var submitted = 0
    private var active: Speech? = null

    // Keep several utterances inside the system engine, including while JS is suspended.
    private fun fillQueue() {
        val engine = tts ?: return
        while (submitted < 4 && submitted < pending.size) {
            val next = pending.elementAt(submitted)
            val status = try {
                engine.speak(next.text, TextToSpeech.QUEUE_ADD, Bundle(), next.id)
            } catch (_: RuntimeException) { TextToSpeech.ERROR }
            if (status != TextToSpeech.SUCCESS) break
            submitted++
        }
    }

    /** 同一时间只保留一个初始化流程；初始化是异步的，期间来的请求先排队 */
    private var initStarted = false
    private val initWaiters = ArrayList<(Boolean) -> Unit>()

    /** 每个 utterance 当前的续读位置（原文字符下标，UTF-16，与 JS 一致） */
    private val offsets = ConcurrentHashMap<String, Int>()
    /** 每个 utterance 送进引擎时截掉的前缀长度（speak 的 offset 参数） */
    private val baseOffsets = ConcurrentHashMap<String, Int>()

    /** 已经给前端报过 start 的 utterance（onRangeStart 兜底只补报一次） */
    @Volatile private var startedId: String? = null
    private val progressListener = object : UtteranceProgressListener() {
        override fun onAudioAvailable(utteranceId: String?, audio: ByteArray?) {
            if (utteranceId == null || audio == null || audio.isEmpty() || speakingId == null) return
            // 后台/锁屏时也交给原生频谱累积帧（只缓存不绘制），回到前台后按原句时间轴无缝续画。
            activity.listeningSurface?.pcm(utteranceId, audio)
            // 网页频谱回退路径只在可见时接收事件，后台不向 WebView 推音频。
            if (!activity.spectrumForeground || !spectrumEnabled || activity.readerTurning) return
            val obj = JSONObject()
            obj.put("id", utteranceId)
            obj.put("type", "audio")
            obj.put("data", android.util.Base64.encodeToString(audio, android.util.Base64.NO_WRAP))
            activity.runJs("(function(){try{if(window.__bbTtsEvent){window.__bbTtsEvent(${obj.toString()});}}catch(e){}})();")
        }
        override fun onStart(utteranceId: String?) {
            main.post {
                if (utteranceId != null && utteranceId == speakingId && startedId != utteranceId) {
                    startedId = utteranceId
                    emitEvent("start", utteranceId, null)
                }
            }
        }

        override fun onDone(utteranceId: String?) {
            main.post {
                if (utteranceId != null && utteranceId == speakingId) {
                    val next = pending.pollFirst()
                    if (next == null) {
                        speakingId = null
                        active = null
                        emitEvent("done", utteranceId, null)
                    } else {
                        offsets.remove(utteranceId)
                        baseOffsets.remove(utteranceId)
                        if (submitted > 0) {
                            submitted--
                            speakingId = next.id
                            active = next
                            startedId = null
                            fillQueue()
                        } else {
                            doSpeak(next.id, next.text, next.voice, next.rate, 0, next.pitch)
                        }
                    }
                }
            }
        }

        @Deprecated("Deprecated in Java")
        override fun onError(utteranceId: String?) {
            onError(utteranceId, TextToSpeech.ERROR)
        }

        override fun onError(utteranceId: String?, errorCode: Int) {
            main.post {
                if (utteranceId != null && utteranceId == speakingId) {
                    speakingId = null
                    emitEvent("error", utteranceId, describeError(errorCode))
                }
            }
        }

        override fun onStop(utteranceId: String?, interrupted: Boolean) {
            main.post {
                val current = active ?: return@post
                // Explicit pause/stop/seek already invalidated the old id.
                if (utteranceId != current.id || speakingId != current.id) return@post
                // 不同引擎不一定提供字位。自动重试可能重念整句，或在来电期间抢回焦点。
                speakingId = null
                pending.clear()
                submitted = 0
                emitEvent("interrupted", current.id, null)
            }
        }

        override fun onRangeStart(utteranceId: String?, start: Int, end: Int, frame: Int) {
            if (utteranceId != null && start >= 0) {
                val base = baseOffsets[utteranceId] ?: 0
                offsets[utteranceId] = base + start
                // 有的引擎不回调 onStart 却会回调 onRangeStart：拿它兜底补一次 start，
                // 免得前端看门狗把正在念的句子当成「没响应」
                if (startedId != utteranceId) {
                    main.post {
                        if (utteranceId == speakingId && startedId != utteranceId) {
                            startedId = utteranceId
                            emitEvent("start", utteranceId, null)
                        }
                    }
                }
            }
        }
    }

    init {
        infoCache = buildInfoJson()
    }

    // ------------------------------------------------------------ 初始化

    /** 在主线程上确保 TTS 已开始初始化；已失败时不自动重试（下次打开弹窗会重新触发） */
    private fun ensureInit(cb: (Boolean) -> Unit) {
        if (ready) {
            cb(true)
            return
        }
        if (initError != null) {
            cb(false)
            return
        }
        if (tts == null) {
            initStarted = true
            try {
                tts = TextToSpeech(activity.applicationContext) { status ->
                    main.post { onInitResult(status) }
                }
            } catch (t: Throwable) {
                initStarted = false
                initError = "创建系统 TTS 失败：${t.message ?: t.javaClass.simpleName}"
                infoCache = buildInfoJson()
                cb(false)
                return
            }
            main.postDelayed({
                if (!ready && initError == null && initStarted) {
                    initError = "系统 TTS 引擎初始化超时（10 秒无响应）。请在系统设置里检查「文字转语音」引擎是否已启用。"
                    // 释放半初始化的对象，下次 retry() 才能重新绑定
                    try {
                        tts?.shutdown()
                    } catch (_: Throwable) {
                    }
                    tts = null
                    initStarted = false
                    infoCache = buildInfoJson()
                    flushWaiters(false)
                }
            }, INIT_TIMEOUT_MS)
        }
        initWaiters.add(cb)
    }

    private fun onInitResult(status: Int) {
        Log.i("BooBoxTts", "system tts onInit status=$status")
        if (status == TextToSpeech.SUCCESS && tts != null) {
            ready = true
            initError = null
            try {
                tts?.setOnUtteranceProgressListener(progressListener)
            } catch (_: Throwable) {
            }
        } else {
            ready = false
            initError = if (status == TextToSpeech.ERROR) {
                "设备上没有可用的系统文字转语音引擎（或引擎初始化失败）。可在系统设置 → 文字转语音 中安装/启用引擎后再试。"
            } else {
                "系统 TTS 引擎初始化失败（status=$status）"
            }
            try {
                tts?.shutdown()
            } catch (_: Throwable) {
            }
            tts = null
            initStarted = false
        }
        infoCache = buildInfoJson()
        flushWaiters(ready)
    }

    private fun flushWaiters(ok: Boolean) {
        if (initWaiters.isEmpty()) return
        val list = initWaiters.toList()
        initWaiters.clear()
        list.forEach { runCatching { it(ok) } }
    }

    // ------------------------------------------------------------ JS 接口

    @JavascriptInterface
    fun info(): String {
        main.post {
            if (!ready && initError == null && tts == null && !initStarted) {
                ensureInit { }
            }
            infoCache = buildInfoJson()
        }
        return infoCache
    }

    /**
     * 重新尝试初始化（上次失败后用户可能刚装了引擎/语音数据）。
     * 只在「没有进行中的初始化」时生效；JS 在打开朗读方式弹窗时调用。
     */
    @JavascriptInterface
    fun retry() {
        main.post {
            if (ready || initStarted) return@post
            initError = null
            if (tts == null) ensureInit { }
            infoCache = buildInfoJson()
        }
    }

    @JavascriptInterface
    fun speak(id: String, text: String, voice: String, rate: Float, offset: Int, pitch: Float) {
        main.post {
            pending.clear()
            submitted = 0
            doSpeak(id, text, voice, rate, offset, pitch)
        }
    }

    @JavascriptInterface
    fun drainQueue(id: String) {
        main.post {
            // 已提交给引擎的语句自然播完，未提交部分交回 JS 按新设置准备。
            if (speakingId?.substringBefore(":") == id) {
                while (pending.size > submitted) pending.removeLast()
            }
        }
    }

    @JavascriptInterface
    fun speakChapter(id: String, texts: String, voice: String, rate: Float, offset: Int, pitch: Float) {
        val lines = try { JSONArray(texts) } catch (_: Exception) { return }
        val queue = (1 until lines.length()).map { i ->
            Speech("$id:$i", lines.optString(i), voice, rate, pitch)
        }
        main.post {
            pending.clear()
            pending.addAll(queue)
            submitted = 0
            doSpeak(id, lines.optString(0), voice, rate, offset, pitch)
        }
    }

    @JavascriptInterface
    fun stop() {
        main.post {
            pending.clear()
            submitted = 0
            active = null
            speakingId = null
            try {
                tts?.stop()
            } catch (_: Throwable) {
            }
        }
    }

    @JavascriptInterface
    fun offsetOf(id: String): Int = offsets[id] ?: 0

    /** 打开系统的「文字转语音输出」设置页（引擎选择、语音数据下载、语速都在那里）。 */
    @JavascriptInterface
    fun openSettings() {
        main.post {
            val candidates = listOf(
                Intent("com.android.settings.TTS_SETTINGS"),
                Intent(android.provider.Settings.ACTION_SETTINGS),
            )
            for (intent in candidates) {
                try {
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    activity.startActivity(intent)
                    return@post
                } catch (e: Throwable) {
                    Log.w("BooBoxTts", "openSettings failed for ${intent.action}: $e")
                }
            }
        }
    }

    /** 退出时释放引擎（由 MainActivity.onDestroy 调用） */
    fun shutdown() {
        main.post {
            speakingId = null
            ready = false
            try {
                tts?.stop()
                tts?.shutdown()
            } catch (_: Throwable) {
            }
            tts = null
        }
    }

    // ------------------------------------------------------------ 朗读

    private fun doSpeak(id: String, text: String, voice: String, rate: Float, offset: Int, pitch: Float) {
        val t = tts
        if (!ready || t == null) {
            if (initError != null) {
                emitEvent("error", id, initError ?: "系统 TTS 不可用")
                return
            }
            // 本次进程里还没绑定过引擎（比如直接在阅读页点「朗读」，没开过选择弹窗）：
            // 先初始化，好了再把这一句补念出来；期间被 stop / 新句取代就放弃
            speakingId = id
            ensureInit { ok ->
                if (speakingId != id) return@ensureInit
                if (ok) {
                    doSpeak(id, text, voice, rate, offset, pitch)
                } else {
                    speakingId = null
                    emitEvent("error", id, initError ?: "系统 TTS 引擎初始化失败")
                }
            }
            return
        }
        if (text.isEmpty()) {
            emitEvent("error", id, "没有可朗读的文字")
            return
        }
        speakingId = id
        active = Speech(id, text, voice, rate, pitch)
        startedId = null
        try {
            t.setAudioAttributes(AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        } catch (_: RuntimeException) { }
        if (offsets.size > 64) {
            offsets.clear()
            baseOffsets.clear()
        }
        val safeOffset = if (offset in 0 until text.length) offset else 0
        baseOffsets[id] = safeOffset
        offsets[id] = safeOffset

        try {
            t.setSpeechRate(rate.coerceIn(0.3f, 3.0f))
        } catch (_: Throwable) {
        }
        try {
            t.setPitch(pitch.coerceIn(0.3f, 2.5f))
        } catch (_: Throwable) {
        }

        if (voice.isNotEmpty()) {
            val v = try {
                t.voices?.firstOrNull { it.name == voice }
            } catch (_: Throwable) {
                null
            }
            if (v != null) {
                val r = try {
                    t.setVoice(v)
                } catch (_: Throwable) {
                    TextToSpeech.ERROR
                }
                if (r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED) {
                    speakingId = null
                    emitEvent(
                        "error",
                        id,
                        if (r == TextToSpeech.LANG_MISSING_DATA) {
                            "音色「$voice」的语音数据尚未安装，请在系统「文字转语音」设置里下载该语音数据，或换一个音色。"
                        } else {
                            "系统 TTS 引擎不支持音色「$voice」。"
                        },
                    )
                    return
                }
            }
            // 找不到同名音色（如更换了引擎）就沿用引擎当前音色
        } else {
            // 没指定音色：确保引擎切到中文（不同引擎认的中文标签不一样，见 ensureChineseVoice）
            val err = ensureChineseVoice(t)
            if (err != null) {
                speakingId = null
                emitEvent("error", id, err)
                return
            }
        }

        val params = Bundle()
        params.putString(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, id)
        val spoken = if (safeOffset > 0 && safeOffset < text.length) text.substring(safeOffset) else text
        val r = try {
            t.speak(spoken, TextToSpeech.QUEUE_FLUSH, params, id)
        } catch (_: Throwable) {
            TextToSpeech.ERROR
        }
        if (r == TextToSpeech.SUCCESS) {
            fillQueue()
        } else {
            speakingId = null
            emitEvent("error", id, "系统 TTS 拒绝了朗读请求（code=$r）")
        }
    }

    // ------------------------------------------------------------ 中文语言/音色选择

    /**
     * 把引擎切到中文。返回 null 表示成功，否则返回给用户看的错误说明。
     *
     * 各引擎对「中文」的标识不一致：
     *  - Google TTS 等用 zh-CN（框架里 Locale.getLanguage() 就是 zh）；
     *  - eSpeak NG 的普通话音色语言码是 cmn（Locale.SIMPLIFIED_CHINESE 传进去会被判不支持）。
     * 所以先看引擎报告的音色表里有没有中文音色，没有就逐个尝试常见中文标签。
     */
    private fun ensureChineseVoice(t: TextToSpeech): String? {
        val cur = try {
            t.voice
        } catch (_: Throwable) {
            null
        }
        if (cur != null && isChinese(cur.locale)) return null

        // 1) 引擎报告过音色：优先挑本地（离线）中文音色，质量高的排前面
        val all = try {
            t.voices?.filterNotNull() ?: emptyList()
        } catch (_: Throwable) {
            emptyList()
        }
        val zh = all
            .filter { isChinese(it.locale) && !it.isNetworkConnectionRequired }
            .sortedWith(compareBy<Voice>({ chineseRank(it.locale) }, { -it.quality }))
            .ifEmpty { all.filter { isChinese(it.locale) }.sortedWith(compareBy<Voice>({ chineseRank(it.locale) }, { -it.quality })) }
        for (v in zh) {
            val r = try {
                t.setVoice(v)
            } catch (_: Throwable) {
                TextToSpeech.ERROR
            }
            Log.i("BooBoxTts", "setVoice(${v.name}, ${v.locale.toLanguageTag()}) -> $r")
            if (r == TextToSpeech.SUCCESS) return null
        }

        // 2) 没报告音色（如 eSpeak NG 1.52）：逐个尝试中文语言标签
        val tags = listOf("zh-CN", "cmn-CN", "cmn", "zh", "yue-CN")
        var last = "无可用候选"
        for (tag in tags) {
            val loc = if (tag == "zh") Locale.CHINESE else Locale.forLanguageTag(tag)
            val r = try {
                t.setLanguage(loc)
            } catch (_: Throwable) {
                TextToSpeech.ERROR
            }
            Log.i("BooBoxTts", "setLanguage($tag) -> $r")
            if (r >= TextToSpeech.LANG_AVAILABLE) return null
            last = "$tag=$r"
        }
        return "系统 TTS 引擎不支持中文（zh-CN / cmn 均不可用：$last）。请在系统「文字转语音」设置里安装支持中文的引擎或语音数据。"
    }

    // ------------------------------------------------------------ 状态快照

    private fun buildInfoJson(): String {
        val obj = JSONObject()
        obj.put("ok", true)
        obj.put("ready", ready)
        obj.put("error", initError ?: JSONObject.NULL)
        val t = tts
        if (t != null && ready) {
            val pkg = try {
                t.defaultEngine ?: ""
            } catch (_: Throwable) {
                ""
            }
            obj.put("engine", pkg)
            obj.put("engineLabel", engineLabel(pkg))
            val all = try {
                t.voices?.filterNotNull() ?: emptyList()
            } catch (_: Throwable) {
                emptyList()
            }
            val zh = all.filter { isChinese(it.locale) }
            Log.i("BooBoxTts", "voices total=${all.size} zh=${zh.size} engine=$pkg")
            val primary = when {
                zh.isNotEmpty() -> zh
                else -> all
            }
            val sorted = primary.sortedWith(
                compareBy<Voice>(
                    { it.isNetworkConnectionRequired },
                    { chineseRank(it.locale) },
                    { -it.quality },
                    { it.name },
                ),
            )
            Log.i("BooBoxTts", "voices order: " + sorted.joinToString { "${it.name}@${it.locale.toLanguageTag()}#${chineseRank(it.locale)}" })
            val arr = JSONArray()
            for (v in sorted) {
                val o = JSONObject()
                o.put("name", v.name)
                o.put("label", voiceLabel(v))
                o.put("display", voiceDisplay(v))
                o.put("locale", v.locale.toLanguageTag())
                o.put("network", v.isNetworkConnectionRequired)
                val notInstalled = try {
                    v.features?.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED) == true
                } catch (_: Throwable) {
                    false
                }
                o.put("installed", !notInstalled)
                arr.put(o)
            }
            obj.put("voices", arr)
            obj.put("zhVoices", zh.size)
            obj.put("totalVoices", all.size)
        }
        return obj.toString()
    }

    private fun isChinese(l: Locale?): Boolean {
        val lang = (l?.language ?: "").lowercase(Locale.ROOT)
        return lang == "zh" || lang == "cmn" || lang == "yue" || lang == "wuu" || lang == "hak" || lang == "nan" || lang.startsWith("zh-")
    }

    /**
     * 中文音色的优先顺序（数字越小越靠前）：普通话（cmn / zh-CN / zh-SG）> 国语（zh-TW/HK 等）> 粤语（yue）> 客家、闽南等其他汉语方言。
     * 引擎把各种方言音色都标成中文，不区分的话默认会落到客家话（hak）音色上，普通话文本就会读成客家口音。
     */
    private fun chineseRank(l: Locale?): Int {
        val lang = (l?.language ?: "").lowercase(Locale.ROOT)
        val country = (l?.country ?: "").uppercase(Locale.ROOT)
        val script = try {
            l?.script?.lowercase(Locale.ROOT) ?: ""
        } catch (_: Throwable) {
            ""
        }
        return when {
            lang == "cmn" -> 0
            lang == "zh" && (country == "CN" || country == "SG" || country.isEmpty()) && script != "hant" -> 0
            lang == "zh" -> 1
            lang == "yue" -> 2
            else -> 3
        }
    }

    /** 音色的简短中文名，给弹窗里的音色芯片用；引擎同语言有多个音色时前端会退回到原始 name 区分 */
    private fun voiceDisplay(v: Voice): String {
        val lang = (v.locale.language ?: "").lowercase(Locale.ROOT)
        val country = (v.locale.country ?: "").uppercase(Locale.ROOT)
        return when {
            lang == "cmn" -> "普通话"
            lang == "zh" && country == "TW" -> "台湾国语"
            lang == "zh" && country == "HK" -> "粤语（香港）"
            lang == "zh" -> "普通话"
            lang == "yue" -> "粤语"
            lang == "hak" -> "客家话"
            lang == "nan" -> "闽南话"
            lang == "wuu" -> "吴语"
            else -> try {
                v.locale.getDisplayLanguage(Locale.SIMPLIFIED_CHINESE).ifEmpty { v.name }
            } catch (_: Throwable) {
                v.name
            }
        }
    }

    private fun voiceLabel(v: Voice): String {
        val lang = try {
            v.locale.getDisplayName(Locale.SIMPLIFIED_CHINESE)
        } catch (_: Throwable) {
            v.locale.toLanguageTag()
        }
        val quality = when (v.quality) {
            Voice.QUALITY_VERY_HIGH -> "极高"
            Voice.QUALITY_HIGH -> "高"
            Voice.QUALITY_NORMAL -> "标准"
            Voice.QUALITY_LOW -> "低"
            Voice.QUALITY_VERY_LOW -> "很低"
            else -> "质量未知"
        }
        val net = if (v.isNetworkConnectionRequired) " · 需联网" else " · 本地"
        return "$lang · $quality$net"
    }

    private fun engineLabel(pkg: String): String {
        if (pkg.isEmpty()) return ""
        return try {
            val pm = activity.packageManager
            val ai = pm.getApplicationInfo(pkg, 0)
            pm.getApplicationLabel(ai).toString()
        } catch (_: Throwable) {
            pkg
        }
    }

    private fun describeError(code: Int): String = when (code) {
        TextToSpeech.ERROR_SYNTHESIS -> "系统 TTS 合成失败（可能缺少该语言的语音数据）"
        TextToSpeech.ERROR_SERVICE -> "系统 TTS 服务异常"
        TextToSpeech.ERROR_OUTPUT -> "系统 TTS 输出音频失败"
        TextToSpeech.ERROR_NETWORK -> "系统 TTS 正在使用联网音色，但网络不可用（可在音色里换本地音色）"
        TextToSpeech.ERROR_NETWORK_TIMEOUT -> "系统 TTS 联网获取语音数据超时（可换本地音色）"
        TextToSpeech.ERROR_INVALID_REQUEST -> "系统 TTS 拒绝了请求（文本无效或引擎不支持）"
        TextToSpeech.ERROR_NOT_INSTALLED_YET -> "该音色的语音数据尚未安装完成"
        else -> "系统 TTS 朗读出错（错误码 $code）"
    }

    private fun emitEvent(type: String, id: String, message: String?) {
        if (type == "start") activity.listeningSurface?.startSpeech(id)
        val obj = JSONObject()
        obj.put("id", id)
        obj.put("type", type)
        if (message != null) obj.put("message", message)
        val js = "(function(){try{if(window.__bbTtsEvent){window.__bbTtsEvent(${obj.toString()});}}catch(e){}})();"
        activity.runJs(js)
    }

    companion object {
        private const val INIT_TIMEOUT_MS = 10_000L
    }
}
