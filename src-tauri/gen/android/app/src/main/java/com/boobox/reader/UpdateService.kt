package com.boobox.reader

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper

/** Rust owns the transfer and checksum. Keep its process foreground only during a download. */
class UpdateService : Service() {
    private val timer = Handler(Looper.getMainLooper())

    override fun onCreate() {
        super.onCreate()
        val builder = if (Build.VERSION.SDK_INT >= 26) {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel("update", "应用更新", NotificationManager.IMPORTANCE_LOW)
            )
            Notification.Builder(this, "update")
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        startForeground(102, builder.setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle("正在下载栖页更新")
            .setContentText("可继续阅读，完成后在设置中安装")
            .setOngoing(true).setProgress(0, 0, true).build())
        // Also stop if the WebView is discarded without sending a completion event.
        timer.postDelayed({ stopSelf() }, 35 * 60 * 1000L)
    }

    override fun onTimeout(startId: Int, fgsType: Int) { stopSelf() }
    override fun onDestroy() {
        timer.removeCallbacksAndMessages(null)
        super.onDestroy()
    }
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_NOT_STICKY
    override fun onBind(intent: Intent?) = null
}
