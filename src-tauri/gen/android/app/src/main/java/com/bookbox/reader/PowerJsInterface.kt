package com.bookbox.reader

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.webkit.JavascriptInterface
import org.json.JSONObject

/**
 * 耗电采样桥（window.__BBPower）。
 *
 * Android 没有「这个应用用了多少电」的直接读数，这里用最接近的口径：
 * 每秒采一次 [BatteryManager.BATTERY_PROPERTY_CURRENT_NOW]（微安）与电池电压，
 * 积分成毫瓦时。采样只在页面要求的时间窗内进行，所以拿到的是「这期间整机功耗」，
 * 用同一台机器、同一亮度下对比「朗读」与「只看文字」两个窗口即可。
 *
 * 注意：不同 ROM 上 CURRENT_NOW 的符号与精度差异很大，个别机型直接返回 0 或
 * Int.MIN_VALUE。取绝对值，并在结果里带上 `valid` 标志，前端据此提示。
 */
class PowerJsInterface(private val context: Context) {
    private val bm = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
    private val handler = Handler(Looper.getMainLooper())
    // JS bridge 线程会调 start/stop/peek，主线程跑 tick，字段都要 volatile 保可见性
    @Volatile private var running = false
    @Volatile private var startAt = 0L
    @Volatile private var lastAt = 0L
    @Volatile private var accumUaMs = 0.0
    @Volatile private var lastUa = 0L
    @Volatile private var lastVoltUv = 0L
    @Volatile private var samples = 0
    @Volatile private var validSamples = 0

    private val tick = object : Runnable {
        override fun run() {
            if (!running) return
            sample()
            handler.postDelayed(this, PERIOD_MS)
        }
    }

    private fun batteryIntent(): Intent? =
        context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))

    @Synchronized
    private fun sample() {
        val now = SystemClock.elapsedRealtime()
        val ua = readCurrentUa()
        val voltUv = readVoltageUv()
        val dt = if (lastAt == 0L) 0.0 else (now - lastAt).toDouble()
        if (dt > 0 && lastUa != 0L) {
            // 用区间两端的平均电流积分，避免单点抖动
            val avgUa = (lastUa + ua) / 2.0
            accumUaMs += avgUa * dt
            validSamples += 1
        }
        lastAt = now
        lastUa = ua
        lastVoltUv = voltUv
        samples += 1
    }

    private fun readCurrentUa(): Long {
        val v = try {
            bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CURRENT_NOW) ?: 0
        } catch (_: Throwable) {
            0
        }
        if (v == Int.MIN_VALUE || v == 0) return 0L
        return kotlin.math.abs(v.toLong())
    }

    private fun readVoltageUv(): Long {
        val intent = batteryIntent() ?: return 0L
        val mv = intent.getIntExtra(BatteryManager.EXTRA_VOLTAGE, 0)
        return mv.toLong() * 1000L
    }

    private fun level(): Int {
        val intent = batteryIntent() ?: return -1
        val lv = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
        if (lv < 0 || scale <= 0) return -1
        return (lv * 100) / scale
    }

    private fun snapshotJson(): JSONObject {
        val ua = if (lastUa != 0L) lastUa else readCurrentUa()
        val voltUv = if (lastVoltUv != 0L) lastVoltUv else readVoltageUv()
        val volt = if (voltUv > 0) voltUv / 1_000_000.0 else 4.0
        val ma = ua / 1000.0
        val obj = JSONObject()
        obj.put("ma", round(ma))
        obj.put("volt", round(volt))
        obj.put("mw", round(ma * volt))
        obj.put("level", level())
        obj.put("elapsedSecs", if (startAt == 0L) 0 else (SystemClock.elapsedRealtime() - startAt) / 1000.0)
        obj.put("running", running)
        obj.put("valid", ua > 0)
        return obj
    }

    private fun round(v: Double): Double = Math.round(v * 100.0) / 100.0

    @JavascriptInterface
    fun start(): String {
        // 同步执行：bridge 线程刚调完 start 就 peek 时必须立刻看到新窗口
        running = false
        handler.removeCallbacks(tick)
        startAt = SystemClock.elapsedRealtime()
        lastAt = startAt
        accumUaMs = 0.0
        lastUa = readCurrentUa()
        lastVoltUv = readVoltageUv()
        samples = 0
        validSamples = 0
        running = true
        handler.postDelayed(tick, PERIOD_MS)
        return "{\"ok\":true}"
    }

    @JavascriptInterface
    fun stop(): String {
        if (running) {
            sample()
            running = false
        }
        handler.removeCallbacks(tick)
        val secs = if (startAt == 0L) 0.0 else (SystemClock.elapsedRealtime() - startAt) / 1000.0
        // accumUaMs（微安·毫秒）→ 毫瓦时：uA·ms * 1e-6 A/uA * V * (1/3.6e6) h/ms
        val volt = if (lastVoltUv > 0) lastVoltUv / 1_000_000.0 else 4.0
        val mwh = accumUaMs * 1e-6 * volt / 3.6e6
        val obj = JSONObject()
        obj.put("ok", true)
        obj.put("secs", round(secs))
        obj.put("mwh", round(mwh))
        obj.put("avgMw", if (secs > 0) round(mwh * 3600.0 / secs) else 0.0)
        obj.put("valid", validSamples > 0)
        obj.put("samples", samples)
        return obj.toString()
    }

    @JavascriptInterface
    fun peek(): String = snapshotJson().toString()

    companion object {
        private const val PERIOD_MS = 1000L
    }
}
