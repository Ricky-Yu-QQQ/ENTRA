import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/workspace_manager.dart';

class ProvidersView extends StatelessWidget {
  const ProvidersView({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: controller,
    builder: (context, _) {
      final theme = EntraTheme.of(context);
      final providers = controller.providers;
      return ManagerPage(
        key: const PageStorageKey('providers-view'),
        children: [
          ManagerHeader(
            title: context.l10n(UiText.providers),
            addLabel: context.l10n(UiText.refresh),
            icon: const Icon(Icons.refresh, size: 16),
            onAdd: controller.loadingEdgeRelay
                ? null
                : controller.refreshEdgeRelayStatus,
          ),
          ManagerCard(
            children: [
              Text(
                context.l10n(UiText.sandboxPosture),
                style: Theme.of(context).textTheme.titleSmall,
              ),
              Text(
                context.l10n(UiText.sandboxDetail),
                style: TextStyle(color: theme.textSecondary),
              ),
            ],
          ),
          const SizedBox(height: 10),
          _EdgeRelayCard(controller: controller),
          const SizedBox(height: 10),
          if (providers.isEmpty)
            ManagerCard(children: [Text(context.l10n(UiText.noProviders))]),
          for (final provider in providers)
            Padding(
              padding: const EdgeInsets.only(bottom: 10),
              child: _ProviderCard(
                key: ValueKey(provider.id),
                provider: provider,
              ),
            ),
        ],
      );
    },
  );
}

class _ProviderCard extends StatelessWidget {
  const _ProviderCard({super.key, required this.provider});

  final ProviderProfile provider;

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
    final color = switch (status) {
      'ready' => theme.success,
      'auth_required' => theme.warning,
      'error' || 'unavailable' => theme.danger,
      _ => theme.textMuted,
    };
    final sandbox = switch (provider.isolationMode) {
      'l1-home' => context.l10n(UiText.isolatedHome),
      'l2-sandbox' => context.l10n(UiText.osSandbox),
      'l3-docker' => 'L3 · Docker',
      _ => null,
    };
    final features = [
      // Provider drivers deliver output as an event stream for every kind.
      'streaming',
      if (capabilities.supportsResume) 'supportsResume',
      if (capabilities.supportsSteer) 'supportsSteer',
      if (capabilities.supportsMcp) 'supportsMcp',
      if (capabilities.supportsMediaInput) 'supportsMediaInput',
      if (capabilities.reportsCacheMetrics) 'reportsCacheMetrics',
    ];
    return ManagerCard(
      children: [
        Wrap(
          crossAxisAlignment: WrapCrossAlignment.center,
          spacing: 8,
          runSpacing: 5,
          children: [
            Icon(
              Icons.extension_outlined,
              color: theme.providerColor(provider.kind),
              size: 18,
            ),
            Text(title, style: Theme.of(context).textTheme.titleMedium),
            ManagerBadge(context.l10n.code(status), color: color),
          ],
        ),
        Text(
          [
            provider.id,
            if (title != kind) kind,
            if (provider.version case final String version) version,
            ?sandbox,
          ].where((value) => value.isNotEmpty).join(' · '),
          style: theme.monospace,
        ),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: [
            for (final feature in features)
              ManagerBadge(context.l10n.code(feature)),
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
      children: [
        Text(context.l10n(UiText.edgeRelay), style: theme.heading),
        ManagerBadge(
          status.enabled
              ? context.l10n.code(status.status)
              : context.l10n(UiText.disabledRelay),
          color: status.enabled && status.status == 'connected'
              ? theme.success
              : theme.textMuted,
        ),
        if (status.relayUrl case final String url)
          Text(url, style: theme.monospace),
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
