# ENTRA client

Run the Flutter workspace from this directory. Desktop and Android default to the daemon on `http://127.0.0.1:3192`. A web build defaults to its own origin, so the same server or proxy can serve the app, `/api`, and `/ws`.

```sh
flutter run -d macos
flutter run -d linux
flutter run -d chrome --dart-define=ENTRA_API_URL=http://127.0.0.1:3192
flutter run -d emulator-5554 --dart-define=ENTRA_API_URL=http://10.0.2.2:3192
flutter run -d macos --dart-define=ENTRA_DEMO=true
```

The Android emulator reaches a daemon on the development machine through `10.0.2.2`. For split-origin web development, the daemon must allow the Flutter dev server's origin. Serve the app and daemon through HTTPS when using an HTTPS web origin.
