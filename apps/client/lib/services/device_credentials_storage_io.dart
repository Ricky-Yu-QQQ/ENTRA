import 'dart:io';

import 'package:flutter/services.dart';

class CredentialStorage {
  CredentialStorage(this._directoryOverride);

  static const _channel = MethodChannel('dev.entra.client/credentials');
  final String? _directoryOverride;
  late final Future<String?> _directory = _supportDirectory();

  Future<String?> _supportDirectory() async {
    if (_directoryOverride != null) return _directoryOverride;
    if (Platform.isMacOS) {
      try {
        return await _channel.invokeMethod<String>('directory');
      } on MissingPluginException {
        return null;
      }
    }
    if (Platform.isLinux) {
      final home = Platform.environment['HOME'];
      final xdg = Platform.environment['XDG_DATA_HOME'];
      final dataHome = xdg != null && xdg.startsWith('/')
          ? xdg
          : (home == null ? null : '$home/.local/share');
      if (dataHome != null) return '$dataHome/entra-client';
    }
    return null;
  }

  Future<String?> read() async {
    if (Platform.isAndroid) return _channel.invokeMethod<String>('read');
    final directory = await _directory;
    if (directory == null) return null;
    final file = File('$directory/device-credentials.json');
    if (await FileSystemEntity.type(file.path, followLinks: false) !=
        FileSystemEntityType.file) {
      return null;
    }
    if (((await file.stat()).mode & 0x1ff) != 0x180) {
      throw const FileSystemException('Unsafe device credentials permissions');
    }
    return file.readAsString();
  }

  Future<void> write(String? contents) async {
    if (Platform.isAndroid) {
      await _channel.invokeMethod<void>(
        contents == null ? 'clear' : 'write',
        contents,
      );
      return;
    }
    final directory = await _directory;
    if (directory == null) return;
    final file = File('$directory/device-credentials.json');
    if (contents == null) {
      if (await file.exists()) await file.delete();
      return;
    }
    await Directory(directory).create(recursive: true);
    // Write into a private temporary directory on the same filesystem so that
    // concurrent readers see either the previous file or the completed one.
    final temporary = await Directory(directory).createTemp('.credentials-');
    try {
      final staged = await File('${temporary.path}/credentials').create();
      if (Platform.isMacOS && _directoryOverride == null) {
        await _channel.invokeMethod<void>('protect', staged.path);
      } else {
        final chmod = await Process.run('/bin/chmod', ['600', staged.path]);
        if (chmod.exitCode != 0) {
          throw const FileSystemException(
            'Could not protect device credentials',
          );
        }
      }
      await staged.writeAsString(contents, flush: true);
      await staged.rename(file.path);
    } finally {
      await temporary.delete(recursive: true);
    }
  }
}
