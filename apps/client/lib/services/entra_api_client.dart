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

abstract interface class ConfigurableAgentClient {
  Future<AgentModel> createConfiguredAgent({
    required String name,
    required String providerId,
    String? role,
    String? workspacePath,
    String? projectId,
    List<String>? memoryScopes,
  });
}

typedef ChannelSnapshot = ({
  ChannelModel channel,
  List<ChannelMessageModel> messages,
  Map<String, String> memberThreads,
  int pending,
  int? nextBefore,
});

abstract interface class CollaborationClient {
  Map<String, ConversationThreadModel>? get threadMetadata;
  Future<({ConversationModel conversation, ConversationThreadModel thread})>
  createSideThread(String parent, String title, {String? branchMessageId});
  Future<ConversationThreadModel> archiveThread(String id, bool archived);
  Future<AssistantChat> readAssistantChat(
    String conversationId,
    String messageId,
  );
  Future<List<ChannelModel>> listChannels();
  Future<ChannelSnapshot> readChannel(String id, {int? before});
  Future<ChannelModel> writeChannel(String? id, Map<String, Object?> fields);
  Future<void> sendChannelMessage(String id, String content, {String? replyTo});
}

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
  Future<List<TaskModel>> listTasks({String? status, String? agentId});
  Future<TaskModel> createTask({
    required String agentId,
    required String title,
    required String description,
    String? priority,
    String? outcomeId,
    String? conversationId,
    bool autoStart = false,
    int? maxAttempts,
  });
  Future<TaskModel> startTask(String id);
  Future<TaskModel> retryTask(String id);
  Future<TaskModel> cancelTask(String id);
  Future<TaskModel> resumeTask(String id);
  Future<List<TaskEventModel>> listTaskEvents(String id);
  Future<List<SkillModel>> listSkills({String? scope, String? ownerId});
  Future<SkillModel> createSkill({
    required String slug,
    required String name,
    required String description,
    required String scope,
    required String ownerId,
    required String markdownContent,
    String? sourceTaskId,
  });
  Future<({SkillModel skill, bool passed, String details})> validateSkill(
    String id, {
    String? samplePrompt,
    String? expectedKeyword,
  });
  Future<SkillModel> installSkill(String id, {required String agentId});
  Future<List<SkillVersion>> listSkillVersions(String id);
  Future<List<OutcomeModel>> listOutcomes();
  Future<OutcomeModel> createOutcome({
    String? ownerId,
    required String title,
    required String aim,
    List<String>? needs,
    List<String>? results,
  });
  Future<OutcomeModel> updateOutcome(
    String id, {
    String? title,
    String? aim,
    String? status,
    List<String>? needs,
    List<String>? results,
    List<String>? routineIds,
    List<String>? taskIds,
  });
  Future<List<RoutineModel>> listRoutines();
  Future<RoutineModel> createRoutine({
    required String agentId,
    String? outcomeId,
    required String title,
    required String prompt,
    required int intervalMinutes,
    bool enabled = true,
  });
  Future<RoutineModel> updateRoutine(
    String id, {
    String? title,
    String? prompt,
    int? intervalMinutes,
    bool? enabled,
  });
  Future<({TaskModel task, RoutineModel routine})> triggerRoutine(String id);
  Future<String> fetchArtifactContent(String artifactId);
  Future<void> prompt(String conversationId, String content);
  Future<({bool accepted, String? runId})> submitA2uiAction(
    String conversationId, {
    required String surfaceId,
    required String componentId,
    required String actionName,
    required Map<String, Object?> payload,
    String? instanceId,
    String? messageId,
  });
  Future<void> cancel(String conversationId);
  Future<({String title, String content})> fetchMemoryApprovalPreview(
    String approvalId,
  );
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
  Future<EdgeRelayStatus> getEdgeRelayStatus();
  Future<void> enableTailscaleServe();
  void updateBaseUrlAndToken(Uri baseUrl, String token, {int? tlsProxyPort});
  void resetCredentials();
  void dispose();
}

class SkillVersion {
  const SkillVersion({
    required this.id,
    required this.skillId,
    required this.version,
    required this.markdownContent,
    required this.validationStatus,
    required this.createdAt,
  });

  factory SkillVersion.fromJson(Map<String, dynamic> json) => SkillVersion(
    id: json['id'] as String,
    skillId: json['skillId'] as String,
    version: json['version'] as int,
    markdownContent: json['markdownContent'] as String,
    validationStatus: json['validationStatus'] as String,
    createdAt: json['createdAt'] as String,
  );

  final String id;
  final String skillId;
  final int version;
  final String markdownContent;
  final String validationStatus;
  final String createdAt;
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

class EdgeRelayStatus {
  const EdgeRelayStatus({
    this.enabled = false,
    this.relayUrl,
    this.lastSyncAt,
    this.status = 'disabled',
  });

  factory EdgeRelayStatus.fromJson(Map<dynamic, dynamic> json) =>
      EdgeRelayStatus(
        enabled: json['enabled'] == true,
        relayUrl: json['relayUrl'] as String?,
        lastSyncAt: json['lastSyncAt'] as String?,
        status:
            json['status'] as String? ??
            (json['enabled'] == true ? 'unknown' : 'disabled'),
      );

  final bool enabled;
  final String? relayUrl;
  final String? lastSyncAt;
  final String status;
}

class EntraApiException implements Exception {
  const EntraApiException(this.message, {this.statusCode});

  final String message;
  final int? statusCode;

  @override
  String toString() => message;
}

class HttpEntraApiClient
    implements EntraClient, ConfigurableAgentClient, CollaborationClient {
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
      sync: true,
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
  final _syncRequests = StreamController<void>.broadcast(sync: true);
  final _unauthorized = StreamController<void>.broadcast(sync: true);
  WebSocketChannel? _socket;
  StreamSubscription<dynamic>? _socketSubscription;
  Timer? _retry;
  int _lastSeq = 0;
  String? _lastEventId;
  String? _journalGeneration;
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
    bool execution = false,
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
      if (execution) 'X-Entra-Execution': '2',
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
    return _decodeItem(json, key, decode);
  }

  T _decodeItem<T>(
    Object? json,
    String key,
    T Function(Map<String, dynamic>) decode,
  ) {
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
  Future<List<ProviderProfile>> listProviders() => _list(
    ['api', 'providers'],
    (json) => ProviderProfile.fromJson({
      ...json,
      'status': json['authStatus'] ?? json['status'],
    }),
  );

  @override
  Future<List<AgentModel>> listAgents() =>
      _list(['api', 'agents'], AgentModel.fromJson);

  @override
  Future<AgentModel> createAgent({
    required String name,
    required String providerId,
  }) => createConfiguredAgent(name: name, providerId: providerId);

  @override
  Future<AgentModel> createConfiguredAgent({
    required String name,
    required String providerId,
    String? role,
    String? workspacePath,
    String? projectId,
    List<String>? memoryScopes,
  }) => _writeItem(
    ['api', 'agents'],
    'agent',
    {
      'name': name,
      'providerId': providerId,
      'role': ?role,
      'workspacePath': ?workspacePath,
      'projectId': ?projectId,
      'memoryScopes': ?memoryScopes,
    },
    AgentModel.fromJson,
  );

  @override
  Map<String, ConversationThreadModel>? threadMetadata;

  @override
  Future<List<ConversationModel>> listConversations() async {
    final data = await _request(
      ['api', 'conversations'],
      queryParameters: {'threads': '1'},
    );
    final records = data is Map ? data['threads'] : null;
    threadMetadata = records is List
        ? {
            for (final raw in records.whereType<Map>())
              if (raw['id'] is String)
                raw['id'] as String: ConversationThreadModel.fromJson(
                  Map<String, dynamic>.from(raw),
                ),
          }
        : null;
    final chats = _value(data, 'conversations');
    if (chats is! List) {
      throw EntraApiException('Expected a list of conversations.');
    }
    return chats
        .map(
          (row) =>
              ConversationModel.fromJson(Map<String, dynamic>.from(row as Map)),
        )
        .toList();
  }

  @override
  Future<({ConversationModel conversation, ConversationThreadModel thread})>
  createSideThread(
    String parent,
    String title, {
    String? branchMessageId,
  }) async {
    final result = await _request(
      ['api', 'conversations', parent, 'side-threads'],
      body: {'title': title, 'branchMessageId': ?branchMessageId},
    );
    if (result is! Map) throw EntraApiException('Expected the new thread.');
    return (
      conversation: _decodeItem(
        result['conversation'],
        'conversation',
        ConversationModel.fromJson,
      ),
      thread: _decodeItem(
        result['thread'],
        'thread',
        ConversationThreadModel.fromJson,
      ),
    );
  }

  @override
  Future<ConversationThreadModel> archiveThread(String id, bool archived) =>
      _writeItem(
        ['api', 'conversations', id, 'archive'],
        'thread',
        {'archived': archived},
        ConversationThreadModel.fromJson,
        method: 'PATCH',
      );

  @override
  Future<List<ChannelModel>> listChannels() =>
      _list(['api', 'channels'], ChannelModel.fromJson);

  @override
  Future<ChannelSnapshot> readChannel(String id, {int? before}) async {
    final result = await _request(
      ['api', 'channels', id],
      queryParameters: {if (before != null) 'before': before.toString()},
    );
    if (result is! Map) {
      throw EntraApiException('Expected the channel transcript.');
    }
    return (
      channel: _decodeItem(result['channel'], 'channel', ChannelModel.fromJson),
      messages: (result['messages'] as List? ?? const [])
          .map(
            (row) => ChannelMessageModel.fromJson(
              Map<String, dynamic>.from(row as Map),
            ),
          )
          .toList(),
      memberThreads: {
        for (final row
            in (result['members'] as List? ?? const []).whereType<Map>())
          if (row['agentId'] is String && row['threadId'] is String)
            row['agentId'] as String: row['threadId'] as String,
      },
      pending: result['pending'] as int? ?? 0,
      nextBefore: result['nextBefore'] as int?,
    );
  }

  @override
  Future<ChannelModel> writeChannel(String? id, Map<String, Object?> fields) =>
      _writeItem(
        ['api', 'channels', ?id],
        'channel',
        fields,
        ChannelModel.fromJson,
        method: id == null ? 'POST' : 'PATCH',
      );

  @override
  Future<void> sendChannelMessage(
    String id,
    String content, {
    String? replyTo,
  }) async {
    await _request(
      ['api', 'channels', id, 'messages'],
      body: {'content': content, 'replyToMessageId': ?replyTo},
    );
  }

  @override
  Future<ConversationModel> createConversation({
    required String agentId,
    required String title,
  }) async {
    final result = await _request(
      ['api', 'conversations'],
      body: {'agentId': agentId, 'title': title},
    );
    final rawThread = result is Map ? result['thread'] : null;
    if (rawThread is Map<String, dynamic>) {
      final thread = ConversationThreadModel.fromJson(rawThread);
      (threadMetadata ??= {})[thread.id] = thread;
    }
    return _decodeItem(
      _value(result, 'conversation'),
      'conversation',
      ConversationModel.fromJson,
    );
  }

  @override
  Future<List<MessageModel>> listMessages(String conversationId) async {
    final generation = _authGeneration;
    final data = await _request([
      'api',
      'conversations',
      conversationId,
      'messages',
    ]);
    _checkIdentity(generation);
    final rows = _value(data, 'messages');
    if (rows is! List) {
      throw const EntraApiException('Expected a list of messages.');
    }
    final messages = rows
        .map((m) => MessageModel.fromJson(Map<String, dynamic>.from(m as Map)))
        .toList(growable: false);
    if (!_latestSubmission.containsKey(conversationId)) {
      final id = data is Map ? data['cancelRequestId'] : null;
      if (id is String && _uuid.hasMatch(id)) {
        _submitted[conversationId] = id;
        _negotiated = true;
      } else {
        _submitted.remove(conversationId);
      }
    }
    return messages;
  }

  @override
  Future<AssistantChat> readAssistantChat(
    String conversationId,
    String messageId,
  ) async {
    final result = await _request([
      'api',
      'conversations',
      conversationId,
      'messages',
      messageId,
      'assistant-chat',
    ]);
    if (result is! Map<String, dynamic> ||
        result['participants'] is! List ||
        result['messages'] is! List ||
        result['focusMessageId'] is! String) {
      throw const EntraApiException(
        'Expected an assistant chat from the server.',
      );
    }
    return AssistantChat.fromJson(result);
  }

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
  Future<List<TaskModel>> listTasks({String? status, String? agentId}) => _list(
    ['api', 'tasks'],
    TaskModel.fromJson,
    queryParameters: {'status': ?status, 'agentId': ?agentId},
  );

  @override
  Future<TaskModel> createTask({
    required String agentId,
    required String title,
    required String description,
    String? priority,
    String? outcomeId,
    String? conversationId,
    bool autoStart = false,
    int? maxAttempts,
  }) => _writeItem(
    ['api', 'tasks'],
    'task',
    {
      'agentId': agentId,
      'title': title,
      'description': description,
      'priority': ?priority,
      'outcomeId': ?outcomeId,
      'conversationId': ?conversationId,
      'autoStart': autoStart,
      'maxAttempts': ?maxAttempts,
    },
    TaskModel.fromJson,
  );

  Future<TaskModel> _taskAction(String id, String action) =>
      _writeItem(['api', 'tasks', id, action], 'task', {}, TaskModel.fromJson);

  @override
  Future<TaskModel> startTask(String id) => _taskAction(id, 'start');

  @override
  Future<TaskModel> retryTask(String id) => _taskAction(id, 'retry');

  @override
  Future<TaskModel> cancelTask(String id) => _taskAction(id, 'cancel');

  @override
  Future<TaskModel> resumeTask(String id) => _taskAction(id, 'resume');

  @override
  Future<List<TaskEventModel>> listTaskEvents(String id) =>
      _list(['api', 'tasks', id, 'events'], TaskEventModel.fromJson);

  @override
  Future<List<SkillModel>> listSkills({String? scope, String? ownerId}) =>
      _list(
        ['api', 'skills'],
        SkillModel.fromJson,
        queryParameters: {'scope': ?scope, 'ownerId': ?ownerId},
      );

  @override
  Future<SkillModel> createSkill({
    required String slug,
    required String name,
    required String description,
    required String scope,
    required String ownerId,
    required String markdownContent,
    String? sourceTaskId,
  }) => _writeItem(
    ['api', 'skills'],
    'skill',
    {
      'slug': slug,
      'name': name,
      'description': description,
      'scope': scope,
      'ownerId': ownerId,
      'markdownContent': markdownContent,
      'sourceTaskId': ?sourceTaskId,
    },
    SkillModel.fromJson,
  );

  @override
  Future<({SkillModel skill, bool passed, String details})> validateSkill(
    String id, {
    String? samplePrompt,
    String? expectedKeyword,
  }) async {
    final json = await _request(
      ['api', 'skills', id, 'validate'],
      body: {
        'samplePrompt': ?samplePrompt,
        'expectedKeyword': ?expectedKeyword,
      },
    );
    if (json is! Map || json['passed'] is! bool || json['details'] is! String) {
      throw const EntraApiException('Expected a skill validation result.');
    }
    return (
      skill: _decodeItem(json['skill'], 'skill', SkillModel.fromJson),
      passed: json['passed'] as bool,
      details: json['details'] as String,
    );
  }

  @override
  Future<SkillModel> installSkill(String id, {required String agentId}) =>
      _writeItem(
        ['api', 'skills', id, 'install'],
        'skill',
        {'agentId': agentId},
        SkillModel.fromJson,
      );

  @override
  Future<List<SkillVersion>> listSkillVersions(String id) =>
      _list(['api', 'skills', id, 'versions'], SkillVersion.fromJson);

  @override
  Future<List<OutcomeModel>> listOutcomes() =>
      _list(['api', 'outcomes'], OutcomeModel.fromJson);

  @override
  Future<OutcomeModel> createOutcome({
    String? ownerId,
    required String title,
    required String aim,
    List<String>? needs,
    List<String>? results,
  }) => _writeItem(
    ['api', 'outcomes'],
    'outcome',
    {
      'ownerId': ?ownerId,
      'title': title,
      'aim': aim,
      'needs': ?needs,
      'results': ?results,
    },
    OutcomeModel.fromJson,
  );

  @override
  Future<OutcomeModel> updateOutcome(
    String id, {
    String? title,
    String? aim,
    String? status,
    List<String>? needs,
    List<String>? results,
    List<String>? routineIds,
    List<String>? taskIds,
  }) => _writeItem(
    ['api', 'outcomes', id],
    'outcome',
    {
      'title': ?title,
      'aim': ?aim,
      'status': ?status,
      'needs': ?needs,
      'results': ?results,
      'routineIds': ?routineIds,
      'taskIds': ?taskIds,
    },
    OutcomeModel.fromJson,
    method: 'PATCH',
  );

  @override
  Future<List<RoutineModel>> listRoutines() =>
      _list(['api', 'routines'], RoutineModel.fromJson);

  @override
  Future<RoutineModel> createRoutine({
    required String agentId,
    String? outcomeId,
    required String title,
    required String prompt,
    required int intervalMinutes,
    bool enabled = true,
  }) => _writeItem(
    ['api', 'routines'],
    'routine',
    {
      'agentId': agentId,
      'outcomeId': ?outcomeId,
      'title': title,
      'prompt': prompt,
      'intervalMinutes': intervalMinutes,
      'enabled': enabled,
    },
    RoutineModel.fromJson,
  );

  @override
  Future<RoutineModel> updateRoutine(
    String id, {
    String? title,
    String? prompt,
    int? intervalMinutes,
    bool? enabled,
  }) => _writeItem(
    ['api', 'routines', id],
    'routine',
    {
      'title': ?title,
      'prompt': ?prompt,
      'intervalMinutes': ?intervalMinutes,
      'enabled': ?enabled,
    },
    RoutineModel.fromJson,
    method: 'PATCH',
  );

  @override
  Future<({TaskModel task, RoutineModel routine})> triggerRoutine(
    String id,
  ) async {
    final json = await _request(['api', 'routines', id, 'trigger'], body: {});
    if (json is! Map) {
      throw const EntraApiException('Expected a routine trigger result.');
    }
    return (
      task: _decodeItem(json['task'], 'task', TaskModel.fromJson),
      routine: _decodeItem(json['routine'], 'routine', RoutineModel.fromJson),
    );
  }

  @override
  Future<String> fetchArtifactContent(String artifactId) async {
    final response = await _send(
      _uri(['api', 'artifacts', artifactId]),
      accept: 'text/plain, */*',
    );
    return utf8.decode(response.bodyBytes);
  }

  final _submitted = <String, String>{};
  final _latestSubmission = <String, Object>{};
  bool _negotiated = false;
  static final _uuid = RegExp(
    r'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$',
  );

  void _checkIdentity(int generation) {
    if (_disposed || generation != _authGeneration) {
      throw const EntraApiException('Connection changed.');
    }
  }

  Future<int> _executionProtocol() async {
    try {
      final response = await _send(
        _uri(['api', 'execution', 'capabilities']),
        followRedirects: false,
      );
      final caps = _decode(response);
      if (caps is! Map ||
          caps['version'] != 2 ||
          caps['turns'] != true ||
          caps['completeResults'] != true ||
          caps['messageUnits'] is! int ||
          caps['messageUnits'] < 8000) {
        throw const EntraApiException(
          'Incompatible execution protocol.',
          statusCode: 426,
        );
      }
      return 2;
    } on EntraApiException catch (error) {
      if (error.statusCode != 404) rethrow;
    }
    try {
      final caps = _decode(
        await _send(
          _uri(['api', 'runtime', 'capabilities']),
          followRedirects: false,
        ),
      );
      if (caps is! Map ||
          caps['schemaVersion'] != 41 ||
          caps['privateSubmission'] != true ||
          caps['messageUnits'] is! int ||
          caps['messageUnits'] < 8000) {
        throw const EntraApiException('Incompatible runtime.', statusCode: 426);
      }
      return 41;
    } on EntraApiException catch (error) {
      if (!_negotiated && error.statusCode == 404) return 0;
      rethrow;
    }
  }

  String _newRequestId() {
    final random = Random.secure();
    final bytes = List.generate(16, (_) => random.nextInt(256));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    final hex = bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
    return [
      hex.substring(0, 8),
      hex.substring(8, 12),
      hex.substring(12, 16),
      hex.substring(16, 20),
      hex.substring(20),
    ].join('-');
  }

  @override
  Future<void> prompt(String conversationId, String content) async {
    final generation = _authGeneration;
    final protocol = await _executionProtocol();
    final execution = protocol != 0;
    _checkIdentity(generation);
    if (execution) _negotiated = true;
    final id = _newRequestId();
    final submission = Object();
    _latestSubmission[conversationId] = submission;
    _submitted.remove(conversationId);
    final response = await _send(
      _uri(['api', 'conversations', conversationId, 'prompt']),
      body: {'content': content, if (execution) 'runId': id},
      execution: protocol == 2,
      followRedirects: false,
    );
    _checkIdentity(generation);
    if (!execution) return;
    final receipt = _decode(response);
    if (response.statusCode == 202 &&
        protocol == 41 &&
        receipt is Map &&
        receipt['requestId'] == id &&
        receipt['message'] is Map &&
        receipt['message']['id'] == id)
      return; // External Dot message, no local run.
    final key = protocol == 41 ? 'runId' : 'requestId';
    final task = protocol == 41 ? 'taskId' : 'turnId';
    if (response.statusCode != 202 ||
        receipt is! Map ||
        receipt[key] != id ||
        receipt[task] is! String ||
        !_uuid.hasMatch(receipt[task])) {
      throw const EntraApiException(
        'Delivery unconfirmed. Refresh the conversation before resending.',
      );
    }
    if (_latestSubmission[conversationId] == submission) {
      _submitted[conversationId] = id;
    }
  }

  @override
  Future<({bool accepted, String? runId})> submitA2uiAction(
    String conversationId, {
    required String surfaceId,
    required String componentId,
    required String actionName,
    required Map<String, Object?> payload,
    String? instanceId,
    String? messageId,
  }) async {
    final result = _value(
      await _request(
        ['api', 'conversations', conversationId, 'a2ui-action'],
        body: {
          'surfaceId': surfaceId,
          'componentId': componentId,
          'actionName': actionName,
          'payload': payload,
          'instanceId': ?instanceId,
          'messageId': ?messageId,
          'targetRunId': ?instanceId,
          'targetMessageId': ?messageId,
        },
      ),
      'action',
    );
    if (result is! Map || result['accepted'] is! bool) {
      throw const EntraApiException('Expected an A2UI action result.');
    }
    return (
      accepted: result['accepted'] as bool,
      runId: result['runId'] as String?,
    );
  }

  @override
  Future<void> cancel(String conversationId) async {
    final generation = _authGeneration;
    final id = _submitted[conversationId];
    final protocol = await _executionProtocol();
    final execution = protocol != 0;
    _checkIdentity(generation);
    if (execution && (id == null || _submitted[conversationId] != id)) {
      throw const EntraApiException('No confirmed request to cancel.');
    }
    final response = await _send(
      _uri(['api', 'conversations', conversationId, 'cancel']),
      body: {if (execution) 'runId': id},
      execution: protocol == 2,
      followRedirects: false,
    );
    _checkIdentity(generation);
    if (!execution) return;
    final result = _decode(response);
    if (result is! Map || result['cancelled'] != true) {
      throw const EntraApiException('Cancellation unconfirmed.');
    }
    if (_submitted[conversationId] == id) _submitted.remove(conversationId);
  }

  @override
  Future<({String title, String content})> fetchMemoryApprovalPreview(
    String approvalId,
  ) async {
    final result = await _request(['api', 'approvals', approvalId, 'memory']);
    if (result case {
      'title': final String title,
      'content': final String content,
    }) {
      return (title: title, content: content);
    }
    throw const EntraApiException('Expected a memory preview from the server.');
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
  Future<void> revokeDevice(String id) async {
    final generation = _authGeneration;
    final execution = id == 'current' && await _executionProtocol() == 2;
    _checkIdentity(generation);
    await _send(
      _uri(['api', 'devices', id]),
      method: 'DELETE',
      execution: execution,
      followRedirects: false,
    );
  }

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
  Future<EdgeRelayStatus> getEdgeRelayStatus() async {
    final Object? result;
    try {
      result = _value(
        await _request(['api', 'network', 'edge-relay']),
        'edgeRelay',
      );
    } on EntraApiException catch (error) {
      // Hosts predating the optional relay have no status endpoint.
      if (error.statusCode == 404) return const EdgeRelayStatus();
      rethrow;
    }
    if (result is! Map) {
      throw const EntraApiException('Expected Edge Relay status.');
    }
    return EdgeRelayStatus.fromJson(result);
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
    _negotiated = false;
    _submitted.clear();
    _latestSubmission.clear();
    _tlsTransport?.client.close();
    _tlsTransport = tlsTransport;
    _tlsProxyPort = tlsProxyPort;
    if (baseUrl != _baseUrl || token != _token) {
      _lastSeq = 0;
      _lastEventId = null;
      _journalGeneration = null;
    }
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
      queryParameters: {
        'lastSeq': '$_lastSeq',
        'token': ?_token,
        'journalGeneration': ?_journalGeneration,
        if (_journalGeneration != null) 'lastEventId': ?_lastEventId,
      },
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
      if (json is Map) {
        final generation = switch (json['journalGeneration']) {
          String value when value.isNotEmpty && value.length <= 128 => value,
          int value => value.toString(),
          _ => null,
        };
        final changed =
            generation != null &&
            _journalGeneration != null &&
            generation != _journalGeneration;
        _journalGeneration = generation ?? _journalGeneration;
        final syncRequired = json['type'] == 'sync_required';
        if (changed || syncRequired) {
          // Deliver the reset between events from the old and new journals.
          _lastSeq = 0;
          _lastEventId = null;
          _syncRequests.add(null);
        }
        if (syncRequired) return;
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
      _lastEventId = event.id.isNotEmpty && event.id.length <= 128
          ? event.id
          : null;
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
  'message_added',
  'thread_updated',
  'channel_updated',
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
  'skill_updated',
  'outcome_updated',
  'routine_updated',
};
