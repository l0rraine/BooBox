package com.boobox.reader

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build

/** 朗读由 WebView 或系统 TTS 驱动，前台服务仅在后台听书开启时运行。 */
class ReadingService : Service() {
  override fun onCreate() {
    super.onCreate()
    val channel = "reading"
    val builder = if (Build.VERSION.SDK_INT >= 26) {
      getSystemService(NotificationManager::class.java).createNotificationChannel(
        NotificationChannel(channel, "听书", NotificationManager.IMPORTANCE_LOW)
      )
      Notification.Builder(this, channel)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    startForeground(101, builder
      .setSmallIcon(android.R.drawable.ic_media_play)
      .setContentTitle("栖页正在朗读")
      .setContentText("点击返回阅读页")
      .setContentIntent(open)
      .setOngoing(true)
      .setCategory(Notification.CATEGORY_TRANSPORT)
      .build())
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_NOT_STICKY
  override fun onBind(intent: Intent?) = null
}
