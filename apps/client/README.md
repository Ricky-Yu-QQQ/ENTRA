# ENTRA client

This directory contains the Flutter baseline for the [native mobile clients](../../docs/ARCHITECTURE.md#43-原生移动客户端). See the [mobile design](../../DESIGN.md#手机端) for the Android and iOS target behavior.

Run the Flutter client from this directory. Desktop and Android default to the daemon on `http://127.0.0.1:3192`. A Flutter browser preview uses its own origin, so one server can serve the preview, `/api`, and `/ws`. For desktop browser and macOS parity, use the shared [SolidJS workspace build](../desktop/README.md).

```sh
flutter run -d macos
flutter run -d linux
flutter run -d chrome --dart-define=ENTRA_API_URL=http://127.0.0.1:3192
flutter run -d emulator-5554 --dart-define=ENTRA_API_URL=http://10.0.2.2:3192
flutter run -d macos --dart-define=ENTRA_DEMO=true
```

The Android emulator reaches a daemon on the development machine through `10.0.2.2`. For split-origin web development, the daemon must allow the Flutter dev server's origin. Serve the app and daemon through HTTPS when using an HTTPS web origin.

The client bundles Inter and a regular-weight Noto Sans SC subset for the Chinese interface, GB 2312 characters and common punctuation. The Flutter theme loads the subset before system fallback so these glyphs are available when the web client has no external font access. The source font and its redistribution license are available in the [Google Fonts Noto Sans SC directory](https://github.com/google/fonts/tree/main/ofl/notosanssc) and the [bundled license](assets/fonts/NotoSansSC-OFL.txt).
