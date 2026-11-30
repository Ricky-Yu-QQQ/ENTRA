import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../services/device_credentials_store.dart';
import '../services/entra_api_client.dart';
import '../services/tailnet_service.dart';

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
  WorkspaceController(
    this.client, {
    this.isDemo = false,
    TailnetService? tailnetService,
    DeviceCredentialsStore? credentialsStore,
    DateTime Function()? now,
  }) : _tailnet = tailnetService ?? TailnetService(),
       _credentials =
           credentialsStore ??
           (isDemo
               ? DeviceCredentialsStore.inMemory()
               : DeviceCredentialsStore()),
       now = now ?? DateTime.now;

  final EntraClient client;
  final bool isDemo;
  final TailnetService _tailnet;
  final DeviceCredentialsStore _credentials;
  final DateTime Function() now;

  StreamSubscription<TaskEventModel>? _subscription;
  StreamSubscription<void>? _syncSubscription;
  StreamSubscription<void>? _unauthorizedSubscription;
  late final Future<void> _startup = _start();
  Future<void>? _clearingCredentials;
  bool _restoringCredentials = false;
  bool _usingPairedCredentials = false;
  bool _disposed = false;
  bool _refreshing = false;
  bool _refreshAfterSync = false;
  bool _loaded = false;
  bool _creating = false;
  EntraConnection _connection = EntraConnection.disconnected;
  final _themeMode = ValueNotifier(ThemeMode.system);
  WorkspaceTab _activeTab = WorkspaceTab.chat;
  bool _rightPanelOpen = true;
  String? _error;
  String? _activeAgentId;
  String? _activeConversationId;
  int _workspaceGeneration = 0;
  int _devicesGeneration = 0;
  List<DeviceModel> _devices = const [];
  TailscaleStatus? _tailscaleStatus;
  PairingPayload? _pairingSession;
  Uri? _tailnetLoginUrl;
  String? _deviceError;
  bool _loadingDevices = false;
  bool _creatingPairing = false;
  bool _redeemingPairing = false;
  bool _enablingServe = false;
  final _revokingDevices = <String>{};

  List<MemoryItem> _memories = const [];
  List<MemoryItem> _contextMemories = const [];
  String? _memoryScope;
  String? _memoryQuery;
  String? _memoryError;
  int _memoryRead = 0;
  int _contextMemoryRead = 0;
  bool _loadingMemories = false;
  List<DreamRun> _dreamRuns = const [];
  String? _dreamError;
  int _dreamRead = 0;
  bool _loadingDreamRuns = false;
  String? _dreamTargetAgentId;

  final _tasks = _WorkspaceList<TaskModel>();
  final _skills = _WorkspaceList<SkillModel>();
  final _outcomes = _WorkspaceList<OutcomeModel>();
  final _routines = _WorkspaceList<RoutineModel>();
  final _taskEvents = <String, _WorkspaceList<TaskEventModel>>{};
  final _workspaceWrites = <Object>{};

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
  int get lastSeq => client.lastSeq;
  List<DeviceModel> get devices => List.unmodifiable(_devices);
  TailscaleStatus? get tailscaleStatus => _tailscaleStatus;
  PairingPayload? get pairingSession => _pairingSession;
  DeviceCredentials? get deviceCredentials => _credentials.read();
  Uri? get tailnetLoginUrl => _tailnetLoginUrl;
  String? get deviceError => _deviceError;
  bool get loadingDevices => _loadingDevices;
  bool get creatingPairing => _creatingPairing;
  bool get redeemingPairing => _redeemingPairing;
  bool get restoringCredentials => _restoringCredentials;
  bool get enablingServe => _enablingServe;
  bool isRevokingDevice(String id) => _revokingDevices.contains(id);
  ThemeMode get themeMode => _themeMode.value;
  ValueListenable<ThemeMode> get themeChanges => _themeMode;
  WorkspaceTab get activeTab => _activeTab;
  bool get rightPanelOpen => _rightPanelOpen;
  bool get refreshing => _refreshing;
  bool get creating => _creating;
  String? get error => _error;
  String? get activeAgentId => _activeAgentId;
  String? get activeConversationId => _activeConversationId;
  int get workspaceGeneration => _workspaceGeneration;
  List<MemoryItem> get memories => List.unmodifiable(_memories);
  String? get memoryScope => _memoryScope;
  String? get memoryQuery => _memoryQuery;
  String? get memoryError => _memoryError;
  bool get loadingMemories => _loadingMemories;
  List<DreamRun> get dreamRuns => List.unmodifiable(_dreamRuns);
  String? get dreamError => _dreamError;
  bool get loadingDreamRuns => _loadingDreamRuns;
  bool get triggeringDream => _dreamTargetAgentId != null;
  String? get dreamTargetAgentId => _dreamTargetAgentId;
  List<TaskModel> get tasks => _tasks.items;
  List<SkillModel> get skills => _skills.items;
  List<OutcomeModel> get outcomes => _outcomes.items;
  List<RoutineModel> get routines => _routines.items;
  bool get loadingTasks => _tasks.loading;
  bool get loadingSkills => _skills.loading;
  bool get loadingOutcomes => _outcomes.loading;
  bool get loadingRoutines => _routines.loading;
  String? get taskError => _tasks.error;
  String? get skillError => _skills.error;
  String? get outcomeError => _outcomes.error;
  String? get routineError => _routines.error;
  bool isUpdatingTask(String id) => _workspaceWrites.contains((_tasks, id));
  bool isUpdatingSkill(String id) => _workspaceWrites.contains((_skills, id));
  bool isUpdatingOutcome(String id) =>
      _workspaceWrites.contains((_outcomes, id));
  bool isUpdatingRoutine(String id) =>
      _workspaceWrites.contains((_routines, id));
  List<TaskEventModel> taskEvents(String id) =>
      _taskEvents[id]?.items ?? const [];
  bool loadingTaskEvents(String id) => _taskEvents[id]?.loading ?? false;
  String? taskEventsError(String id) => _taskEvents[id]?.error;
  bool get isSending => _sending.contains(_activeConversationId);
  bool get isCancelling => _cancelling.contains(_activeConversationId);

  ConversationModel? get activeConversation => _conversations
      .where((item) => item.id == _activeConversationId)
      .firstOrNull;

  AgentModel? get activeAgent =>
      _agents.where((item) => item.id == _activeAgentId).firstOrNull;

  String? get activeProjectId {
    final conversation = activeConversation;
    return conversation == null
        ? activeAgent?.projectId
        : conversation.projectId;
  }

  List<MemoryItem> get activeMemories {
    final agent = activeAgent;
    final scopes = agent?.memoryScopes ?? const ['user.public'];
    final projectId = activeProjectId;
    return _contextMemories
        .where((memory) {
          if (!scopes.contains(memory.scope)) return false;
          return switch (memory.scope) {
            'user.public' => true,
            'project.shared' =>
              projectId != null &&
                  projectId == agent?.projectId &&
                  memory.ownerId == projectId,
            'agent.private' => memory.ownerId == agent?.id,
            _ => false,
          };
        })
        .toList(growable: false);
  }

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

  Future<void> start() => _startup;

  Future<void> _start() async {
    if (_disposed) return;
    _restoringCredentials = true;
    _connection = EntraConnection.connecting;
    try {
      await _credentials.restore();
      await _restorePairingRoute();
    } catch (_) {
      _activeTab = WorkspaceTab.devices;
      _deviceError = 'Could not read saved pairing credentials.';
    } finally {
      _restoringCredentials = false;
    }
    if (_disposed) return;
    client.connection.addListener(_onConnection);
    _syncSubscription = client.syncRequests.listen((_) {
      if (_refreshing) {
        _refreshAfterSync = true;
      } else {
        unawaited(refresh());
      }
    });
    _unauthorizedSubscription = client.unauthorized.listen((_) {
      if (_usingPairedCredentials) _expireDeviceCredentials();
    });
    _subscription = client.events.listen(_onEvent);
    _connection = client.connection.value;
    await Future.wait([
      refresh(),
      if (_activeTab == WorkspaceTab.devices) _refreshDevices(),
    ]);
    await _clearingCredentials;
  }

  Future<void> _restorePairingRoute() async {
    final saved = deviceCredentials;
    if (saved == null || _disposed) return;
    try {
      // The Android route can allocate a different local proxy port each time.
      final route = await _tailnet.route(saved.tailnetEndpoint);
      if (_disposed) return;
      client.updateBaseUrlAndToken(
        route.baseUrl,
        saved.deviceToken,
        tlsProxyPort: route.tlsProxyPort,
      );
      _usingPairedCredentials = true;
      _tailnetLoginUrl = null;
    } catch (error) {
      _activeTab = WorkspaceTab.devices;
      if (error is TailnetLoginRequired) _tailnetLoginUrl = error.url;
      _deviceError = 'Could not reconnect to the paired device server. $error';
    }
  }

  void _expireDeviceCredentials() {
    _usingPairedCredentials = false;
    _clearingCredentials = _credentials.clear().then<void>(
      (_) {},
      onError: (Object _) {
        _deviceError =
            'Pairing expired. Could not remove the saved credentials.';
        _notify();
      },
    );
    _activeTab = WorkspaceTab.devices;
    _deviceError = 'Pairing expired or was revoked. Pair this device again.';
    _resetWorkspace();
    client.resetCredentials();
    if (!_redeemingPairing && !isDemo) {
      unawaited(
        _tailnet.stopProxy().then<void>((_) {}, onError: (Object _) {}),
      );
    }
    _notify();
  }

  void _onConnection() {
    final wasConnected = _connection == EntraConnection.connected;
    _connection = client.connection.value;
    _notify();
    if ((!wasConnected && _connection == EntraConnection.connected) ||
        (_usingPairedCredentials &&
            _connection == EntraConnection.reconnecting)) {
      unawaited(refresh());
    }
  }

  Future<void> refresh() async {
    if (_refreshing || _disposed) return;
    final generation = _workspaceGeneration;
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
      if (!_isCurrentWorkspace(generation)) return;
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
      _refreshCognition();
      final id = _activeConversationId;
      await Future.wait([
        refreshTasks(),
        refreshSkills(),
        refreshOutcomes(),
        refreshRoutines(),
        if (id != null) _readMessages(id),
      ]);
    } on ParallelWaitError catch (error) {
      final failures = error.errors as (AsyncError?, AsyncError?, AsyncError?);
      if (_isCurrentWorkspace(generation)) {
        _error = (failures.$1 ?? failures.$2 ?? failures.$3)?.error.toString();
      }
    } catch (error) {
      if (_isCurrentWorkspace(generation)) _error = error.toString();
    } finally {
      if (_isCurrentWorkspace(generation)) {
        _refreshing = false;
        _notify();
        if (_refreshAfterSync) {
          _refreshAfterSync = false;
          unawaited(refresh());
        }
      }
    }
  }

  bool _isCurrentWorkspace(int generation) =>
      !_disposed && generation == _workspaceGeneration;

  Future<void> _readMessages(String id, {bool reportError = true}) async {
    final generation = _workspaceGeneration;
    final revision = (_messageReads[id] ?? 0) + 1;
    _messageReads[id] = revision;
    try {
      final remote = await client.listMessages(id);
      if (!_isCurrentWorkspace(generation) || _messageReads[id] != revision) {
        return;
      }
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
      if (_isCurrentWorkspace(generation) &&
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
    if (_activeTab == tab) return;
    _activeTab = tab;
    _notify();
    if (_subscription == null) return;
    if (tab == WorkspaceTab.devices) {
      unawaited(refreshDevices());
    }
    _refreshCognition();
    switch (tab) {
      case WorkspaceTab.tasks:
        unawaited(refreshTasks());
        unawaited(refreshOutcomes());
      case WorkspaceTab.skills:
        unawaited(refreshSkills());
      case WorkspaceTab.outcomes:
        unawaited(refreshOutcomes());
        unawaited(refreshRoutines());
      default:
        break;
    }
  }

  void _refreshCognition() {
    switch (_activeTab) {
      case WorkspaceTab.chat:
        unawaited(_refreshActiveMemory());
      case WorkspaceTab.memory:
        unawaited(refreshMemories(scope: _memoryScope, query: _memoryQuery));
      case WorkspaceTab.dream:
        unawaited(refreshDreamRuns());
      default:
        break;
    }
  }

  Future<void> _readWorkspaceList<T>(
    _WorkspaceList<T> state,
    String label,
    Future<List<T>> Function() fetch,
  ) async {
    if (_disposed) return;
    final generation = _workspaceGeneration;
    final revision = ++state.revision;
    bool isCurrent() =>
        _isCurrentWorkspace(generation) && revision == state.revision;
    state.loading = true;
    state.error = null;
    _notify();
    try {
      final items = await fetch();
      if (isCurrent()) state.items = List.unmodifiable(items);
    } catch (error) {
      if (isCurrent()) state.error = 'Could not load $label. $error';
    } finally {
      if (isCurrent()) {
        state.loading = false;
        _notify();
      }
    }
  }

  Future<T> _writeWorkspaceItem<T>(
    Object key,
    String action,
    Future<T> Function() write,
    void Function(T) apply,
  ) async {
    final generation = _workspaceGeneration;
    _requireCurrentWorkspace(generation);
    if (!_workspaceWrites.add(key)) {
      throw const EntraApiException('An update is already in progress.');
    }
    _notify();
    try {
      final result = await write();
      _requireCurrentWorkspace(generation);
      apply(result);
      return result;
    } catch (error) {
      _requireCurrentWorkspace(generation);
      throw EntraApiException(
        'Could not $action. $error',
        statusCode: error is EntraApiException ? error.statusCode : null,
      );
    } finally {
      if (_isCurrentWorkspace(generation)) {
        _workspaceWrites.remove(key);
        _notify();
      }
    }
  }

  void _requireCurrentWorkspace(int generation) {
    if (!_isCurrentWorkspace(generation)) {
      throw const EntraApiException('The workspace changed. Reopen the form.');
    }
  }

  Future<void> refreshTasks() =>
      _readWorkspaceList(_tasks, 'tasks', client.listTasks);
  Future<void> refreshSkills() =>
      _readWorkspaceList(_skills, 'skills', client.listSkills);
  Future<void> refreshOutcomes() =>
      _readWorkspaceList(_outcomes, 'outcomes', client.listOutcomes);
  Future<void> refreshRoutines() =>
      _readWorkspaceList(_routines, 'routines', client.listRoutines);

  Future<void> loadTaskEvents(String id) => _readWorkspaceList(
    _taskEvents.putIfAbsent(id, _WorkspaceList<TaskEventModel>.new),
    'task events',
    () async {
      final events = await client.listTaskEvents(id);
      return [...events]..sort((a, b) => a.seq.compareTo(b.seq));
    },
  );

  Future<TaskModel> createTask({
    required String agentId,
    required String title,
    required String description,
    String? priority,
    String? outcomeId,
    String? conversationId,
    bool autoStart = false,
    int? maxAttempts,
  }) => _writeWorkspaceItem(
    _tasks,
    'create the task',
    () => client.createTask(
      agentId: agentId,
      title: title,
      description: description,
      priority: priority,
      outcomeId: outcomeId,
      conversationId: conversationId,
      autoStart: autoStart,
      maxAttempts: maxAttempts,
    ),
    (task) {
      _storeTask(task);
      if (task.outcomeId != null) unawaited(refreshOutcomes());
    },
  );

  void _storeTask(TaskModel task) {
    _tasks.upsert(task, (item) => item.id == task.id);
    // A worker can advance the task before its mutation response arrives.
    unawaited(refreshTasks());
    if (_taskEvents.containsKey(task.id)) unawaited(loadTaskEvents(task.id));
  }

  Future<TaskModel> startTask(String id) =>
      _changeTask(id, 'start', client.startTask);
  Future<TaskModel> retryTask(String id) =>
      _changeTask(id, 'retry', client.retryTask);
  Future<TaskModel> cancelTask(String id) =>
      _changeTask(id, 'cancel', client.cancelTask);
  Future<TaskModel> resumeTask(String id) =>
      _changeTask(id, 'resume', client.resumeTask);

  Future<TaskModel> _changeTask(
    String id,
    String action,
    Future<TaskModel> Function(String) write,
  ) => _writeWorkspaceItem(
    (_tasks, id),
    '$action the task',
    () => write(id),
    _storeTask,
  );

  Future<SkillModel> createSkill({
    required String slug,
    required String name,
    required String description,
    required String scope,
    required String ownerId,
    required String markdownContent,
    String? sourceTaskId,
  }) => _writeWorkspaceItem(
    _skills,
    'create the skill',
    () => client.createSkill(
      slug: slug,
      name: name,
      description: description,
      scope: scope,
      ownerId: ownerId,
      markdownContent: markdownContent,
      sourceTaskId: sourceTaskId,
    ),
    _storeSkill,
  );

  void _storeSkill(SkillModel skill) {
    _skills.upsert(skill, (item) => item.id == skill.id);
    unawaited(refreshSkills());
  }

  Future<({SkillModel skill, bool passed, String details})> validateSkill(
    String id, {
    String? samplePrompt,
    String? expectedKeyword,
  }) => _writeWorkspaceItem(
    (_skills, id),
    'validate the skill',
    () => client.validateSkill(
      id,
      samplePrompt: samplePrompt,
      expectedKeyword: expectedKeyword,
    ),
    (result) => _storeSkill(result.skill),
  );

  Future<SkillModel> installSkill(String id, {required String agentId}) =>
      _writeWorkspaceItem(
        (_skills, id),
        'install the skill',
        () => client.installSkill(id, agentId: agentId),
        _storeSkill,
      );

  Future<List<SkillVersion>> loadSkillVersions(String id) async {
    final generation = _workspaceGeneration;
    _requireCurrentWorkspace(generation);
    try {
      final versions = await client.listSkillVersions(id);
      _requireCurrentWorkspace(generation);
      return [...versions]..sort((a, b) => b.version.compareTo(a.version));
    } catch (error) {
      _requireCurrentWorkspace(generation);
      throw EntraApiException('Could not load skill versions. $error');
    }
  }

  Future<OutcomeModel> createOutcome({
    String? ownerId,
    required String title,
    required String aim,
    List<String>? needs,
    List<String>? results,
  }) => _writeWorkspaceItem(
    _outcomes,
    'create the outcome',
    () => client.createOutcome(
      ownerId: ownerId,
      title: title,
      aim: aim,
      needs: needs,
      results: results,
    ),
    _storeOutcome,
  );

  Future<OutcomeModel> updateOutcome(
    String id, {
    String? title,
    String? aim,
    String? status,
    List<String>? needs,
    List<String>? results,
    List<String>? routineIds,
    List<String>? taskIds,
  }) => _writeWorkspaceItem(
    (_outcomes, id),
    'update the outcome',
    () => client.updateOutcome(
      id,
      title: title,
      aim: aim,
      status: status,
      needs: needs,
      results: results,
      routineIds: routineIds,
      taskIds: taskIds,
    ),
    _storeOutcome,
  );

  void _storeOutcome(OutcomeModel outcome) {
    _outcomes.upsert(outcome, (item) => item.id == outcome.id);
    unawaited(refreshOutcomes());
  }

  Future<RoutineModel> createRoutine({
    required String agentId,
    String? outcomeId,
    required String title,
    required String prompt,
    required int intervalMinutes,
    bool enabled = true,
  }) => _writeWorkspaceItem(
    _routines,
    'create the routine',
    () => client.createRoutine(
      agentId: agentId,
      outcomeId: outcomeId,
      title: title,
      prompt: prompt,
      intervalMinutes: intervalMinutes,
      enabled: enabled,
    ),
    (routine) {
      _storeRoutine(routine);
      if (routine.outcomeId != null) unawaited(refreshOutcomes());
    },
  );

  Future<RoutineModel> updateRoutine(
    String id, {
    String? title,
    String? prompt,
    int? intervalMinutes,
    bool? enabled,
  }) => _writeWorkspaceItem(
    (_routines, id),
    'update the routine',
    () => client.updateRoutine(
      id,
      title: title,
      prompt: prompt,
      intervalMinutes: intervalMinutes,
      enabled: enabled,
    ),
    _storeRoutine,
  );

  Future<RoutineModel> toggleRoutine(String id, {required bool enabled}) =>
      updateRoutine(id, enabled: enabled);

  Future<({TaskModel task, RoutineModel routine})> triggerRoutine(String id) =>
      _writeWorkspaceItem(
        (_routines, id),
        'run the routine',
        () => client.triggerRoutine(id),
        (result) {
          _storeTask(result.task);
          _storeRoutine(result.routine);
          if (result.routine.outcomeId != null) unawaited(refreshOutcomes());
        },
      );

  void _storeRoutine(RoutineModel routine) {
    _routines.upsert(routine, (item) => item.id == routine.id);
    unawaited(refreshRoutines());
  }

  Future<List<MemoryItem>> listMemories({
    String? scope,
    String? ownerId,
    String? query,
  }) => client.listMemories(scope: scope, ownerId: ownerId, query: query);

  Future<void> refreshMemories({String? scope, String? query}) async {
    if (_disposed) return;
    final generation = _workspaceGeneration;
    final read = ++_memoryRead;
    if (scope != _memoryScope || query != _memoryQuery) _memories = const [];
    _memoryScope = scope;
    _memoryQuery = query;
    _loadingMemories = true;
    _memoryError = null;
    _notify();
    try {
      final memories = await listMemories(scope: scope, query: query);
      if (!_isCurrentWorkspace(generation) || read != _memoryRead) return;
      _memories = memories;
    } catch (error) {
      if (!_isCurrentWorkspace(generation) || read != _memoryRead) return;
      _memoryError = error.toString();
    } finally {
      if (_isCurrentWorkspace(generation) && read == _memoryRead) {
        _loadingMemories = false;
        _notify();
      }
    }
  }

  Future<void> _refreshActiveMemory() async {
    final generation = _workspaceGeneration;
    final read = ++_contextMemoryRead;
    try {
      final memories = await listMemories();
      if (!_isCurrentWorkspace(generation) || read != _contextMemoryRead) {
        return;
      }
      _contextMemories = memories;
      _notify();
    } catch (_) {
      // The context summary is supplemental to Chat.
    }
  }

  Future<T> _changeMemory<T>(Future<T> Function() write) async {
    final generation = _workspaceGeneration;
    try {
      final result = await write();
      if (_isCurrentWorkspace(generation)) _refreshCognition();
      return result;
    } on EntraApiException catch (error) {
      if ((error.statusCode == 409 || error.statusCode == 404) &&
          _isCurrentWorkspace(generation)) {
        await refreshMemories(scope: _memoryScope, query: _memoryQuery);
        if (_isCurrentWorkspace(generation) &&
            _activeTab == WorkspaceTab.chat) {
          unawaited(_refreshActiveMemory());
        }
      }
      rethrow;
    }
  }

  Future<MemoryItem> createMemory({
    required String scope,
    required String ownerId,
    required String type,
    required String title,
    required String content,
  }) => _changeMemory(
    () => client.createMemory(
      scope: scope,
      ownerId: ownerId,
      type: type,
      title: title,
      content: content,
    ),
  );

  Future<MemoryItem> updateMemory(
    String id, {
    required int expectedVersion,
    String? title,
    String? content,
    String? type,
  }) => _changeMemory(
    () => client.updateMemory(
      id,
      expectedVersion: expectedVersion,
      title: title,
      content: content,
      type: type,
    ),
  );

  Future<void> deleteMemory(String id, {required int expectedVersion}) =>
      _changeMemory(
        () => client.deleteMemory(id, expectedVersion: expectedVersion),
      );

  Future<List<DreamRun>> listDreamRuns() => client.listDreamRuns();

  Future<void> refreshDreamRuns() async {
    if (_disposed) return;
    final generation = _workspaceGeneration;
    final read = ++_dreamRead;
    final previousRuns = _dreamRuns;
    _loadingDreamRuns = true;
    _dreamError = null;
    _notify();
    try {
      final runs = await listDreamRuns();
      if (!_isCurrentWorkspace(generation) || read != _dreamRead) return;
      // A run returned by Trigger may be newer than this history snapshot.
      if (!identical(previousRuns, _dreamRuns)) {
        final previousById = {for (final run in previousRuns) run.id: run};
        final triggered = {
          for (final run in _dreamRuns)
            if (!identical(previousById[run.id], run)) run.id: run,
        };
        _dreamRuns = [
          ...triggered.values,
          ...runs.where((run) => !triggered.containsKey(run.id)),
        ];
      } else {
        _dreamRuns = runs;
      }
    } catch (error) {
      if (!_isCurrentWorkspace(generation) || read != _dreamRead) return;
      _dreamError = error.toString();
    } finally {
      if (_isCurrentWorkspace(generation) && read == _dreamRead) {
        _loadingDreamRuns = false;
        _notify();
      }
    }
  }

  Future<DreamRun> triggerDream({
    String? conversationId,
    String? agentId,
  }) async {
    if (triggeringDream) {
      throw const EntraApiException('A Dream run is already in progress.');
    }
    final targetAgentId = agentId ?? activeAgentId;
    if (targetAgentId == null) {
      throw const EntraApiException('Select an agent to run Dream.');
    }
    final generation = _workspaceGeneration;
    _dreamTargetAgentId = targetAgentId;
    _notify();
    try {
      final run = await client.triggerDream(
        conversationId: conversationId,
        agentId: targetAgentId,
      );
      if (_isCurrentWorkspace(generation)) {
        _dreamRuns = [run, ..._dreamRuns.where((item) => item.id != run.id)];
        if (_activeTab == WorkspaceTab.chat ||
            _activeTab == WorkspaceTab.memory) {
          _refreshCognition();
        }
      }
      return run;
    } catch (_) {
      if (_isCurrentWorkspace(generation) && _activeTab == WorkspaceTab.dream) {
        unawaited(refreshDreamRuns());
      }
      rethrow;
    } finally {
      if (_isCurrentWorkspace(generation)) {
        _dreamTargetAgentId = null;
        _notify();
      }
    }
  }

  Future<void> _refreshDevices() async {
    if (_disposed) return;
    final generation = ++_devicesGeneration;
    _loadingDevices = true;
    _notify();
    bool isCurrent() => !_disposed && generation == _devicesGeneration;
    Future<void> load<T>(
      Future<T> Function() read,
      void Function(T) apply,
    ) async {
      try {
        final value = await read();
        if (isCurrent()) apply(value);
      } catch (error) {
        if (isCurrent()) _deviceError ??= error.toString();
      } finally {
        if (isCurrent()) _notify();
      }
    }

    await Future.wait([
      load(listDevices, (devices) {
        _devices = devices;
        final deviceId = deviceCredentials?.deviceId;
        if (_usingPairedCredentials &&
            deviceId != null &&
            devices.any((device) => device.id == deviceId && device.revoked)) {
          _expireDeviceCredentials();
        }
      }),
      load(getTailscaleStatus, (status) => _tailscaleStatus = status),
    ]);
    if (isCurrent()) {
      _loadingDevices = false;
      _notify();
    }
  }

  Future<void> refreshDevices() async {
    if (_disposed || _restoringCredentials) return;
    _deviceError = null;
    if (deviceCredentials != null && !_usingPairedCredentials) {
      _restoringCredentials = true;
      _notify();
      await _restorePairingRoute();
      _restoringCredentials = false;
      if (!_disposed && _usingPairedCredentials) {
        _resetWorkspace();
        unawaited(refresh());
      }
    }
    await _refreshDevices();
  }

  Future<List<DeviceModel>> listDevices() => client.listDevices();

  Future<TailscaleStatus> getTailscaleStatus() => client.getTailscaleStatus();

  Future<void> createPairingSession() async {
    if (_creatingPairing ||
        _redeemingPairing ||
        _restoringCredentials ||
        _tailscaleStatus?.serveTcpActive != true ||
        _disposed) {
      return;
    }
    _creatingPairing = true;
    _deviceError = null;
    _notify();
    try {
      final payload = await client.createPairingSession();
      if (payload.version != 1 ||
          payload.pairCode.trim().isEmpty ||
          payload.serverPubKey.trim().isEmpty ||
          DateTime.tryParse(payload.expiresAt) == null) {
        throw const FormatException(
          'The server returned an invalid pairing payload.',
        );
      }
      TailnetService.parseEndpoint(payload.tailnetEndpoint);
      if (!_disposed) _pairingSession = payload;
    } catch (error) {
      _deviceError = error.toString();
    } finally {
      _creatingPairing = false;
      _notify();
    }
  }

  Future<void> enableTailscaleServe() async {
    if (_enablingServe || _redeemingPairing || _disposed) return;
    _enablingServe = true;
    _deviceError = null;
    _notify();
    try {
      await client.enableTailscaleServe();
      await _refreshDevices();
    } catch (error) {
      _deviceError = error.toString();
    } finally {
      _enablingServe = false;
      _notify();
    }
  }

  Future<void> revokeDevice(String id) async {
    if (_disposed || _redeemingPairing || !_revokingDevices.add(id)) return;
    _deviceError = null;
    _notify();
    try {
      await client.revokeDevice(id);
      _devices = [
        for (final device in _devices)
          if (device.id == id && !device.revoked)
            DeviceModel.fromJson({...device.toJson(), 'revoked': true})
          else
            device,
      ];
      await _refreshDevices();
    } catch (error) {
      _deviceError = error.toString();
    } finally {
      _revokingDevices.remove(id);
      _notify();
    }
  }

  Future<bool> redeemPairing(String input, {String? endpoint}) async {
    if (_redeemingPairing ||
        _creatingPairing ||
        _restoringCredentials ||
        _enablingServe ||
        _revokingDevices.isNotEmpty ||
        _disposed) {
      return false;
    }
    _redeemingPairing = true;
    _tailnetLoginUrl = null;
    _deviceError = null;
    _notify();

    final previous = deviceCredentials;
    var triedRoute = false;
    Future<TailnetRoute> routeTo(Uri endpoint) {
      triedRoute = true;
      return isDemo
          ? Future.value((baseUrl: endpoint, tlsProxyPort: null))
          : _tailnet.route(endpoint);
    }

    try {
      input = input.trim();
      PairingPayload? payload;
      if (input.startsWith('{') || input.startsWith('[')) {
        try {
          final json = jsonDecode(input);
          if (json is! Map<String, dynamic>) throw const FormatException();
          payload = PairingPayload.fromJson(json);
        } catch (error) {
          if (error is! FormatException && error is! TypeError) rethrow;
          throw const FormatException('The pairing JSON is invalid.');
        }
        final expiry = DateTime.tryParse(payload.expiresAt);
        if (payload.version != 1 ||
            expiry == null ||
            payload.serverPubKey.trim().isEmpty) {
          throw const FormatException('The pairing JSON is invalid.');
        }
        if (!expiry.isAfter(now())) {
          throw const FormatException('This pairing code has expired.');
        }
      }
      final code = (payload?.pairCode ?? input).trim();
      if (code.isEmpty) throw const FormatException('Enter a pairing code.');
      final supplied = payload?.tailnetEndpoint ?? endpoint?.trim();
      final target =
          supplied != null && (payload != null || supplied.isNotEmpty)
          ? TailnetService.parseEndpoint(supplied)
          : null;
      final redeemEndpoint =
          target ?? previous?.tailnetEndpoint ?? client.baseUrl;
      final route = await routeTo(redeemEndpoint);
      if (_disposed) return false;
      final platform = kIsWeb ? 'web' : defaultTargetPlatform.name;
      final name = switch (platform) {
        'macOS' => 'Mac',
        'iOS' => 'iOS device',
        'web' => 'Web browser',
        _ => '${platform[0].toUpperCase()}${platform.substring(1)} device',
      };
      final result = await client.redeemPairing(
        pairCode: code,
        name: name,
        platform: platform.toLowerCase(),
        baseUrl: route.baseUrl,
        tlsProxyPort: route.tlsProxyPort,
        serverPubKey: payload?.serverPubKey,
      );
      if (_disposed) return false;
      if (payload != null &&
          result.serverPubKey != null &&
          payload.serverPubKey != result.serverPubKey) {
        throw const EntraApiException(
          'The server key differs from the pairing payload.',
        );
      }
      final pairedEndpoint = target == null && result.tailnetEndpoint != null
          ? TailnetService.parseEndpoint(result.tailnetEndpoint!)
          : redeemEndpoint;
      final pairedRoute = pairedEndpoint == redeemEndpoint
          ? route
          : await routeTo(pairedEndpoint);
      if (_disposed) return false;
      final pendingClear = _clearingCredentials;
      await pendingClear;
      if (_disposed) return false;
      final credentials = DeviceCredentials(
        deviceToken: result.deviceToken,
        baseUrl: pairedRoute.baseUrl,
        tailnetEndpoint: pairedEndpoint,
        serverPubKey:
            payload?.serverPubKey ??
            result.serverPubKey ??
            (previous?.tailnetEndpoint == pairedEndpoint
                ? previous?.serverPubKey
                : null) ??
            '',
        deviceId: result.deviceId,
      );
      await _credentials.write(credentials);
      // A late 401 for the previous session can clear its credentials while
      // the new pairing is being saved.
      if (_clearingCredentials != pendingClear) {
        await _clearingCredentials;
        await _credentials.write(credentials);
      }
      if (_disposed) return false;
      _usingPairedCredentials = true;
      _deviceError = null;
      updateBaseUrlAndToken(
        pairedRoute.baseUrl,
        result.deviceToken,
        tlsProxyPort: pairedRoute.tlsProxyPort,
      );
      return true;
    } catch (error) {
      if (error is TailnetLoginRequired) _tailnetLoginUrl = error.url;
      _deviceError = error.toString();
      if (triedRoute && !_disposed && !isDemo) {
        try {
          if (previous == null || !_usingPairedCredentials) {
            await _tailnet.stopProxy();
          } else {
            final restored = await _tailnet.route(previous.tailnetEndpoint);
            if (!_disposed && _usingPairedCredentials) {
              client.updateBaseUrlAndToken(
                restored.baseUrl,
                previous.deviceToken,
                tlsProxyPort: restored.tlsProxyPort,
              );
            }
          }
        } catch (_) {
          // Preserve the original pairing failure for the user to address.
        }
      }
      return false;
    } finally {
      _redeemingPairing = false;
      _notify();
    }
  }

  Future<void> openTailnetLogin() async {
    final url = _tailnetLoginUrl;
    if (url == null || _disposed) return;
    try {
      await _tailnet.openLogin(url);
    } catch (error) {
      _deviceError = error.toString();
      _notify();
    }
  }

  void updateBaseUrlAndToken(Uri baseUrl, String token, {int? tlsProxyPort}) {
    if (_disposed) return;
    _resetWorkspace();
    client.updateBaseUrlAndToken(baseUrl, token, tlsProxyPort: tlsProxyPort);
    unawaited(refresh());
    unawaited(_refreshDevices());
    _notify();
  }

  void _resetWorkspace() {
    _workspaceGeneration++;
    _devicesGeneration++;
    _loaded = false;
    _refreshing = false;
    _refreshAfterSync = false;
    _creating = false;
    _loadingDevices = false;
    _error = null;
    _agents = const [];
    _providers = const [];
    _conversations = const [];
    _activeAgentId = null;
    _activeConversationId = null;
    _messages.clear();
    _messageReads.clear();
    _runs.clear();
    _sending.clear();
    _cancelling.clear();
    _approvals.clear();
    _approvalFields.clear();
    _resolving.clear();
    _devices = const [];
    _tailscaleStatus = null;
    _pairingSession = null;
    _memories = const [];
    _contextMemories = const [];
    _memoryScope = null;
    _memoryQuery = null;
    _memoryError = null;
    _loadingMemories = false;
    _dreamRuns = const [];
    _dreamError = null;
    _loadingDreamRuns = false;
    _dreamTargetAgentId = null;
    _tasks.clear();
    _skills.clear();
    _outcomes.clear();
    _routines.clear();
    _taskEvents.clear();
    _workspaceWrites.clear();
  }

  void toggleRightPanel() {
    _rightPanelOpen = !_rightPanelOpen;
    _notify();
  }

  void dismissError() {
    _error = null;
    _notify();
  }

  Future<void> signInWithLocalToken(String token) async {
    final trimmed = token.trim();
    if (trimmed.isEmpty) {
      _error = 'Local access token is required.';
      _notify();
      return;
    }
    client.updateBaseUrlAndToken(client.baseUrl, trimmed);
    await Future.wait([
      refresh(),
      if (_activeTab == WorkspaceTab.devices) _refreshDevices(),
    ]);
  }

  void selectAgent(String id) {
    _activeAgentId = id;
    _activeConversationId = null;
    final conversation = _conversations
        .where((item) => item.agentId == id)
        .firstOrNull;
    if (conversation == null) {
      if (_activeTab == WorkspaceTab.chat) {
        _notify();
      } else {
        setTab(WorkspaceTab.chat);
      }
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
    _error = null;
    if (_activeTab == WorkspaceTab.chat) {
      _notify();
    } else {
      setTab(WorkspaceTab.chat);
    }
    await _readMessages(id);
  }

  Future<bool> createAgent(String name, String providerId) async {
    if (_creating ||
        _connection != EntraConnection.connected ||
        name.trim().isEmpty) {
      return false;
    }
    final generation = _workspaceGeneration;
    _creating = true;
    _error = null;
    _notify();
    try {
      final agent = await client.createAgent(
        name: name.trim(),
        providerId: providerId,
      );
      if (!_isCurrentWorkspace(generation)) return false;
      _agents = [..._agents.where((item) => item.id != agent.id), agent];
      selectAgent(agent.id);
      return true;
    } catch (error) {
      if (_isCurrentWorkspace(generation)) _error = error.toString();
      return false;
    } finally {
      if (_isCurrentWorkspace(generation)) {
        _creating = false;
        _notify();
      }
    }
  }

  void newConversation() {
    _activeConversationId = null;
    if (_activeTab == WorkspaceTab.chat) {
      _notify();
    } else {
      setTab(WorkspaceTab.chat);
    }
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
    final generation = _workspaceGeneration;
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
          if (_isCurrentWorkspace(generation)) _creating = false;
        }
        if (!_isCurrentWorkspace(generation)) {
          return (accepted: false, conversationId: null);
        }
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
      if (!_isCurrentWorkspace(generation)) {
        return (accepted: false, conversationId: null);
      }
      unawaited(_readMessages(id));
      return (accepted: true, conversationId: id);
    } catch (error) {
      if (_isCurrentWorkspace(generation)) _error = error.toString();
      return (accepted: false, conversationId: id);
    } finally {
      if (_isCurrentWorkspace(generation)) {
        _sending.remove(id);
        _notify();
      }
    }
  }

  Future<void> cancelRun() async {
    final id = _activeConversationId;
    if (id == null || !isStreaming || !_cancelling.add(id)) return;
    final generation = _workspaceGeneration;
    _notify();
    try {
      await client.cancel(id);
    } catch (error) {
      if (_isCurrentWorkspace(generation)) _error = error.toString();
    } finally {
      if (_isCurrentWorkspace(generation)) {
        _cancelling.remove(id);
        _notify();
      }
    }
  }

  Future<void> resolveApproval(
    String id,
    bool approved, {
    Map<String, String>? parameters,
  }) async {
    if (!_approvals.containsKey(id) || !_resolving.add(id)) return;
    final generation = _workspaceGeneration;
    _notify();
    try {
      await client.resolveApproval(
        id,
        approved: approved,
        parameters: parameters,
      );
      if (_isCurrentWorkspace(generation)) _removeApproval(id);
    } catch (error) {
      if (_isCurrentWorkspace(generation)) _error = error.toString();
    } finally {
      if (_isCurrentWorkspace(generation)) {
        _resolving.remove(id);
        _notify();
      }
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
    _notify();
  }

  void _applyEvent(TaskEventModel event) {
    final payload = event.payload;
    switch (event.type) {
      case 'task_updated':
        final task = payload['task'];
        final id =
            event.taskId ?? (task is Map ? task['id'] : payload['taskId']);
        unawaited(refreshTasks());
        if (id is String && _taskEvents.containsKey(id)) {
          unawaited(loadTaskEvents(id));
        }
        if (_activeTab == WorkspaceTab.outcomes &&
            task is Map &&
            task['outcomeId'] is String) {
          unawaited(refreshOutcomes());
          unawaited(refreshRoutines());
        }
        return;
      case 'skill_updated':
        unawaited(refreshSkills());
        return;
      case 'outcome_updated':
        unawaited(refreshOutcomes());
        return;
      case 'routine_updated':
        unawaited(refreshRoutines());
        return;
    }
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
    unawaited(_syncSubscription?.cancel());
    unawaited(_unauthorizedSubscription?.cancel());
    client.dispose();
    if (!isDemo) {
      unawaited(_tailnet.close().then<void>((_) {}, onError: (Object _) {}));
    }
    super.dispose();
  }
}

class _WorkspaceList<T> {
  List<T> items = const [];
  int revision = 0;
  bool loading = false;
  String? error;

  void upsert(T item, bool Function(T) matches) {
    items = List.unmodifiable([
      item,
      ...items.where((previous) => !matches(previous)),
    ]);
  }

  void clear() {
    items = const [];
    loading = false;
    error = null;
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
