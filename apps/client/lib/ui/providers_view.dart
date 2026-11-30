import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';

class ProvidersView extends StatelessWidget {
  const ProvidersView({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: controller,
    builder: (context, _) {
      final theme = EntraTheme.of(context);
      final providers = controller.providers;
      return Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 830),
          child: ListView(
            padding: const EdgeInsets.all(16),
            children: [
              Text('Providers', style: Theme.of(context).textTheme.titleLarge),
              const SizedBox(height: 12),
              _Panel(
                children: [
                  Text(
                    'Sandbox posture',
                    style: Theme.of(context).textTheme.titleSmall,
                  ),
                  Text(
                    'L1 isolates the home directory and environment. '
                    'L2 adds an OS sandbox and task worktree isolation. '
                    'L3 uses optional Docker isolation.',
                    style: TextStyle(color: theme.textSecondary),
                  ),
                ],
              ),
              const SizedBox(height: 10),
              _EdgeRelayCard(controller: controller),
              const SizedBox(height: 10),
              if (providers.isEmpty)
                const _Panel(children: [Text('No providers configured.')]),
              for (final provider in providers)
                Padding(
                  padding: const EdgeInsets.only(bottom: 10),
                  child: _ProviderCard(
                    key: ValueKey(provider.id),
                    provider: provider,
                  ),
                ),
            ],
          ),
        ),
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
      'acp-generic' => 'Generic ACP',
      'simulated' => 'Simulated',
      _ => provider.kind,
    };
    final title = provider.name.isEmpty ? kind : provider.name;
    final status = provider.status.isEmpty ? 'unknown' : provider.status;
    final color = switch (status) {
      'ready' => theme.success,
      'auth_required' => theme.warning,
      'error' || 'unavailable' => theme.danger,
      _ => theme.textMuted,
    };
    final sandbox = switch (provider.isolationMode) {
      'l1-home' => 'L1 · Isolated home',
      'l2-sandbox' => 'L2 · OS sandbox',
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
    return _Panel(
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
            _Pill(label: status, color: color),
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
          children: [for (final feature in features) _Pill(label: feature)],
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
    return _Panel(
      children: [
        Row(
          children: [
            Expanded(
              child: Text(
                'Edge Relay',
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
            TextButton.icon(
              onPressed: controller.loadingEdgeRelay
                  ? null
                  : controller.refreshEdgeRelayStatus,
              icon: const Icon(Icons.refresh, size: 17),
              label: const Text('Refresh'),
            ),
          ],
        ),
        _Pill(
          label: status.enabled ? status.status : 'Disabled (dormant)',
          color: status.enabled && status.status == 'connected'
              ? theme.success
              : theme.textMuted,
        ),
        if (status.relayUrl case final String url)
          Text(url, style: theme.monospace),
        if (status.lastSyncAt case final String time)
          Text(
            'Last sync · $time',
            style: TextStyle(color: theme.textSecondary),
          ),
        if (controller.edgeRelayError case final String error)
          Semantics(
            liveRegion: true,
            child: Text(error, style: TextStyle(color: theme.danger)),
          ),
      ],
    );
  }
}

class _Panel extends StatelessWidget {
  const _Panel({required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: EntraTheme.of(context).group(),
    child: Padding(
      padding: const EdgeInsets.all(12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: 7,
        children: children,
      ),
    ),
  );
}

class _Pill extends StatelessWidget {
  const _Pill({required this.label, this.color});

  final String label;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return DecoratedBox(
      decoration: BoxDecoration(
        color: color?.withValues(alpha: .12) ?? theme.bgCanvas,
        border: Border.all(
          color: color?.withValues(alpha: .32) ?? theme.borderStrong,
        ),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
        child: Text(label, style: Theme.of(context).textTheme.bodySmall),
      ),
    );
  }
}
