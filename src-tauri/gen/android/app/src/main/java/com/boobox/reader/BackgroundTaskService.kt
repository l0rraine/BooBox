package com.boobox.reader

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.util.Log
import androidx.core.app.ServiceCompat

/**
 * 前台保活服务。书源校验、目录刷新、整本书缓存等长任务运行期间，
 * 由它保持进程和网络访问；CPU 唤醒锁由 MainActivity 管理。
 * 校验/刷新逻辑仍然在 Rust 和 WebView 中执行，本服务只展示任务状态并保活。
 *
 * 任务没有固定结束时间，所以不能使用 dataSync（Android 15+ 后台累计只能跑 6 小时），
 * 也不播放音频，不能借用朗读的 mediaPlayback。这里用 specialUse 长任务类型，与朗读
 * 前台服务一样由用户启动、任务结束后立即停止。
 */
class BackgroundTaskService : Service() {
  data class TaskStatus(val title: String, val detail: String, val done: Int, val total: Int)

  companion object {
    private const val CHANNEL = "background-tasks"
    private const val NOTIFICATION_ID = 103

    @Volatile
    private var latest: TaskStatus? = null

    private fun ensureChannel(context: Context) {
      if (Build.VERSION.SDK_INT >= 26) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
          NotificationChannel(CHANNEL, "后台任务", NotificationManager.IMPORTANCE_LOW)
        )
      }
    }

    private fun build(context: Context): Notification {
      val status = latest
      val builder = if (Build.VERSION.SDK_INT >= 26) {
        ensureChannel(context)
        Notification.Builder(context, CHANNEL)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(context)
      }
      val open = PendingIntent.getActivity(
        context, 0, Intent(context, MainActivity::class.java),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
      )
      val title = status?.title?.take(64).orEmpty().ifBlank { "栖页正在执行后台任务" }
      val detail = status?.detail?.take(160).orEmpty().ifBlank { "可锁屏或切到后台，任务会继续进行" }
      if (status != null && status.total > 0) {
        builder.setProgress(status.total, status.done.coerceIn(0, status.total), false)
      } else {
        builder.setProgress(0, 0, true)
      }
      return builder
        .setSmallIcon(android.R.drawable.stat_notify_sync)
        .setContentTitle(title)
        .setContentText(detail)
        .setContentIntent(open)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setShowWhen(false)
        .build()
    }

    /** 任务状态变化时由 WebView 通过原生桥调用，更新常驻通知。 */
    @JvmStatic
    fun update(context: Context, title: String, detail: String, done: Int, total: Int) {
      latest = TaskStatus(title, detail, done.coerceAtLeast(0), total.coerceAtLeast(0))
      Log.i("BooBoxTasks", "notify ${title.take(40)} ${latest?.done}/${latest?.total}")
      try {
        context.getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, build(context))
      } catch (e: Exception) {
        Log.w("BooBoxTasks", "update notification failed", e)
      }
    }
  }

  override fun onCreate() {
    super.onCreate()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      ServiceCompat.startForeground(
        this,
        NOTIFICATION_ID,
        build(this),
        ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
      )
    } else {
      // 更低版本的 Android 不认识 specialUse；两参数重载沿用 Manifest 中的类型。
      startForeground(NOTIFICATION_ID, build(this))
    }
  }

  override fun onDestroy() {
    latest = null
    super.onDestroy()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int) = START_NOT_STICKY
  override fun onBind(intent: Intent?) = null
}
