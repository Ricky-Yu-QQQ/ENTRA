import 'dart:async';

import 'package:flutter/foundation.dart';

import '../contracts/entra_contracts.g.dart';
import 'entra_api_client.dart';

class DemoEntraClient implements EntraClient, ConfigurableAgentClient {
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
    _seedWorkspace();
  }

  static String get _now => DateTime.now().toUtc().toIso8601String();
  static const _memoryScopes = [
    'user.public',
    'project.shared',
    'agent.private',
  ];

  final _connection = ValueNotifier(EntraConnection.connected);
  final _events = StreamController<TaskEventModel>.broadcast();
  final _timers = <String, Timer>{};
  final _runs = <String, String>{};
  final _liveSurfaces = <String, List<A2uiSurface>>{};
  final _messages = <String, List<MessageModel>>{};
  final _memories = <String, MemoryItem>{};
  final _dreamRuns = <DreamRun>[];
  final _tasks = <String, TaskModel>{};
  final _taskEvents = <String, List<TaskEventModel>>{};
  final _skills = <String, SkillModel>{};
  final _skillVersions = <String, List<SkillVersion>>{};
  final _outcomes = <String, OutcomeModel>{};
  final _routines = <String, RoutineModel>{};
  final _providers = [
    ProviderProfile.fromJson({
      'id': 'codex',
      'name': 'Codex CLI',
      'kind': 'codex-app-server',
      'status': 'ready',
      'isolationMode': 'host',
      'capabilities': {
        'supportsResume': true,
        'supportsSteer': true,
        'supportsMcp': true,
        'supportsMediaInput': true,
        'reportsCacheMetrics': true,
      },
    }),
    ProviderProfile.fromJson({
      'id': 'grok',
      'name': 'Grok Build',
      'kind': 'grok-acp',
      'status': 'ready',
      'isolationMode': 'host',
      'capabilities': {'supportsResume': true, 'reportsCacheMetrics': true},
    }),
    ProviderProfile.fromJson({
      'id': 'acp',
      'name': 'Generic ACP',
      'kind': 'acp-generic',
      'status': 'auth_required',
      'isolationMode': 'l1-home',
    }),
    ProviderProfile.fromJson({
      'id': 'simulated',
      'name': 'Simulated',
      'kind': 'simulated',
      'status': 'ready',
      'isolationMode': 'l1-home',
    }),
  ];
  final _agents = [
    AgentModel.fromJson({
      'id': 'code',
      'name': 'Code',
      'providerId': 'codex',
      'projectId': 'demo-project',
      'memoryScopes': _memoryScopes,
    }),
    AgentModel.fromJson({
      'id': 'build',
      'name': 'Build',
      'providerId': 'grok',
      'memoryScopes': _memoryScopes,
    }),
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

  void _seedWorkspace() {
    const outcomeId = 'demo-release';
    const routineId = 'demo-release-check';
    final now = _now;
    final seeds = [
      ('checks', 'Review release checks', 'RUNNING', 'high', 1),
      ('notes', 'Draft release notes', 'QUEUED', 'medium', 0),
      ('publish', 'Approve the release notes', 'WAITING_APPROVAL', 'high', 1),
      ('audit', 'Audit release dependencies', 'COMPLETED', 'low', 1),
      ('preview', 'Build the release preview', 'FAILED', 'urgent', 2),
      ('archive', 'Archive the old preview', 'CANCELLED', 'low', 0),
    ];
    for (final (slug, title, status, priority, attempts) in seeds) {
      _recordTask(
        TaskModel(
          id: 'demo-task-$slug',
          agentId: slug == 'preview' ? 'build' : 'code',
          conversationId: slug == 'preview' ? null : 'demo-chat',
          outcomeId: outcomeId,
          title: title,
          description: '$title for the workspace release.',
          status: status,
          priority: priority,
          attemptCount: attempts,
          errorMessage: status == 'FAILED' ? 'Preview build timed out.' : null,
          createdAt: now,
          updatedAt: now,
        ),
        status == 'QUEUED' ? 'Created' : 'Status changed',
        broadcast: false,
      );
    }
    _outcomes[outcomeId] = OutcomeModel(
      id: outcomeId,
      ownerId: 'user',
      title: 'Ship the workspace release',
      aim: 'Publish a reviewed release with passing checks.',
      status: 'active',
      needs: const ['Review the preview build', 'Approve release notes'],
      results: const ['Dependency audit complete'],
      routineIds: const [routineId],
      taskIds: List.unmodifiable(_tasks.keys),
      updatedAt: now,
    );
    _routines[routineId] = RoutineModel(
      id: routineId,
      agentId: 'code',
      outcomeId: outcomeId,
      title: 'Daily release check',
      prompt: 'Summarize release readiness and flag any blockers.',
      intervalMinutes: 1440,
      enabled: true,
      lastRunAt: now,
      nextRunAt: _nextRun(1440),
      createdAt: now,
    );
    _saveSkill(
      id: 'demo-skill-release',
      slug: 'release-checklist',
      name: 'Release checklist',
      description: 'Review checks and summarize release blockers.',
      scope: 'user.global',
      ownerId: 'user',
      markdown: '# Release checklist\n\n## Instructions\nReview checks, then summarize blockers.',
      status: 'verified',
      previousMarkdown:
          '# Release checklist\n\nReview checks before publishing.',
      metrics: const SkillUsageMetrics(
        retrievedCount: 12,
        loadedCount: 9,
        usedCount: 8,
        succeededCount: 7,
        failedCount: 1,
        userModifiedCount: 1,
      ),
      installedAgentIds: const ['code'],
    );
    _saveSkill(
      id: 'demo-skill-notes',
      slug: 'release-notes',
      name: 'Release notes',
      description: 'Draft a summary of user-facing changes.',
      scope: 'project.shared',
      ownerId: 'demo-project',
      markdown: '# Release notes\n\n## Instructions\nGroup changes by their impact on users.',
    );
    _saveSkill(
      id: 'demo-skill-build',
      slug: 'build-triage',
      name: 'Build triage',
      description: 'Summarize failures from the preview build.',
      scope: 'agent.private',
      ownerId: 'build',
      markdown: '# Build triage\n\nReview the build log for the first failure.',
      status: 'rejected',
      sourceTaskId: 'demo-task-preview',
    );
  }

  static String _nextRun(int minutes, [DateTime? from]) =>
      (from ?? DateTime.now().toUtc())
          .add(Duration(minutes: minutes))
          .toIso8601String();

  T _find<T>(Map<String, T> items, String id, String kind) =>
      items[id] ??
      (throw EntraApiException('$kind not found.', statusCode: 404));

  void _requireAgent(String id) {
    if (!_agents.any((agent) => agent.id == id)) {
      throw const EntraApiException('Agent not found.', statusCode: 404);
    }
  }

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
  }) => createConfiguredAgent(name: name, providerId: providerId);

  @override
  Future<AgentModel> createConfiguredAgent({
    required String name,
    required String providerId,
    String? role,
    String? description,
    String? workspacePath,
    String? projectId,
    List<String>? memoryScopes,
  }) async {
    final agent = AgentModel.fromJson({
      'id': 'demo-agent-${++_id}',
      'name': name,
      'providerId': providerId,
      'memoryScopes': memoryScopes ?? _memoryScopes,
      'role': ?role,
      'description': ?description,
      'workspacePath': ?workspacePath,
      'projectId': ?projectId,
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
  Future<List<MemoryItem>> listMemories({
    String? scope,
    String? ownerId,
    String? query,
  }) async {
    final words = RegExp(r'[\p{L}\p{N}][\p{L}\p{M}\p{N}]*', unicode: true);
    final terms = words
        .allMatches(query?.toLowerCase() ?? '')
        .map((match) => match.group(0)!)
        .toSet();
    if (query != null && query.trim().isNotEmpty && terms.isEmpty) return [];
    return _memories.values.where((memory) {
      if (scope != null && scope != memory.scope) return false;
      if (ownerId != null && ownerId != memory.ownerId) return false;
      if (terms.isEmpty) return true;
      final searchable = '${memory.title} ${memory.content}';
      final tokens = words
          .allMatches(searchable.toLowerCase())
          .map((match) => match.group(0)!)
          .toSet();
      return tokens.containsAll(terms);
    }).toList()..sort((a, b) => b.updatedAt.compareTo(a.updatedAt));
  }

  @override
  Future<MemoryItem> createMemory({
    required String scope,
    required String ownerId,
    required String type,
    required String title,
    required String content,
  }) async {
    final time = _now;
    final memory = MemoryItem(
      id: 'demo-memory-${++_id}',
      scope: scope,
      ownerId: ownerId,
      type: type,
      title: title,
      content: content,
      version: 1,
      editedBy: 'user',
      confidence: 1,
      sources: const [],
      createdAt: time,
      updatedAt: time,
    );
    _memories[memory.id] = memory;
    return memory;
  }

  MemoryItem _memoryAtVersion(String id, int expectedVersion) {
    final memory = _memories[id];
    if (memory == null) {
      throw const EntraApiException('Memory not found.', statusCode: 404);
    }
    if (memory.version != expectedVersion) {
      throw const EntraApiException(
        'Memory version conflict.',
        statusCode: 409,
      );
    }
    return memory;
  }

  @override
  Future<MemoryItem> updateMemory(
    String id, {
    required int expectedVersion,
    String? title,
    String? content,
    String? type,
  }) async {
    final current = _memoryAtVersion(id, expectedVersion);
    final memory = MemoryItem(
      id: id,
      scope: current.scope,
      ownerId: current.ownerId,
      type: type ?? current.type,
      title: title ?? current.title,
      content: content ?? current.content,
      version: current.version + 1,
      editedBy: 'user',
      confidence: current.confidence,
      sources: current.sources,
      createdAt: current.createdAt,
      updatedAt: _now,
    );
    _memories[id] = memory;
    return memory;
  }

  @override
  Future<void> deleteMemory(String id, {required int expectedVersion}) async {
    _memoryAtVersion(id, expectedVersion);
    _memories.remove(id);
  }

  @override
  Future<List<DreamRun>> listDreamRuns() async => List.of(_dreamRuns);

  @override
  Future<DreamRun> triggerDream({
    String? conversationId,
    String? agentId,
  }) async {
    final time = _now;
    final run = DreamRun(
      id: 'demo-dream-${++_id}',
      trigger: 'manual',
      status: 'completed',
      transcriptCount: _conversations
          .where(
            (conversation) =>
                (agentId == null || conversation.agentId == agentId) &&
                (conversationId == null || conversation.id == conversationId) &&
                (_messages[conversation.id]?.isNotEmpty ?? false),
          )
          .length,
      proposals: const [],
      appliedCount: 0,
      rejectedCount: 0,
      startedAt: time,
      finishedAt: time,
    );
    _dreamRuns.insert(0, run);
    return run;
  }

  @override
  Future<List<TaskModel>> listTasks({String? status, String? agentId}) async =>
      _tasks.values
          .where(
            (task) =>
                (status == null || task.status == status) &&
                (agentId == null || task.agentId == agentId),
          )
          .toList()
        ..sort((a, b) => b.updatedAt.compareTo(a.updatedAt));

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
  }) async => _createTask(
    agentId: agentId,
    title: title,
    description: description,
    priority: priority,
    outcomeId: outcomeId,
    conversationId: conversationId,
    autoStart: autoStart,
    maxAttempts: maxAttempts,
  );

  TaskModel _createTask({
    required String agentId,
    required String title,
    required String description,
    String? priority,
    String? outcomeId,
    String? conversationId,
    required bool autoStart,
    int? maxAttempts,
  }) {
    _requireAgent(agentId);
    final outcome = outcomeId == null
        ? null
        : _find(_outcomes, outcomeId, 'Outcome');
    final now = _now;
    final task = TaskModel(
      id: 'demo-task-${++_id}',
      agentId: agentId,
      conversationId: conversationId,
      outcomeId: outcomeId,
      title: title,
      description: description,
      priority: priority ?? 'medium',
      status: autoStart ? 'QUEUED' : 'CREATED',
      attemptCount: 0,
      maxAttempts: maxAttempts ?? 3,
      createdAt: now,
      updatedAt: now,
    );
    if (outcome != null) {
      _saveOutcome(outcome, taskIds: [...outcome.taskIds, task.id]);
    }
    return _recordTask(task, 'Created');
  }

  TaskModel _recordTask(
    TaskModel task,
    String action, {
    bool broadcast = true,
  }) {
    _tasks[task.id] = task;
    final event = TaskEventModel(
      seq: ++_seq,
      id: 'demo-event-$_seq',
      taskId: task.id,
      conversationId: task.conversationId,
      type: 'task_updated',
      payload: {'task': task.toJson(), 'message': action},
      createdAt: task.updatedAt,
    );
    _taskEvents.putIfAbsent(task.id, () => []).add(event);
    if (broadcast) _events.add(event);
    return task;
  }

  TaskModel _transitionTask(
    String id,
    String status,
    String action,
    bool Function(String) allowed,
  ) {
    final task = _find(_tasks, id, 'Task');
    if (!allowed(task.status)) {
      throw EntraApiException(
        'Cannot ${action.toLowerCase()} a task in ${task.status}.',
        statusCode: 409,
      );
    }
    if (status != 'CANCELLED' && task.attemptCount >= task.maxAttempts) {
      throw EntraApiException(
        'This task has reached its attempt limit (${task.maxAttempts}).',
        statusCode: 409,
      );
    }
    return _recordTask(
      TaskModel.fromJson({
        ...task.toJson(),
        'status': status,
        'leaseOwner': null,
        'leaseExpiresAt': null,
        'errorMessage': null,
        if (status == 'RUNNING') 'attemptCount': task.attemptCount + 1,
        'updatedAt': _now,
      }),
      switch (action) {
        'Start' => 'Started',
        'Retry' => 'Retried',
        'Resume' => 'Resumed',
        _ => 'Cancelled',
      },
    );
  }

  @override
  Future<TaskModel> startTask(String id) async => _transitionTask(
    id,
    'RUNNING',
    'Start',
    (status) => const {'CREATED', 'QUEUED', 'RETRYING'}.contains(status),
  );

  @override
  Future<TaskModel> retryTask(String id) async => _transitionTask(
    id,
    'QUEUED',
    'Retry',
    (status) =>
        const {'FAILED', 'CANCELLED', 'WAITING_EXTERNAL'}.contains(status),
  );

  @override
  Future<TaskModel> resumeTask(String id) async => _transitionTask(
    id,
    'RUNNING',
    'Resume',
    (status) =>
        status.startsWith('WAITING_') ||
        const {'QUEUED', 'RETRYING'}.contains(status),
  );

  @override
  Future<TaskModel> cancelTask(String id) async => _transitionTask(
    id,
    'CANCELLED',
    'Cancel',
    (status) => !const {'COMPLETED', 'FAILED', 'CANCELLED'}.contains(status),
  );

  @override
  Future<List<TaskEventModel>> listTaskEvents(String id) async =>
      List.of(_find(_taskEvents, id, 'Task'));

  @override
  Future<List<SkillModel>> listSkills({String? scope, String? ownerId}) async =>
      _skills.values
          .where(
            (skill) =>
                (scope == null || skill.scope == scope) &&
                (ownerId == null || skill.ownerId == ownerId),
          )
          .toList()
        ..sort((a, b) => b.updatedAt.compareTo(a.updatedAt));

  SkillModel _saveSkill({
    required String id,
    required String slug,
    required String name,
    required String description,
    required String scope,
    required String ownerId,
    required String markdown,
    String? sourceTaskId,
    String status = 'candidate',
    String? previousMarkdown,
    SkillUsageMetrics? metrics,
    List<String> installedAgentIds = const [],
  }) {
    final now = _now;
    final previous = _skills[id];
    final version = previousMarkdown == null
        ? (previous?.currentVersion ?? 0) + 1
        : 2;
    final skill = SkillModel(
      id: id,
      slug: slug,
      name: name,
      description: description,
      scope: scope,
      ownerId: ownerId,
      currentVersion: version,
      validationStatus: status,
      markdownContent: markdown,
      sourceTaskId: sourceTaskId ?? previous?.sourceTaskId,
      installedAgentIds: previous?.installedAgentIds ?? installedAgentIds,
      metrics:
          metrics ??
          SkillUsageMetrics.fromJson({
            ...?previous?.metrics.toJson(),
            if (previous != null)
              'userModifiedCount': previous.metrics.userModifiedCount + 1,
          }),
      updatedAt: now,
    );
    _skills[id] = skill;
    _skillVersions[id] = [
      SkillVersion(
        id: '$id-v$version',
        skillId: id,
        version: version,
        markdownContent: markdown,
        validationStatus: status,
        createdAt: now,
      ),
      ...?_skillVersions[id],
      if (previousMarkdown != null)
        SkillVersion(
          id: '$id-v1',
          skillId: id,
          version: 1,
          markdownContent: previousMarkdown,
          validationStatus: 'verified',
          createdAt: DateTime.now()
              .toUtc()
              .subtract(const Duration(days: 1))
              .toIso8601String(),
        ),
    ];
    return skill;
  }

  @override
  Future<SkillModel> createSkill({
    required String slug,
    required String name,
    required String description,
    required String scope,
    required String ownerId,
    required String markdownContent,
    String? sourceTaskId,
  }) async {
    final previous = _skills.values
        .where(
          (skill) =>
              skill.scope == scope &&
              skill.ownerId == ownerId &&
              skill.slug == slug,
        )
        .firstOrNull;
    if (sourceTaskId != null) _find(_tasks, sourceTaskId, 'Task');
    return _saveSkill(
      id: previous?.id ?? 'demo-skill-${++_id}',
      slug: slug,
      name: name,
      description: description,
      scope: scope,
      ownerId: ownerId,
      markdown: markdownContent,
      sourceTaskId: sourceTaskId,
    );
  }

  @override
  Future<({SkillModel skill, bool passed, String details})> validateSkill(
    String id, {
    String? samplePrompt,
    String? expectedKeyword,
  }) async {
    final current = _find(_skills, id, 'Skill');
    final keyword = expectedKeyword?.trim() ?? '';
    final words = RegExp(r'[\p{L}\p{N}]{3,}', unicode: true);
    final markdown = current.markdownContent.toLowerCase();
    final sampleWords = words.allMatches(samplePrompt?.toLowerCase() ?? '');
    final instructionWords = words
        .allMatches(markdown)
        .map((m) => m[0])
        .toSet();
    final details = switch (markdown) {
      _ when markdown.trim().isEmpty => 'SKILL.md is empty.',
      _ when keyword.isNotEmpty && !markdown.contains(keyword.toLowerCase()) =>
        'SKILL.md did not contain “$keyword”.',
      _
          when keyword.isEmpty &&
              samplePrompt != null &&
              !sampleWords.any((m) => instructionWords.contains(m[0])) =>
        'The sample prompt did not match the instructions.',
      _ => null,
    };
    final passed = details == null;
    final status = passed ? 'verified' : 'rejected';
    final skill = SkillModel.fromJson({
      ...current.toJson(),
      'validationStatus': status,
      'updatedAt': _now,
    });
    _skills[id] = skill;
    final versions = _skillVersions[id]!;
    final version = versions.first;
    versions[0] = SkillVersion(
      id: version.id,
      skillId: id,
      version: version.version,
      markdownContent: version.markdownContent,
      validationStatus: status,
      createdAt: version.createdAt,
    );
    return (
      skill: skill,
      passed: passed,
      details: details ?? 'SKILL.md passed the supplied checks.',
    );
  }

  @override
  Future<SkillModel> installSkill(String id, {required String agentId}) async {
    final current = _find(_skills, id, 'Skill');
    _requireAgent(agentId);
    final agent = _agents.firstWhere((agent) => agent.id == agentId);
    final allowed = switch (current.scope) {
      'user.global' => true,
      'project.shared' => current.ownerId == agent.projectId,
      'agent.private' => current.ownerId == agentId,
      _ => false,
    };
    if (!allowed) {
      throw const EntraApiException(
        'The skill is outside this agent’s scope.',
        statusCode: 403,
      );
    }
    if (current.installedAgentIds.contains(agentId)) return current;
    final skill = SkillModel.fromJson({
      ...current.toJson(),
      'installedAgentIds': [...current.installedAgentIds, agentId],
      'metrics': {
        ...current.metrics.toJson(),
        'loadedCount': current.metrics.loadedCount + 1,
      },
      'updatedAt': _now,
    });
    _skills[id] = skill;
    return skill;
  }

  @override
  Future<List<SkillVersion>> listSkillVersions(String id) async =>
      List.of(_find(_skillVersions, id, 'Skill'));

  @override
  Future<List<OutcomeModel>> listOutcomes() async =>
      _outcomes.values.toList()
        ..sort((a, b) => b.updatedAt.compareTo(a.updatedAt));

  @override
  Future<OutcomeModel> createOutcome({
    String? ownerId,
    required String title,
    required String aim,
    List<String>? needs,
    List<String>? results,
  }) async => _saveOutcome(
    OutcomeModel(
      id: 'demo-outcome-${++_id}',
      ownerId: ownerId ?? 'user',
      title: title,
      aim: aim,
      status: 'active',
      needs: needs ?? const [],
      results: results ?? const [],
      routineIds: const [],
      taskIds: const [],
      updatedAt: _now,
    ),
  );

  OutcomeModel _saveOutcome(
    OutcomeModel current, {
    String? title,
    String? aim,
    String? status,
    List<String>? needs,
    List<String>? results,
    List<String>? routineIds,
    List<String>? taskIds,
  }) {
    final outcome = OutcomeModel(
      id: current.id,
      ownerId: current.ownerId,
      title: title ?? current.title,
      aim: aim ?? current.aim,
      status: status ?? current.status,
      needs: List.unmodifiable(needs ?? current.needs),
      results: List.unmodifiable(results ?? current.results),
      routineIds: List.unmodifiable(routineIds ?? current.routineIds),
      taskIds: List.unmodifiable(taskIds ?? current.taskIds),
      updatedAt: _now,
    );
    _outcomes[outcome.id] = outcome;
    return outcome;
  }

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
  }) async => _saveOutcome(
    _find(_outcomes, id, 'Outcome'),
    title: title,
    aim: aim,
    status: status,
    needs: needs,
    results: results,
    routineIds: routineIds,
    taskIds: taskIds,
  );

  @override
  Future<List<RoutineModel>> listRoutines() async =>
      _routines.values.toList().reversed.toList();

  @override
  Future<RoutineModel> createRoutine({
    required String agentId,
    String? outcomeId,
    required String title,
    required String prompt,
    required int intervalMinutes,
    bool enabled = true,
  }) async {
    _requireAgent(agentId);
    _requireInterval(intervalMinutes);
    final outcome = outcomeId == null
        ? null
        : _find(_outcomes, outcomeId, 'Outcome');
    final routine = RoutineModel(
      id: 'demo-routine-${++_id}',
      agentId: agentId,
      outcomeId: outcomeId,
      title: title,
      prompt: prompt,
      intervalMinutes: intervalMinutes,
      enabled: enabled,
      nextRunAt: enabled ? _nextRun(intervalMinutes) : null,
      createdAt: _now,
    );
    _routines[routine.id] = routine;
    if (outcome != null) {
      _saveOutcome(outcome, routineIds: [...outcome.routineIds, routine.id]);
    }
    return routine;
  }

  void _requireInterval(int intervalMinutes) {
    if (intervalMinutes < 1) {
      throw const EntraApiException(
        'Enter an interval of at least one minute.',
      );
    }
  }

  @override
  Future<RoutineModel> updateRoutine(
    String id, {
    String? title,
    String? prompt,
    int? intervalMinutes,
    bool? enabled,
  }) async {
    final current = _find(_routines, id, 'Routine');
    final interval = intervalMinutes ?? current.intervalMinutes;
    _requireInterval(interval);
    final active = enabled ?? current.enabled;
    final scheduleChanged =
        active != current.enabled || interval != current.intervalMinutes;
    return _routines[id] = RoutineModel.fromJson({
      ...current.toJson(),
      'title': title ?? current.title,
      'prompt': prompt ?? current.prompt,
      'intervalMinutes': interval,
      'enabled': active,
      if (scheduleChanged) 'nextRunAt': active ? _nextRun(interval) : null,
    });
  }

  @override
  Future<({TaskModel task, RoutineModel routine})> triggerRoutine(
    String id,
  ) async {
    final current = _find(_routines, id, 'Routine');
    final task = _createTask(
      agentId: current.agentId,
      title: current.title,
      description: current.prompt,
      outcomeId: current.outcomeId,
      autoStart: true,
    );
    final now = DateTime.now().toUtc();
    final routine = RoutineModel.fromJson({
      ...current.toJson(),
      'lastRunAt': now.toIso8601String(),
      'nextRunAt': current.enabled
          ? _nextRun(current.intervalMinutes, now)
          : null,
    });
    _routines[id] = routine;
    return (task: task, routine: routine);
  }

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
    final chinese = RegExp(r'[\u4e00-\u9fff]').hasMatch(content);
    final step = {
      'id': '$runId-context',
      'kind': 'thinking',
      'label': chinese ? '加载工作区上下文' : 'Load workspace context',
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
    final surfaces = _liveSurfaces[conversationId] = [
      if (content.contains('审批') ||
          RegExp(r'\bapproval\b', caseSensitive: false).hasMatch(content))
        A2uiSurface(
          surfaceId: '$runId-approval',
          rootId: 'review-approval',
          components: [
            A2uiComponent(
              id: 'review-approval',
              type: 'Approval',
              props: {
                'summary': chinese
                    ? '批准提交工作区检查结果。'
                    : 'Approve the workspace review for submission.',
              },
            ),
          ],
        ),
      if (content.contains('表单') ||
          RegExp(r'\bform\b', caseSensitive: false).hasMatch(content))
        A2uiSurface(
          surfaceId: '$runId-form',
          rootId: 'review-form',
          title: chinese ? '检查备注' : 'Review notes',
          components: [
            const A2uiComponent(
              id: 'review-form',
              type: 'Form',
              props: {'actionName': 'submit_review'},
              children: ['notes', 'submit'],
            ),
            A2uiComponent(
              id: 'notes',
              type: 'Input',
              props: {'label': chinese ? '备注' : 'Notes', 'name': 'notes'},
            ),
            A2uiComponent(
              id: 'submit',
              type: 'Button',
              props: {
                'label': chinese ? '保存' : 'Save',
                'actionName': 'submit_review',
              },
            ),
          ],
        ),
      if (content.contains('图表') ||
          RegExp(r'\bchart\b', caseSensitive: false).hasMatch(content))
        A2uiSurface(
          surfaceId: '$runId-chart',
          rootId: 'review-chart',
          title: chinese ? '任务执行汇总' : 'Workspace review',
          components: [
            A2uiComponent(
              id: 'review-chart',
              type: 'Chart',
              props: {
                'chartType': 'bar',
                'data': [
                  {'label': chinese ? '已检查' : 'Reviewed', 'value': 4},
                  {'label': chinese ? '待跟进' : 'Follow-up', 'value': 1},
                ],
              },
            ),
          ],
        ),
    ];
    for (final surface in surfaces) {
      _emit('a2ui_surface', conversationId, runId, {
        'surface': surface.toJson(),
      });
    }
    final chunks = chinese
        ? const ['演示智能体已收到你的消息。', '展开执行链路即可查看各个步骤，', '也可以直接复制这条回复。']
        : const [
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
            'a2uiSurfaces': _liveSurfaces
                .remove(conversationId)
                ?.map((surface) => surface.toJson())
                .toList(),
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
  Future<({bool accepted, String? runId})> submitA2uiAction(
    String conversationId, {
    required String surfaceId,
    required String componentId,
    required String actionName,
    required Map<String, Object?> payload,
    String? instanceId,
    String? messageId,
  }) async {
    int findSurface(List<A2uiSurface> surfaces) => surfaces.indexWhere(
      (surface) =>
          surface.surfaceId == surfaceId &&
          surface.components.any((component) => component.id == componentId),
    );
    A2uiSurface submit(A2uiSurface surface) =>
        A2uiSurface.fromJson({...surface.toJson(), 'submitted': true});

    final live =
        messageId == null &&
            (instanceId == null || _runs[conversationId] == instanceId)
        ? _liveSurfaces[conversationId]
        : null;
    final liveIndex = live == null ? -1 : findSurface(live);
    if (live != null && liveIndex >= 0) {
      live[liveIndex] = submit(live[liveIndex]);
      return (accepted: true, runId: null);
    }
    final messages = _messages[conversationId] ?? const [];
    for (final (index, message) in messages.indexed) {
      if (messageId != null
          ? message.id != messageId
          : instanceId != null && message.runId != instanceId) {
        continue;
      }
      final surfaces = message.a2uiSurfaces.toList();
      final surfaceIndex = findSurface(surfaces);
      if (surfaceIndex < 0) continue;
      surfaces[surfaceIndex] = submit(surfaces[surfaceIndex]);
      messages[index] = MessageModel.fromJson({
        ...message.toJson(),
        'a2uiSurfaces': surfaces.map((surface) => surface.toJson()).toList(),
      });
      return (accepted: true, runId: null);
    }
    return (accepted: false, runId: null);
  }

  @override
  Future<void> cancel(String conversationId) async {
    _timers.remove(conversationId)?.cancel();
    final runId = _runs.remove(conversationId);
    _liveSurfaces.remove(conversationId);
    if (runId != null) _emit('run_cancelled', conversationId, runId);
  }

  @override
  Future<({String title, String content})> fetchMemoryApprovalPreview(
    String approvalId,
  ) async =>
      throw const EntraApiException('No pending memory approval was found.');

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
  Future<EdgeRelayStatus> getEdgeRelayStatus() async => const EdgeRelayStatus();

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
