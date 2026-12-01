import 'dart:io';

import 'package:flutter/services.dart';

const _channel = MethodChannel('dev.entra.client/workspace');

File? get _linuxFile {
  final home = Platform.environment['HOME'];
  final xdg = Platform.environment['XDG_CONFIG_HOME'];
  final directory = xdg != null && xdg.startsWith('/')
      ? xdg
      : (home == null ? null : '$home/.config');
  return directory == null
      ? null
      : File('$directory/entra-client/preferences.json');
}

Future<String?> read() async {
  if (!Platform.isLinux) {
    return _channel.invokeMethod<String>('readPreferences');
  }
  final file = _linuxFile;
  return file != null && await file.exists() ? file.readAsString() : null;
}

Future<void> write(String contents) async {
  if (!Platform.isLinux) {
    await _channel.invokeMethod<void>('writePreferences', contents);
    return;
  }
  final file = _linuxFile;
  if (file == null) return;
  await file.parent.create(recursive: true);
  final temp = await file.parent.createTemp('.preferences-');
  try {
    final staged = await File('${temp.path}/preferences.json')
        .writeAsString(contents, flush: true);
    await staged.rename(file.path);
  } finally {
    await temp.delete(recursive: true);
  }
}
