import 'dart:async';

import 'package:flutter/foundation.dart';

import '../contracts/entra_contracts.g.dart';
import 'entra_api_client.dart';

class DemoEntraClient implements EntraClient {
  DemoEntraClient() {
    _messages['demo-chat'] = [
      MessageModel.fromJson({
        'id': 'demo-welcome',
        'conversationId': 'demo-chat',
        'role': 'assistant',
        'content': 'This is the ENTRA demo. Send a message to see a streamed reply and live trace.',
        'createdAt': _now,
      }),
    ];
  }

  static String get _now => DateTime.now().toUtc().toIso8601String();

  final _connection = ValueNotifier(EntraConnection.connected);
  final _events = StreamController<TaskEventModel>.broadcast();
  final _timers = <String, Timer>{};
  final _runs = <String, String>{};
  final _messages = <String, List<MessageModel>>{};
  final _providers = [
    ProviderProfile.fromJson({
      'id': 'codex',
      'name': 'Codex',
      'kind': 'codex-app-server',
      'status': 'ready',
    }),
    ProviderProfile.fromJson({
      'id': 'grok',
      'name': 'Grok',
      'kind': 'grok-acp',
      'status': 'ready',
    }),
  ];
  final _agents = [
    AgentModel.fromJson({'id': 'code', 'name': 'Code', 'providerId': 'codex'}),
    AgentModel.fromJson({'id': 'build', 'name': 'Build', 'providerId': 'grok'}),
  ];
  final _conversations = [
    ConversationModel.fromJson({
      'id': 'demo-chat',
      'title': 'Workspace demo',
      'agentId': 'code',
    }),
  ];
  int _id = 0;
  int _seq = 0;
  Uri _baseUrl = Uri.parse('http://127.0.0.1:3192');
  bool _serveEnabled = false;
  final _pairingSessions = <String, DateTime>{};
  final _devices = [
    DeviceModel(
      id: 'demo-host',
      name: 'Workspace Mac',
      platform: 'macos',
      tailnetNodeName: 'entra-demo',
      revoked: false,
      lastSeenAt: _now,
      createdAt: _now,
    ),
  ];

  @override
  Uri get baseUrl => _baseUrl;

  @override
  int get lastSeq => _seq;

  @override
  ValueListenable<EntraConnection> get connection => _connection;

  @override
  Stream<TaskEventModel> get events => _events.stream;

  @override
  Stream<void> get syncRequests => const Stream.empty();

  @override
  Stream<void> get unauthorized => const Stream.empty();

  @override
  Future<void> health() async {}

  @override
  Future<List<ProviderProfile>> listProviders() async => List.of(_providers);

  @override
  Future<List<AgentModel>> listAgents() async => List.of(_agents);

  @override
  Future<AgentModel> createAgent({
    required String name,
    required String providerId,
  }) async {
    final agent = AgentModel.fromJson({
      'id': 'demo-agent-${++_id}',
      'name': name,
      'providerId': providerId,
      'status': 'idle',
      'createdAt': _now,
    });
    _agents.add(agent);
    return agent;
  }

  @override
  Future<List<ConversationModel>> listConversations() async =>
      List.of(_conversations);

  @override
  Future<ConversationModel> createConversation({
    required String agentId,
    required String title,
  }) async {
    final conversation = ConversationModel.fromJson({
      'id': 'demo-conversation-${++_id}',
      'title': title,
      'agentId': agentId,
      'createdAt': _now,
    });
    _conversations.insert(0, conversation);
    return conversation;
  }

  @override
  Future<List<MessageModel>> listMessages(String conversationId) async =>
      List.of(_messages[conversationId] ?? const []);

  @override
  Future<String> fetchArtifactContent(String artifactId) async {
    throw const EntraApiException(
      'Artifact content is unavailable in demo mode.',
    );
  }

  void _emit(
    String type,
    String conversationId,
    String runId, [
    Map<String, dynamic> payload = const {},
  ]) {
    final seq = ++_seq;
    _events.add(
      TaskEventModel(
        seq: seq,
        id: 'demo-event-$seq',
        runId: runId,
        conversationId: conversationId,
        type: type,
        payload: payload,
        createdAt: _now,
      ),
    );
  }

  @override
  Future<void> prompt(String conversationId, String content) async {
    if (_runs.containsKey(conversationId)) {
      throw const EntraApiException('A response is already in progress.');
    }
    final runId = 'demo-run-${++_id}';
    _runs[conversationId] = runId;
    final messages = _messages.putIfAbsent(conversationId, () => []);
    messages.add(
      MessageModel.fromJson({
        'id': '$runId-user',
        'conversationId': conversationId,
        'runId': runId,
        'role': 'user',
        'content': content,
        'createdAt': _now,
      }),
    );
    final step = {
      'id': '$runId-context',
      'kind': 'thinking',
      'label': 'Load workspace context',
      'startedAt': _now,
    };
    const metrics = {
      'ttftMs': 220,
      'outputTokensPerSec': 48.2,
      'inputTokens': 1280,
      'cachedInputTokens': 960,
      'outputTokens': 32,
      'cacheHitRate': .75,
      'durationMs': 660,
    };
    _emit('run_started', conversationId, runId);
    _emit('tool_call', conversationId, runId, {
      'step': {...step, 'status': 'running'},
    });
    const chunks = [
      'The demo received your message. ',
      'You can expand the trace to inspect each step, ',
      'or copy this response from the message card.',
    ];
    _timers[conversationId] = Timer.periodic(
      const Duration(milliseconds: 220),
      (timer) {
        final index = timer.tick - 1;
        _emit('message_delta', conversationId, runId, {'delta': chunks[index]});
        if (index == 0) {
          _emit('tool_update', conversationId, runId, {
            'step': {...step, 'status': 'completed', 'durationMs': 214},
          });
          _emit('trace_metrics', conversationId, runId, {'metrics': metrics});
        }
        if (timer.tick == chunks.length) {
          timer.cancel();
          _timers.remove(conversationId);
          _runs.remove(conversationId);
          final message = MessageModel.fromJson({
            'id': '$runId-assistant',
            'conversationId': conversationId,
            'runId': runId,
            'role': 'assistant',
            'content': chunks.join(),
            'traceSteps': [
              {...step, 'status': 'completed', 'durationMs': 214},
            ],
            'traceMetrics': metrics,
            'createdAt': _now,
          });
          messages.add(message);
          _emit('run_finished', conversationId, runId, {
            'message': message.toJson(),
          });
        }
      },
    );
  }

  @override
  Future<void> cancel(String conversationId) async {
    _timers.remove(conversationId)?.cancel();
    final runId = _runs.remove(conversationId);
    if (runId != null) _emit('run_cancelled', conversationId, runId);
  }

  @override
  Future<void> resolveApproval(
    String approvalId, {
    required bool approved,
    Map<String, String>? parameters,
  }) async {}

  @override
  Future<PairingPayload> createPairingSession() async {
    final now = DateTime.now().toUtc();
    _pairingSessions.removeWhere((_, expiry) => !expiry.isAfter(now));
    final expiry = now.add(const Duration(minutes: 5));
    final code = 'DEMO-${++_id}';
    _pairingSessions[code] = expiry;
    return PairingPayload(
      tailnetEndpoint: 'http://entra-demo.example.ts.net:3192',
      pairCode: code,
      serverPubKey: 'demo-server-key',
      expiresAt: expiry.toIso8601String(),
    );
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
    final expiry = _pairingSessions.remove(pairCode);
    if (expiry == null || !expiry.isAfter(DateTime.now())) {
      throw const EntraApiException('This pairing code is invalid or expired.');
    }
    final id = 'demo-device-${++_id}';
    _devices.add(
      DeviceModel(
        id: id,
        name: name,
        platform: platform,
        revoked: false,
        lastSeenAt: _now,
        createdAt: _now,
      ),
    );
    return PairingRedemption(
      deviceToken: '$id-token',
      tailnetEndpoint: 'http://entra-demo.example.ts.net:3192',
      serverPubKey: 'demo-server-key',
      deviceId: id,
    );
  }

  @override
  Future<List<DeviceModel>> listDevices() async => List.of(_devices);

  @override
  Future<void> revokeDevice(String id) async {
    final index = _devices.indexWhere((device) => device.id == id);
    if (index == -1) throw const EntraApiException('Device not found.');
    _devices[index] = DeviceModel.fromJson({
      ..._devices[index].toJson(),
      'revoked': true,
    });
  }

  @override
  Future<TailscaleStatus> getTailscaleStatus() async => TailscaleStatus(
    tailnetIp: '100.64.0.10',
    magicDns: 'entra-demo.example.ts.net',
    serveTcpActive: _serveEnabled,
  );

  @override
  Future<void> enableTailscaleServe() async {
    _serveEnabled = true;
  }

  @override
  void updateBaseUrlAndToken(Uri baseUrl, String token, {int? tlsProxyPort}) {
    _baseUrl = baseUrl;
  }

  @override
  void resetCredentials() {
    _baseUrl = Uri.parse('http://127.0.0.1:3192');
  }

  @override
  void dispose() {
    for (final timer in _timers.values) {
      timer.cancel();
    }
    unawaited(_events.close());
    _connection.dispose();
  }
}
