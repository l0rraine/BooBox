package com.bookbox.reader

import android.os.Bundle
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  private var browserBridge: AndroidBrowserBridge? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    browserBridge = AndroidBrowserBridge(this)
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    browserBridge?.attachMain(webView)
  }
}