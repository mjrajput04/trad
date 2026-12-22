# flutter_inappwebview keeps its bridge classes by reflection.
-keep class com.pichillilorenzo.flutter_inappwebview_android.** { *; }
-dontwarn com.pichillilorenzo.flutter_inappwebview_android.**

# Flutter's own embedding, which R8 cannot see referenced from Dart.
-keep class io.flutter.** { *; }
-dontwarn io.flutter.**

# Play Core split-install stubs the Flutter embedding references but that a
# plain APK build never ships.
-dontwarn com.google.android.play.core.**
