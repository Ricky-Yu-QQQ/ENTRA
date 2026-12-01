import 'dart:io';

import 'package:flutter/services.dart';

const _channel = MethodChannel('dev.entra.client/workspace');

bool get canPickFile =>
    Platform.isAndroid || Platform.isMacOS || Platform.isLinux;

Future<({String name, Uint8List bytes})?> pickFile() async {
  final file = await _channel.invokeMapMethod<String, Object?>('pickTextFile');
  if (file == null) return null;
  return (name: file['name'] as String, bytes: file['bytes'] as Uint8List);
}
