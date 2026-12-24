// GENERATED CODE - DO NOT MODIFY BY HAND.
// Source: packages/contracts/src/descriptors.ts
// Run `npm run gen:contracts` from repo root to regenerate.

class QuotaWindow {
  final String pool;
  final int minutes;
  final double remainingPercent;
  final String? resetsAt;

  const QuotaWindow({
    required this.pool,
    required this.minutes,
    required this.remainingPercent,
    this.resetsAt,
  });

  factory QuotaWindow.fromJson(Map<String, dynamic> json) {
    return QuotaWindow(
      pool: (json['pool'] as String?) ?? '',
      minutes: (json['minutes'] as int?) ?? 0,
      remainingPercent: (json['remainingPercent'] as num?)?.toDouble() ?? 0.0,
      resetsAt: json['resetsAt'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'pool': pool,
      'minutes': minutes,
      'remainingPercent': remainingPercent,
      'resetsAt': resetsAt,
    };
  }
}

class RunnerQuota {
  final String status;
  final String? account;
  final List<QuotaWindow> windows;

  const RunnerQuota({
    required this.status,
    this.account,
    required this.windows,
  });

  factory RunnerQuota.fromJson(Map<String, dynamic> json) {
    return RunnerQuota(
      status: (json['status'] as String?) ?? '',
      account: json['account'] as String?,
      windows: (json['windows'] as List<dynamic>? ?? const []).map((e) => QuotaWindow.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'status': status,
      'account': account,
      'windows': windows.map((e) => e.toJson()).toList(),
    };
  }
}

class DailyTokenUsage {
  final String day;
  final String conversationId;
  final String agentId;
  final String? providerId;
  final int replies;
  final int inputTokens;
  final int outputTokens;
  final int cachedInputTokens;
  final bool? cacheHitUnavailable;
  final bool? restricted;
  final String? conversationTitle;
  final String? conversationKind;
  final String? agentName;

  const DailyTokenUsage({
    required this.day,
    required this.conversationId,
    required this.agentId,
    this.providerId,
    required this.replies,
    required this.inputTokens,
    required this.outputTokens,
    required this.cachedInputTokens,
    this.cacheHitUnavailable,
    this.restricted,
    this.conversationTitle,
    this.conversationKind,
    this.agentName,
  });

  factory DailyTokenUsage.fromJson(Map<String, dynamic> json) {
    return DailyTokenUsage(
      day: (json['day'] as String?) ?? '',
      conversationId: (json['conversationId'] as String?) ?? '',
      agentId: (json['agentId'] as String?) ?? '',
      providerId: json['providerId'] as String?,
      replies: (json['replies'] as int?) ?? 0,
      inputTokens: (json['inputTokens'] as int?) ?? 0,
      outputTokens: (json['outputTokens'] as int?) ?? 0,
      cachedInputTokens: (json['cachedInputTokens'] as int?) ?? 0,
      cacheHitUnavailable: json['cacheHitUnavailable'] as bool?,
      restricted: json['restricted'] as bool?,
      conversationTitle: json['conversationTitle'] as String?,
      conversationKind: json['conversationKind'] as String?,
      agentName: json['agentName'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'day': day,
      'conversationId': conversationId,
      'agentId': agentId,
      'providerId': providerId,
      'replies': replies,
      'inputTokens': inputTokens,
      'outputTokens': outputTokens,
      'cachedInputTokens': cachedInputTokens,
      'cacheHitUnavailable': cacheHitUnavailable,
      'restricted': restricted,
      'conversationTitle': conversationTitle,
      'conversationKind': conversationKind,
      'agentName': agentName,
    };
  }
}

class ProviderCapabilities {
  final bool nativeSystemPrompt;
  final bool projectInstructions;
  final bool supportsResume;
  final bool supportsSteer;
  final bool supportsMcp;
  final bool supportsMediaInput;
  final bool reportsCacheMetrics;

  const ProviderCapabilities({
    required this.nativeSystemPrompt,
    required this.projectInstructions,
    required this.supportsResume,
    required this.supportsSteer,
    required this.supportsMcp,
    required this.supportsMediaInput,
    required this.reportsCacheMetrics,
  });

  factory ProviderCapabilities.fromJson(Map<String, dynamic> json) {
    return ProviderCapabilities(
      nativeSystemPrompt: (json['nativeSystemPrompt'] as bool?) ?? false,
      projectInstructions: (json['projectInstructions'] as bool?) ?? false,
      supportsResume: (json['supportsResume'] as bool?) ?? false,
      supportsSteer: (json['supportsSteer'] as bool?) ?? false,
      supportsMcp: (json['supportsMcp'] as bool?) ?? false,
      supportsMediaInput: (json['supportsMediaInput'] as bool?) ?? false,
      reportsCacheMetrics: (json['reportsCacheMetrics'] as bool?) ?? false,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'nativeSystemPrompt': nativeSystemPrompt,
      'projectInstructions': projectInstructions,
      'supportsResume': supportsResume,
      'supportsSteer': supportsSteer,
      'supportsMcp': supportsMcp,
      'supportsMediaInput': supportsMediaInput,
      'reportsCacheMetrics': reportsCacheMetrics,
    };
  }
}

class ProviderProfile {
  final String id;
  final String name;
  final String kind;
  final String command;
  final List<String> args;
  final String isolatedHomeDir;
  final String isolationMode;
  final ProviderCapabilities capabilities;
  final String status;
  final String? version;
  final String? diagnostic;
  final bool? startupPending;
  final String? executableSource;
  final String updatedAt;

  const ProviderProfile({
    required this.id,
    required this.name,
    required this.kind,
    required this.command,
    required this.args,
    required this.isolatedHomeDir,
    required this.isolationMode,
    required this.capabilities,
    required this.status,
    this.version,
    this.diagnostic,
    this.startupPending,
    this.executableSource,
    required this.updatedAt,
  });

  factory ProviderProfile.fromJson(Map<String, dynamic> json) {
    return ProviderProfile(
      id: (json['id'] as String?) ?? '',
      name: (json['name'] as String?) ?? '',
      kind: (json['kind'] as String?) ?? '',
      command: (json['command'] as String?) ?? '',
      args: (json['args'] as List<dynamic>? ?? const []).map((e) => e.toString()).toList(),
      isolatedHomeDir: (json['isolatedHomeDir'] as String?) ?? '',
      isolationMode: (json['isolationMode'] as String?) ?? '',
      capabilities: ProviderCapabilities.fromJson(json['capabilities'] is Map ? Map<String, dynamic>.from(json['capabilities'] as Map) : const <String, dynamic>{}),
      status: (json['status'] as String?) ?? '',
      version: json['version'] as String?,
      diagnostic: json['diagnostic'] as String?,
      startupPending: json['startupPending'] as bool?,
      executableSource: json['executableSource'] as String?,
      updatedAt: (json['updatedAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'name': name,
      'kind': kind,
      'command': command,
      'args': args,
      'isolatedHomeDir': isolatedHomeDir,
      'isolationMode': isolationMode,
      'capabilities': capabilities.toJson(),
      'status': status,
      'version': version,
      'diagnostic': diagnostic,
      'startupPending': startupPending,
      'executableSource': executableSource,
      'updatedAt': updatedAt,
    };
  }
}

class RunnerLogin {
  final String status;
  final String? verificationUrl;
  final String? attemptId;
  final String? userCode;

  const RunnerLogin({
    required this.status,
    this.verificationUrl,
    this.attemptId,
    this.userCode,
  });

  factory RunnerLogin.fromJson(Map<String, dynamic> json) {
    return RunnerLogin(
      status: (json['status'] as String?) ?? '',
      verificationUrl: json['verificationUrl'] as String?,
      attemptId: json['attemptId'] as String?,
      userCode: json['userCode'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'status': status,
      'verificationUrl': verificationUrl,
      'attemptId': attemptId,
      'userCode': userCode,
    };
  }
}

class RuntimeModel {
  final String id;
  final String name;
  final List<String>? reasoningEfforts;
  final String? defaultReasoningEffort;
  final bool? free;

  const RuntimeModel({
    required this.id,
    required this.name,
    this.reasoningEfforts,
    this.defaultReasoningEffort,
    this.free,
  });

  factory RuntimeModel.fromJson(Map<String, dynamic> json) {
    return RuntimeModel(
      id: (json['id'] as String?) ?? '',
      name: (json['name'] as String?) ?? '',
      reasoningEfforts: (json['reasoningEfforts'] as List<dynamic>?)?.map((e) => e.toString()).toList(),
      defaultReasoningEffort: json['defaultReasoningEffort'] as String?,
      free: json['free'] as bool?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'name': name,
      'reasoningEfforts': reasoningEfforts,
      'defaultReasoningEffort': defaultReasoningEffort,
      'free': free,
    };
  }
}

class AgentAvatarDesign {
  final String shape;
  final String accessory;
  final String brows;
  final String eyes;
  final String? glasses;
  final String? material;
  final String? tint;
  final List<String>? tricks;
  final String? trickInterval;

  const AgentAvatarDesign({
    required this.shape,
    required this.accessory,
    required this.brows,
    required this.eyes,
    this.glasses,
    this.material,
    this.tint,
    this.tricks,
    this.trickInterval,
  });

  factory AgentAvatarDesign.fromJson(Map<String, dynamic> json) {
    return AgentAvatarDesign(
      shape: (json['shape'] as String?) ?? '',
      accessory: (json['accessory'] as String?) ?? '',
      brows: (json['brows'] as String?) ?? '',
      eyes: (json['eyes'] as String?) ?? '',
      glasses: json['glasses'] as String?,
      material: json['material'] as String?,
      tint: json['tint'] as String?,
      tricks: (json['tricks'] as List<dynamic>?)?.map((e) => e.toString()).toList(),
      trickInterval: json['trickInterval'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'shape': shape,
      'accessory': accessory,
      'brows': brows,
      'eyes': eyes,
      'glasses': glasses,
      'material': material,
      'tint': tint,
      'tricks': tricks,
      'trickInterval': trickInterval,
    };
  }
}

class CloudIdentityHostBinding {
  final String hostId;
  final String hostName;
  final String agentId;
  final bool online;

  const CloudIdentityHostBinding({
    required this.hostId,
    required this.hostName,
    required this.agentId,
    required this.online,
  });

  factory CloudIdentityHostBinding.fromJson(Map<String, dynamic> json) {
    return CloudIdentityHostBinding(
      hostId: (json['hostId'] as String?) ?? '',
      hostName: (json['hostName'] as String?) ?? '',
      agentId: (json['agentId'] as String?) ?? '',
      online: (json['online'] as bool?) ?? false,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'hostId': hostId,
      'hostName': hostName,
      'agentId': agentId,
      'online': online,
    };
  }
}

class AgentCloudIdentity {
  final String? principalId;
  final String source;
  final String status;
  final String? reason;
  final String? issuer;
  final String? accountLabel;
  final String? authEpoch;
  final String? proof;
  final List<CloudIdentityHostBinding>? hosts;

  const AgentCloudIdentity({
    this.principalId,
    required this.source,
    required this.status,
    this.reason,
    this.issuer,
    this.accountLabel,
    this.authEpoch,
    this.proof,
    this.hosts,
  });

  factory AgentCloudIdentity.fromJson(Map<String, dynamic> json) {
    return AgentCloudIdentity(
      principalId: json['principalId'] as String?,
      source: (json['source'] as String?) ?? '',
      status: (json['status'] as String?) ?? '',
      reason: json['reason'] as String?,
      issuer: json['issuer'] as String?,
      accountLabel: json['accountLabel'] as String?,
      authEpoch: json['authEpoch'] as String?,
      proof: json['proof'] as String?,
      hosts: (json['hosts'] as List<dynamic>?)?.map((e) => CloudIdentityHostBinding.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'principalId': principalId,
      'source': source,
      'status': status,
      'reason': reason,
      'issuer': issuer,
      'accountLabel': accountLabel,
      'authEpoch': authEpoch,
      'proof': proof,
      'hosts': hosts?.map((e) => e.toJson()).toList(),
    };
  }
}

class AgentModel {
  final String id;
  final String name;
  final String description;
  final String role;
  final String providerId;
  final String? modelName;
  final ConversationRuntimeModel? workspaceRuntime;
  final ConversationRuntimeModel? memoryRuntime;
  final String? avatarId;
  final AgentAvatarDesign? avatarDesign;
  final String? reasoningEffort;
  final String? projectId;
  final List<String> memoryScopes;
  final List<String> skillScopes;
  final List<String> toolPermissions;
  final AgentCloudIdentity? cloudIdentity;
  final List<String>? connectorCapabilities;
  final String workspacePath;
  final String status;
  final String createdAt;
  final String updatedAt;

  const AgentModel({
    required this.id,
    required this.name,
    required this.description,
    required this.role,
    required this.providerId,
    this.modelName,
    this.workspaceRuntime,
    this.memoryRuntime,
    this.avatarId,
    this.avatarDesign,
    this.reasoningEffort,
    this.projectId,
    required this.memoryScopes,
    required this.skillScopes,
    required this.toolPermissions,
    this.cloudIdentity,
    this.connectorCapabilities,
    required this.workspacePath,
    required this.status,
    required this.createdAt,
    required this.updatedAt,
  });

  factory AgentModel.fromJson(Map<String, dynamic> json) {
    return AgentModel(
      id: (json['id'] as String?) ?? '',
      name: (json['name'] as String?) ?? '',
      description: (json['description'] as String?) ?? '',
      role: (json['role'] as String?) ?? '',
      providerId: (json['providerId'] as String?) ?? '',
      modelName: json['modelName'] as String?,
      workspaceRuntime: json['workspaceRuntime'] is Map ? ConversationRuntimeModel.fromJson(Map<String, dynamic>.from(json['workspaceRuntime'] as Map)) : null,
      memoryRuntime: json['memoryRuntime'] is Map ? ConversationRuntimeModel.fromJson(Map<String, dynamic>.from(json['memoryRuntime'] as Map)) : null,
      avatarId: json['avatarId'] as String?,
      avatarDesign: json['avatarDesign'] is Map ? AgentAvatarDesign.fromJson(Map<String, dynamic>.from(json['avatarDesign'] as Map)) : null,
      reasoningEffort: json['reasoningEffort'] as String?,
      projectId: json['projectId'] as String?,
      memoryScopes: (json['memoryScopes'] as List<dynamic>? ?? const []).map((e) => e.toString()).toList(),
      skillScopes: (json['skillScopes'] as List<dynamic>? ?? const []).map((e) => e.toString()).toList(),
      toolPermissions: (json['toolPermissions'] as List<dynamic>? ?? const []).map((e) => e.toString()).toList(),
      cloudIdentity: json['cloudIdentity'] is Map ? AgentCloudIdentity.fromJson(Map<String, dynamic>.from(json['cloudIdentity'] as Map)) : null,
      connectorCapabilities: (json['connectorCapabilities'] as List<dynamic>?)?.map((e) => e.toString()).toList(),
      workspacePath: (json['workspacePath'] as String?) ?? '',
      status: (json['status'] as String?) ?? '',
      createdAt: (json['createdAt'] as String?) ?? '',
      updatedAt: (json['updatedAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'name': name,
      'description': description,
      'role': role,
      'providerId': providerId,
      'modelName': modelName,
      'workspaceRuntime': workspaceRuntime?.toJson(),
      'memoryRuntime': memoryRuntime?.toJson(),
      'avatarId': avatarId,
      'avatarDesign': avatarDesign?.toJson(),
      'reasoningEffort': reasoningEffort,
      'projectId': projectId,
      'memoryScopes': memoryScopes,
      'skillScopes': skillScopes,
      'toolPermissions': toolPermissions,
      'cloudIdentity': cloudIdentity?.toJson(),
      'connectorCapabilities': connectorCapabilities,
      'workspacePath': workspacePath,
      'status': status,
      'createdAt': createdAt,
      'updatedAt': updatedAt,
    };
  }
}

class TraceMetrics {
  final bool? usagePartial;
  final int? contextUsed;
  final int? contextWindow;
  final double ttftMs;
  final double outputTokensPerSec;
  final int inputTokens;
  final int cachedInputTokens;
  final bool? cacheHitUnavailable;
  final int outputTokens;
  final double cacheHitRate;
  final double durationMs;

  const TraceMetrics({
    this.usagePartial,
    this.contextUsed,
    this.contextWindow,
    required this.ttftMs,
    required this.outputTokensPerSec,
    required this.inputTokens,
    required this.cachedInputTokens,
    this.cacheHitUnavailable,
    required this.outputTokens,
    required this.cacheHitRate,
    required this.durationMs,
  });

  factory TraceMetrics.fromJson(Map<String, dynamic> json) {
    return TraceMetrics(
      usagePartial: json['usagePartial'] as bool?,
      contextUsed: (json['contextUsed'] as int?),
      contextWindow: (json['contextWindow'] as int?),
      ttftMs: (json['ttftMs'] as num?)?.toDouble() ?? 0.0,
      outputTokensPerSec: (json['outputTokensPerSec'] as num?)?.toDouble() ?? 0.0,
      inputTokens: (json['inputTokens'] as int?) ?? 0,
      cachedInputTokens: (json['cachedInputTokens'] as int?) ?? 0,
      cacheHitUnavailable: json['cacheHitUnavailable'] as bool?,
      outputTokens: (json['outputTokens'] as int?) ?? 0,
      cacheHitRate: (json['cacheHitRate'] as num?)?.toDouble() ?? 0.0,
      durationMs: (json['durationMs'] as num?)?.toDouble() ?? 0.0,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'usagePartial': usagePartial,
      'contextUsed': contextUsed,
      'contextWindow': contextWindow,
      'ttftMs': ttftMs,
      'outputTokensPerSec': outputTokensPerSec,
      'inputTokens': inputTokens,
      'cachedInputTokens': cachedInputTokens,
      'cacheHitUnavailable': cacheHitUnavailable,
      'outputTokens': outputTokens,
      'cacheHitRate': cacheHitRate,
      'durationMs': durationMs,
    };
  }
}

class TraceAction {
  final String kind;
  final String? target;

  const TraceAction({
    required this.kind,
    this.target,
  });

  factory TraceAction.fromJson(Map<String, dynamic> json) {
    return TraceAction(
      kind: (json['kind'] as String?) ?? '',
      target: json['target'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'kind': kind,
      'target': target,
    };
  }
}

class TraceStep {
  final List<TraceAction>? actions;
  final String id;
  final String kind;
  final String label;
  final String status;
  final String startedAt;
  final double durationMs;
  final String? detail;

  const TraceStep({
    this.actions,
    required this.id,
    required this.kind,
    required this.label,
    required this.status,
    required this.startedAt,
    required this.durationMs,
    this.detail,
  });

  factory TraceStep.fromJson(Map<String, dynamic> json) {
    return TraceStep(
      actions: (json['actions'] as List<dynamic>?)?.map((e) => TraceAction.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      id: (json['id'] as String?) ?? '',
      kind: (json['kind'] as String?) ?? '',
      label: (json['label'] as String?) ?? '',
      status: (json['status'] as String?) ?? '',
      startedAt: (json['startedAt'] as String?) ?? '',
      durationMs: (json['durationMs'] as num?)?.toDouble() ?? 0.0,
      detail: json['detail'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'actions': actions?.map((e) => e.toJson()).toList(),
      'id': id,
      'kind': kind,
      'label': label,
      'status': status,
      'startedAt': startedAt,
      'durationMs': durationMs,
      'detail': detail,
    };
  }
}

class ArtifactRef {
  final String id;
  final String name;
  final String path;
  final String kind;
  final String mimeType;
  final int sizeBytes;
  final String? preview;
  final String createdAt;

  const ArtifactRef({
    required this.id,
    required this.name,
    required this.path,
    required this.kind,
    required this.mimeType,
    required this.sizeBytes,
    this.preview,
    required this.createdAt,
  });

  factory ArtifactRef.fromJson(Map<String, dynamic> json) {
    return ArtifactRef(
      id: (json['id'] as String?) ?? '',
      name: (json['name'] as String?) ?? '',
      path: (json['path'] as String?) ?? '',
      kind: (json['kind'] as String?) ?? '',
      mimeType: (json['mimeType'] as String?) ?? '',
      sizeBytes: (json['sizeBytes'] as int?) ?? 0,
      preview: json['preview'] as String?,
      createdAt: (json['createdAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'name': name,
      'path': path,
      'kind': kind,
      'mimeType': mimeType,
      'sizeBytes': sizeBytes,
      'preview': preview,
      'createdAt': createdAt,
    };
  }
}

class A2uiComponent {
  final String id;
  final String type;
  final Map<String, dynamic> props;
  final List<String>? children;

  const A2uiComponent({
    required this.id,
    required this.type,
    required this.props,
    this.children,
  });

  factory A2uiComponent.fromJson(Map<String, dynamic> json) {
    return A2uiComponent(
      id: (json['id'] as String?) ?? '',
      type: (json['type'] as String?) ?? '',
      props: json['props'] is Map ? Map<String, dynamic>.from(json['props'] as Map) : const <String, dynamic>{},
      children: (json['children'] as List<dynamic>?)?.map((e) => e.toString()).toList(),
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'type': type,
      'props': props,
      'children': children,
    };
  }
}

class A2uiSurface {
  final String surfaceId;
  final String version;
  final String rootId;
  final String? title;
  final List<A2uiComponent> components;
  final bool submitted;

  const A2uiSurface({
    required this.surfaceId,
    this.version = '0.9.1',
    required this.rootId,
    this.title,
    required this.components,
    this.submitted = false,
  });

  factory A2uiSurface.fromJson(Map<String, dynamic> json) {
    return A2uiSurface(
      surfaceId: (json['surfaceId'] as String?) ?? '',
      version: (json['version'] as String?) ?? '0.9.1',
      rootId: (json['rootId'] as String?) ?? '',
      title: json['title'] as String?,
      components: (json['components'] as List<dynamic>? ?? const []).map((e) => A2uiComponent.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      submitted: (json['submitted'] as bool?) ?? false,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'surfaceId': surfaceId,
      'version': version,
      'rootId': rootId,
      'title': title,
      'components': components.map((e) => e.toJson()).toList(),
      'submitted': submitted,
    };
  }
}

class ConversationRuntimeModel {
  final String providerId;
  final String modelName;
  final String? reasoningEffort;

  const ConversationRuntimeModel({
    required this.providerId,
    required this.modelName,
    this.reasoningEffort,
  });

  factory ConversationRuntimeModel.fromJson(Map<String, dynamic> json) {
    return ConversationRuntimeModel(
      providerId: (json['providerId'] as String?) ?? '',
      modelName: (json['modelName'] as String?) ?? '',
      reasoningEffort: json['reasoningEffort'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'providerId': providerId,
      'modelName': modelName,
      'reasoningEffort': reasoningEffort,
    };
  }
}

class ConversationModel {
  final String id;
  final String title;
  final String agentId;
  final String? projectId;
  final String workspacePath;
  final int compactionEpoch;
  final ConversationRuntimeModel? runtimeOverride;
  final String? activeRunId;
  final String createdAt;
  final String updatedAt;

  const ConversationModel({
    required this.id,
    required this.title,
    required this.agentId,
    this.projectId,
    required this.workspacePath,
    required this.compactionEpoch,
    this.runtimeOverride,
    this.activeRunId,
    required this.createdAt,
    required this.updatedAt,
  });

  factory ConversationModel.fromJson(Map<String, dynamic> json) {
    return ConversationModel(
      id: (json['id'] as String?) ?? '',
      title: (json['title'] as String?) ?? '',
      agentId: (json['agentId'] as String?) ?? '',
      projectId: json['projectId'] as String?,
      workspacePath: (json['workspacePath'] as String?) ?? '',
      compactionEpoch: (json['compactionEpoch'] as int?) ?? 0,
      runtimeOverride: json['runtimeOverride'] is Map ? ConversationRuntimeModel.fromJson(Map<String, dynamic>.from(json['runtimeOverride'] as Map)) : null,
      activeRunId: json['activeRunId'] as String?,
      createdAt: (json['createdAt'] as String?) ?? '',
      updatedAt: (json['updatedAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'title': title,
      'agentId': agentId,
      'projectId': projectId,
      'workspacePath': workspacePath,
      'compactionEpoch': compactionEpoch,
      'runtimeOverride': runtimeOverride?.toJson(),
      'activeRunId': activeRunId,
      'createdAt': createdAt,
      'updatedAt': updatedAt,
    };
  }
}

class ConversationThreadModel {
  final String id;
  final String spaceId;
  final String kind;
  final String? parentThreadId;
  final String? branchMessageId;
  final String? archivedAt;
  final String? workspaceOrigin;
  final bool autoArchive;

  const ConversationThreadModel({
    required this.id,
    required this.spaceId,
    this.kind = 'main',
    this.parentThreadId,
    this.branchMessageId,
    this.archivedAt,
    this.workspaceOrigin,
    this.autoArchive = false,
  });

  factory ConversationThreadModel.fromJson(Map<String, dynamic> json) {
    return ConversationThreadModel(
      id: (json['id'] as String?) ?? '',
      spaceId: (json['spaceId'] as String?) ?? '',
      kind: (json['kind'] as String?) ?? 'main',
      parentThreadId: json['parentThreadId'] as String?,
      branchMessageId: json['branchMessageId'] as String?,
      archivedAt: json['archivedAt'] as String?,
      workspaceOrigin: json['workspaceOrigin'] as String?,
      autoArchive: (json['autoArchive'] as bool?) ?? false,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'spaceId': spaceId,
      'kind': kind,
      'parentThreadId': parentThreadId,
      'branchMessageId': branchMessageId,
      'archivedAt': archivedAt,
      'workspaceOrigin': workspaceOrigin,
      'autoArchive': autoArchive,
    };
  }
}

class ChannelModel {
  final String id;
  final String spaceId;
  final String title;
  final String instructions;
  final bool? filterOpen;
  final String leadAgentId;
  final List<String> memberIds;
  final String? archivedAt;
  final String createdAt;
  final String updatedAt;
  final String? discussionMode;
  final int? discussionLimit;

  const ChannelModel({
    required this.id,
    required this.spaceId,
    required this.title,
    required this.instructions,
    this.filterOpen,
    required this.leadAgentId,
    required this.memberIds,
    this.archivedAt,
    required this.createdAt,
    required this.updatedAt,
    this.discussionMode,
    this.discussionLimit,
  });

  factory ChannelModel.fromJson(Map<String, dynamic> json) {
    return ChannelModel(
      id: (json['id'] as String?) ?? '',
      spaceId: (json['spaceId'] as String?) ?? '',
      title: (json['title'] as String?) ?? '',
      instructions: (json['instructions'] as String?) ?? '',
      filterOpen: json['filterOpen'] as bool?,
      leadAgentId: (json['leadAgentId'] as String?) ?? '',
      memberIds: (json['memberIds'] as List<dynamic>? ?? const []).map((e) => e.toString()).toList(),
      archivedAt: json['archivedAt'] as String?,
      createdAt: (json['createdAt'] as String?) ?? '',
      updatedAt: (json['updatedAt'] as String?) ?? '',
      discussionMode: json['discussionMode'] as String?,
      discussionLimit: (json['discussionLimit'] as int?),
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'spaceId': spaceId,
      'title': title,
      'instructions': instructions,
      'filterOpen': filterOpen,
      'leadAgentId': leadAgentId,
      'memberIds': memberIds,
      'archivedAt': archivedAt,
      'createdAt': createdAt,
      'updatedAt': updatedAt,
      'discussionMode': discussionMode,
      'discussionLimit': discussionLimit,
    };
  }
}

class ChannelMessageModel {
  final Map<String, dynamic>? audience;
  final List<ArtifactRef> artifacts;
  final String id;
  final String channelId;
  final int seq;
  final String? authorAgentId;
  final String? runId;
  final String content;
  final String? replyToMessageId;
  final String createdAt;

  const ChannelMessageModel({
    this.audience,
    required this.artifacts,
    required this.id,
    required this.channelId,
    required this.seq,
    this.authorAgentId,
    this.runId,
    required this.content,
    this.replyToMessageId,
    required this.createdAt,
  });

  factory ChannelMessageModel.fromJson(Map<String, dynamic> json) {
    return ChannelMessageModel(
      audience: json['audience'] is Map<String, dynamic> ? Map<String, dynamic>.from(json['audience'] as Map) : null,
      artifacts: (json['artifacts'] as List<dynamic>? ?? const []).map((e) => ArtifactRef.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      id: (json['id'] as String?) ?? '',
      channelId: (json['channelId'] as String?) ?? '',
      seq: (json['seq'] as int?) ?? 0,
      authorAgentId: json['authorAgentId'] as String?,
      runId: json['runId'] as String?,
      content: (json['content'] as String?) ?? '',
      replyToMessageId: json['replyToMessageId'] as String?,
      createdAt: (json['createdAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'audience': audience,
      'artifacts': artifacts.map((e) => e.toJson()).toList(),
      'id': id,
      'channelId': channelId,
      'seq': seq,
      'authorAgentId': authorAgentId,
      'runId': runId,
      'content': content,
      'replyToMessageId': replyToMessageId,
      'createdAt': createdAt,
    };
  }
}

class AssistantInteractionModel {
  final String requestId;
  final String kind;
  final String? workspaceDelegationId;
  final String peerAgentId;
  final String peerName;
  final String? peerConversationId;
  final String? peerMessageId;
  final String? workspaceTitle;
  final String? workspaceDelivery;
  final String? contextRunId;
  final String? reportMessageId;
  final bool? backgroundNotice;
  final bool? workspaceStage;
  final String? workspaceActivity;
  final String? taskId;
  final String? channelSummary;
  final String? taskTitle;
  final bool? taskUpdateByUser;
  final bool? taskNeedsUserInput;
  final String? outcomeId;
  final String? routineId;
  final String? approvalId;
  final String? traceRunId;
  final double? durationMs;

  const AssistantInteractionModel({
    required this.requestId,
    required this.kind,
    this.workspaceDelegationId,
    required this.peerAgentId,
    required this.peerName,
    this.peerConversationId,
    this.peerMessageId,
    this.workspaceTitle,
    this.workspaceDelivery,
    this.contextRunId,
    this.reportMessageId,
    this.backgroundNotice,
    this.workspaceStage,
    this.workspaceActivity,
    this.taskId,
    this.channelSummary,
    this.taskTitle,
    this.taskUpdateByUser,
    this.taskNeedsUserInput,
    this.outcomeId,
    this.routineId,
    this.approvalId,
    this.traceRunId,
    this.durationMs,
  });

  factory AssistantInteractionModel.fromJson(Map<String, dynamic> json) {
    return AssistantInteractionModel(
      requestId: (json['requestId'] as String?) ?? '',
      kind: (json['kind'] as String?) ?? '',
      workspaceDelegationId: json['workspaceDelegationId'] as String?,
      peerAgentId: (json['peerAgentId'] as String?) ?? '',
      peerName: (json['peerName'] as String?) ?? '',
      peerConversationId: json['peerConversationId'] as String?,
      peerMessageId: json['peerMessageId'] as String?,
      workspaceTitle: json['workspaceTitle'] as String?,
      workspaceDelivery: json['workspaceDelivery'] as String?,
      contextRunId: json['contextRunId'] as String?,
      reportMessageId: json['reportMessageId'] as String?,
      backgroundNotice: json['backgroundNotice'] as bool?,
      workspaceStage: json['workspaceStage'] as bool?,
      workspaceActivity: json['workspaceActivity'] as String?,
      taskId: json['taskId'] as String?,
      channelSummary: json['channelSummary'] as String?,
      taskTitle: json['taskTitle'] as String?,
      taskUpdateByUser: json['taskUpdateByUser'] as bool?,
      taskNeedsUserInput: json['taskNeedsUserInput'] as bool?,
      outcomeId: json['outcomeId'] as String?,
      routineId: json['routineId'] as String?,
      approvalId: json['approvalId'] as String?,
      traceRunId: json['traceRunId'] as String?,
      durationMs: (json['durationMs'] as num?)?.toDouble(),
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'requestId': requestId,
      'kind': kind,
      'workspaceDelegationId': workspaceDelegationId,
      'peerAgentId': peerAgentId,
      'peerName': peerName,
      'peerConversationId': peerConversationId,
      'peerMessageId': peerMessageId,
      'workspaceTitle': workspaceTitle,
      'workspaceDelivery': workspaceDelivery,
      'contextRunId': contextRunId,
      'reportMessageId': reportMessageId,
      'backgroundNotice': backgroundNotice,
      'workspaceStage': workspaceStage,
      'workspaceActivity': workspaceActivity,
      'taskId': taskId,
      'channelSummary': channelSummary,
      'taskTitle': taskTitle,
      'taskUpdateByUser': taskUpdateByUser,
      'taskNeedsUserInput': taskNeedsUserInput,
      'outcomeId': outcomeId,
      'routineId': routineId,
      'approvalId': approvalId,
      'traceRunId': traceRunId,
      'durationMs': durationMs,
    };
  }
}

class AssistantChatParticipant {
  final String id;
  final String name;

  const AssistantChatParticipant({
    required this.id,
    required this.name,
  });

  factory AssistantChatParticipant.fromJson(Map<String, dynamic> json) {
    return AssistantChatParticipant(
      id: (json['id'] as String?) ?? '',
      name: (json['name'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'name': name,
    };
  }
}

class AssistantChatMessage {
  final String? deliveryStatus;
  final String id;
  final String requestId;
  final String authorAgentId;
  final String kind;
  final String content;
  final String createdAt;
  final List<ArtifactRef> artifacts;

  const AssistantChatMessage({
    this.deliveryStatus,
    required this.id,
    required this.requestId,
    required this.authorAgentId,
    required this.kind,
    required this.content,
    required this.createdAt,
    required this.artifacts,
  });

  factory AssistantChatMessage.fromJson(Map<String, dynamic> json) {
    return AssistantChatMessage(
      deliveryStatus: json['deliveryStatus'] as String?,
      id: (json['id'] as String?) ?? '',
      requestId: (json['requestId'] as String?) ?? '',
      authorAgentId: (json['authorAgentId'] as String?) ?? '',
      kind: (json['kind'] as String?) ?? '',
      content: (json['content'] as String?) ?? '',
      createdAt: (json['createdAt'] as String?) ?? '',
      artifacts: (json['artifacts'] as List<dynamic>? ?? const []).map((e) => ArtifactRef.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'deliveryStatus': deliveryStatus,
      'id': id,
      'requestId': requestId,
      'authorAgentId': authorAgentId,
      'kind': kind,
      'content': content,
      'createdAt': createdAt,
      'artifacts': artifacts.map((e) => e.toJson()).toList(),
    };
  }
}

class AssistantChat {
  final List<AssistantChatParticipant> participants;
  final List<AssistantChatMessage> messages;
  final String focusMessageId;

  const AssistantChat({
    required this.participants,
    required this.messages,
    required this.focusMessageId,
  });

  factory AssistantChat.fromJson(Map<String, dynamic> json) {
    return AssistantChat(
      participants: (json['participants'] as List<dynamic>? ?? const []).map((e) => AssistantChatParticipant.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      messages: (json['messages'] as List<dynamic>? ?? const []).map((e) => AssistantChatMessage.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      focusMessageId: (json['focusMessageId'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'participants': participants.map((e) => e.toJson()).toList(),
      'messages': messages.map((e) => e.toJson()).toList(),
      'focusMessageId': focusMessageId,
    };
  }
}

class ReplyPartQuote {
  final int index;
  final String content;

  const ReplyPartQuote({
    required this.index,
    required this.content,
  });

  factory ReplyPartQuote.fromJson(Map<String, dynamic> json) {
    return ReplyPartQuote(
      index: (json['index'] as int?) ?? 0,
      content: (json['content'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'index': index,
      'content': content,
    };
  }
}

class MessageModel {
  final String id;
  final String conversationId;
  final String? runId;
  final int? seq;
  final String role;
  final String content;
  final String? replyToMessageId;
  final ReplyPartQuote? replyToPart;
  final AssistantInteractionModel? assistantInteraction;
  final TraceMetrics? traceMetrics;
  final List<TraceStep> traceSteps;
  final List<ArtifactRef> artifacts;
  final List<A2uiSurface> a2uiSurfaces;
  final String createdAt;

  const MessageModel({
    required this.id,
    required this.conversationId,
    this.runId,
    this.seq,
    required this.role,
    required this.content,
    this.replyToMessageId,
    this.replyToPart,
    this.assistantInteraction,
    this.traceMetrics,
    required this.traceSteps,
    required this.artifacts,
    required this.a2uiSurfaces,
    required this.createdAt,
  });

  factory MessageModel.fromJson(Map<String, dynamic> json) {
    return MessageModel(
      id: (json['id'] as String?) ?? '',
      conversationId: (json['conversationId'] as String?) ?? '',
      runId: json['runId'] as String?,
      seq: (json['seq'] as int?),
      role: (json['role'] as String?) ?? '',
      content: (json['content'] as String?) ?? '',
      replyToMessageId: json['replyToMessageId'] as String?,
      replyToPart: json['replyToPart'] is Map ? ReplyPartQuote.fromJson(Map<String, dynamic>.from(json['replyToPart'] as Map)) : null,
      assistantInteraction: json['assistantInteraction'] is Map ? AssistantInteractionModel.fromJson(Map<String, dynamic>.from(json['assistantInteraction'] as Map)) : null,
      traceMetrics: json['traceMetrics'] is Map ? TraceMetrics.fromJson(Map<String, dynamic>.from(json['traceMetrics'] as Map)) : null,
      traceSteps: (json['traceSteps'] as List<dynamic>? ?? const []).map((e) => TraceStep.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      artifacts: (json['artifacts'] as List<dynamic>? ?? const []).map((e) => ArtifactRef.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      a2uiSurfaces: (json['a2uiSurfaces'] as List<dynamic>? ?? const []).map((e) => A2uiSurface.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      createdAt: (json['createdAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'conversationId': conversationId,
      'runId': runId,
      'seq': seq,
      'role': role,
      'content': content,
      'replyToMessageId': replyToMessageId,
      'replyToPart': replyToPart?.toJson(),
      'assistantInteraction': assistantInteraction?.toJson(),
      'traceMetrics': traceMetrics?.toJson(),
      'traceSteps': traceSteps.map((e) => e.toJson()).toList(),
      'artifacts': artifacts.map((e) => e.toJson()).toList(),
      'a2uiSurfaces': a2uiSurfaces.map((e) => e.toJson()).toList(),
      'createdAt': createdAt,
    };
  }
}

class TaskRunModel {
  final String id;
  final String taskId;
  final String conversationId;
  final String agentId;
  final String providerId;
  final int attempt;
  final String status;
  final String? sessionId;
  final String? worktreePath;
  final TraceMetrics? traceMetrics;
  final List<TraceStep> traceSteps;
  final List<ArtifactRef> artifacts;
  final String startedAt;
  final String? finishedAt;

  const TaskRunModel({
    required this.id,
    required this.taskId,
    required this.conversationId,
    required this.agentId,
    required this.providerId,
    required this.attempt,
    required this.status,
    this.sessionId,
    this.worktreePath,
    this.traceMetrics,
    required this.traceSteps,
    required this.artifacts,
    required this.startedAt,
    this.finishedAt,
  });

  factory TaskRunModel.fromJson(Map<String, dynamic> json) {
    return TaskRunModel(
      id: (json['id'] as String?) ?? '',
      taskId: (json['taskId'] as String?) ?? '',
      conversationId: (json['conversationId'] as String?) ?? '',
      agentId: (json['agentId'] as String?) ?? '',
      providerId: (json['providerId'] as String?) ?? '',
      attempt: (json['attempt'] as int?) ?? 0,
      status: (json['status'] as String?) ?? '',
      sessionId: json['sessionId'] as String?,
      worktreePath: json['worktreePath'] as String?,
      traceMetrics: json['traceMetrics'] is Map ? TraceMetrics.fromJson(Map<String, dynamic>.from(json['traceMetrics'] as Map)) : null,
      traceSteps: (json['traceSteps'] as List<dynamic>? ?? const []).map((e) => TraceStep.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      artifacts: (json['artifacts'] as List<dynamic>? ?? const []).map((e) => ArtifactRef.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      startedAt: (json['startedAt'] as String?) ?? '',
      finishedAt: json['finishedAt'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'taskId': taskId,
      'conversationId': conversationId,
      'agentId': agentId,
      'providerId': providerId,
      'attempt': attempt,
      'status': status,
      'sessionId': sessionId,
      'worktreePath': worktreePath,
      'traceMetrics': traceMetrics?.toJson(),
      'traceSteps': traceSteps.map((e) => e.toJson()).toList(),
      'artifacts': artifacts.map((e) => e.toJson()).toList(),
      'startedAt': startedAt,
      'finishedAt': finishedAt,
    };
  }
}

class TaskModel {
  final String id;
  final String? conversationId;
  final String agentId;
  final String title;
  final String description;
  final String status;
  final bool reviewPending;
  final String priority;
  final int attemptCount;
  final int maxAttempts;
  final String? leaseOwner;
  final String? leaseExpiresAt;
  final String? checkpointJson;
  final String? errorMessage;
  final String? outcomeId;
  final String source;
  final String createdAt;
  final String updatedAt;

  const TaskModel({
    required this.id,
    this.conversationId,
    required this.agentId,
    required this.title,
    required this.description,
    required this.status,
    this.reviewPending = false,
    this.priority = 'medium',
    required this.attemptCount,
    this.maxAttempts = 3,
    this.leaseOwner,
    this.leaseExpiresAt,
    this.checkpointJson,
    this.errorMessage,
    this.outcomeId,
    this.source = 'task',
    required this.createdAt,
    required this.updatedAt,
  });

  factory TaskModel.fromJson(Map<String, dynamic> json) {
    return TaskModel(
      id: (json['id'] as String?) ?? '',
      conversationId: json['conversationId'] as String?,
      agentId: (json['agentId'] as String?) ?? '',
      title: (json['title'] as String?) ?? '',
      description: (json['description'] as String?) ?? '',
      status: (json['status'] as String?) ?? '',
      reviewPending: (json['reviewPending'] as bool?) ?? false,
      priority: (json['priority'] as String?) ?? 'medium',
      attemptCount: (json['attemptCount'] as int?) ?? 0,
      maxAttempts: (json['maxAttempts'] as int?) ?? 3,
      leaseOwner: json['leaseOwner'] as String?,
      leaseExpiresAt: json['leaseExpiresAt'] as String?,
      checkpointJson: json['checkpointJson'] as String?,
      errorMessage: json['errorMessage'] as String?,
      outcomeId: json['outcomeId'] as String?,
      source: (json['source'] as String?) ?? 'task',
      createdAt: (json['createdAt'] as String?) ?? '',
      updatedAt: (json['updatedAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'conversationId': conversationId,
      'agentId': agentId,
      'title': title,
      'description': description,
      'status': status,
      'reviewPending': reviewPending,
      'priority': priority,
      'attemptCount': attemptCount,
      'maxAttempts': maxAttempts,
      'leaseOwner': leaseOwner,
      'leaseExpiresAt': leaseExpiresAt,
      'checkpointJson': checkpointJson,
      'errorMessage': errorMessage,
      'outcomeId': outcomeId,
      'source': source,
      'createdAt': createdAt,
      'updatedAt': updatedAt,
    };
  }
}

class TaskResultModel {
  final String runId;
  final String conversationId;
  final String? messageId;
  final String summary;
  final List<ArtifactRef> artifacts;
  final String finishedAt;

  const TaskResultModel({
    required this.runId,
    required this.conversationId,
    this.messageId,
    required this.summary,
    required this.artifacts,
    required this.finishedAt,
  });

  factory TaskResultModel.fromJson(Map<String, dynamic> json) {
    return TaskResultModel(
      runId: (json['runId'] as String?) ?? '',
      conversationId: (json['conversationId'] as String?) ?? '',
      messageId: json['messageId'] as String?,
      summary: (json['summary'] as String?) ?? '',
      artifacts: (json['artifacts'] as List<dynamic>? ?? const []).map((e) => ArtifactRef.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      finishedAt: (json['finishedAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'runId': runId,
      'conversationId': conversationId,
      'messageId': messageId,
      'summary': summary,
      'artifacts': artifacts.map((e) => e.toJson()).toList(),
      'finishedAt': finishedAt,
    };
  }
}

class TaskEventModel {
  final int seq;
  final String id;
  final String? taskId;
  final String? runId;
  final String? conversationId;
  final String type;
  final Map<String, dynamic> payload;
  final String createdAt;

  const TaskEventModel({
    required this.seq,
    required this.id,
    this.taskId,
    this.runId,
    this.conversationId,
    required this.type,
    required this.payload,
    required this.createdAt,
  });

  factory TaskEventModel.fromJson(Map<String, dynamic> json) {
    return TaskEventModel(
      seq: (json['seq'] as int?) ?? 0,
      id: (json['id'] as String?) ?? '',
      taskId: json['taskId'] as String?,
      runId: json['runId'] as String?,
      conversationId: json['conversationId'] as String?,
      type: (json['type'] as String?) ?? '',
      payload: json['payload'] is Map ? Map<String, dynamic>.from(json['payload'] as Map) : const <String, dynamic>{},
      createdAt: (json['createdAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'seq': seq,
      'id': id,
      'taskId': taskId,
      'runId': runId,
      'conversationId': conversationId,
      'type': type,
      'payload': payload,
      'createdAt': createdAt,
    };
  }
}

class ApprovalModel {
  final String id;
  final String taskId;
  final String runId;
  final String conversationId;
  final String toolName;
  final String summary;
  final String commandOrArgs;
  final Map<String, dynamic>? interaction;
  final String riskLevel;
  final String status;
  final String idempotencyKey;
  final String? resolutionNote;
  final String createdAt;
  final String? resolvedAt;

  const ApprovalModel({
    required this.id,
    required this.taskId,
    required this.runId,
    required this.conversationId,
    required this.toolName,
    required this.summary,
    required this.commandOrArgs,
    this.interaction,
    required this.riskLevel,
    required this.status,
    required this.idempotencyKey,
    this.resolutionNote,
    required this.createdAt,
    this.resolvedAt,
  });

  factory ApprovalModel.fromJson(Map<String, dynamic> json) {
    return ApprovalModel(
      id: (json['id'] as String?) ?? '',
      taskId: (json['taskId'] as String?) ?? '',
      runId: (json['runId'] as String?) ?? '',
      conversationId: (json['conversationId'] as String?) ?? '',
      toolName: (json['toolName'] as String?) ?? '',
      summary: (json['summary'] as String?) ?? '',
      commandOrArgs: (json['commandOrArgs'] as String?) ?? '',
      interaction: json['interaction'] is Map<String, dynamic> ? Map<String, dynamic>.from(json['interaction'] as Map) : null,
      riskLevel: (json['riskLevel'] as String?) ?? '',
      status: (json['status'] as String?) ?? '',
      idempotencyKey: (json['idempotencyKey'] as String?) ?? '',
      resolutionNote: json['resolutionNote'] as String?,
      createdAt: (json['createdAt'] as String?) ?? '',
      resolvedAt: json['resolvedAt'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'taskId': taskId,
      'runId': runId,
      'conversationId': conversationId,
      'toolName': toolName,
      'summary': summary,
      'commandOrArgs': commandOrArgs,
      'interaction': interaction,
      'riskLevel': riskLevel,
      'status': status,
      'idempotencyKey': idempotencyKey,
      'resolutionNote': resolutionNote,
      'createdAt': createdAt,
      'resolvedAt': resolvedAt,
    };
  }
}

class ConversationApprovalModel {
  final String id;
  final String conversationId;
  final String runId;
  final String toolName;
  final String summary;
  final String commandOrArgs;
  final Map<String, dynamic>? interaction;
  final String status;

  const ConversationApprovalModel({
    required this.id,
    required this.conversationId,
    required this.runId,
    required this.toolName,
    required this.summary,
    required this.commandOrArgs,
    this.interaction,
    required this.status,
  });

  factory ConversationApprovalModel.fromJson(Map<String, dynamic> json) {
    return ConversationApprovalModel(
      id: (json['id'] as String?) ?? '',
      conversationId: (json['conversationId'] as String?) ?? '',
      runId: (json['runId'] as String?) ?? '',
      toolName: (json['toolName'] as String?) ?? '',
      summary: (json['summary'] as String?) ?? '',
      commandOrArgs: (json['commandOrArgs'] as String?) ?? '',
      interaction: json['interaction'] is Map<String, dynamic> ? Map<String, dynamic>.from(json['interaction'] as Map) : null,
      status: (json['status'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'conversationId': conversationId,
      'runId': runId,
      'toolName': toolName,
      'summary': summary,
      'commandOrArgs': commandOrArgs,
      'interaction': interaction,
      'status': status,
    };
  }
}

class PairingPayload {
  final int version;
  final String tailnetEndpoint;
  final String pairCode;
  final String serverPubKey;
  final String expiresAt;
  final String? tailscaleAuthKey;

  const PairingPayload({
    this.version = 1,
    required this.tailnetEndpoint,
    required this.pairCode,
    required this.serverPubKey,
    required this.expiresAt,
    this.tailscaleAuthKey,
  });

  factory PairingPayload.fromJson(Map<String, dynamic> json) {
    return PairingPayload(
      version: (json['version'] as int?) ?? 1,
      tailnetEndpoint: (json['tailnetEndpoint'] as String?) ?? '',
      pairCode: (json['pairCode'] as String?) ?? '',
      serverPubKey: (json['serverPubKey'] as String?) ?? '',
      expiresAt: (json['expiresAt'] as String?) ?? '',
      tailscaleAuthKey: json['tailscaleAuthKey'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'version': version,
      'tailnetEndpoint': tailnetEndpoint,
      'pairCode': pairCode,
      'serverPubKey': serverPubKey,
      'expiresAt': expiresAt,
      'tailscaleAuthKey': tailscaleAuthKey,
    };
  }
}

class DeviceModel {
  final String id;
  final String name;
  final String platform;
  final String? tailnetNodeName;
  final bool revoked;
  final String lastSeenAt;
  final String createdAt;

  const DeviceModel({
    required this.id,
    required this.name,
    required this.platform,
    this.tailnetNodeName,
    required this.revoked,
    required this.lastSeenAt,
    required this.createdAt,
  });

  factory DeviceModel.fromJson(Map<String, dynamic> json) {
    return DeviceModel(
      id: (json['id'] as String?) ?? '',
      name: (json['name'] as String?) ?? '',
      platform: (json['platform'] as String?) ?? '',
      tailnetNodeName: json['tailnetNodeName'] as String?,
      revoked: (json['revoked'] as bool?) ?? false,
      lastSeenAt: (json['lastSeenAt'] as String?) ?? '',
      createdAt: (json['createdAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'name': name,
      'platform': platform,
      'tailnetNodeName': tailnetNodeName,
      'revoked': revoked,
      'lastSeenAt': lastSeenAt,
      'createdAt': createdAt,
    };
  }
}

class MemorySource {
  final String id;
  final String memoryId;
  final String transcriptId;
  final String? messageId;
  final String quote;
  final String recordedAt;

  const MemorySource({
    required this.id,
    required this.memoryId,
    required this.transcriptId,
    this.messageId,
    required this.quote,
    required this.recordedAt,
  });

  factory MemorySource.fromJson(Map<String, dynamic> json) {
    return MemorySource(
      id: (json['id'] as String?) ?? '',
      memoryId: (json['memoryId'] as String?) ?? '',
      transcriptId: (json['transcriptId'] as String?) ?? '',
      messageId: json['messageId'] as String?,
      quote: (json['quote'] as String?) ?? '',
      recordedAt: (json['recordedAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'memoryId': memoryId,
      'transcriptId': transcriptId,
      'messageId': messageId,
      'quote': quote,
      'recordedAt': recordedAt,
    };
  }
}

class MemoryItem {
  final String id;
  final String scope;
  final String ownerId;
  final String type;
  final String title;
  final String content;
  final int version;
  final String editedBy;
  final double confidence;
  final List<MemorySource> sources;
  final String createdAt;
  final String updatedAt;

  const MemoryItem({
    required this.id,
    required this.scope,
    required this.ownerId,
    required this.type,
    required this.title,
    required this.content,
    required this.version,
    required this.editedBy,
    required this.confidence,
    required this.sources,
    required this.createdAt,
    required this.updatedAt,
  });

  factory MemoryItem.fromJson(Map<String, dynamic> json) {
    return MemoryItem(
      id: (json['id'] as String?) ?? '',
      scope: (json['scope'] as String?) ?? '',
      ownerId: (json['ownerId'] as String?) ?? '',
      type: (json['type'] as String?) ?? '',
      title: (json['title'] as String?) ?? '',
      content: (json['content'] as String?) ?? '',
      version: (json['version'] as int?) ?? 0,
      editedBy: (json['editedBy'] as String?) ?? '',
      confidence: (json['confidence'] as num?)?.toDouble() ?? 0.0,
      sources: (json['sources'] as List<dynamic>? ?? const []).map((e) => MemorySource.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      createdAt: (json['createdAt'] as String?) ?? '',
      updatedAt: (json['updatedAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'scope': scope,
      'ownerId': ownerId,
      'type': type,
      'title': title,
      'content': content,
      'version': version,
      'editedBy': editedBy,
      'confidence': confidence,
      'sources': sources.map((e) => e.toJson()).toList(),
      'createdAt': createdAt,
      'updatedAt': updatedAt,
    };
  }
}

class DreamProposal {
  final String id;
  final String action;
  final String? targetMemoryId;
  final String scope;
  final String ownerId;
  final String type;
  final String title;
  final String content;
  final String evidenceTranscriptId;
  final String evidenceQuote;
  final bool verified;
  final String? rejectionReason;
  final bool applied;

  const DreamProposal({
    required this.id,
    required this.action,
    this.targetMemoryId,
    required this.scope,
    required this.ownerId,
    required this.type,
    required this.title,
    required this.content,
    required this.evidenceTranscriptId,
    required this.evidenceQuote,
    required this.verified,
    this.rejectionReason,
    required this.applied,
  });

  factory DreamProposal.fromJson(Map<String, dynamic> json) {
    return DreamProposal(
      id: (json['id'] as String?) ?? '',
      action: (json['action'] as String?) ?? '',
      targetMemoryId: json['targetMemoryId'] as String?,
      scope: (json['scope'] as String?) ?? '',
      ownerId: (json['ownerId'] as String?) ?? '',
      type: (json['type'] as String?) ?? '',
      title: (json['title'] as String?) ?? '',
      content: (json['content'] as String?) ?? '',
      evidenceTranscriptId: (json['evidenceTranscriptId'] as String?) ?? '',
      evidenceQuote: (json['evidenceQuote'] as String?) ?? '',
      verified: (json['verified'] as bool?) ?? false,
      rejectionReason: json['rejectionReason'] as String?,
      applied: (json['applied'] as bool?) ?? false,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'action': action,
      'targetMemoryId': targetMemoryId,
      'scope': scope,
      'ownerId': ownerId,
      'type': type,
      'title': title,
      'content': content,
      'evidenceTranscriptId': evidenceTranscriptId,
      'evidenceQuote': evidenceQuote,
      'verified': verified,
      'rejectionReason': rejectionReason,
      'applied': applied,
    };
  }
}

class DreamRun {
  final String id;
  final String? agentId;
  final String? scope;
  final String trigger;
  final String status;
  final int transcriptCount;
  final List<DreamProposal> proposals;
  final int appliedCount;
  final int rejectedCount;
  final String startedAt;
  final String? finishedAt;

  const DreamRun({
    required this.id,
    this.agentId,
    this.scope,
    required this.trigger,
    required this.status,
    required this.transcriptCount,
    required this.proposals,
    required this.appliedCount,
    required this.rejectedCount,
    required this.startedAt,
    this.finishedAt,
  });

  factory DreamRun.fromJson(Map<String, dynamic> json) {
    return DreamRun(
      id: (json['id'] as String?) ?? '',
      agentId: json['agentId'] as String?,
      scope: json['scope'] as String?,
      trigger: (json['trigger'] as String?) ?? '',
      status: (json['status'] as String?) ?? '',
      transcriptCount: (json['transcriptCount'] as int?) ?? 0,
      proposals: (json['proposals'] as List<dynamic>? ?? const []).map((e) => DreamProposal.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      appliedCount: (json['appliedCount'] as int?) ?? 0,
      rejectedCount: (json['rejectedCount'] as int?) ?? 0,
      startedAt: (json['startedAt'] as String?) ?? '',
      finishedAt: json['finishedAt'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'agentId': agentId,
      'scope': scope,
      'trigger': trigger,
      'status': status,
      'transcriptCount': transcriptCount,
      'proposals': proposals.map((e) => e.toJson()).toList(),
      'appliedCount': appliedCount,
      'rejectedCount': rejectedCount,
      'startedAt': startedAt,
      'finishedAt': finishedAt,
    };
  }
}

class OutcomeModel {
  final String id;
  final String ownerId;
  final String? agentId;
  final String title;
  final String aim;
  final String status;
  final List<String> needs;
  final List<String> results;
  final List<String> routineIds;
  final List<String> taskIds;
  final String updatedAt;

  const OutcomeModel({
    required this.id,
    required this.ownerId,
    this.agentId,
    required this.title,
    required this.aim,
    required this.status,
    required this.needs,
    required this.results,
    required this.routineIds,
    required this.taskIds,
    required this.updatedAt,
  });

  factory OutcomeModel.fromJson(Map<String, dynamic> json) {
    return OutcomeModel(
      id: (json['id'] as String?) ?? '',
      ownerId: (json['ownerId'] as String?) ?? '',
      agentId: json['agentId'] as String?,
      title: (json['title'] as String?) ?? '',
      aim: (json['aim'] as String?) ?? '',
      status: (json['status'] as String?) ?? '',
      needs: (json['needs'] as List<dynamic>? ?? const []).map((e) => e.toString()).toList(),
      results: (json['results'] as List<dynamic>? ?? const []).map((e) => e.toString()).toList(),
      routineIds: (json['routineIds'] as List<dynamic>? ?? const []).map((e) => e.toString()).toList(),
      taskIds: (json['taskIds'] as List<dynamic>? ?? const []).map((e) => e.toString()).toList(),
      updatedAt: (json['updatedAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'ownerId': ownerId,
      'agentId': agentId,
      'title': title,
      'aim': aim,
      'status': status,
      'needs': needs,
      'results': results,
      'routineIds': routineIds,
      'taskIds': taskIds,
      'updatedAt': updatedAt,
    };
  }
}

class RoutineScheduleModel {
  final String kind;
  final int? weekday;
  final String? time;

  const RoutineScheduleModel({
    required this.kind,
    this.weekday,
    this.time,
  });

  factory RoutineScheduleModel.fromJson(Map<String, dynamic> json) {
    return RoutineScheduleModel(
      kind: (json['kind'] as String?) ?? '',
      weekday: (json['weekday'] as int?),
      time: json['time'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'kind': kind,
      'weekday': weekday,
      'time': time,
    };
  }
}

class RoutineModel {
  final String id;
  final String agentId;
  final String? outcomeId;
  final String title;
  final String prompt;
  final int intervalMinutes;
  final RoutineScheduleModel? schedule;
  final bool enabled;
  final String? lastRunAt;
  final String? nextRunAt;
  final String createdAt;

  const RoutineModel({
    required this.id,
    required this.agentId,
    this.outcomeId,
    required this.title,
    required this.prompt,
    required this.intervalMinutes,
    this.schedule,
    required this.enabled,
    this.lastRunAt,
    this.nextRunAt,
    required this.createdAt,
  });

  factory RoutineModel.fromJson(Map<String, dynamic> json) {
    return RoutineModel(
      id: (json['id'] as String?) ?? '',
      agentId: (json['agentId'] as String?) ?? '',
      outcomeId: json['outcomeId'] as String?,
      title: (json['title'] as String?) ?? '',
      prompt: (json['prompt'] as String?) ?? '',
      intervalMinutes: (json['intervalMinutes'] as int?) ?? 0,
      schedule: json['schedule'] is Map ? RoutineScheduleModel.fromJson(Map<String, dynamic>.from(json['schedule'] as Map)) : null,
      enabled: (json['enabled'] as bool?) ?? false,
      lastRunAt: json['lastRunAt'] as String?,
      nextRunAt: json['nextRunAt'] as String?,
      createdAt: (json['createdAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'agentId': agentId,
      'outcomeId': outcomeId,
      'title': title,
      'prompt': prompt,
      'intervalMinutes': intervalMinutes,
      'schedule': schedule?.toJson(),
      'enabled': enabled,
      'lastRunAt': lastRunAt,
      'nextRunAt': nextRunAt,
      'createdAt': createdAt,
    };
  }
}

class RoutineRunModel {
  final TaskModel task;
  final TaskResultModel? result;

  const RoutineRunModel({
    required this.task,
    this.result,
  });

  factory RoutineRunModel.fromJson(Map<String, dynamic> json) {
    return RoutineRunModel(
      task: TaskModel.fromJson(json['task'] is Map ? Map<String, dynamic>.from(json['task'] as Map) : const <String, dynamic>{}),
      result: json['result'] is Map ? TaskResultModel.fromJson(Map<String, dynamic>.from(json['result'] as Map)) : null,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'task': task.toJson(),
      'result': result?.toJson(),
    };
  }
}

class SkillUsageMetrics {
  final int retrievedCount;
  final int loadedCount;
  final int usedCount;
  final int succeededCount;
  final int failedCount;
  final int userModifiedCount;

  const SkillUsageMetrics({
    required this.retrievedCount,
    required this.loadedCount,
    required this.usedCount,
    required this.succeededCount,
    required this.failedCount,
    required this.userModifiedCount,
  });

  factory SkillUsageMetrics.fromJson(Map<String, dynamic> json) {
    return SkillUsageMetrics(
      retrievedCount: (json['retrievedCount'] as int?) ?? 0,
      loadedCount: (json['loadedCount'] as int?) ?? 0,
      usedCount: (json['usedCount'] as int?) ?? 0,
      succeededCount: (json['succeededCount'] as int?) ?? 0,
      failedCount: (json['failedCount'] as int?) ?? 0,
      userModifiedCount: (json['userModifiedCount'] as int?) ?? 0,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'retrievedCount': retrievedCount,
      'loadedCount': loadedCount,
      'usedCount': usedCount,
      'succeededCount': succeededCount,
      'failedCount': failedCount,
      'userModifiedCount': userModifiedCount,
    };
  }
}

class SkillModel {
  final String id;
  final String slug;
  final String name;
  final String description;
  final String scope;
  final String ownerId;
  final int currentVersion;
  final String validationStatus;
  final String markdownContent;
  final String? sourceTaskId;
  final List<String> installedAgentIds;
  final SkillUsageMetrics metrics;
  final String updatedAt;

  const SkillModel({
    required this.id,
    required this.slug,
    required this.name,
    required this.description,
    required this.scope,
    required this.ownerId,
    required this.currentVersion,
    required this.validationStatus,
    required this.markdownContent,
    this.sourceTaskId,
    required this.installedAgentIds,
    required this.metrics,
    required this.updatedAt,
  });

  factory SkillModel.fromJson(Map<String, dynamic> json) {
    return SkillModel(
      id: (json['id'] as String?) ?? '',
      slug: (json['slug'] as String?) ?? '',
      name: (json['name'] as String?) ?? '',
      description: (json['description'] as String?) ?? '',
      scope: (json['scope'] as String?) ?? '',
      ownerId: (json['ownerId'] as String?) ?? '',
      currentVersion: (json['currentVersion'] as int?) ?? 0,
      validationStatus: (json['validationStatus'] as String?) ?? '',
      markdownContent: (json['markdownContent'] as String?) ?? '',
      sourceTaskId: json['sourceTaskId'] as String?,
      installedAgentIds: (json['installedAgentIds'] as List<dynamic>? ?? const []).map((e) => e.toString()).toList(),
      metrics: SkillUsageMetrics.fromJson(json['metrics'] is Map ? Map<String, dynamic>.from(json['metrics'] as Map) : const <String, dynamic>{}),
      updatedAt: (json['updatedAt'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'slug': slug,
      'name': name,
      'description': description,
      'scope': scope,
      'ownerId': ownerId,
      'currentVersion': currentVersion,
      'validationStatus': validationStatus,
      'markdownContent': markdownContent,
      'sourceTaskId': sourceTaskId,
      'installedAgentIds': installedAgentIds,
      'metrics': metrics.toJson(),
      'updatedAt': updatedAt,
    };
  }
}

class Turn {
  final String id;
  final String agentId;
  final String conversationId;
  final String source;
  final String state;
  final String priority;
  final int attemptCount;
  final int maxAttempts;
  final String? leaseOwner;
  final String? leaseExpiresAt;
  final String createdAt;
  final String? finishedAt;

  const Turn({
    required this.id,
    required this.agentId,
    required this.conversationId,
    required this.source,
    required this.state,
    required this.priority,
    required this.attemptCount,
    required this.maxAttempts,
    this.leaseOwner,
    this.leaseExpiresAt,
    required this.createdAt,
    this.finishedAt,
  });

  factory Turn.fromJson(Map<String, dynamic> json) {
    return Turn(
      id: (json['id'] as String?) ?? '',
      agentId: (json['agentId'] as String?) ?? '',
      conversationId: (json['conversationId'] as String?) ?? '',
      source: (json['source'] as String?) ?? '',
      state: (json['state'] as String?) ?? '',
      priority: (json['priority'] as String?) ?? '',
      attemptCount: (json['attemptCount'] as int?) ?? 0,
      maxAttempts: (json['maxAttempts'] as int?) ?? 0,
      leaseOwner: json['leaseOwner'] as String?,
      leaseExpiresAt: json['leaseExpiresAt'] as String?,
      createdAt: (json['createdAt'] as String?) ?? '',
      finishedAt: json['finishedAt'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'agentId': agentId,
      'conversationId': conversationId,
      'source': source,
      'state': state,
      'priority': priority,
      'attemptCount': attemptCount,
      'maxAttempts': maxAttempts,
      'leaseOwner': leaseOwner,
      'leaseExpiresAt': leaseExpiresAt,
      'createdAt': createdAt,
      'finishedAt': finishedAt,
    };
  }
}

class ExecutionRun {
  final String id;
  final String turnId;
  final int attempt;
  final String providerId;
  final String? sessionId;
  final String startedAt;
  final String? finishedAt;
  final String state;
  final String? endReason;

  const ExecutionRun({
    required this.id,
    required this.turnId,
    required this.attempt,
    required this.providerId,
    this.sessionId,
    required this.startedAt,
    this.finishedAt,
    required this.state,
    this.endReason,
  });

  factory ExecutionRun.fromJson(Map<String, dynamic> json) {
    return ExecutionRun(
      id: (json['id'] as String?) ?? '',
      turnId: (json['turnId'] as String?) ?? '',
      attempt: (json['attempt'] as int?) ?? 0,
      providerId: (json['providerId'] as String?) ?? '',
      sessionId: json['sessionId'] as String?,
      startedAt: (json['startedAt'] as String?) ?? '',
      finishedAt: json['finishedAt'] as String?,
      state: (json['state'] as String?) ?? '',
      endReason: json['endReason'] as String?,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'turnId': turnId,
      'attempt': attempt,
      'providerId': providerId,
      'sessionId': sessionId,
      'startedAt': startedAt,
      'finishedAt': finishedAt,
      'state': state,
      'endReason': endReason,
    };
  }
}

class TurnInput {
  final String turnId;
  final String eventId;
  final String sourceKind;
  final String sourceId;
  final int ordinal;
  final int generation;
  final String scopeId;

  const TurnInput({
    required this.turnId,
    required this.eventId,
    required this.sourceKind,
    required this.sourceId,
    required this.ordinal,
    required this.generation,
    required this.scopeId,
  });

  factory TurnInput.fromJson(Map<String, dynamic> json) {
    return TurnInput(
      turnId: (json['turnId'] as String?) ?? '',
      eventId: (json['eventId'] as String?) ?? '',
      sourceKind: (json['sourceKind'] as String?) ?? '',
      sourceId: (json['sourceId'] as String?) ?? '',
      ordinal: (json['ordinal'] as int?) ?? 0,
      generation: (json['generation'] as int?) ?? 0,
      scopeId: (json['scopeId'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'turnId': turnId,
      'eventId': eventId,
      'sourceKind': sourceKind,
      'sourceId': sourceId,
      'ordinal': ordinal,
      'generation': generation,
      'scopeId': scopeId,
    };
  }
}

class AutomationRun {
  final String ruleId;
  final String triggerId;
  final String turnId;

  const AutomationRun({
    required this.ruleId,
    required this.triggerId,
    required this.turnId,
  });

  factory AutomationRun.fromJson(Map<String, dynamic> json) {
    return AutomationRun(
      ruleId: (json['ruleId'] as String?) ?? '',
      triggerId: (json['triggerId'] as String?) ?? '',
      turnId: (json['turnId'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'ruleId': ruleId,
      'triggerId': triggerId,
      'turnId': turnId,
    };
  }
}

class BusinessTask {
  final String id;
  final String ownerAgentId;
  final String? originMessageId;
  final String? originConversationId;
  final String? workspaceId;
  final int revision;
  final String status;
  final String title;
  final String description;

  const BusinessTask({
    required this.id,
    required this.ownerAgentId,
    this.originMessageId,
    this.originConversationId,
    this.workspaceId,
    required this.revision,
    required this.status,
    required this.title,
    required this.description,
  });

  factory BusinessTask.fromJson(Map<String, dynamic> json) {
    return BusinessTask(
      id: (json['id'] as String?) ?? '',
      ownerAgentId: (json['ownerAgentId'] as String?) ?? '',
      originMessageId: json['originMessageId'] as String?,
      originConversationId: json['originConversationId'] as String?,
      workspaceId: json['workspaceId'] as String?,
      revision: (json['revision'] as int?) ?? 0,
      status: (json['status'] as String?) ?? '',
      title: (json['title'] as String?) ?? '',
      description: (json['description'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'ownerAgentId': ownerAgentId,
      'originMessageId': originMessageId,
      'originConversationId': originConversationId,
      'workspaceId': workspaceId,
      'revision': revision,
      'status': status,
      'title': title,
      'description': description,
    };
  }
}

class TaskTurn {
  final String taskId;
  final String turnId;
  final String role;
  final int revision;

  const TaskTurn({
    required this.taskId,
    required this.turnId,
    required this.role,
    required this.revision,
  });

  factory TaskTurn.fromJson(Map<String, dynamic> json) {
    return TaskTurn(
      taskId: (json['taskId'] as String?) ?? '',
      turnId: (json['turnId'] as String?) ?? '',
      role: (json['role'] as String?) ?? '',
      revision: (json['revision'] as int?) ?? 0,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'taskId': taskId,
      'turnId': turnId,
      'role': role,
      'revision': revision,
    };
  }
}

class ExecutionEvent {
  final String type;
  final Turn turn;
  final ExecutionRun? run;

  const ExecutionEvent({
    required this.type,
    required this.turn,
    this.run,
  });

  factory ExecutionEvent.fromJson(Map<String, dynamic> json) {
    return ExecutionEvent(
      type: (json['type'] as String?) ?? '',
      turn: Turn.fromJson(json['turn'] is Map ? Map<String, dynamic>.from(json['turn'] as Map) : const <String, dynamic>{}),
      run: json['run'] is Map ? ExecutionRun.fromJson(Map<String, dynamic>.from(json['run'] as Map)) : null,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'type': type,
      'turn': turn.toJson(),
      'run': run?.toJson(),
    };
  }
}

class ExecutionCapabilities {
  final int version;
  final bool turns;
  final bool completeResults;
  final int messageUnits;

  const ExecutionCapabilities({
    required this.version,
    required this.turns,
    required this.completeResults,
    required this.messageUnits,
  });

  factory ExecutionCapabilities.fromJson(Map<String, dynamic> json) {
    return ExecutionCapabilities(
      version: (json['version'] as int?) ?? 0,
      turns: (json['turns'] as bool?) ?? false,
      completeResults: (json['completeResults'] as bool?) ?? false,
      messageUnits: (json['messageUnits'] as int?) ?? 0,
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'version': version,
      'turns': turns,
      'completeResults': completeResults,
      'messageUnits': messageUnits,
    };
  }
}

class ExecutionSnapshot {
  final int version;
  final List<Turn> turns;
  final List<ExecutionRun> runs;
  final List<BusinessTask> tasks;
  final List<TaskTurn> links;

  const ExecutionSnapshot({
    required this.version,
    required this.turns,
    required this.runs,
    required this.tasks,
    required this.links,
  });

  factory ExecutionSnapshot.fromJson(Map<String, dynamic> json) {
    return ExecutionSnapshot(
      version: (json['version'] as int?) ?? 0,
      turns: (json['turns'] as List<dynamic>? ?? const []).map((e) => Turn.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      runs: (json['runs'] as List<dynamic>? ?? const []).map((e) => ExecutionRun.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      tasks: (json['tasks'] as List<dynamic>? ?? const []).map((e) => BusinessTask.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
      links: (json['links'] as List<dynamic>? ?? const []).map((e) => TaskTurn.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'version': version,
      'turns': turns.map((e) => e.toJson()).toList(),
      'runs': runs.map((e) => e.toJson()).toList(),
      'tasks': tasks.map((e) => e.toJson()).toList(),
      'links': links.map((e) => e.toJson()).toList(),
    };
  }
}

class ResultAttachment {
  final String id;
  final String name;

  const ResultAttachment({
    required this.id,
    required this.name,
  });

  factory ResultAttachment.fromJson(Map<String, dynamic> json) {
    return ResultAttachment(
      id: (json['id'] as String?) ?? '',
      name: (json['name'] as String?) ?? '',
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'id': id,
      'name': name,
    };
  }
}

class CompleteResult {
  final String messageId;
  final String runId;
  final String body;
  final List<ResultAttachment> artifacts;

  const CompleteResult({
    required this.messageId,
    required this.runId,
    required this.body,
    required this.artifacts,
  });

  factory CompleteResult.fromJson(Map<String, dynamic> json) {
    return CompleteResult(
      messageId: (json['messageId'] as String?) ?? '',
      runId: (json['runId'] as String?) ?? '',
      body: (json['body'] as String?) ?? '',
      artifacts: (json['artifacts'] as List<dynamic>? ?? const []).map((e) => ResultAttachment.fromJson(Map<String, dynamic>.from(e as Map))).toList(),
    );
  }

  Map<String, dynamic> toJson() {
    return {
      'messageId': messageId,
      'runId': runId,
      'body': body,
      'artifacts': artifacts.map((e) => e.toJson()).toList(),
    };
  }
}
