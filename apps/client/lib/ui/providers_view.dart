import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/entra_brand.dart';
import 'widgets/v3_workspace.dart';
import 'widgets/workspace_manager.dart';

class ProvidersView extends StatelessWidget {
  const ProvidersView({
    super.key,
    required this.controller,
    this.embedded = false,
  });

  final WorkspaceController controller;
  final bool embedded;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: controller,
    builder: (context, _) {
      final theme = EntraTheme.of(context);
      final providers = controller.providers;
      final mobile = MediaQuery.sizeOf(context).width < 840;
      return ManagerPage(
        key: const PageStorageKey('providers-view'),
        width: 760,
        top: 28,
        children: [
          ManagerHeader(
            title: context.l10n(UiText.runners),
            subtitle: context.l10n(UiText.runnersDescription),
            secondary: mobile && embedded,
          ),
          Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (providers.isEmpty)
                ManagerLoadState(
                  loading: controller.refreshing,
                  error: null,
                  emptyMessage: context.l10n(UiText.noProviders),
                ),
              for (final provider in providers)
                _ProviderCard(
                  key: ValueKey(provider.id),
                  provider: provider,
                  controller: controller,
                ),
              OutlinedButton.icon(
                onPressed: controller.refreshing ? null : controller.refresh,
                style: OutlinedButton.styleFrom(
                  alignment: Alignment.centerLeft,
                  minimumSize: const Size(0, 54),
                  side: BorderSide(color: theme.border),
                  foregroundColor: theme.textSecondary,
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(14),
                  ),
                ),
                icon: const Icon(Icons.refresh, size: 15),
                label: Text(context.l10n(UiText.refreshRunners)),
              ),
              const SizedBox(height: 12),
              _EdgeRelayCard(controller: controller),
              ManagerCard(
                icon: Icons.shield_outlined,
                children: [
                  Text(
                    context.l10n(UiText.runnerExecution),
                    style: theme.heading,
                  ),
                  Text(
                    context.l10n(UiText.runnerExecutionDetail),
                    style: theme.meta,
                  ),
                ],
              ),
            ],
          ),
        ],
      );
    },
  );
}

class _ProviderCard extends StatelessWidget {
  const _ProviderCard({
    super.key,
    required this.provider,
    required this.controller,
  });

  final ProviderProfile provider;
  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final capabilities = provider.capabilities;
    final kind = switch (provider.kind) {
      'codex-app-server' => 'Codex CLI',
      'grok-acp' => 'Grok Build',
      'acp-generic' => context.l10n(UiText.genericAcp),
      'simulated' => context.l10n(UiText.simulated),
      _ => provider.kind,
    };
    final title =
        provider.name.isEmpty ||
            (provider.kind == 'simulated' && context.l10n.isChinese)
        ? kind
        : provider.name;
    final status = provider.status.isEmpty ? 'unknown' : provider.status;
    final diagnostic = switch (provider.diagnostic) {
      'executable_missing' => UiText.runnerExecutableMissing,
      'executable_unusable' => UiText.runnerExecutableUnusable,
      'sandbox_missing' => UiText.runnerSandboxMissing,
      'sandbox_userns_denied' => UiText.runnerUserNamespaceDenied,
      'sandbox_setup_failed' => UiText.runnerSandboxSetupFailed,
      'launcher_dependency_missing' => UiText.runnerDependencyMissing,
      'startup_timeout' => UiText.runnerStartupTimeout,
      'startup_failed' => UiText.runnerStartupFailed,
      _ => null,
    };
    final color = switch (status) {
      'ready' => theme.success,
      'auth_required' => theme.warning,
      'error' || 'unavailable' => theme.danger,
      _ => theme.textMuted,
    };
    final execution = switch (provider.isolationMode) {
      'host' => context.l10n(UiText.hostEnvironment),
      'l1-home' => context.l10n(UiText.isolatedHome),
      'l2-sandbox' => context.l10n(UiText.osSandbox),
      'l3-docker' => 'L3 · Docker',
      _ => null,
    };
    final features = [
      // All provider drivers implement streaming and cancellation.
      'streaming',
      'cancel',
      if (capabilities.supportsResume) 'supportsResume',
      if (capabilities.supportsSteer) 'supportsSteer',
      if (capabilities.supportsMcp) 'supportsMcp',
      if (capabilities.supportsMediaInput) 'supportsMediaInput',
      if (capabilities.reportsCacheMetrics) 'reportsCacheMetrics',
    ];
    final agents = controller.agents
        .where((agent) => agent.providerId == provider.id)
        .toList();
    final desktop = MediaQuery.sizeOf(context).width >= 840;
    final avatars = agents.isEmpty
        ? null
        : SizedBox(
            width:
                24 +
                (agents.take(4).length - 1) * 18 +
                (agents.length > 4 ? 28 : 0),
            height: 24,
            child: Stack(
              alignment: Alignment.centerLeft,
              children: [
                for (final (index, agent) in agents.take(4).indexed)
                  Positioned(
                    left: index * 18,
                    child: Tooltip(
                      message: [agent.name, ?agent.modelName].join(' · '),
                      child: AgentAvatar(
                        agentId: agent.id,
                        provider: provider.kind,
                        size: 24,
                        showBadge: false,
                      ),
                    ),
                  ),
                if (agents.length > 4)
                  Positioned(
                    right: 0,
                    child: Text('+${agents.length - 4}', style: theme.meta),
                  ),
              ],
            ),
          );
    return ManagerCard(
      children: [
        Row(
          spacing: 10,
          children: [
            ProviderGlyph(provider.kind, size: 36),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                spacing: 4,
                children: [
                  Wrap(
                    spacing: 8,
                    runSpacing: 4,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      Text(title, style: theme.heading),
                      Text(
                        [
                          ?provider.version,
                          if (title != kind) kind,
                          provider.id,
                        ].where((value) => value.isNotEmpty).join(' · '),
                        style: theme.code,
                      ),
                    ],
                  ),
                  Wrap(
                    spacing: 8,
                    runSpacing: 4,
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      EntraStatusBadge(
                        status == 'ready'
                            ? AgentPresence.online
                            : AgentPresence.offline,
                        label: context.l10n(
                          status == 'ready' ? UiText.connected : UiText.offline,
                        ),
                      ),
                      ManagerBadge(context.l10n.code(status), color: color),
                      if (execution != null) ManagerBadge(execution),
                    ],
                  ),
                ],
              ),
            ),
            if (desktop) ?avatars,
            IconButton(
              tooltip: context.l10n(UiText.refreshRunners),
              icon: const Icon(Icons.refresh, size: 16),
              onPressed: controller.refreshing ? null : controller.refresh,
            ),
          ],
        ),
        if (status == 'unavailable' && diagnostic != null)
          Text(
            context.l10n(diagnostic),
            style: theme.meta.copyWith(color: theme.danger),
          ),
        const Divider(height: 12),
        Wrap(
          spacing: 9,
          runSpacing: 7,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Text(context.l10n(UiText.defaultModel), style: theme.meta),
            Text(context.l10n(UiText.runnerManagedModel), style: theme.body),
            if (!desktop) ?avatars,
            for (final feature in features)
              V3Tag(context.l10n.code(feature), icon: Icons.check),
          ],
        ),
      ],
    );
  }
}

class _EdgeRelayCard extends StatelessWidget {
  const _EdgeRelayCard({required this.controller});

  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final status = controller.edgeRelayStatus;
    final theme = EntraTheme.of(context);
    return ManagerCard(
      icon: Icons.hub_outlined,
      children: [
        Wrap(
          spacing: 8,
          runSpacing: 6,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Text(context.l10n(UiText.edgeRelay), style: theme.heading),
            V3Tag(
              status.enabled
                  ? context.l10n.code(status.status)
                  : context.l10n(UiText.disabledRelay),
              color: status.enabled && status.status == 'connected'
                  ? theme.success
                  : theme.textMuted,
              fill: status.enabled && status.status == 'connected'
                  ? theme.greenSoft
                  : null,
            ),
          ],
        ),
        Align(
          alignment: Alignment.centerLeft,
          child: FilledButton.icon(
            onPressed: controller.loadingEdgeRelay
                ? null
                : controller.refreshEdgeRelayStatus,
            icon: const Icon(Icons.refresh, size: 15),
            label: Text(context.l10n(UiText.refresh)),
          ),
        ),
        if (status.relayUrl case final String url) Text(url, style: theme.code),
        if (status.lastSyncAt case final String time)
          Text(
            context.l10n(UiText.lastSync, [time]),
            style: TextStyle(color: theme.textSecondary),
          ),
        if (controller.edgeRelayError case final String error)
          Semantics(
            liveRegion: true,
            child: Text(
              context.l10n.error(error),
              style: TextStyle(color: theme.danger),
            ),
          ),
      ],
    );
  }
}
