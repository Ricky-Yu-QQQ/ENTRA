import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../services/entra_api_client.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'devices_view.dart';
import 'dream_view.dart';
import 'memory_view.dart';
import 'outcomes_view.dart';
import 'providers_view.dart';
import 'skills_view.dart';
import 'tasks_view.dart';
import 'widgets/command_palette.dart';
import 'widgets/message_card.dart';
import 'widgets/trace_waterfall.dart';

String _providerLabel(BuildContext context, ProviderProfile provider) =>
    switch (provider.kind) {
      'simulated' => context.l10n(UiText.simulated),
      'codex-app-server' => 'Codex',
      'grok-acp' => 'Grok',
      'acp-generic' => 'ACP',
      _ => provider.name,
    };

class WorkspaceShell extends StatefulWidget {
  const WorkspaceShell({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  State<WorkspaceShell> createState() => _WorkspaceShellState();
}

class _WorkspaceShellState extends State<WorkspaceShell> {
  static const _mobileTabs = [
    WorkspaceTab.chat,
    WorkspaceTab.tasks,
    WorkspaceTab.devices,
  ];

  final _scaffold = GlobalKey<ScaffoldState>();
  bool _sidebarOpen = true;
  bool _paletteOpen = false;

  WorkspaceController get controller => widget.controller;

  Future<void> _showPalette(BuildContext context) async {
    if (_paletteOpen) return;
    _paletteOpen = true;
    try {
      await CommandPalette.show(context, [
        CommandPaletteEntry(
          label: context.l10n(UiText.newConversation),
          category: context.l10n(UiText.command),
          icon: Icons.add,
          onSelected: controller.newConversation,
        ),
        for (final agent in controller.agents)
          CommandPaletteEntry(
            label: agent.name,
            category: context.l10n(UiText.agent),
            keywords:
                '${agent.role} ${controller.providerFor(agent.providerId)?.name ?? ''}',
            icon: Icons.smart_toy_outlined,
            onSelected: () => controller.selectAgent(agent.id),
          ),
        for (final conversation in controller.conversations)
          CommandPaletteEntry(
            label: conversation.title,
            category: context.l10n(UiText.conversation),
            icon: Icons.chat_bubble_outline,
            onSelected: () => controller.selectConversation(conversation.id),
          ),
        for (final tab in WorkspaceTab.values)
          CommandPaletteEntry(
            label: context.l10n(UiText.openTab, [context.l10n(tab.title)]),
            category: context.l10n(UiText.workspace),
            icon: tab.icon,
            onSelected: () => controller.setTab(tab),
          ),
        CommandPaletteEntry(
          label: context.l10n(UiText.toggleTheme),
          category: context.l10n(UiText.command),
          icon: Icons.contrast,
          onSelected: () => _toggleTheme(context),
        ),
      ]);
    } finally {
      _paletteOpen = false;
    }
  }

  void _toggleTheme(BuildContext context) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    controller.setThemeMode(isDark ? ThemeMode.light : ThemeMode.dark);
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: controller,
    builder: (context, _) => LayoutBuilder(
      builder: (context, constraints) {
        final desktop = constraints.maxWidth >= 960;
        final tokens = EntraTheme.of(context);
        final showContext = controller.activeTab == WorkspaceTab.chat;
        final sidebar = _Sidebar(
          controller: controller,
          onNavigate: desktop
              ? null
              : () => _scaffold.currentState?.closeDrawer(),
        );
        return CallbackShortcuts(
          bindings: {
            const SingleActivator(LogicalKeyboardKey.keyK, meta: true): () =>
                _showPalette(context),
            const SingleActivator(LogicalKeyboardKey.keyK, control: true): () =>
                _showPalette(context),
          },
          child: Focus(
            autofocus: true,
            child: Scaffold(
              key: _scaffold,
              bottomNavigationBar: desktop
                  ? null
                  : NavigationBar(
                      height: 54,
                      backgroundColor: tokens.bgSidebar,
                      indicatorColor: tokens.bgControlActive,
                      indicatorShape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(8),
                      ),
                      elevation: 0,
                      selectedIndex: _mobileTabs.contains(controller.activeTab)
                          ? _mobileTabs.indexOf(controller.activeTab)
                          : _mobileTabs.length,
                      onDestinationSelected: (index) {
                        if (index < _mobileTabs.length) {
                          controller.setTab(_mobileTabs[index]);
                        } else {
                          _scaffold.currentState?.openDrawer();
                        }
                      },
                      destinations: [
                        for (final tab in _mobileTabs)
                          NavigationDestination(
                            icon: Icon(tab.icon),
                            label: context.l10n(tab.title),
                          ),
                        NavigationDestination(
                          icon: const Icon(Icons.more_horiz),
                          label: context.l10n(UiText.more),
                        ),
                      ],
                    ),
              drawer: desktop
                  ? null
                  : Drawer(
                      backgroundColor: tokens.bgSidebar,
                      shape: const RoundedRectangleBorder(),
                      child: SafeArea(child: sidebar),
                    ),
              endDrawer: desktop || !showContext
                  ? null
                  : Drawer(
                      backgroundColor: tokens.bgSidebar,
                      shape: const RoundedRectangleBorder(),
                      child: SafeArea(
                        child: _ContextPanel(controller: controller),
                      ),
                    ),
              body: SafeArea(
                bottom: false,
                child: Column(
                  children: [
                    _TopBar(
                      controller: controller,
                      desktop: desktop,
                      sidebarOpen: _sidebarOpen,
                      onSidebar: () {
                        if (desktop) {
                          setState(() => _sidebarOpen = !_sidebarOpen);
                        } else {
                          _scaffold.currentState?.openDrawer();
                        }
                      },
                      onSearch: () => _showPalette(context),
                      onTheme: () => _toggleTheme(context),
                      onContext: !showContext
                          ? null
                          : () {
                              if (desktop) {
                                controller.toggleRightPanel();
                              } else {
                                _scaffold.currentState?.openEndDrawer();
                              }
                            },
                    ),
                    Expanded(
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          if (desktop && _sidebarOpen) ...[
                            SizedBox(width: 256, child: sidebar),
                            const VerticalDivider(width: 1),
                          ],
                          Expanded(
                            child: Column(
                              children: [
                                if (controller.error case final String error)
                                  _ErrorBar(
                                    error: error,
                                    onRetry: controller.refresh,
                                    onDismiss: controller.dismissError,
                                    onSignInToken: _isAuthError(error)
                                        ? controller.signInWithLocalToken
                                        : null,
                                  ),
                                Expanded(
                                  child:
                                      controller.activeTab == WorkspaceTab.chat
                                      ? _ConversationPane(
                                          controller: controller,
                                        )
                                      : _WorkspacePage(controller: controller),
                                ),
                              ],
                            ),
                          ),
                          if (desktop &&
                              showContext &&
                              controller.rightPanelOpen) ...[
                            const VerticalDivider(width: 1),
                            SizedBox(
                              width: constraints.maxWidth >= 1200 ? 296 : 252,
                              child: _ContextPanel(controller: controller),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        );
      },
    ),
  );
}

class _TopBar extends StatelessWidget {
  const _TopBar({
    required this.controller,
    required this.desktop,
    required this.sidebarOpen,
    required this.onSidebar,
    required this.onSearch,
    required this.onTheme,
    this.onContext,
  });

  final WorkspaceController controller;
  final bool desktop;
  final bool sidebarOpen;
  final VoidCallback onSidebar;
  final VoidCallback onSearch;
  final VoidCallback onTheme;
  final VoidCallback? onContext;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final mac = Theme.of(context).platform == TargetPlatform.macOS;
    final conversation = controller.activeConversation;
    final projectId = controller.activeProjectId;
    final workspacePath =
        conversation?.workspacePath ??
        controller.activeAgent?.workspacePath ??
        '';
    final project = projectId == null
        ? null
        : workspacePath
                  .split(RegExp(r'[/\\]'))
                  .where((part) => part.isNotEmpty)
                  .lastOrNull ??
              projectId;
    final search = context.l10n(UiText.searchWorkspace);
    return Container(
      key: const ValueKey('workspace-top-bar'),
      height: 48,
      padding: EdgeInsets.symmetric(horizontal: desktop ? 12 : 6),
      decoration: BoxDecoration(
        color: theme.bgCanvas,
        border: Border(bottom: BorderSide(color: theme.border)),
      ),
      child: Row(
        children: [
          _TopBarIconButton(
            desktop: desktop,
            onPressed: onSidebar,
            tooltip: context.l10n(
              desktop
                  ? (sidebarOpen
                        ? UiText.collapseSidebar
                        : UiText.expandSidebar)
                  : UiText.openNavigation,
            ),
            icon: Icon(
              desktop ? Icons.view_sidebar_outlined : Icons.menu,
              size: 18,
            ),
          ),
          const SizedBox(width: 6),
          Expanded(
            child: desktop
                ? Text(
                    project == null
                        ? context.l10n(UiText.workspace)
                        : context.l10n(UiText.workspaceProject, [project]),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.body.copyWith(fontWeight: FontWeight.w600),
                  )
                : Align(
                    alignment: Alignment.centerLeft,
                    child: _ConnectionBadge(controller: controller),
                  ),
          ),
          if (desktop) ...[
            OutlinedButton(
              onPressed: onSearch,
              style: OutlinedButton.styleFrom(
                foregroundColor: theme.textSecondary,
                backgroundColor: theme.bgSurface,
                minimumSize: const Size(0, 30),
                padding: const EdgeInsets.symmetric(horizontal: 9),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Icon(Icons.search, size: 16),
                  const SizedBox(width: 7),
                  Text(
                    search,
                    style: theme.meta.copyWith(color: theme.textSecondary),
                  ),
                  const SizedBox(width: 20),
                  Text(mac ? '⌘K' : 'Ctrl K', style: theme.meta),
                ],
              ),
            ),
            const SizedBox(width: 12),
            _ConnectionBadge(controller: controller),
            const SizedBox(width: 8),
          ] else
            IconButton(
              onPressed: onSearch,
              tooltip: search,
              icon: const Icon(Icons.search, size: 18),
            ),
          OutlinedButton(
            key: const ValueKey('workspace-locale-toggle'),
            onPressed: controller.toggleLocale,
            style: OutlinedButton.styleFrom(
              backgroundColor: theme.bgSurface,
              minimumSize: const Size(0, 28),
              padding: const EdgeInsets.symmetric(horizontal: 8),
            ),
            child: Tooltip(
              message: context.l10n(UiText.toggleLocale),
              child: Text.rich(
                TextSpan(
                  children: [
                    TextSpan(
                      text: '中',
                      style: TextStyle(
                        color: context.l10n.isChinese
                            ? theme.textPrimary
                            : theme.textMuted,
                      ),
                    ),
                    TextSpan(
                      text: ' / ',
                      style: TextStyle(color: theme.textMuted),
                    ),
                    TextSpan(
                      text: 'EN',
                      style: TextStyle(
                        color: context.l10n.isChinese
                            ? theme.textMuted
                            : theme.textPrimary,
                      ),
                    ),
                  ],
                ),
                style: theme.meta.copyWith(fontWeight: FontWeight.w600),
              ),
            ),
          ),
          const SizedBox(width: 3),
          _TopBarIconButton(
            desktop: desktop,
            onPressed: onTheme,
            tooltip: context.l10n(UiText.toggleTheme),
            icon: Icon(
              theme.isDark
                  ? Icons.light_mode_outlined
                  : Icons.dark_mode_outlined,
              size: 18,
            ),
          ),
          if (onContext case final onPressed?)
            Semantics(
              label: context.l10n(UiText.contextPanel),
              child: _TopBarIconButton(
                desktop: desktop,
                onPressed: onPressed,
                tooltip: context.l10n(
                  desktop && controller.rightPanelOpen
                      ? UiText.collapseContext
                      : UiText.openContext,
                ),
                icon: const Icon(Icons.vertical_split_outlined, size: 18),
              ),
            ),
        ],
      ),
    );
  }
}

class _TopBarIconButton extends StatelessWidget {
  const _TopBarIconButton({
    required this.desktop,
    required this.onPressed,
    required this.tooltip,
    required this.icon,
  });

  final bool desktop;
  final VoidCallback onPressed;
  final String tooltip;
  final Icon icon;

  @override
  Widget build(BuildContext context) {
    if (!desktop) {
      return IconButton(onPressed: onPressed, tooltip: tooltip, icon: icon);
    }
    return Tooltip(
      message: tooltip,
      triggerMode: TooltipTriggerMode.manual,
      child: IconButton(
        onPressed: () {
          Tooltip.dismissAllToolTips();
          onPressed();
        },
        icon: icon,
      ),
    );
  }
}

class _Brand extends StatelessWidget {
  const _Brand();

  @override
  Widget build(BuildContext context) => const Text(
    'ENTRA',
    maxLines: 1,
    style: TextStyle(
      fontWeight: FontWeight.w700,
      letterSpacing: 1.1,
      fontSize: 14,
    ),
  );
}

class _ConnectionBadge extends StatelessWidget {
  const _ConnectionBadge({required this.controller});

  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final (label, color) = switch (controller.connection) {
      EntraConnection.connected => (UiText.connected, theme.success),
      EntraConnection.connecting => (UiText.connecting, theme.textMuted),
      EntraConnection.reconnecting => (UiText.reconnecting, theme.warning),
      EntraConnection.disconnected => (UiText.offline, theme.danger),
    };
    final text = context.l10n(label);
    final sequence = context.l10n(UiText.sequence);
    final seq = controller.lastSeq;
    return Tooltip(
      key: const ValueKey('workspace-connection-status'),
      message: '$text · $sequence $seq',
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.circle, size: 6, color: color),
            const SizedBox(width: 6),
            Flexible(
              child: Text(
                context.l10n.isChinese
                    ? '$text · $seq'
                    : '$text · $sequence $seq',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: theme.meta.copyWith(color: theme.textSecondary),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _Sidebar extends StatelessWidget {
  const _Sidebar({required this.controller, this.onNavigate});

  final WorkspaceController controller;
  final VoidCallback? onNavigate;

  void _navigate(VoidCallback action) {
    onNavigate?.call();
    action();
  }

  Widget _agentEntry(BuildContext context, AgentModel agent) {
    final theme = EntraTheme.of(context);
    final provider = controller.providerFor(agent.providerId);
    return _SideEntry(
      title: agent.name,
      subtitle: provider == null ? null : _providerLabel(context, provider),
      icon: Icons.circle,
      color: switch (provider?.status) {
        'auth_required' => theme.warning,
        'error' || 'unavailable' => theme.danger,
        _ => theme.providerColor(provider?.kind),
      },
      selected:
          controller.activeTab == WorkspaceTab.chat &&
          agent.id == controller.activeAgentId,
      onTap: () => _navigate(() => controller.selectAgent(agent.id)),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final agents = controller.agents;
    final conversations = controller.conversations;
    return ColoredBox(
      key: const ValueKey('workspace-sidebar'),
      color: theme.bgSidebar,
      child: ListView(
        padding: const EdgeInsets.fromLTRB(12, 13, 12, 16),
        children: [
          const Padding(
            padding: EdgeInsets.fromLTRB(8, 6, 8, 14),
            child: _Brand(),
          ),
          _SectionLabel(
            label: context.l10n(UiText.agents),
            action: controller.providers.isEmpty
                ? null
                : IconButton(
                    tooltip: context.l10n(UiText.addAgent),
                    visualDensity: VisualDensity.compact,
                    icon: const Icon(Icons.add, size: 17),
                    onPressed:
                        controller.connection != EntraConnection.connected
                        ? null
                        : () => _navigate(
                            () => showDialog<void>(
                              context: context,
                              builder: (context) =>
                                  _NewAgentDialog(controller: controller),
                            ),
                          ),
                  ),
          ),
          if (agents.isEmpty) _MutedLine(context.l10n(UiText.noAgents)),
          for (final agent in agents) _agentEntry(context, agent),
          const SizedBox(height: 12),
          _SectionLabel(label: context.l10n(UiText.workspace)),
          for (final tab in WorkspaceTab.values)
            _SideEntry(
              title: context.l10n(tab.title),
              navigation: true,
              icon: tab.icon,
              selected: controller.activeTab == tab,
              onTap: () => _navigate(() => controller.setTab(tab)),
            ),
          const SizedBox(height: 12),
          _SectionLabel(
            label: context.l10n(UiText.conversations),
            action: IconButton(
              tooltip: context.l10n(UiText.newConversation),
              visualDensity: VisualDensity.compact,
              icon: const Icon(Icons.add, size: 17),
              onPressed: controller.activeAgentId == null
                  ? null
                  : () => _navigate(controller.newConversation),
            ),
          ),
          if (conversations.isEmpty)
            _MutedLine(context.l10n(UiText.noConversations)),
          for (final conversation in conversations)
            _SideEntry(
              title: conversation.title,
              icon: Icons.chat_bubble_outline,
              selected:
                  controller.activeTab == WorkspaceTab.chat &&
                  conversation.id == controller.activeConversationId,
              onTap: () => _navigate(
                () => controller.selectConversation(conversation.id),
              ),
            ),
        ],
      ),
    );
  }
}

class _SectionLabel extends StatelessWidget {
  const _SectionLabel({required this.label, this.action});

  final String label;
  final Widget? action;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(left: 8),
    child: SizedBox(
      height: 32,
      child: Row(
        children: [
          Expanded(
            child: Text(
              label,
              style: TextStyle(
                color: EntraTheme.of(context).textMuted,
                fontSize: 12,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          ?action,
        ],
      ),
    ),
  );
}

class _MutedLine extends StatelessWidget {
  const _MutedLine(this.label);

  final String label;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
    child: Text(
      label,
      style: TextStyle(fontSize: 12, color: EntraTheme.of(context).textMuted),
    ),
  );
}

class _SideEntry extends StatelessWidget {
  const _SideEntry({
    required this.title,
    required this.icon,
    required this.onTap,
    this.selected = false,
    this.subtitle,
    this.color,
    this.navigation = false,
  });

  final String title;
  final String? subtitle;
  final IconData icon;
  final Color? color;
  final VoidCallback onTap;
  final bool selected;
  final bool navigation;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final shape = BorderRadius.circular(8);
    final agent = icon == Icons.circle;
    return Padding(
      padding: const EdgeInsets.only(bottom: 2),
      child: Semantics(
        selected: selected,
        child: Material(
          color: selected ? theme.sidebarSelection : Colors.transparent,
          borderRadius: shape,
          clipBehavior: Clip.antiAlias,
          child: InkWell(
            borderRadius: shape,
            hoverColor: theme.bgControlHover,
            onTap: onTap,
            child: Stack(
              alignment: Alignment.centerLeft,
              children: [
                if (selected && navigation)
                  Positioned(
                    left: 0,
                    top: 8,
                    bottom: 8,
                    child: SizedBox(
                      width: 2,
                      child: ColoredBox(color: theme.accent),
                    ),
                  ),
                ConstrainedBox(
                  constraints: const BoxConstraints(minHeight: 34),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 9,
                      vertical: 5,
                    ),
                    child: Row(
                      children: [
                        SizedBox(
                          width: 16,
                          child: Icon(
                            icon,
                            color: color ?? theme.textMuted,
                            size: agent ? 6 : 16,
                          ),
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            title,
                            maxLines: agent ? null : 1,
                            overflow: agent ? null : TextOverflow.ellipsis,
                            style: theme.body.copyWith(
                              height: 1.35,
                              fontWeight: selected
                                  ? FontWeight.w600
                                  : FontWeight.w500,
                            ),
                          ),
                        ),
                        if (subtitle case final label?) ...[
                          const SizedBox(width: 8),
                          ConstrainedBox(
                            constraints: const BoxConstraints(maxWidth: 68),
                            child: Text(
                              label,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: theme.meta,
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _NewAgentDialog extends StatefulWidget {
  const _NewAgentDialog({required this.controller});

  final WorkspaceController controller;

  @override
  State<_NewAgentDialog> createState() => _NewAgentDialogState();
}

class _NewAgentDialogState extends State<_NewAgentDialog> {
  final _form = GlobalKey<FormState>();
  String _name = '';
  late String _providerId = widget.controller.providers.first.id;

  Future<void> _create() async {
    if (!_form.currentState!.validate()) return;
    final created = await widget.controller.createAgent(_name, _providerId);
    if (mounted && created) Navigator.of(context).pop();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.controller,
    builder: (context, _) => AlertDialog(
      title: Text(context.l10n(UiText.newAgent)),
      content: SizedBox(
        width: 340,
        child: Form(
          key: _form,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            spacing: 12,
            children: [
              TextFormField(
                autofocus: true,
                decoration: InputDecoration(
                  labelText: context.l10n(UiText.name),
                ),
                onChanged: (value) => _name = value,
                validator: (value) => value == null || value.trim().isEmpty
                    ? context.l10n(UiText.enterName)
                    : null,
              ),
              DropdownButtonFormField<String>(
                initialValue: _providerId,
                isExpanded: true,
                dropdownColor: EntraTheme.of(context).bgSurfaceRaised,
                borderRadius: BorderRadius.circular(8),
                decoration: InputDecoration(
                  labelText: context.l10n(UiText.provider),
                ),
                items: [
                  for (final provider in widget.controller.providers)
                    DropdownMenuItem(
                      value: provider.id,
                      child: Text(
                        provider.kind == 'simulated' && context.l10n.isChinese
                            ? _providerLabel(context, provider)
                            : provider.name,
                      ),
                    ),
                ],
                onChanged: (value) {
                  if (value != null) _providerId = value;
                },
              ),
              if (widget.controller.error case final String error)
                Text(
                  context.l10n.error(error),
                  style: TextStyle(color: EntraTheme.of(context).danger),
                ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(context.l10n(UiText.cancel)),
        ),
        FilledButton(
          onPressed: widget.controller.creating ? null : _create,
          child: Text(context.l10n(UiText.createAgent)),
        ),
      ],
    ),
  );
}

class _ConversationPane extends StatefulWidget {
  const _ConversationPane({required this.controller});

  final WorkspaceController controller;

  @override
  State<_ConversationPane> createState() => _ConversationPaneState();
}

class _ConversationPaneState extends State<_ConversationPane> {
  final _composer = GlobalKey<_ComposerState>();

  WorkspaceController get controller => widget.controller;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final conversation = controller.activeConversation;
    final agent = controller.activeAgent;
    final provider = controller.providerFor(agent?.providerId);
    final messages = controller.messages;
    final liveRunId = controller.activeRunId;
    final replay = controller.replayGeneration;
    Key runKey(String? runId) =>
        ValueKey((replay, conversation?.id, 'run', runId));
    final entries = <({Key key, Widget child})>[
      for (final message in messages)
        if (!(controller.isStreaming &&
            message.runId == liveRunId &&
            controller.isStreamedReply(message)))
          (
            key: controller.isStreamedReply(message)
                ? runKey(message.runId)
                : ValueKey((replay, conversation?.id, 'message', message.id)),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              spacing: 8,
              children: [
                MessageCard(
                  message: message,
                  author: message.role == 'assistant' ? agent?.name : null,
                  onA2uiAction: (surfaceId, componentId, actionName, payload) =>
                      controller.submitA2uiAction(
                        surfaceId,
                        componentId,
                        actionName,
                        payload,
                        conversationId: conversation?.id,
                        messageId: message.id,
                        runId: message.runId,
                      ),
                ),
                for (final artifact in message.artifacts)
                  ArtifactDiffCard(
                    artifact: artifact,
                    loadContent: controller.client.fetchArtifactContent,
                  ),
              ],
            ),
          ),
      if (controller.isStreaming)
        (
          key: runKey(liveRunId),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              MessageCard(
                streaming: true,
                author: agent?.name,
                onA2uiAction: (surfaceId, componentId, actionName, payload) =>
                    controller.submitA2uiAction(
                      surfaceId,
                      componentId,
                      actionName,
                      payload,
                      conversationId: conversation?.id,
                      runId: liveRunId,
                    ),
                message: MessageModel(
                  id: 'live',
                  conversationId: conversation?.id ?? '',
                  role: 'assistant',
                  content: controller.streamingContent,
                  traceSteps: controller.traceSteps,
                  traceMetrics: controller.traceMetrics,
                  artifacts: const [],
                  a2uiSurfaces: controller.streamingA2uiSurfaces,
                  createdAt: '',
                ),
              ),
            ],
          ),
        ),
      for (final approval in controller.pendingApprovals)
        if (approval.conversationId == conversation?.id)
          (
            key: ValueKey('approval-${approval.id}'),
            child: _PendingApproval(approval: approval, controller: controller),
          ),
    ];

    return Column(
      key: const ValueKey('workspace-conversation'),
      children: [
        Container(
          padding: const EdgeInsets.fromLTRB(20, 8, 12, 8),
          decoration: BoxDecoration(
            border: Border(bottom: BorderSide(color: theme.border)),
          ),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      conversation?.title ??
                          (agent != null
                              ? context.l10n(UiText.newConversation)
                              : context.l10n(UiText.conversation)),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: theme.heading,
                    ),
                    if (agent != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 3),
                        child: Text(
                          [
                            agent.name,
                            if (provider != null)
                              _providerLabel(context, provider),
                          ].join(' · '),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: theme.meta,
                        ),
                      ),
                  ],
                ),
              ),
              IconButton(
                onPressed: agent == null ? null : controller.newConversation,
                tooltip: context.l10n(UiText.startNewConversation),
                icon: const Icon(Icons.edit_square, size: 18),
              ),
            ],
          ),
        ),
        Expanded(
          child: entries.isEmpty
              ? _ConversationEmpty(
                  loading:
                      controller.loadingMessages ||
                      (controller.refreshing && agent == null),
                  agent: agent,
                  onStarter: (prompt) =>
                      _composer.currentState?.insertStarter(prompt),
                )
              : LayoutBuilder(
                  builder: (context, constraints) {
                    final inset = ((constraints.maxWidth - 780) / 2).clamp(
                      14.0,
                      double.infinity,
                    );
                    final newestFirst = entries.reversed.toList();
                    final indices = {
                      for (final (index, entry) in newestFirst.indexed)
                        entry.key: index,
                    };
                    return ListView.builder(
                      key: PageStorageKey(
                        conversation?.id ?? 'new-conversation',
                      ),
                      primary: false,
                      reverse: true,
                      padding: EdgeInsets.fromLTRB(inset, 18, inset, 8),
                      itemCount: newestFirst.length,
                      findChildIndexCallback: (key) => indices[key],
                      itemBuilder: (context, index) {
                        final entry = newestFirst[index];
                        return Padding(
                          key: entry.key,
                          padding: const EdgeInsets.only(bottom: 12),
                          child: entry.child,
                        );
                      },
                    );
                  },
                ),
        ),
        _Composer(
          key: _composer,
          controller: controller,
          draftKey: conversation?.id ?? 'new-${agent?.id}',
        ),
      ],
    );
  }
}

class _ConversationEmpty extends StatelessWidget {
  const _ConversationEmpty({
    required this.loading,
    required this.agent,
    required this.onStarter,
  });

  final bool loading;
  final AgentModel? agent;
  final ValueChanged<String> onStarter;

  @override
  Widget build(BuildContext context) {
    if (loading) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    final strings = context.l10n;
    final theme = EntraTheme.of(context);
    final title = strings.isChinese
        ? strings(UiText.welcome)
        : strings(
            agent == null
                ? UiText.noConversationSelected
                : UiText.startConversation,
          );
    final detail = strings.isChinese
        ? strings(UiText.welcomeDetail)
        : agent == null
        ? strings(UiText.selectAgentDetail)
        : strings(UiText.sendToAgent, [agent!.name]);
    const starters = [
      (UiText.starterReview, Icons.difference_outlined),
      (UiText.starterApproval, Icons.fact_check_outlined),
      (UiText.starterChart, Icons.bar_chart_outlined),
    ];
    return Align(
      alignment: const Alignment(0, -.24),
      child: SingleChildScrollView(
        padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 24),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 530),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(title, style: theme.pageTitle),
              const SizedBox(height: 8),
              Text(
                detail,
                style: theme.body.copyWith(color: theme.textSecondary),
              ),
              const SizedBox(height: 24),
              for (final (label, icon) in starters)
                Padding(
                  padding: const EdgeInsets.only(bottom: 7),
                  child: OutlinedButton(
                    onPressed: agent == null
                        ? null
                        : () => onStarter(strings(label)),
                    style: OutlinedButton.styleFrom(
                      backgroundColor: theme.bgSurface,
                      minimumSize: const Size(0, 40),
                      padding: const EdgeInsets.symmetric(
                        horizontal: 11,
                        vertical: 8,
                      ),
                    ),
                    child: Row(
                      children: [
                        Icon(icon, size: 16, color: theme.textMuted),
                        const SizedBox(width: 10),
                        Expanded(child: Text(strings(label))),
                        const SizedBox(width: 8),
                        Icon(
                          Icons.north_east,
                          size: 14,
                          color: theme.textMuted,
                        ),
                      ],
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

class _PendingApproval extends StatelessWidget {
  const _PendingApproval({required this.approval, required this.controller});

  final ApprovalModel approval;
  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final fields = controller.approvalFields(approval.id);
    final resolving = controller.isResolving(approval.id);
    void resolve(bool approved, {Map<String, String>? parameters}) => unawaited(
      controller.resolveApproval(approval.id, approved, parameters: parameters),
    );
    return fields.isEmpty
        ? ApprovalCard(
            approval: approval,
            resolving: resolving,
            onResolve: resolve,
          )
        : ParamFormCard(
            title: approval.summary.isEmpty
                ? context.l10n(UiText.parameterConfirmation)
                : approval.summary,
            fields: fields,
            submitting: resolving,
            onSubmit: (values) => resolve(true, parameters: values),
            onReject: () => resolve(false),
          );
  }
}

class _Composer extends StatefulWidget {
  const _Composer({
    super.key,
    required this.controller,
    required this.draftKey,
  });

  final WorkspaceController controller;
  final String draftKey;

  @override
  State<_Composer> createState() => _ComposerState();
}

class _ComposerState extends State<_Composer> {
  final _input = TextEditingController();
  final _focus = FocusNode();

  void insertStarter(String prompt) {
    _input.value = TextEditingValue(
      text: prompt,
      selection: TextSelection.collapsed(offset: prompt.length),
    );
    _focus.requestFocus();
  }

  final _drafts = <String, String>{};

  @override
  void didUpdateWidget(covariant _Composer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.draftKey != widget.draftKey) {
      _drafts[oldWidget.draftKey] = _input.text;
      _input.text = _drafts[widget.draftKey] ?? '';
    }
  }

  Future<void> _send() async {
    final content = _input.text;
    final key = widget.draftKey;
    if (content.trim().isEmpty) return;
    final result = await widget.controller.sendPrompt(content);
    if (!mounted) return;
    if (result.accepted) {
      if (key == widget.draftKey && _input.text == content) _input.clear();
      if (_drafts[key] == content) _drafts.remove(key);
    } else if (result.conversationId case final String id
        when key.startsWith('new-')) {
      // A failed first prompt can leave a newly created conversation to retry in.
      if (widget.draftKey == id) {
        if (_input.text.isEmpty) _input.text = content;
      } else {
        _drafts.putIfAbsent(id, () => content);
        if (widget.draftKey == key && _input.text == content) _input.clear();
      }
      if (_drafts[key] == content) _drafts.remove(key);
    }
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    final theme = EntraTheme.of(context);
    final online = controller.connection == EntraConnection.connected;
    final agentName = controller.activeAgent?.name;
    return SafeArea(
      top: false,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 4, 14, 16),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 780),
          child: ListenableBuilder(
            listenable: _focus,
            builder: (context, child) => DecoratedBox(
              decoration: theme.group().copyWith(
                border: Border.all(
                  color: _focus.hasFocus ? theme.accent : theme.borderStrong,
                ),
              ),
              child: child,
            ),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(13, 6, 8, 6),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  Expanded(
                    child: CallbackShortcuts(
                      bindings: {
                        const SingleActivator(
                          LogicalKeyboardKey.enter,
                          meta: true,
                        ): _send,
                        const SingleActivator(
                          LogicalKeyboardKey.enter,
                          control: true,
                        ): _send,
                      },
                      child: TextField(
                        key: const ValueKey('workspace-composer'),
                        controller: _input,
                        focusNode: _focus,
                        enabled: agentName != null,
                        minLines: 1,
                        maxLines: 5,
                        decoration: InputDecoration(
                          filled: false,
                          hintText: agentName == null
                              ? context.l10n(UiText.selectAgent)
                              : online
                              ? context.l10n(UiText.messageAgent, [agentName])
                              : context.l10n(UiText.waitingConnection),
                          border: InputBorder.none,
                          enabledBorder: InputBorder.none,
                          focusedBorder: InputBorder.none,
                          disabledBorder: InputBorder.none,
                          contentPadding: const EdgeInsets.symmetric(
                            vertical: 12,
                          ),
                        ),
                        style: theme.body,
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  ValueListenableBuilder(
                    valueListenable: _input,
                    builder: (context, value, _) => IconButton.filled(
                      style: IconButton.styleFrom(
                        backgroundColor: theme.primaryFill,
                        foregroundColor: theme.primaryInk,
                        disabledBackgroundColor: theme.bgControlActive,
                        disabledForegroundColor: theme.textMuted,
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(8),
                        ),
                      ),
                      tooltip: controller.isStreaming
                          ? context.l10n(UiText.stopResponse)
                          : context.l10n(UiText.sendMessage),
                      onPressed: controller.isStreaming
                          ? online && !controller.isCancelling
                                ? controller.cancelRun
                                : null
                          : online &&
                                agentName != null &&
                                !controller.isSending &&
                                !controller.creating &&
                                value.text.trim().isNotEmpty
                          ? _send
                          : null,
                      icon: Icon(
                        controller.isStreaming
                            ? Icons.stop_rounded
                            : Icons.arrow_upward,
                        size: 19,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  @override
  void dispose() {
    _focus.dispose();
    _input.dispose();
    super.dispose();
  }
}

class _ContextPanel extends StatelessWidget {
  const _ContextPanel({required this.controller});

  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final metrics =
        controller.traceMetrics ??
        controller.messages.reversed
            .map((message) => message.traceMetrics)
            .nonNulls
            .firstOrNull;
    final artifacts = {
      for (final message in controller.messages)
        for (final artifact in message.artifacts) artifact.id: artifact,
    }.values;
    final pending = controller.pendingApprovals
        .where((item) => item.conversationId == controller.activeConversationId)
        .length;
    final memories = controller.activeMemories;
    final conversationId = controller.activeConversationId;
    final tasks = controller.tasks
        .where(
          (task) =>
              conversationId != null && task.conversationId == conversationId,
        )
        .take(3);
    final status = pending > 0
        ? 'Waiting for approval'
        : controller.runStatus ?? (controller.isStreaming ? 'Running' : 'Idle');
    final statusLabel = switch (status) {
      'Waiting for approval' => context.l10n(UiText.waitingApproval),
      'Running' => context.l10n(UiText.running),
      'Completed' => context.l10n(UiText.completed),
      'Failed' => context.l10n(UiText.failed),
      'Idle' => context.l10n(UiText.idle),
      _ => context.l10n.code(status),
    };
    return ColoredBox(
      key: const ValueKey('workspace-context'),
      color: theme.bgSidebar,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 16, 16, 14),
            child: Text(
              context.l10n(UiText.contextTitle),
              style: theme.heading,
            ),
          ),
          const Divider(height: 1),
          Expanded(
            child: ListView(
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 16),
              children: [
                _SectionLabel(label: context.l10n(UiText.runStatus)),
                DecoratedBox(
                  decoration: theme.group(color: theme.bgSurfaceRaised),
                  child: Padding(
                    padding: const EdgeInsets.all(11),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Icon(
                              Icons.circle,
                              size: 7,
                              color: pending > 0
                                  ? theme.warning
                                  : switch (status) {
                                      'Running' => theme.accent,
                                      'Completed' => theme.success,
                                      'Failed' => theme.danger,
                                      _ => theme.textMuted,
                                    },
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                statusLabel,
                                style: theme.meta.copyWith(
                                  color: theme.textPrimary,
                                ),
                              ),
                            ),
                          ],
                        ),
                        if (controller.activeRunId case final String id)
                          Padding(
                            padding: const EdgeInsets.only(top: 6),
                            child: Text(
                              id,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: theme.monospace.copyWith(
                                color: theme.textMuted,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(height: 10),
                _SectionLabel(label: context.l10n(UiText.conversationTasks)),
                if (tasks.isEmpty)
                  _MutedLine(context.l10n(UiText.noLinkedTasks)),
                for (final task in tasks)
                  Padding(
                    padding: const EdgeInsets.fromLTRB(8, 4, 8, 6),
                    child: Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      children: [
                        Text(task.title, style: const TextStyle(fontSize: 12)),
                        TaskStatusBadge(task.status),
                      ],
                    ),
                  ),
                Align(
                  alignment: Alignment.centerLeft,
                  child: TextButton(
                    onPressed: () {
                      final scaffold = Scaffold.of(context);
                      if (scaffold.isEndDrawerOpen) scaffold.closeEndDrawer();
                      controller.setTab(WorkspaceTab.tasks);
                    },
                    child: Text(context.l10n(UiText.viewTasks)),
                  ),
                ),
                const SizedBox(height: 10),
                _SectionLabel(label: context.l10n(UiText.traceSummary)),
                if (metrics != null)
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    child: TraceMetricsBadges(metrics: metrics),
                  )
                else
                  _MutedLine(context.l10n(UiText.noTraceMetrics)),
                const SizedBox(height: 10),
                _SectionLabel(label: context.l10n(UiText.activeMemory)),
                if (memories.isEmpty)
                  _MutedLine(context.l10n(UiText.noActiveMemory))
                else
                  Container(
                    decoration: theme.group(color: theme.bgSurfaceRaised),
                    padding: const EdgeInsets.all(11),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        for (final memory in memories.take(3))
                          Padding(
                            padding: const EdgeInsets.only(bottom: 6),
                            child: Text(
                              memory.title,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(fontSize: 12),
                            ),
                          ),
                        if (memories.length > 3)
                          Text(
                            context.l10n(UiText.moreEntries, [
                              memories.length - 3,
                            ]),
                            style: theme.monospace.copyWith(
                              color: theme.textMuted,
                            ),
                          ),
                      ],
                    ),
                  ),
                const SizedBox(height: 10),
                _SectionLabel(label: context.l10n(UiText.artifacts)),
                if (artifacts.isEmpty)
                  _MutedLine(context.l10n(UiText.noArtifacts)),
                for (final artifact in artifacts)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: ArtifactDiffCard(
                      artifact: artifact,
                      loadContent: controller.client.fetchArtifactContent,
                    ),
                  ),
                const SizedBox(height: 10),
                _SectionLabel(label: context.l10n(UiText.loadedSkills)),
                _MutedLine(context.l10n(UiText.noLoadedSkills)),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _WorkspacePage extends StatelessWidget {
  const _WorkspacePage({required this.controller});

  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final tab = controller.activeTab;
    final key = ValueKey((controller, controller.workspaceGeneration));
    if (tab == WorkspaceTab.devices) return DevicesView(controller: controller);
    if (tab == WorkspaceTab.memory) {
      return MemoryView(key: key, controller: controller);
    }
    if (tab == WorkspaceTab.dream) return DreamView(controller: controller);
    if (tab == WorkspaceTab.tasks) {
      return TasksView(key: key, controller: controller);
    }
    if (tab == WorkspaceTab.skills) {
      return SkillsView(key: key, controller: controller);
    }
    if (tab == WorkspaceTab.outcomes) {
      return OutcomesView(key: key, controller: controller);
    }
    return ProvidersView(key: key, controller: controller);
  }
}

bool _isAuthError(String error) {
  final lower = error.toLowerCase();
  return lower.contains('local access or device token required') ||
      lower.contains('local access token required') ||
      lower.contains('local access token is required') ||
      lower.contains('unauthorized');
}

class _ErrorBar extends StatefulWidget {
  const _ErrorBar({
    required this.error,
    required this.onRetry,
    required this.onDismiss,
    this.onSignInToken,
  });

  final String error;
  final VoidCallback onRetry;
  final VoidCallback onDismiss;
  final Future<void> Function(String token)? onSignInToken;

  @override
  State<_ErrorBar> createState() => _ErrorBarState();
}

class _ErrorBarState extends State<_ErrorBar> {
  final _tokenController = TextEditingController();
  bool _submitting = false;

  @override
  void dispose() {
    _tokenController.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final onSignIn = widget.onSignInToken;
    if (onSignIn == null || _submitting) return;
    setState(() => _submitting = true);
    try {
      await onSignIn(_tokenController.text);
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final strings = context.l10n;
    final error =
        widget.onSignInToken != null &&
            strings.isChinese &&
            widget.error != UiText.accessTokenRequired.en
        ? strings(UiText.authRequired)
        : strings.error(widget.error);
    return ColoredBox(
      key: const ValueKey('workspace-error-banner'),
      color: theme.danger.withValues(alpha: .1),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 4, 4, 6),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.error_outline, color: theme.danger, size: 16),
                const SizedBox(width: 8),
                Expanded(
                  child: Tooltip(
                    message: error,
                    child: Text(
                      error,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(color: theme.textPrimary, fontSize: 12),
                    ),
                  ),
                ),
                TextButton(
                  onPressed: widget.onRetry,
                  child: Text(context.l10n(UiText.retry)),
                ),
                IconButton(
                  tooltip: context.l10n(UiText.dismissError),
                  icon: const Icon(Icons.close, size: 17),
                  onPressed: widget.onDismiss,
                ),
              ],
            ),
            if (widget.onSignInToken != null)
              Padding(
                padding: const EdgeInsets.only(top: 4, right: 8),
                child: Row(
                  children: [
                    Expanded(
                      child: SizedBox(
                        height: 34,
                        child: TextField(
                          controller: _tokenController,
                          obscureText: true,
                          style: TextStyle(
                            color: theme.textPrimary,
                            fontSize: 12,
                          ),
                          decoration: InputDecoration(
                            isDense: true,
                            hintText: context.l10n(UiText.accessToken),
                            contentPadding: const EdgeInsets.symmetric(
                              horizontal: 10,
                              vertical: 8,
                            ),
                          ),
                          onSubmitted: (_) => unawaited(_submit()),
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    FilledButton(
                      onPressed: _submitting
                          ? null
                          : () => unawaited(_submit()),
                      child: Text(context.l10n(UiText.signIn)),
                    ),
                  ],
                ),
              ),
          ],
        ),
      ),
    );
  }
}
