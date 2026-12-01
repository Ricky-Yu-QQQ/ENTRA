import 'dart:js_interop';

@JS('localStorage.getItem')
external JSString? _getItem(JSString key);

@JS('localStorage.setItem')
external void _setItem(JSString key, JSString contents);

const _key = 'entra.workspace.preferences';

Future<String?> read() async => _getItem(_key.toJS)?.toDart;

Future<void> write(String contents) async => _setItem(_key.toJS, contents.toJS);
