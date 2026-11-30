import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:web_socket_channel/web_socket_channel.dart';

import '../contracts/entra_contracts.g.dart';
import 'ed25519_verify.dart';
import 'tailnet_tls_transport.dart';

enum EntraConnection { connecting, connected, reconnecting, disconnected }

abstract interface class EntraClient {
  Uri get baseUrl;
  int get lastSeq;
  ValueListenable<EntraConnection> get connection;
  Stream<TaskEventModel> get events;
  Stream<void> get syncRequests;
  Stream<void> get unauthorized;
  Future<void> health();
  Future<List<ProviderProfile>> listProviders();
  Future<List<AgentModel>> listAgents();
  Future<AgentModel> createAgent({
    required String name,
    required String providerId,
  });
  Future<List<ConversationModel>> listConversations();
  Future<ConversationModel> createConversation({
    required String agentId,
    required String title,
  });
  Future<List<MessageModel>> listMessages(String conversationId);
  Future<List<MemoryItem>> listMemories({
    String? scope,
    String? ownerId,
    String? query,
  });
  Future<MemoryItem> createMemory({
    required String scope,
    required String ownerId,
    required String type,
    required String title,
    required String content,
  });
  Future<MemoryItem> updateMemory(
    String id, {
    required int expectedVersion,
    String? title,
    String? content,
    String? type,
  });
  Future<void> deleteMemory(String id, {required int expectedVersion});
  Future<List<DreamRun>> listDreamRuns();
  Future<DreamRun> triggerDream({String? conversationId, String? agentId});
  Future<String> fetchArtifactContent(String artifactId);
  Future<void> prompt(String conversationId, String content);
  Future<void> cancel(String conversationId);
  Future<void> resolveApproval(
    String approvalId, {
    required bool approved,
    Map<String, String>? parameters,
  });
  Future<PairingPayload> createPairingSession();
  Future<PairingRedemption> redeemPairing({
    required String pairCode,
    required String name,
    required String platform,
    Uri? baseUrl,
    int? tlsProxyPort,
    String? serverPubKey,
  });
  Future<List<DeviceModel>> listDevices();
  Future<void> revokeDevice(String id);
  Future<TailscaleStatus> getTailscaleStatus();
  Future<void> enableTailscaleServe();
  void updateBaseUrlAndToken(Uri baseUrl, String token, {int? tlsProxyPort});
  void resetCredentials();
  void dispose();
}

class PairingRedemption {
  const PairingRedemption({
    required this.deviceToken,
    this.tailnetEndpoint,
    this.serverPubKey,
    this.deviceId,
  });

  final String deviceToken;
  final String? tailnetEndpoint;
  final String? serverPubKey;
  final String? deviceId;
}

class TailscaleStatus {
  const TailscaleStatus({
    this.tailnetIp,
    this.magicDns,
    this.serveTcpActive = false,
    this.port = 3192,
    this.commandHint,
  });

  factory TailscaleStatus.fromJson(Map<dynamic, dynamic> json) {
    final port = json['port'] ?? json['serveTcpPort'];
    return TailscaleStatus(
      tailnetIp:
          (json['tailnetIp'] ?? json['tailnetIP'] ?? json['ip']) as String?,
      magicDns:
          (json['magicDns'] ?? json['magicDNS'] ?? json['dnsName']) as String?,
      serveTcpActive: json['serveTcpActive'] == true,
      port: port is int && port >= 1 && port <= 65535 ? port : 3192,
      commandHint: json['commandHint'] as String?,
    );
  }

  final String? tailnetIp;
  final String? magicDns;
  final bool serveTcpActive;
  final int port;
  final String? commandHint;
}

class EntraApiException implements Exception {
  const EntraApiException(this.message, {this.statusCode});

  final String message;
  final int? statusCode;

  @override
  String toString() => message;
}

class HttpEntraApiClient implements EntraClient {
  HttpEntraApiClient({
    Uri? baseUrl,
    String? bearerToken,
    String? localAccessToken,
    http.Client? httpClient,
    WebSocketChannel Function(Uri)? connectSocket,
    this._pairingRandom,
    this.initialReconnectDelay = const Duration(milliseconds: 500),
  }) : _baseUrl = _withoutCredentials(baseUrl ?? defaultBaseUrl()),
       _token = [
         bearerToken,
         localAccessToken,
         Uri.base.queryParameters['token'],
         baseUrl?.queryParameters['token'],
         const String.fromEnvironment('ENTRA_TOKEN'),
       ].whereType<String>().where((token) => token.isNotEmpty).firstOrNull,
       _httpClient = httpClient ?? http.Client(),
       _connectSocket = connectSocket ?? WebSocketChannel.connect {
    _initialBaseUrl = _baseUrl;
    _initialToken = _token;
    _events = StreamController<TaskEventModel>.broadcast(
      onListen: _connect,
      onCancel: _disconnect,
    );
  }

  Uri _baseUrl;
  late final Uri _initialBaseUrl;
  late final String? _initialToken;
  final Duration initialReconnectDelay;
  String? _token;
  int? _tlsProxyPort;
  TailnetTlsTransport? _tlsTransport;
  final http.Client _httpClient;
  final Random? _pairingRandom;
  final WebSocketChannel Function(Uri) _connectSocket;
  final _connection = ValueNotifier(EntraConnection.disconnected);
  late final StreamController<TaskEventModel> _events;
  final _syncRequests = StreamController<void>.broadcast();
  final _unauthorized = StreamController<void>.broadcast(sync: true);
  WebSocketChannel? _socket;
  StreamSubscription<dynamic>? _socketSubscription;
  Timer? _retry;
  int _lastSeq = 0;
  int _failures = 0;
  int _authGeneration = 0;
  bool _disposed = false;

  static Uri defaultBaseUrl() {
    const configured = String.fromEnvironment('ENTRA_API_URL');
    if (configured.isNotEmpty) return Uri.parse(configured);
    if (kIsWeb && (Uri.base.scheme == 'http' || Uri.base.scheme == 'https')) {
      return Uri.parse(Uri.base.origin);
    }
    return Uri.parse('http://127.0.0.1:3192');
  }

  static Uri _withoutCredentials(Uri url) => Uri(
    scheme: url.scheme,
    host: url.host,
    port: url.hasPort ? url.port : null,
    path: url.path,
  );

  @override
  ValueListenable<EntraConnection> get connection => _connection;

  @override
  Uri get baseUrl => _baseUrl;

  @override
  int get lastSeq => _lastSeq;

  @override
  Stream<TaskEventModel> get events => _events.stream;

  @override
  Stream<void> get syncRequests => _syncRequests.stream;

  @override
  Stream<void> get unauthorized => _unauthorized.stream;

  Uri _uri(List<String> segments, [Uri? endpoint]) {
    final base = endpoint ?? _baseUrl;
    return Uri(
      scheme: base.scheme,
      host: base.host,
      port: base.hasPort ? base.port : null,
      pathSegments: [
        ...base.pathSegments.where((segment) => segment.isNotEmpty),
        ...segments,
      ],
    );
  }

  Future<Object?> _request(
    List<String> path, {
    Map<String, Object?>? body,
    Map<String, String>? queryParameters,
    String? method,
    bool decodeResponse = true,
    Duration? timeout,
  }) async {
    final uri = _uri(path);
    final response = await _send(
      queryParameters == null || queryParameters.isEmpty
          ? uri
          : uri.replace(queryParameters: queryParameters),
      body: body,
      method: method,
      timeout: timeout,
    );
    if (!decodeResponse) return null;
    return _decode(response);
  }

  Object? _decode(http.Response response) {
    final content = utf8.decode(response.bodyBytes);
    return content.trim().isNotEmpty ? jsonDecode(content) : null;
  }

  Future<http.Response> _send(
    Uri uri, {
    Map<String, Object?>? body,
    String? method,
    String accept = 'application/json',
    bool sendToken = true,
    bool followRedirects = true,
    http.Client? transport,
    Duration? timeout,
  }) async {
    final authGeneration = _authGeneration;
    final token = sendToken ? _token : null;
    final request = http.Request(method ?? (body == null ? 'GET' : 'POST'), uri)
      ..followRedirects = followRedirects;
    request.headers.addAll({
      'Accept': accept,
      if (token != null) 'Authorization': 'Bearer $token',
      if (body != null) 'Content-Type': 'application/json',
    });
    if (body != null) request.body = jsonEncode(body);
    final client = transport ?? _tlsTransport?.client ?? _httpClient;
    final response = await client
        .send(request)
        .then(http.Response.fromStream)
        .timeout(timeout ?? const Duration(seconds: 12));
    if (response.statusCode < 200 || response.statusCode >= 300) {
      if (response.statusCode == 401 &&
          token != null &&
          authGeneration == _authGeneration &&
          !_disposed) {
        _unauthorized.add(null);
      }
      String? detail;
      try {
        final data = jsonDecode(utf8.decode(response.bodyBytes));
        if (data is Map) {
          final description = data['message'] ?? data['error'];
          if (description is String) detail = description;
        }
      } on FormatException {
        // A proxy can return a non-JSON error page.
      }
      throw EntraApiException(
        detail ?? '${uri.path} returned HTTP ${response.statusCode}.',
        statusCode: response.statusCode,
      );
    }
    return response;
  }

  Object? _value(Object? json, String key) {
    if (json is! Map) return json;
    final data = json[key] ?? json['data'];
    return data is Map && data.containsKey(key) ? data[key] : data ?? json;
  }

  Future<List<T>> _list<T>(
    List<String> path,
    T Function(Map<String, dynamic>) decode, {
    Map<String, String>? queryParameters,
  }) async {
    final collection = path.last;
    final json = _value(
      await _request(path, queryParameters: queryParameters),
      collection,
    );
    if (json is! List) {
      throw EntraApiException('Expected a list of $collection.');
    }
    return json
        .map((item) => decode(Map<String, dynamic>.from(item as Map)))
        .toList(growable: false);
  }

  Future<T> _writeItem<T>(
    List<String> path,
    String key,
    Map<String, Object?> body,
    T Function(Map<String, dynamic>) decode, {
    String? method,
    Duration? timeout,
  }) async {
    final json = _value(
      await _request(path, body: body, method: method, timeout: timeout),
      key,
    );
    if (json is! Map || json['id'] is! String) {
      throw EntraApiException('Expected a $key from the server.');
    }
    return decode(Map<String, dynamic>.from(json));
  }

  @override
  Future<void> health() async {
    await _request(['health'], decodeResponse: false);
  }

  @override
  Future<List<ProviderProfile>> listProviders() =>
      _list(['api', 'providers'], ProviderProfile.fromJson);

  @override
  Future<List<AgentModel>> listAgents() =>
      _list(['api', 'agents'], AgentModel.fromJson);

  @override
  Future<AgentModel> createAgent({
    required String name,
    required String providerId,
  }) => _writeItem(
    ['api', 'agents'],
    'agent',
    {'name': name, 'providerId': providerId},
    AgentModel.fromJson,
  );

  @override
  Future<List<ConversationModel>> listConversations() =>
      _list(['api', 'conversations'], ConversationModel.fromJson);

  @override
  Future<ConversationModel> createConversation({
    required String agentId,
    required String title,
  }) => _writeItem(
    ['api', 'conversations'],
    'conversation',
    {'agentId': agentId, 'title': title},
    ConversationModel.fromJson,
  );

  @override
  Future<List<MessageModel>> listMessages(String conversationId) => _list([
    'api',
    'conversations',
    conversationId,
    'messages',
  ], MessageModel.fromJson);

  @override
  Future<List<MemoryItem>> listMemories({
    String? scope,
    String? ownerId,
    String? query,
  }) => _list(
    ['api', 'memories'],
    MemoryItem.fromJson,
    queryParameters: {'scope': ?scope, 'ownerId': ?ownerId, 'q': ?query},
  );

  @override
  Future<MemoryItem> createMemory({
    required String scope,
    required String ownerId,
    required String type,
    required String title,
    required String content,
  }) => _writeItem(
    ['api', 'memories'],
    'memory',
    {
      'scope': scope,
      'ownerId': ownerId,
      'type': type,
      'title': title,
      'content': content,
    },
    MemoryItem.fromJson,
  );

  @override
  Future<MemoryItem> updateMemory(
    String id, {
    required int expectedVersion,
    String? title,
    String? content,
    String? type,
  }) => _writeItem(
    ['api', 'memories', id],
    'memory',
    {
      'expectedVersion': expectedVersion,
      'title': ?title,
      'content': ?content,
      'type': ?type,
    },
    MemoryItem.fromJson,
    method: 'PATCH',
  );

  @override
  Future<void> deleteMemory(String id, {required int expectedVersion}) async {
    await _request(
      ['api', 'memories', id],
      queryParameters: {'expectedVersion': '$expectedVersion'},
      method: 'DELETE',
      decodeResponse: false,
    );
  }

  @override
  Future<List<DreamRun>> listDreamRuns() =>
      _list(['api', 'dream', 'runs'], DreamRun.fromJson);

  @override
  Future<DreamRun> triggerDream({String? conversationId, String? agentId}) =>
      _writeItem(
        ['api', 'dream', 'trigger'],
        'run',
        {'conversationId': ?conversationId, 'agentId': ?agentId},
        DreamRun.fromJson,
        timeout: const Duration(seconds: 45),
      );

  @override
  Future<String> fetchArtifactContent(String artifactId) async {
    final response = await _send(
      _uri(['api', 'artifacts', artifactId]),
      accept: 'text/plain, */*',
    );
    return utf8.decode(response.bodyBytes);
  }

  @override
  Future<void> prompt(String conversationId, String content) async {
    await _request(
      ['api', 'conversations', conversationId, 'prompt'],
      body: {'content': content},
      decodeResponse: false,
    );
  }

  @override
  Future<void> cancel(String conversationId) async {
    await _request(
      ['api', 'conversations', conversationId, 'cancel'],
      body: {},
      decodeResponse: false,
    );
  }

  @override
  Future<void> resolveApproval(
    String approvalId, {
    required bool approved,
    Map<String, String>? parameters,
  }) async {
    await _request(
      ['api', 'approvals', approvalId, 'resolve'],
      body: {'approved': approved, 'parameters': ?parameters},
      decodeResponse: false,
    );
  }

  @override
  Future<PairingPayload> createPairingSession() async {
    final json = _value(
      await _request(['api', 'pairing', 'sessions'], body: {}),
      'pairing',
    );
    if (json is! Map) {
      throw const EntraApiException(
        'Expected a pairing payload from the server.',
      );
    }
    return PairingPayload.fromJson(Map<String, dynamic>.from(json));
  }

  @override
  Future<PairingRedemption> redeemPairing({
    required String pairCode,
    required String name,
    required String platform,
    Uri? baseUrl,
    int? tlsProxyPort,
    String? serverPubKey,
  }) async {
    final endpoint = baseUrl ?? _baseUrl;
    final current =
        baseUrl == null ||
        (baseUrl == _baseUrl && tlsProxyPort == _tlsProxyPort);
    final temporary = !current && tlsProxyPort != null
        ? TailnetTlsTransport(tlsProxyPort)
        : null;
    final transport =
        (current ? _tlsTransport : temporary)?.client ?? _httpClient;
    try {
      if (serverPubKey != null) {
        await _verifyPairingIdentity(endpoint, transport, serverPubKey);
      }
      final response = await _send(
        _uri(['api', 'pairing', 'redeem'], endpoint),
        body: {'pairCode': pairCode, 'name': name, 'platform': platform},
        sendToken: false,
        followRedirects: false,
        transport: transport,
      );
      final json = _value(_decode(response), 'credentials');
      if (json is! Map ||
          json['deviceToken'] is! String ||
          (json['deviceToken'] as String).trim().isEmpty) {
        throw const EntraApiException(
          'Expected a device token from the server.',
        );
      }
      return PairingRedemption(
        deviceToken: json['deviceToken'] as String,
        tailnetEndpoint:
            (json['tailnetEndpoint'] ?? json['endpoint']) as String?,
        serverPubKey: json['serverPubKey'] as String?,
        deviceId: switch (json['device']) {
          {'id': String id} => id,
          _ => null,
        },
      );
    } finally {
      temporary?.client.close();
    }
  }

  Future<void> _verifyPairingIdentity(
    Uri endpoint,
    http.Client transport,
    String serverPubKey,
  ) async {
    const mismatch = EntraApiException(
      'The server could not prove it matches the pairing QR key.',
    );
    final key = decodeEd25519PublicKey(serverPubKey);
    if (key == null) throw mismatch;

    final random = _pairingRandom ?? Random.secure();
    final nonce = base64Url
        .encode(List.generate(32, (_) => random.nextInt(256)))
        .replaceAll('=', '');
    try {
      final response = await _send(
        _uri([
          'api',
          'pairing',
          'identity',
        ], endpoint).replace(queryParameters: {'nonce': nonce}),
        sendToken: false,
        followRedirects: false,
        transport: transport,
      );
      final proof = _decode(response);
      if (proof is Map) {
        final signature = proof['signature'];
        final reportedKey = proof['serverPubKey'];
        final keyMatches =
            !proof.containsKey('serverPubKey') ||
            (reportedKey is String &&
                listEquals(key, decodeEd25519PublicKey(reportedKey)));
        if (keyMatches &&
            signature is String &&
            signature.length <= 88 &&
            verifyEd25519(
              publicKey: key,
              message: utf8.encode('entra-pair-v1:$nonce'),
              signature: base64Url.decode(base64Url.normalize(signature)),
            )) {
          return;
        }
      }
    } on EntraApiException {
      throw const EntraApiException(
        'The server pairing identity is unavailable.',
      );
    } on FormatException {
      throw mismatch;
    }
    throw mismatch;
  }

  @override
  Future<List<DeviceModel>> listDevices() =>
      _list(['api', 'devices'], DeviceModel.fromJson);

  @override
  Future<void> revokeDevice(String id) =>
      _request(['api', 'devices', id], method: 'DELETE', decodeResponse: false);

  @override
  Future<TailscaleStatus> getTailscaleStatus() async {
    final json = _value(
      await _request(['api', 'network', 'tailscale']),
      'tailscale',
    );
    final status = json is Map && json['status'] is Map ? json['status'] : json;
    if (status is! Map) {
      throw const EntraApiException(
        'Expected Tailscale status from the server.',
      );
    }
    return TailscaleStatus.fromJson(status);
  }

  @override
  Future<void> enableTailscaleServe() => _request(
    ['api', 'network', 'tailscale', 'serve'],
    body: {},
    decodeResponse: false,
  );

  @override
  void updateBaseUrlAndToken(Uri baseUrl, String token, {int? tlsProxyPort}) =>
      _setSession(baseUrl, token, tlsProxyPort);

  @override
  void resetCredentials() => _setSession(_initialBaseUrl, _initialToken, null);

  void _setSession(Uri baseUrl, String? token, int? tlsProxyPort) {
    if (_disposed ||
        (baseUrl == _baseUrl &&
            token == _token &&
            tlsProxyPort == _tlsProxyPort)) {
      return;
    }
    final tlsTransport = tlsProxyPort == null
        ? null
        : TailnetTlsTransport(tlsProxyPort);
    _disconnect();
    _authGeneration++;
    _tlsTransport?.client.close();
    _tlsTransport = tlsTransport;
    _tlsProxyPort = tlsProxyPort;
    if (baseUrl != _baseUrl || token != _token) _lastSeq = 0;
    _failures = 0;
    _baseUrl = baseUrl;
    _token = token;
    unawaited(_connect());
  }

  Future<void> _connect() async {
    if (_disposed || !_events.hasListener || _socket != null) return;
    _connection.value = _failures == 0
        ? EntraConnection.connecting
        : EntraConnection.reconnecting;
    final uri = _uri(['ws']).replace(
      scheme: baseUrl.scheme == 'https' ? 'wss' : 'ws',
      queryParameters: {'lastSeq': '$_lastSeq', 'token': ?_token},
    );
    WebSocketChannel? channel;
    try {
      final socket = channel =
          _tlsTransport?.connect(uri) ?? _connectSocket(uri);
      _socket = socket;
      _socketSubscription = socket.stream.listen(
        (frame) {
          if (_socket == socket) _onFrame(frame);
        },
        onError: (Object _) => _scheduleReconnect(socket),
        onDone: () => _scheduleReconnect(socket),
      );
      await socket.ready.timeout(const Duration(seconds: 8));
      if (_socket == socket) {
        _failures = 0;
        _connection.value = EntraConnection.connected;
      }
    } catch (_) {
      _scheduleReconnect(channel);
    }
  }

  void _onFrame(dynamic frame) {
    try {
      final json = jsonDecode(
        frame is String ? frame : utf8.decode(frame as List<int>),
      );
      if (json is Map && json['type'] == 'sync_required') {
        _lastSeq = 0;
        _syncRequests.add(null);
        return;
      }
      final payload = json is Map && json.containsKey('event')
          ? json['event']
          : json;
      if (payload is! Map<String, dynamic> ||
          payload['seq'] is! int ||
          (payload['seq'] as int) <= 0 ||
          !_taskEventTypes.contains(payload['type']) ||
          payload['id'] is! String ||
          payload['payload'] is! Map<String, dynamic> ||
          payload['createdAt'] is! String) {
        return;
      }
      final event = TaskEventModel.fromJson(payload);
      // Replayed events can overlap.
      if (event.seq <= _lastSeq) return;
      _lastSeq = event.seq;
      _events.add(event);
    } on FormatException {
      // Ignore non-event frames.
    } on TypeError {
      // Ignore malformed events without advancing the resume cursor.
    }
  }

  void _scheduleReconnect(WebSocketChannel? socket) {
    if (_disposed ||
        _socket != socket ||
        !_events.hasListener ||
        _retry != null) {
      return;
    }
    _closeSocket();
    _connection.value = EntraConnection.reconnecting;
    final exponent = _failures.clamp(0, 5);
    _failures++;
    _retry = Timer(initialReconnectDelay * (1 << exponent), () {
      _retry = null;
      unawaited(_connect());
    });
  }

  void _closeSocket() {
    final socket = _socket;
    final subscription = _socketSubscription;
    _socket = null;
    _socketSubscription = null;
    unawaited(subscription?.cancel());
    unawaited(socket?.sink.close().then<void>((_) {}, onError: (Object _) {}));
  }

  void _disconnect() {
    _retry?.cancel();
    _retry = null;
    _closeSocket();
    if (!_disposed) _connection.value = EntraConnection.disconnected;
  }

  @override
  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _disconnect();
    unawaited(_events.close());
    unawaited(_syncRequests.close());
    unawaited(_unauthorized.close());
    _tlsTransport?.client.close();
    _httpClient.close();
    _connection.dispose();
  }
}

// Wire values from TaskEventTypeSchema in packages/contracts/src/schemas.ts.
const _taskEventTypes = {
  'run_started',
  'run_finished',
  'run_failed',
  'run_cancelled',
  'message_delta',
  'tool_call',
  'tool_update',
  'plan_updated',
  'mode_changed',
  'trace_metrics',
  'approval_requested',
  'approval_resolved',
  'a2ui_surface',
  'human_interrupt',
  'task_updated',
};
