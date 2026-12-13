# OkHttp / serializer
-dontwarn okhttp3.**
-dontwarn okio.**
-keepattributes *Annotation*, InnerClasses
-keepclassmembers class kotlinx.serialization.json.** { *; }
-keep,includedescriptorclasses class com.fleetcam.companion.**$$serializer { *; }
-keepclassmembers class com.fleetcam.companion.** { *** Companion; }
-keepclasseswithmembers class com.fleetcam.companion.** { kotlinx.serialization.KSerializer serializer(...); }
# WebRTC JNI
-keep class org.webrtc.** { *; }
# osmdroid uses reflection for tiles
-keep class org.osmdroid.** { *; }
