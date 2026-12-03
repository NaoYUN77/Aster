# JNI entry points invoked from Rust (crates/aster-easytier-jni) — never rename/strip.
-keep class com.aster.mobile.AsterEasyTier {
    public static native int startFromPairLink(java.lang.String);
    public static native void stop();
    public static native boolean isRunning();
    public static native java.lang.String renderConfig(java.lang.String, java.lang.String);
    public static *;
}

# kotlinx.serialization — generated serializers are looked up reflectively.
-keepattributes *Annotation*, InnerClasses, Signature
-dontnote kotlinx.serialization.**
# Keep every @Serializable DTO in the app: names, members, constructors and
# Companion/serializer entry points must survive R8 unchanged or decodeFromString
# dies with SerializationException / MissingFieldException in release builds.
-keep @kotlinx.serialization.Serializable class com.aster.mobile.** { *; }
-keepclasseswithmembers class com.aster.mobile.** {
    @kotlinx.serialization.Serializable <init>(...);
}
-keep,includedescriptorclasses class com.aster.mobile.**$$serializer { *; }
-keepclassmembers class com.aster.mobile.** {
    *** Companion;
}
-keepclasseswithmembers class com.aster.mobile.** {
    kotlinx.serialization.KSerializer serializer(...);
}
-if @kotlinx.serialization.Serializable class **
-keepclassmembers class <1> {
    static <1>$Companion Companion;
}
-if @kotlinx.serialization.Serializable class ** {
    static **$* *;
}
-keepclassmembers class <2> {
    static <2>$* *;
}

# OkHttp / Okio recommended rules.
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn javax.annotation.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**

# Keep Java SSE parser & keep-alive classes referenced reflectively by services/workers.
-keep class com.aster.mobile.SseEventParser { *; }
-keep class com.aster.mobile.AsterKeepAliveService { *; }
-keep class com.aster.mobile.AsterSyncWorker { *; }
-keep class com.aster.mobile.BootReceiver { *; }
-keep class com.aster.mobile.AsterNotificationPoster { *; }
