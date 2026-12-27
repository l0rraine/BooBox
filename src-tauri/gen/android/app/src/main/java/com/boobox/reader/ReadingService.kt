package com.boobox.reader

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.PowerManager
import androidx.core.content.ContextCompat

/** Playback stays in the existing reader. All session state changes run on the main thread. */
class ReadingService : Service() {
  data class Track(val title: String, val chapter: String, val playing: Boolean,
                   val previous: Boolean, val next: Boolean,
                   val systemTts: Boolean = false)

  companion object {
    private const val CHANNEL = "reading"
    private const val ID = 101
    private var service: ReadingService? = null
    private var track: Track? = null
    var command: ((String) -> Unit)? = null

    fun publish(value: Track?) {
      track = value
      if (value != null) service?.refresh(value)
    }
  }

  // 播放和缓冲期间连续持锁，锁屏、短暂回前台和换章均不释放。
  private val cpu by lazy {
    getSystemService(PowerManager::class.java)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "BooBox:tts")
      .apply { setReferenceCounted(false) }
  }

  private fun keepCpu(playing: Boolean) {
    if (playing && !cpu.isHeld) cpu.acquire()
    else if (!playing && cpu.isHeld) cpu.release()
  }

  private lateinit var session: MediaSession
  private val audio by lazy { getSystemService(AudioManager::class.java) }
  private var request: AudioFocusRequest? = null
  private var requested = false
  private val focus = AudioManager.OnAudioFocusChangeListener { change ->
    if (!requested) return@OnAudioFocusChangeListener
    // 通话结束后保留暂停，短通知仍由系统降低音量处理。
    when (change) {
      AudioManager.AUDIOFOCUS_LOSS, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> pauseManually()
    }
  }

  @Suppress("DEPRECATION")
  private fun acquireFocus() {
    if (requested) return
    val result = if (Build.VERSION.SDK_INT >= 26) {
      val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
        .setAudioAttributes(AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_MEDIA)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        .setOnAudioFocusChangeListener(focus)
        .build()
      request = req
      audio.requestAudioFocus(req)
    } else audio.requestAudioFocus(focus, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN)
    requested = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
    if (!requested) command?.invoke("pause")
  }

  @Suppress("DEPRECATION")
  private fun releaseFocus() {
    if (!requested) return
    requested = false
    if (Build.VERSION.SDK_INT >= 26) request?.let { audio.abandonAudioFocusRequest(it) }
    else audio.abandonAudioFocus(focus)
    request = null
  }

  private fun pauseManually() {
    releaseFocus()
    command?.invoke("pause")
  }

  private val unplugged = object : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
      if (intent.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) pauseManually()
    }
  }

  private fun dispatch(action: String?) {
    when (action) {
      "previous" -> if (track?.previous == true) command?.invoke(action)
      "next" -> if (track?.next == true) command?.invoke(action)
      "play", "stop" -> command?.invoke(action)
      "pause" -> pauseManually()
    }
  }

  override fun onCreate() {
    super.onCreate()
    service = this
    if (Build.VERSION.SDK_INT >= 26) {
      getSystemService(NotificationManager::class.java).createNotificationChannel(
        NotificationChannel(CHANNEL, "听书", NotificationManager.IMPORTANCE_LOW))
    }
    session = MediaSession(this, "BooBoxReading")
    session.setCallback(object : MediaSession.Callback() {
      override fun onPlay() = dispatch("play")
      override fun onPause() = dispatch("pause")
      override fun onStop() = dispatch("stop")
      override fun onSkipToNext() = dispatch("next")
      override fun onSkipToPrevious() = dispatch("previous")
    })
    session.isActive = true
    ContextCompat.registerReceiver(this, unplugged, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
      ContextCompat.RECEIVER_NOT_EXPORTED)
    refresh(track ?: Track("栖页", "正在准备朗读", false, false, false, false))
  }

  @Suppress("DEPRECATION")
  private fun refresh(t: Track) {
    val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    session.setSessionActivity(open)
    session.setMetadata(MediaMetadata.Builder()
      .putString(MediaMetadata.METADATA_KEY_TITLE, t.chapter)
      .putString(MediaMetadata.METADATA_KEY_ARTIST, t.title).build())
    var actions = PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP or
      (if (t.playing) PlaybackState.ACTION_PAUSE else PlaybackState.ACTION_PLAY)
    if (t.previous) actions = actions or PlaybackState.ACTION_SKIP_TO_PREVIOUS
    if (t.next) actions = actions or PlaybackState.ACTION_SKIP_TO_NEXT
    session.setPlaybackState(PlaybackState.Builder().setActions(actions)
      .setState(if (t.playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
        PlaybackState.PLAYBACK_POSITION_UNKNOWN, if (t.playing) 1f else 0f).build())
    val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL)
      else Notification.Builder(this)
    fun button(id: String, icon: Int, label: String) {
      val intent = PendingIntent.getService(this, 0, Intent(this, ReadingService::class.java).setAction(id),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
      builder.addAction(icon, label, intent)
    }
    if (t.previous) button("previous", android.R.drawable.ic_media_previous, "上一章")
    if (t.playing) button("pause", android.R.drawable.ic_media_pause, "暂停")
    else button("play", android.R.drawable.ic_media_play, "继续")
    if (t.next) button("next", android.R.drawable.ic_media_next, "下一章")
    button("stop", android.R.drawable.ic_menu_close_clear_cancel, "停止")
    val count = 1 + (if (t.previous) 1 else 0) + (if (t.next) 1 else 0)
    startForeground(ID, builder.setSmallIcon(android.R.drawable.ic_media_play)
      .setContentTitle(t.title).setContentText(t.chapter).setContentIntent(open)
      .setOnlyAlertOnce(true).setShowWhen(false).setOngoing(true)
      .setStyle(Notification.MediaStyle().setMediaSession(session.sessionToken)
        .setShowActionsInCompactView(*IntArray(count) { it }))
      .setCategory(Notification.CATEGORY_TRANSPORT).build())
    keepCpu(t.playing)
    // HTMLAudioElement already owns focus via Chromium. A second request pauses our own audio.
    if (!t.systemTts) releaseFocus()
    else if (t.playing) acquireFocus() else releaseFocus()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (command == null) stopSelf() else dispatch(intent?.action)
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    service = null
    keepCpu(false)
    unregisterReceiver(unplugged)
    releaseFocus()
    session.release()
    super.onDestroy()
  }

  override fun onBind(intent: Intent?) = null
}
