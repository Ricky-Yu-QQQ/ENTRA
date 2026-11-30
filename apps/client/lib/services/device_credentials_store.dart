import 'dart:convert';

import 'device_credentials_storage_stub.dart'
    if (dart.library.io) 'device_credentials_storage_io.dart'
    as storage;
import 'tailnet_service.dart';

class DeviceCredentials {
  const DeviceCredentials({
    required this.deviceToken,
    required this.baseUrl,
    required this.tailnetEndpoint,
    required this.serverPubKey,
    this.deviceId,
  });

  final String deviceToken;
  final Uri baseUrl;
  final Uri tailnetEndpoint;
  final String serverPubKey;
  final String? deviceId;

  Map<String, Object?> toJson() => {
    'deviceToken': deviceToken,
    'baseUrl': '$baseUrl',
    'tailnetEndpoint': '$tailnetEndpoint',
    'serverPubKey': serverPubKey,
    if (deviceId != null) 'deviceId': deviceId,
  };

  static DeviceCredentials fromJson(Map<String, dynamic> json) {
    final deviceToken = json['deviceToken'] as String;
    if (deviceToken.trim().isEmpty) throw const FormatException();
    return DeviceCredentials(
      deviceToken: deviceToken,
      baseUrl: TailnetService.parseEndpoint(json['baseUrl'] as String),
      tailnetEndpoint: TailnetService.parseEndpoint(
        json['tailnetEndpoint'] as String,
      ),
      serverPubKey: json['serverPubKey'] as String,
      deviceId: json['deviceId'] as String?,
    );
  }
}

class DeviceCredentialsStore {
  DeviceCredentialsStore({String? directory})
    : _storage = storage.CredentialStorage(directory);

  DeviceCredentialsStore.inMemory() : _storage = null;

  final storage.CredentialStorage? _storage;
  DeviceCredentials? _credentials;
  Future<void> _pending = Future.value();

  DeviceCredentials? read() => _credentials;

  Future<DeviceCredentials?> restore() async {
    final saved = await _storage?.read();
    if (saved != null) {
      try {
        _credentials = DeviceCredentials.fromJson(
          jsonDecode(saved) as Map<String, dynamic>,
        );
      } on FormatException {
        await clear();
      } on TypeError {
        await clear();
      }
    }
    return _credentials;
  }

  Future<void> write(DeviceCredentials credentials) => _enqueue(() async {
    await _storage?.write(jsonEncode(credentials.toJson()));
    _credentials = credentials;
  });

  Future<void> clear() {
    _credentials = null;
    return _enqueue(() async {
      _credentials = null;
      await _storage?.write(null);
    });
  }

  Future<void> _enqueue(Future<void> Function() operation) {
    final result = _pending.then((_) => operation());
    _pending = result.then<void>((_) {}, onError: (Object _) {});
    return result;
  }
}
