# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# ---------------------------------------------------------------------------
# WebView JS 桥（release 混淆后必须保留）
#
# release 构建开启 isMinifyEnabled，R8 会重命名类和方法。前端按**固定的名字**调用
# window.__BBAndroidUi / __BBAndroidFetch / __BBNativeFetch 上的方法，一旦被改名或裁掉，
# 状态栏开关和整个站点验证通道会静默失效（前端拿不到对象，调用抛异常）。
#
# 这三个类都是内部类（MainActivity$UiJsInterface 等），编译器生成的名字带 $，
# 规则里必须用 $ 转义，不能写成 .UiJsInterface。
# ---------------------------------------------------------------------------

# 阅读页状态栏显隐 + 上报状态栏高度
-keepclassmembers class com.bookbox.reader.MainActivity$UiJsInterface {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.bookbox.reader.MainActivity$UiJsInterface { *; }

# 站点验证通道：主 WebView 侧的启动/取消
-keepclassmembers class com.bookbox.reader.AndroidBrowserBridge$MainJsInterface {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.bookbox.reader.AndroidBrowserBridge$MainJsInterface { *; }

# 站点验证通道：隐藏 WebView 侧的结果回传（带 FetchTask 构造参数）
-keepclassmembers class com.bookbox.reader.AndroidBrowserBridge$HiddenJsInterface {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.bookbox.reader.AndroidBrowserBridge$HiddenJsInterface {
    <init>(com.bookbox.reader.AndroidBrowserBridge, com.bookbox.reader.AndroidBrowserBridge$FetchTask);
    *;
}

# 桥接类本身与内部任务类：MainActivity 直接持有并调用，保留可读栈
-keep class com.bookbox.reader.AndroidBrowserBridge { *; }
-keep class com.bookbox.reader.AndroidBrowserBridge$FetchTask { *; }
-keep class com.bookbox.reader.MainActivity { *; }

# 保留注解与泛型签名：@JavascriptInterface 靠注解识别，JSONObject 交互依赖泛型
-keepattributes *Annotation*
-keepattributes Signature
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
