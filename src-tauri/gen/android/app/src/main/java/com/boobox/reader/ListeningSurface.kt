package com.boobox.reader

import android.graphics.*
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Base64
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import org.json.JSONObject
import kotlin.math.*

/** One small translucent surface above the WebView. Touch handling stays with the accessible HTML controls. */
internal class ListeningSurface(private val host: MainActivity) : SurfaceView(host), SurfaceHolder.Callback {
    private val thread = HandlerThread("ListeningBall").apply { start() }
    private val worker = Handler(thread.looper)
    private val painter = ListeningPainter()
    private val surfaceLock = Any()
    @Volatile private var ready = false
    @Volatile private var visibleToUser = true
    @Volatile private var capture = false
    private var state: JSONObject? = null
    private var scale = 1f
    private var widthFrom = 72f
    private var widthNow = 72f
    private var widthTo = 72f
    private var transition = 0L
    private var bitmap: Bitmap? = null
    private var audio = ByteArray(0)
    private var position = 0.0
    private var playing = false
    private var clock = 0L
    private val speech = LinkedHashMap<String, SpeechBands>()
    private var utterance = ""
    private var started = 0L
    private val frame = Runnable { render() }

    init {
        setZOrderOnTop(true)
        holder.setFormat(PixelFormat.TRANSLUCENT)
        holder.addCallback(this)
        isClickable = false
        isFocusable = false
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    }

    fun update(data: JSONObject, parent: View, web: View) {
        val density = data.getDouble("scale").toFloat().coerceIn(0.5f, 8f)
        val w = data.getDouble("width").toFloat().coerceIn(72f, 188f)
        val right = data.getBoolean("right")
        val webOrigin = IntArray(2)
        val origin = IntArray(2)
        web.getLocationInWindow(webOrigin)
        parent.getLocationInWindow(origin)
        val px = ((data.getDouble("left") - 8 - if (right) 188 - w else 0f) * density).toFloat()
        val py = ((data.getDouble("top") - 8) * density).toFloat()
        val lp = layoutParams
        val targetWidth = ceil(204 * density).toInt()
        val targetHeight = ceil(88 * density).toInt()
        if (lp.width != targetWidth || lp.height != targetHeight) {
            lp.width = targetWidth
            lp.height = targetHeight
            layoutParams = lp
        }
        val tx = px + webOrigin[0] - origin[0]
        val ty = py + webOrigin[1] - origin[1]
        if (state == null || data.getBoolean("dragging")) {
            animate().cancel()
            translationX = tx
            translationY = ty
        } else if (translationX != tx || translationY != ty) {
            animate().translationX(tx).translationY(ty).setDuration(180).start()
        }
        capture = data.getBoolean("system") && data.getString("style") != "off"
        worker.post {
            if (state == null || data.getBoolean("dragging")) {
                widthNow = w
                widthTo = w
                transition = 0
            } else if (widthTo != w) {
                widthFrom = widthNow
                widthTo = w
                transition = SystemClock.uptimeMillis()
            }
            scale = density
            state = data
            if (!capture) speech.clear()
            wake()
        }
    }

    fun cover(data: String) {
        worker.post {
            bitmap = runCatching {
                val bytes = Base64.decode(data, Base64.DEFAULT)
                val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
                if (options.outWidth == 160 && options.outHeight == 160)
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.size) else null
            }.getOrNull()
            wake()
        }
    }

    fun levels(data: String, seconds: Double) {
        worker.post {
            if (!visibleToUser) return@post
            audio = runCatching { Base64.decode(data, Base64.DEFAULT) }.getOrDefault(ByteArray(0))
            position = seconds
            clock = SystemClock.uptimeMillis()
            wake()
        }
    }

    fun sync(seconds: Double, running: Boolean) {
        worker.post {
            val changed = running != playing
            position = seconds
            clock = SystemClock.uptimeMillis()
            playing = running
            if (changed) wake()
        }
    }

    fun pcm(id: String, bytes: ByteArray) {
        if (!capture) return
        val samples = bytes.copyOf()
        worker.post {
            if (!capture) return@post
            if (!speech.containsKey(id) && speech.size >= 8) {
                speech.keys.firstOrNull { it != utterance }?.let { speech.remove(it) }
            }
            val bands = speech.getOrPut(id) { SpeechBands() }
            bands.append(samples)
            // 后台只累积帧，wake 在不可见时直接返回；回前台后仍按原句时间轴取帧。
            if (id == utterance && bands.count > 0 && !scheduled) wake()
        }
    }

    fun startSpeech(id: String) {
        val at = SystemClock.uptimeMillis()
        worker.post {
            if (utterance != id) speech.remove(utterance)
            utterance = id
            started = at
            wake()
        }
    }

    fun foreground(active: Boolean) {
        visibleToUser = active
        worker.post {
            if (active) wake() else {
                worker.removeCallbacks(frame)
                scheduled = false
                // 系统 TTS 的 speech 帧跨后台保留，回前台才能按原句时间轴续上；
                // 网页频谱路径的整段 levels 在恢复后由 JS 重新下发，这里释放即可。
                audio = ByteArray(0)
            }
        }
    }

    override fun surfaceCreated(holder: SurfaceHolder) {
        ready = true
        worker.post { wake() }
    }
    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        worker.post { wake() }
    }
    override fun surfaceDestroyed(holder: SurfaceHolder) {
        synchronized(surfaceLock) { ready = false }
        worker.removeCallbacks(frame)
    }
    fun close() {
        capture = false
        synchronized(surfaceLock) { ready = false }
        worker.removeCallbacksAndMessages(null)
        thread.quitSafely()
    }

    private var scheduled = false
    private fun wake() {
        if (!ready || !visibleToUser) return
        worker.removeCallbacks(frame)
        scheduled = true
        worker.post(frame)
    }

    private val bands = FloatArray(6)
    private fun render() {
        scheduled = false
        val data = state ?: return
        if (!ready || !visibleToUser) return
        val now = SystemClock.uptimeMillis()
        if (transition != 0L) {
            val p = ((now - transition) / 180f).coerceIn(0f, 1f)
            widthNow = widthTo + (widthFrom - widthTo) * (1-p).pow(3)
            if (p >= 1) transition = 0
        }
        val phase = data.optString("phase")
        val system = data.optBoolean("system")
        val time = position + if (playing) (now - clock) / 1000.0 else 0.0
        val offset = (time * 30).toInt() * 6
        val wave = phase == "playing" && widthTo <= 72f && data.optString("style") != "off" &&
            if (system) speech[utterance]?.read(((now-started)*30/1000).toInt(), bands) == true
            else if (playing && offset >= 0 && offset <= audio.size - 6) {
                for (i in bands.indices) bands[i] = (((audio[offset+i].toInt() and 255) / 255f - .12f) / .88f).coerceIn(0f,1f)
                true
            } else false
        try {
            synchronized(surfaceLock) {
                if (!ready) return
                val canvas = holder.lockCanvas() ?: return
                try {
                    canvas.drawColor(Color.TRANSPARENT, PorterDuff.Mode.CLEAR)
                    canvas.scale(scale, scale)
                    painter.draw(canvas, data, widthNow, bitmap, if (wave) bands else null, now)
                } finally { holder.unlockCanvasAndPost(canvas) }
            }
        } catch (error: RuntimeException) {
            if (ready) host.runJs("window.dispatchEvent(new Event('boobox-ball-error'))")
            return
        }
        if (transition != 0L || wave || phase == "buffering") {
            scheduled = true
            worker.postAtTime(frame, now + if (transition != 0L) 16L else 33L)
        }
    }
}

/** Six Goertzel bins per 1/30 s of Android PCM. Keep at most 2 minutes per utterance. */
private class SpeechBands {
    private val bins = doubleArrayOf(140.0, 270.0, 430.0, 640.0, 910.0, 1280.0)
    private val coeff = DoubleArray(6) { 2 * cos(2 * PI * bins[it] / 24000) }
    private val a = DoubleArray(6)
    private val b = DoubleArray(6)
    private val frames = ArrayList<FloatArray>()
    val count get() = frames.size
    private var n = 0
    fun append(bytes: ByteArray) {
        for (i in 0 until bytes.size - 1 step 2) {
            if (frames.size >= 3600) return
            val sample = ((bytes[i].toInt() and 255) or (bytes[i+1].toInt() shl 8)) / 32768.0
            for (j in a.indices) {
                val v = sample + coeff[j] * a[j] - b[j]
                b[j] = a[j]
                a[j] = v
            }
            if (++n == 800) {
                frames.add(FloatArray(6) { j ->
                    val power = a[j]*a[j]+b[j]*b[j]-coeff[j]*a[j]*b[j]
                    sqrt(sqrt(max(0.0, power)) * .035).toFloat().coerceAtMost(1f)
                })
                n = 0
                a.fill(0.0)
                b.fill(0.0)
            }
        }
    }
    fun read(index: Int, out: FloatArray): Boolean {
        (frames.getOrNull(index) ?: return false).copyInto(out)
        return true
    }
}
