import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;

typedef TailnetRoute = ({Uri baseUrl, int? tlsProxyPort});

class TailnetLoginRequired implements Exception {
  const TailnetLoginRequired(this.url);

  final Uri url;

  @override
  String toString() => 'Sign in to Tailscale, then retry pairing.';
}

class TailnetService {
  TailnetService({MethodChannel? channel})
    : _channel = channel ?? const MethodChannel('dev.entra.client/tailnet');

  final MethodChannel _channel;

  bool get _native =>
      !kIsWeb && defaultTargetPlatform == TargetPlatform.android;

  static Uri parseEndpoint(String value) {
    final input = value.trim();
    final hasScheme = input.contains('://');
    final endpoint = Uri.tryParse(hasScheme ? input : 'http://$input');
    if (endpoint == null ||
        (endpoint.scheme != 'http' && endpoint.scheme != 'https') ||
        !RegExp(r'^[a-zA-Z0-9._:-]+$').hasMatch(endpoint.host) ||
        endpoint.userInfo.isNotEmpty ||
        endpoint.hasQuery ||
        endpoint.hasFragment ||
        (endpoint.hasPort && (endpoint.port < 1 || endpoint.port > 65535))) {
      throw const FormatException('Enter a valid Tailnet endpoint.');
    }
    return !hasScheme && !endpoint.hasPort
        ? endpoint.replace(port: 3192)
        : endpoint;
  }

  Future<TailnetRoute> route(Uri endpoint) async {
    if (!_native || _isLoopback(endpoint.host)) {
      return (baseUrl: endpoint, tlsProxyPort: null);
    }
    final status = await open();
    try {
      final port = await startProxy(endpoint);
      if (endpoint.scheme == 'https') {
        return (baseUrl: endpoint, tlsProxyPort: port);
      }
      return (
        baseUrl: endpoint.replace(host: '127.0.0.1', port: port),
        tlsProxyPort: null,
      );
    } on PlatformException {
      final current = await this.status();
      final loginUrl = current['loginUrl'] ?? status['loginUrl'];
      final uri = loginUrl is String ? Uri.tryParse(loginUrl) : null;
      if (current['state'] != 'Running' &&
          uri != null &&
          uri.scheme == 'https' &&
          uri.host.isNotEmpty) {
        throw TailnetLoginRequired(uri);
      }
      rethrow;
    }
  }

  static bool _isLoopback(String host) =>
      const {'127.0.0.1', 'localhost', '::1', '10.0.2.2'}.contains(host);

  Future<Map<String, dynamic>> open() => _state('open');

  Future<Map<String, dynamic>> status() => _state('status');

  Future<Map<String, dynamic>> _state(String method) =>
      _native ? _jsonCall(method) : Future.value({'state': 'Direct'});

  Future<int> startProxy(Uri endpoint) async {
    if (!_native || _isLoopback(endpoint.host)) return endpoint.port;
    final port = await _channel.invokeMethod<int>(
      'startProxy',
      _destination(endpoint),
    );
    if (port == null || port < 1 || port > 65535) {
      throw const FormatException(
        'The Tailnet proxy returned an invalid port.',
      );
    }
    return port;
  }

  Future<Map<String, dynamic>> probe(Uri endpoint) async {
    if (_native && !_isLoopback(endpoint.host)) {
      return _jsonCall('probe', _destination(endpoint));
    }
    final response = await http
        .get(
          endpoint.replace(
            pathSegments: [
              ...endpoint.pathSegments.where((part) => part.isNotEmpty),
              'health',
            ],
          ),
        )
        .timeout(const Duration(seconds: 12));
    return {
      'ok': response.statusCode >= 200 && response.statusCode < 300,
      'status': response.statusCode,
    };
  }

  Future<void> openLogin(Uri url) => _invoke('openLogin', {'url': '$url'});

  Future<void> stopProxy() => _invoke('stopProxy');

  Future<void> logout() => _invoke('logout');

  Future<void> close() => _invoke('close');

  Future<void> _invoke(String method, [Map<String, Object>? arguments]) async {
    if (_native) await _channel.invokeMethod<void>(method, arguments);
  }

  Future<Map<String, dynamic>> _jsonCall(
    String method, [
    Map<String, Object>? arguments,
  ]) async {
    final response = await _channel.invokeMethod<String>(method, arguments);
    return jsonDecode(response ?? '{}') as Map<String, dynamic>;
  }

  Map<String, Object> _destination(Uri endpoint) => {
    'host': endpoint.host,
    'port': endpoint.port,
  };
}
