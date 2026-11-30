import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../services/entra_api_client.dart';

enum WorkspaceTab {
  chat('Chat', Icons.chat_bubble_outline),
  tasks('Tasks', Icons.checklist),
  memory('Memory', Icons.layers_outlined),
  dream('Dream', Icons.nightlight_outlined),
  skills('Skills', Icons.auto_awesome_outlined),
  outcomes('Outcomes', Icons.flag_outlined),
  devices('Devices', Icons.devices_outlined),
  providers('Providers', Icons.extension_outlined);

  const WorkspaceTab(this.label, this.icon);
  final String label;
  final IconData icon;
}

class WorkspaceController extends ChangeNotifier {
  WorkspaceController(this.client, {this.isDemo = false});

  final EntraClient client;
  final bool isDemo;

  StreamSubscription<TaskEventModel>? _subscription;
  bool _disposed = false;
  bool _refreshing = false;
  bool _loaded = false;
  bool _creating = false;
  EntraConnection _connection = EntraConnection.disconnected;
  final _themeMode = ValueNotifier(ThemeMode.system);
  WorkspaceTab _activeTab = WorkspaceTab.chat;
  bool _rightPanelOpen = true;
  String? _error;
  String? _activeAgentId;
  String? _activeConversationId;

  List<AgentModel> _agents = const [];
  List<ProviderProfile> _providers = const [];
  List<ConversationModel> _conversations = const [];

  final _messages = <String, List<MessageModel>>{};
  final _messageReads = <String, int>{};
  final _runs = <String, _Run>{};
  final _sending = <String>{};
  final _cancelling = <String>{};
  final _approvals = <String, ApprovalModel>{};
  final _approvalFields = <String, Map<String, String>>{};
  final _resolving = <String>{};

  List<AgentModel> get agents => List.unmodifiable(_agents);
  List<ProviderProfile> get providers => List.unmodifiable(_providers);
  List<ConversationModel> get conversations =>
      List.unmodifiable(_conversations);
  EntraConnection get connection => _connection;
  ThemeMode get themeMode => _themeMode.value;
  ValueListenable<ThemeMode> get themeChanges => _themeMode;
  WorkspaceTab get activeTab => _activeTab;
  bool get rightPanelOpen => _rightPanelOpen;
  bool get refreshing => _refreshing;
  bool get creating => _creating;
  String? get error => _error;
  String? get activeAgentId => _activeAgentId;
  String? get activeConversationId => _activeConversationId;
  bool get isSending => _sending.contains(_activeConversationId);
  bool get isCancelling => _cancelling.contains(_activeConversationId);

  ConversationModel? get activeConversation => _conversations
      .where((item) => item.id == _activeConversationId)
      .firstOrNull;

  AgentModel? get activeAgent =>
      _agents.where((item) => item.id == _activeAgentId).firstOrNull;

  ProviderProfile? providerFor(String? id) =>
      _providers.where((item) => item.id == id).firstOrNull;

  _Run? get _activeRun => _runs[_activeConversationId];

  bool get isStreaming =>
      _activeRun?.running ?? (activeConversation?.activeRunId != null);

  bool get loadingMessages =>
      _activeConversationId != null &&
      !_messages.containsKey(_activeConversationId);

  List<MessageModel> get messages =>
      List.unmodifiable(_messages[_activeConversationId] ?? const []);

  String get streamingContent => _activeRun?.content.toString() ?? '';
  List<TraceStep> get traceSteps =>
      List.unmodifiable(_activeRun?.steps.values ?? const []);
  TraceMetrics? get traceMetrics => _activeRun?.metrics;
  String? get runStatus => _activeRun?.status;
  String? get activeRunId => _activeRun?.id ?? activeConversation?.activeRunId;

  List<ApprovalModel> get pendingApprovals =>
      List.unmodifiable(_approvals.values);

  Map<String, String> approvalFields(String id) =>
      _approvalFields[id] ?? const {};
  bool isResolving(String id) => _resolving.contains(id);

  Future<void> start() async {
    if (_subscription != null || _disposed) return;
    _connection = EntraConnection.connecting;
    client.connection.addListener(_onConnection);
    _subscription = client.events.listen(_onEvent);
    _connection = client.connection.value;
    await refresh();
  }

  void _onConnection() {
    final wasConnected = _connection == EntraConnection.connected;
    _connection = client.connection.value;
    _notify();
    if (!wasConnected && _connection == EntraConnection.connected) {
      unawaited(refresh());
    }
  }

  Future<void> refresh() async {
    if (_refreshing || _disposed) return;
    _refreshing = true;
    _error = null;
    _notify();
    try {
      await client.health();
      final (profiles, agents, conversations) = await (
        client.listProviders(),
        client.listAgents(),
        client.listConversations(),
      ).wait;
      if (_disposed) return;
      _providers = profiles;
      _agents = agents;
      _conversations = conversations;
      final visible = activeConversation;
      if (visible != null) {
        _activeAgentId = visible.agentId;
      } else if (!_loaded) {
        _activeConversationId = conversations.firstOrNull?.id;
        _activeAgentId =
            conversations.firstOrNull?.agentId ?? agents.firstOrNull?.id;
      } else {
        _activeConversationId = null;
        if (activeAgent == null) _activeAgentId = agents.firstOrNull?.id;
      }
      _loaded = true;
      _notify();
      final id = _activeConversationId;
      if (id != null) await _readMessages(id);
    } on ParallelWaitError catch (error) {
      final failures = error.errors as (AsyncError?, AsyncError?, AsyncError?);
      _error = (failures.$1 ?? failures.$2 ?? failures.$3)?.error.toString();
    } catch (error) {
      _error = error.toString();
    } finally {
      _refreshing = false;
      _notify();
    }
  }

  Future<void> _readMessages(String id, {bool reportError = true}) async {
    final revision = (_messageReads[id] ?? 0) + 1;
    _messageReads[id] = revision;
    try {
      final remote = await client.listMessages(id);
      if (_disposed || _messageReads[id] != revision) return;
      final remoteIds = remote.map((message) => message.id).toSet();
      final completedRuns = remote
          .where(
            (message) => message.role == 'assistant' && message.runId != null,
          )
          .map((message) => message.runId)
          .toSet();
      final local = _messages[id] ?? const [];
      final merged = [
        ...remote,
        ...local.where(
          (message) =>
              !remoteIds.contains(message.id) &&
              (message.role != 'assistant' ||
                  !completedRuns.contains(message.runId)),
        ),
      ];
      final sequenced = merged.where((message) => message.seq != null).toList()
        ..sort((first, second) {
          final bySeq = first.seq!.compareTo(second.seq!);
          return bySeq == 0 ? first.id.compareTo(second.id) : bySeq;
        });
      final unsequenced =
          merged.where((message) => message.seq == null).toList()
            ..sort(_compareMessageTimes);

      // Insert unsequenced messages by time while preserving durable order
      // even when server timestamps disagree with sequence numbers.
      var next = 0;
      final ordered = <MessageModel>[];
      for (final message in sequenced) {
        while (next < unsequenced.length &&
            _compareMessageTimes(unsequenced[next], message) < 0) {
          ordered.add(unsequenced[next++]);
        }
        ordered.add(message);
      }
      _messages[id] = [...ordered, ...unsequenced.skip(next)];
      _notify();
    } catch (error) {
      if (!_disposed &&
          _messageReads[id] == revision &&
          _activeConversationId == id) {
        _messages.putIfAbsent(id, () => const []);
        if (reportError) _error = error.toString();
        _notify();
      }
    }
  }

  static int _compareMessageTimes(MessageModel first, MessageModel second) {
    final byTime = first.createdAt.compareTo(second.createdAt);
    return byTime == 0 ? first.id.compareTo(second.id) : byTime;
  }

  void setThemeMode(ThemeMode mode) {
    _themeMode.value = mode;
  }

  void setTab(WorkspaceTab tab) {
    _activeTab = tab;
    _notify();
  }

  void toggleRightPanel() {
    _rightPanelOpen = !_rightPanelOpen;
    _notify();
  }

  void dismissError() {
    _error = null;
    _notify();
  }

  void selectAgent(String id) {
    _activeAgentId = id;
    _activeConversationId = null;
    _activeTab = WorkspaceTab.chat;
    final conversation = _conversations
        .where((item) => item.agentId == id)
        .firstOrNull;
    if (conversation == null) {
      _notify();
    } else {
      unawaited(selectConversation(conversation.id));
    }
  }

  Future<void> selectConversation(String id) async {
    final conversation = _conversations
        .where((item) => item.id == id)
        .firstOrNull;
    if (conversation == null) return;
    _activeConversationId = id;
    _activeAgentId = conversation.agentId;
    _activeTab = WorkspaceTab.chat;
    _error = null;
    _notify();
    await _readMessages(id);
  }

  Future<bool> createAgent(String name, String providerId) async {
    if (_creating ||
        _connection != EntraConnection.connected ||
        name.trim().isEmpty) {
      return false;
    }
    _creating = true;
    _error = null;
    _notify();
    try {
      final agent = await client.createAgent(
        name: name.trim(),
        providerId: providerId,
      );
      if (_disposed) return false;
      _agents = [..._agents.where((item) => item.id != agent.id), agent];
      selectAgent(agent.id);
      return true;
    } catch (error) {
      _error = error.toString();
      return false;
    } finally {
      _creating = false;
      _notify();
    }
  }

  void newConversation() {
    _activeConversationId = null;
    _activeTab = WorkspaceTab.chat;
    _notify();
  }

  Future<({bool accepted, String? conversationId})> sendPrompt(
    String content,
  ) async {
    content = content.trim();
    final agentId = _activeAgentId;
    if (content.isEmpty ||
        agentId == null ||
        isSending ||
        isStreaming ||
        _creating ||
        _connection != EntraConnection.connected) {
      return (accepted: false, conversationId: null);
    }
    var id = _activeConversationId;
    _error = null;
    try {
      if (id == null) {
        _creating = true;
        _notify();
        final title = content.split('\n').first.characters.take(60).toString();
        final ConversationModel conversation;
        try {
          conversation = await client.createConversation(
            agentId: agentId,
            title: title,
          );
        } finally {
          _creating = false;
        }
        if (_disposed) return (accepted: false, conversationId: null);
        id = conversation.id;
        _messages.putIfAbsent(id, () => const []);
        _conversations = [
          conversation,
          ..._conversations.where((item) => item.id != id),
        ];
        if (_activeAgentId == agentId && _activeConversationId == null) {
          _activeConversationId = id;
        }
      }
      _sending.add(id);
      _notify();
      await client.prompt(id, content);
      if (!_disposed) unawaited(_readMessages(id));
      return (accepted: true, conversationId: id);
    } catch (error) {
      _error = error.toString();
      return (accepted: false, conversationId: id);
    } finally {
      _sending.remove(id);
      _notify();
    }
  }

  Future<void> cancelRun() async {
    final id = _activeConversationId;
    if (id == null || !isStreaming || !_cancelling.add(id)) return;
    _notify();
    try {
      await client.cancel(id);
    } catch (error) {
      _error = error.toString();
    } finally {
      _cancelling.remove(id);
      _notify();
    }
  }

  Future<void> resolveApproval(
    String id,
    bool approved, {
    Map<String, String>? parameters,
  }) async {
    if (!_approvals.containsKey(id) || !_resolving.add(id)) return;
    _notify();
    try {
      await client.resolveApproval(
        id,
        approved: approved,
        parameters: parameters,
      );
      _removeApproval(id);
    } catch (error) {
      _error = error.toString();
    } finally {
      _resolving.remove(id);
      _notify();
    }
  }

  void _removeApproval(String id) {
    _approvals.remove(id);
    _approvalFields.remove(id);
  }

  void _onEvent(TaskEventModel event) {
    try {
      _applyEvent(event);
    } on TypeError {
      // An invalid event payload must not interrupt the remaining stream.
    }
  }

  void _applyEvent(TaskEventModel event) {
    final payload = event.payload;
    final conversationId =
        event.conversationId ??
        payload['conversationId'] as String? ??
        (payload['approval'] is Map
            ? payload['approval']['conversationId'] as String?
            : null);
    if (event.type == 'approval_requested' || event.type == 'human_interrupt') {
      final rawApproval = payload['approval'] is Map
          ? payload['approval'] as Map
          : payload;
      final approval = ApprovalModel.fromJson(
        Map<String, dynamic>.from({
          'id': payload['approvalId'],
          'conversationId': conversationId,
          'runId': event.runId,
          'taskId': event.taskId,
          'status': 'pending',
          ...rawApproval,
        }),
      );
      if (approval.id.isNotEmpty && approval.status == 'pending') {
        _approvals[approval.id] = approval;
        final fields = payload['fields'];
        if (fields is Map) {
          _approvalFields[approval.id] = Map.unmodifiable(
            fields.map(
              (name, value) =>
                  MapEntry(name.toString(), value?.toString() ?? ''),
            ),
          );
        }
        _notify();
      }
      return;
    }
    if (event.type == 'approval_resolved') {
      final rawApproval = payload['approval'];
      final id =
          payload['approvalId'] ??
          (rawApproval is Map ? rawApproval['id'] : payload['id']);
      if (id is String) {
        _removeApproval(id);
        _notify();
      }
      return;
    }
    if (conversationId == null) return;
    final runId =
        event.runId ?? payload['runId'] as String? ?? _runs[conversationId]?.id;
    if (runId == null) return;
    const supported = {
      'run_started',
      'message_delta',
      'trace_metrics',
      'trace_step',
      'tool_call',
      'tool_update',
      'plan_updated',
      'run_finished',
      'run_failed',
      'run_cancelled',
    };
    if (!supported.contains(event.type)) return;

    final run = _runs[conversationId];
    if (event.type != 'run_started' && run != null && run.id != runId) return;
    final current = run?.id == runId ? run! : _Run(runId);
    _runs[conversationId] = current;
    if (!current.running) return;

    switch (event.type) {
      case 'message_delta':
        final delta = payload['delta'] ?? payload['content'] ?? payload['text'];
        if (delta is String) current.content.write(delta);
      case 'trace_metrics':
        final metrics =
            payload['metrics'] ?? payload['traceMetrics'] ?? payload;
        if (metrics is Map) {
          current.metrics = TraceMetrics.fromJson({
            ...?current.metrics?.toJson(),
            ...Map<String, dynamic>.from(metrics),
          });
        }
      case 'trace_step':
      case 'tool_call':
      case 'tool_update':
      case 'plan_updated':
        final rawSteps = payload['traceSteps'] ?? payload['steps'];
        final steps = rawSteps is List
            ? rawSteps.whereType<Map>()
            : [
                payload['step'] ??
                    payload['traceStep'] ??
                    payload['toolCall'] ??
                    payload,
              ].whereType<Map>();
        for (final value in steps) {
          final id = value['id'] ?? value['stepId'] ?? value['toolCallId'];
          if (id is! String || id.isEmpty) continue;
          final previous = current.steps[id];
          final started = DateTime.tryParse(previous?.startedAt ?? '');
          final updated = DateTime.tryParse(event.createdAt);
          final status = switch (value['status']) {
            'pending' => 'waiting',
            String status => status,
            _ => previous?.status ?? 'running',
          };
          current.steps[id] = TraceStep.fromJson({
            'kind': 'tool',
            'startedAt': event.createdAt,
            ...?previous?.toJson(),
            if (started != null && updated != null)
              'durationMs': (updated.difference(started).inMicroseconds / 1000)
                  .clamp(0.0, double.infinity),
            ...Map<String, dynamic>.from(value),
            'id': id,
            'status': status,
            'label':
                value['label'] ??
                value['toolName'] ??
                value['name'] ??
                previous?.label,
          });
        }
      case 'run_finished':
      case 'run_failed':
      case 'run_cancelled':
        _finishRun(conversationId, current, event);
    }
    _notify();
  }

  void _finishRun(String id, _Run run, TaskEventModel event) {
    run.status = switch (event.type) {
      'run_failed' => 'Failed',
      'run_cancelled' => 'Cancelled',
      _ => 'Completed',
    };
    final closedApprovals = _approvals.values
        .where((item) => item.runId == run.id)
        .map((item) => item.id)
        .toList();
    for (final approval in closedApprovals) {
      _removeApproval(approval);
    }
    final rawMessage = event.payload['message'];
    final message = MessageModel.fromJson({
      'id': 'stream-${run.id}',
      'conversationId': id,
      'runId': run.id,
      'role': 'assistant',
      'content': event.payload['content'] as String? ?? run.content.toString(),
      'traceSteps': run.steps.values.map((step) => step.toJson()).toList(),
      'traceMetrics': run.metrics?.toJson(),
      'artifacts': event.payload['artifacts'],
      'createdAt': event.createdAt,
      if (rawMessage is Map) ...Map<String, dynamic>.from(rawMessage),
    });
    final existing = _messages[id] ?? const [];
    if ((message.content.isNotEmpty ||
            message.traceSteps.isNotEmpty ||
            message.traceMetrics != null ||
            message.artifacts.isNotEmpty) &&
        !existing.any(
          (item) =>
              item.id == message.id ||
              (item.role == 'assistant' && item.runId == run.id),
        )) {
      _messages[id] = [...existing, message];
    }
    if (_loaded && id == _activeConversationId) {
      if (event.type == 'run_failed') {
        final description = event.payload['error'] ?? event.payload['message'];
        _error = description is String ? description : 'The run failed.';
      }
      unawaited(_readMessages(id, reportError: false));
    }
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _themeMode.dispose();
    client.connection.removeListener(_onConnection);
    unawaited(_subscription?.cancel());
    client.dispose();
    super.dispose();
  }
}

class _Run {
  _Run(this.id);

  final String id;
  final content = StringBuffer();
  final steps = <String, TraceStep>{};
  TraceMetrics? metrics;
  String status = 'Running';
  bool get running => status == 'Running';
}
