import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:web_socket_channel/web_socket_channel.dart';

import '../contracts/entra_contracts.g.dart';

enum EntraConnection { connecting, connected, reconnecting, disconnected }

abstract interface class EntraClient {
  ValueListenable<EntraConnection> get connection;
  Stream<TaskEventModel> get events;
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
  Future<String> fetchArtifactContent(String artifactId);
  Future<void> prompt(String conversationId, String content);
  Future<void> cancel(String conversationId);
  Future<void> resolveApproval(
    String approvalId, {
    required bool approved,
    Map<String, String>? parameters,
  });
  void dispose();
}

class EntraApiException implements Exception {
  const EntraApiException(this.message);

  final String message;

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
    this.initialReconnectDelay = const Duration(milliseconds: 500),
  }) : baseUrl = baseUrl ?? defaultBaseUrl(),
       _token = [
         bearerToken,
         localAccessToken,
         Uri.base.queryParameters['token'],
         baseUrl?.queryParameters['token'],
         const String.fromEnvironment('ENTRA_TOKEN'),
       ].whereType<String>().where((token) => token.isNotEmpty).firstOrNull,
       _httpClient = httpClient ?? http.Client(),
       _connectSocket = connectSocket ?? WebSocketChannel.connect {
    _events = StreamController<TaskEventModel>.broadcast(
      onListen: _connect,
      onCancel: _disconnect,
    );
  }

  final Uri baseUrl;
  final Duration initialReconnectDelay;
  final String? _token;
  final http.Client _httpClient;
  final WebSocketChannel Function(Uri) _connectSocket;
  final _connection = ValueNotifier(EntraConnection.disconnected);
  late final StreamController<TaskEventModel> _events;
  WebSocketChannel? _socket;
  StreamSubscription<dynamic>? _socketSubscription;
  Timer? _retry;
  int _lastSeq = 0;
  int _failures = 0;
  bool _disposed = false;

  static Uri defaultBaseUrl() {
    const configured = String.fromEnvironment('ENTRA_API_URL');
    if (configured.isNotEmpty) return Uri.parse(configured);
    if (kIsWeb && (Uri.base.scheme == 'http' || Uri.base.scheme == 'https')) {
      return Uri.parse(Uri.base.origin);
    }
    return Uri.parse('http://127.0.0.1:3192');
  }

  @override
  ValueListenable<EntraConnection> get connection => _connection;

  @override
  Stream<TaskEventModel> get events => _events.stream;

  Uri _uri(List<String> segments) => Uri(
    scheme: baseUrl.scheme,
    host: baseUrl.host,
    port: baseUrl.hasPort ? baseUrl.port : null,
    pathSegments: [
      ...baseUrl.pathSegments.where((segment) => segment.isNotEmpty),
      ...segments,
    ],
  );

  Future<Object?> _request(
    List<String> path, {
    Map<String, Object?>? body,
    bool decodeResponse = true,
  }) async {
    final response = await _send(_uri(path), body: body);
    if (!decodeResponse) return null;
    final content = utf8.decode(response.bodyBytes);
    return content.trim().isNotEmpty ? jsonDecode(content) : null;
  }

  Future<http.Response> _send(
    Uri uri, {
    Map<String, Object?>? body,
    String accept = 'application/json',
  }) async {
    final headers = {
      'Accept': accept,
      if (_token != null) 'Authorization': 'Bearer $_token',
      if (body != null) 'Content-Type': 'application/json',
    };
    final request = body == null
        ? _httpClient.get(uri, headers: headers)
        : _httpClient.post(uri, headers: headers, body: jsonEncode(body));
    final response = await request.timeout(const Duration(seconds: 12));
    if (response.statusCode < 200 || response.statusCode >= 300) {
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
    T Function(Map<String, dynamic>) decode,
  ) async {
    final json = _value(await _request(path), path.last);
    if (json is! List) {
      throw EntraApiException('Expected a list of ${path.last}.');
    }
    return json
        .map((item) => decode(Map<String, dynamic>.from(item as Map)))
        .toList(growable: false);
  }

  Future<T> _create<T>(
    String collection,
    String key,
    Map<String, Object?> body,
    T Function(Map<String, dynamic>) decode,
  ) async {
    final json = _value(await _request(['api', collection], body: body), key);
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
  }) => _create('agents', 'agent', {
    'name': name,
    'providerId': providerId,
  }, AgentModel.fromJson);

  @override
  Future<List<ConversationModel>> listConversations() =>
      _list(['api', 'conversations'], ConversationModel.fromJson);

  @override
  Future<ConversationModel> createConversation({
    required String agentId,
    required String title,
  }) => _create('conversations', 'conversation', {
    'agentId': agentId,
    'title': title,
  }, ConversationModel.fromJson);

  @override
  Future<List<MessageModel>> listMessages(String conversationId) => _list([
    'api',
    'conversations',
    conversationId,
    'messages',
  ], MessageModel.fromJson);

  @override
  Future<String> fetchArtifactContent(String artifactId) async {
    final uri = _uri(['api', 'artifacts', artifactId]);
    final response = await _send(
      _token == null ? uri : uri.replace(queryParameters: {'token': _token}),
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
      final socket = channel = _connectSocket(uri);
      _socket = socket;
      _socketSubscription = socket.stream.listen(
        _onFrame,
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
