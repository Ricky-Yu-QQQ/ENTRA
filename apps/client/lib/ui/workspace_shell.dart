import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../contracts/entra_contracts.g.dart';
import '../services/entra_api_client.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'devices_view.dart';
import 'dream_view.dart';
import 'memory_view.dart';
import 'outcomes_view.dart';
import 'skills_view.dart';
import 'tasks_view.dart';
import 'widgets/command_palette.dart';
import 'widgets/message_card.dart';
import 'widgets/trace_waterfall.dart';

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
          label: 'New conversation',
          category: 'Command',
          icon: Icons.add,
          onSelected: controller.newConversation,
        ),
        for (final agent in controller.agents)
          CommandPaletteEntry(
            label: agent.name,
            category: 'Agent',
            keywords:
                '${agent.role} ${controller.providerFor(agent.providerId)?.name ?? ''}',
            icon: Icons.smart_toy_outlined,
            onSelected: () => controller.selectAgent(agent.id),
          ),
        for (final conversation in controller.conversations)
          CommandPaletteEntry(
            label: conversation.title,
            category: 'Conversation',
            icon: Icons.chat_bubble_outline,
            onSelected: () => controller.selectConversation(conversation.id),
          ),
        for (final tab in WorkspaceTab.values)
          CommandPaletteEntry(
            label: 'Open ${tab.label}',
            category: 'Workspace',
            icon: tab.icon,
            onSelected: () => controller.setTab(tab),
          ),
        CommandPaletteEntry(
          label: 'Toggle theme',
          category: 'Command',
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
                      height: 62,
                      backgroundColor: tokens.bgSidebar,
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
                            label: tab.label,
                          ),
                        const NavigationDestination(
                          icon: Icon(Icons.more_horiz),
                          label: 'More',
                        ),
                      ],
                    ),
              drawer: desktop
                  ? null
                  : Drawer(
                      backgroundColor: tokens.bgSidebar,
                      child: SafeArea(child: sidebar),
                    ),
              endDrawer: desktop || !showContext
                  ? null
                  : Drawer(
                      backgroundColor: tokens.bgSidebar,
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
                    if (!desktop)
                      Container(
                        width: double.infinity,
                        color: tokens.bgSidebar,
                        alignment: Alignment.centerLeft,
                        padding: const EdgeInsets.fromLTRB(12, 5, 12, 5),
                        child: _ConnectionBadge(controller: controller),
                      ),
                    Expanded(
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          if (desktop && _sidebarOpen) ...[
                            SizedBox(width: 224, child: sidebar),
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
    return Container(
      height: 55,
      padding: EdgeInsets.symmetric(horizontal: desktop ? 12 : 5),
      decoration: BoxDecoration(
        color: theme.bgSidebar,
        border: Border(bottom: BorderSide(color: theme.borderStrong)),
      ),
      child: Row(
        children: [
          _TopBarIconButton(
            desktop: desktop,
            onPressed: onSidebar,
            tooltip: desktop
                ? (sidebarOpen ? 'Collapse sidebar' : 'Expand sidebar')
                : 'Open navigation',
            icon: Icon(
              desktop ? Icons.view_sidebar_outlined : Icons.menu,
              size: 20,
            ),
          ),
          if (desktop) ...[
            const SizedBox(width: 7),
            const _Brand(),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 13),
              child: Text('/', style: TextStyle(color: theme.textMuted)),
            ),
          ],
          Expanded(
            child: desktop
                ? Text(
                    project == null ? 'Workspace' : 'Workspace / $project',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontWeight: FontWeight.w500,
                      fontSize: 13,
                    ),
                  )
                : const Align(alignment: Alignment.centerLeft, child: _Brand()),
          ),
          if (desktop) ...[
            TextButton(
              onPressed: onSearch,
              style: TextButton.styleFrom(
                foregroundColor: theme.textSecondary,
                backgroundColor: theme.bgSurface,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(9),
                  side: BorderSide(color: theme.borderStrong),
                ),
              ),
              child: Row(
                children: [
                  const Icon(Icons.search, size: 16),
                  const SizedBox(width: 7),
                  const Text('Search'),
                  const SizedBox(width: 18),
                  Text(
                    mac ? '⌘ K' : 'Ctrl K',
                    style: theme.monospace.copyWith(color: theme.textMuted),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 10),
            TextButton(
              onPressed: () => controller.setTab(WorkspaceTab.providers),
              style: TextButton.styleFrom(foregroundColor: theme.textSecondary),
              child: const Text('Providers'),
            ),
            _TopBarIconButton(
              desktop: desktop,
              onPressed: () => controller.setTab(WorkspaceTab.devices),
              tooltip: 'Devices',
              icon: const Icon(Icons.devices_outlined, size: 18),
            ),
          ] else
            IconButton(
              onPressed: onSearch,
              tooltip: 'Search workspace',
              icon: const Icon(Icons.search, size: 20),
            ),
          if (desktop)
            Flexible(child: _ConnectionBadge(controller: controller)),
          _TopBarIconButton(
            desktop: desktop,
            onPressed: onTheme,
            tooltip: 'Toggle theme',
            icon: const Icon(Icons.contrast, size: 19),
          ),
          if (onContext case final onPressed?)
            _TopBarIconButton(
              desktop: desktop,
              onPressed: onPressed,
              tooltip: desktop && controller.rightPanelOpen
                  ? 'Collapse context'
                  : 'Open context',
              icon: const Icon(Icons.tune, size: 19),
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
  Widget build(BuildContext context) => Row(
    mainAxisSize: MainAxisSize.min,
    children: [
      Icon(Icons.hub_outlined, color: EntraTheme.of(context).accent, size: 20),
      const SizedBox(width: 7),
      const Text(
        'ENTRA',
        style: TextStyle(
          fontWeight: FontWeight.w700,
          letterSpacing: 1.2,
          fontSize: 14,
        ),
      ),
    ],
  );
}

class _ConnectionBadge extends StatelessWidget {
  const _ConnectionBadge({required this.controller});

  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final (label, color) = switch (controller.connection) {
      EntraConnection.connected when controller.isDemo => (
        'Demo',
        theme.accent,
      ),
      EntraConnection.connected => ('Connected', theme.success),
      EntraConnection.connecting => ('Connecting', theme.textMuted),
      EntraConnection.reconnecting => ('Reconnecting', theme.warning),
      EntraConnection.disconnected => ('Offline', theme.danger),
    };
    return Container(
      key: const ValueKey('workspace-connection-status'),
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
      decoration: BoxDecoration(
        color: color.withValues(alpha: .11),
        borderRadius: BorderRadius.circular(14),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(Icons.circle, size: 7, color: color),
          const SizedBox(width: 6),
          Flexible(
            child: Text(
              '$label · Seq ${controller.lastSeq}',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(color: theme.textSecondary, fontSize: 11),
            ),
          ),
        ],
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
          _SectionLabel(
            label: 'Agents',
            action: controller.providers.isEmpty
                ? null
                : IconButton(
                    tooltip: 'Add agent',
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
          if (agents.isEmpty) const _MutedLine('No agents'),
          for (final agent in agents)
            _SideEntry(
              title: agent.name,
              subtitle: controller.providerFor(agent.providerId)?.name,
              icon: Icons.smart_toy_outlined,
              color: theme.providerColor(
                controller.providerFor(agent.providerId)?.kind,
              ),
              selected:
                  controller.activeTab == WorkspaceTab.chat &&
                  agent.id == controller.activeAgentId,
              onTap: () => _navigate(() => controller.selectAgent(agent.id)),
            ),
          const SizedBox(height: 12),
          _SectionLabel(
            label: 'Conversations',
            action: IconButton(
              tooltip: 'New conversation',
              visualDensity: VisualDensity.compact,
              icon: const Icon(Icons.add, size: 17),
              onPressed: controller.activeAgentId == null
                  ? null
                  : () => _navigate(controller.newConversation),
            ),
          ),
          if (conversations.isEmpty) const _MutedLine('No conversations'),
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
          const SizedBox(height: 12),
          const _SectionLabel(label: 'Workspace'),
          for (final tab in WorkspaceTab.values)
            _SideEntry(
              title: tab.label,
              icon: tab.icon,
              selected: controller.activeTab == tab,
              onTap: () => _navigate(() => controller.setTab(tab)),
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
                fontSize: 11,
                fontWeight: FontWeight.w600,
                letterSpacing: .25,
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
  });

  final String title;
  final String? subtitle;
  final IconData icon;
  final Color? color;
  final VoidCallback onTap;
  final bool selected;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final shape = BorderRadius.circular(9);
    return Padding(
      padding: const EdgeInsets.only(bottom: 2),
      child: Semantics(
        selected: selected,
        child: Material(
          color: selected ? theme.bgControlActive : Colors.transparent,
          borderRadius: shape,
          child: InkWell(
            borderRadius: shape,
            hoverColor: theme.bgControlHover,
            onTap: onTap,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 8),
              child: Row(
                children: [
                  Icon(icon, color: color ?? theme.textMuted, size: 16),
                  const SizedBox(width: 9),
                  Expanded(
                    child: Text(
                      title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: selected
                            ? FontWeight.w600
                            : FontWeight.w500,
                      ),
                    ),
                  ),
                  if (subtitle case final String label)
                    Flexible(
                      child: Text(
                        label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 10, color: theme.textMuted),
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
      title: const Text('New agent'),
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
                decoration: const InputDecoration(labelText: 'Name'),
                onChanged: (value) => _name = value,
                validator: (value) => value == null || value.trim().isEmpty
                    ? 'Enter a name'
                    : null,
              ),
              DropdownButtonFormField<String>(
                initialValue: _providerId,
                isExpanded: true,
                decoration: const InputDecoration(labelText: 'Provider'),
                items: [
                  for (final provider in widget.controller.providers)
                    DropdownMenuItem(
                      value: provider.id,
                      child: Text(provider.name),
                    ),
                ],
                onChanged: (value) {
                  if (value != null) _providerId = value;
                },
              ),
              if (widget.controller.error case final String error)
                Text(
                  error,
                  style: TextStyle(color: EntraTheme.of(context).danger),
                ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('Cancel'),
        ),
        FilledButton(
          onPressed: widget.controller.creating ? null : _create,
          child: const Text('Create agent'),
        ),
      ],
    ),
  );
}

class _ConversationPane extends StatelessWidget {
  const _ConversationPane({required this.controller});

  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final conversation = controller.activeConversation;
    final agent = controller.activeAgent;
    final provider = controller.providerFor(agent?.providerId);
    final messages = controller.messages;
    final liveRunId = controller.activeRunId;
    final lastReply = liveRunId == null
        ? null
        : messages.reversed
              .where(
                (message) =>
                    message.role == 'assistant' && message.runId == liveRunId,
              )
              .firstOrNull;
    final entries = <({Key key, Widget child})>[
      for (final message in messages)
        if (!(controller.isStreaming && message == lastReply))
          (
            key: ValueKey(
              message == lastReply
                  ? 'live-${message.runId}'
                  : 'message-${message.id}',
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              spacing: 8,
              children: [
                MessageCard(
                  message: message,
                  author: message.role == 'assistant' ? agent?.name : null,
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
          key: ValueKey('live-${controller.activeRunId}'),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              MessageCard(
                streaming: true,
                author: agent?.name,
                message: MessageModel(
                  id: 'live',
                  conversationId: conversation?.id ?? '',
                  role: 'assistant',
                  content: controller.streamingContent,
                  traceSteps: controller.traceSteps,
                  traceMetrics: controller.traceMetrics,
                  artifacts: const [],
                  a2uiSurfaces: const [],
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
          padding: const EdgeInsets.fromLTRB(20, 13, 12, 13),
          decoration: BoxDecoration(
            border: Border(bottom: BorderSide(color: theme.borderStrong)),
          ),
          child: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      conversation?.title ??
                          (agent != null ? 'New conversation' : 'Conversation'),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    if (agent != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 3),
                        child: Text(
                          [
                            agent.name,
                            if (provider != null) provider.name,
                          ].join(' · '),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11,
                            color: theme.textMuted,
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              IconButton(
                onPressed: agent == null ? null : controller.newConversation,
                tooltip: 'Start a new conversation',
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
                )
              : LayoutBuilder(
                  builder: (context, constraints) {
                    final inset = ((constraints.maxWidth - 830) / 2).clamp(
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
          controller: controller,
          draftKey: conversation?.id ?? 'new-${agent?.id}',
        ),
      ],
    );
  }
}

class _ConversationEmpty extends StatelessWidget {
  const _ConversationEmpty({required this.loading, this.agent});

  final bool loading;
  final AgentModel? agent;

  @override
  Widget build(BuildContext context) {
    if (loading) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    return _EmptyState(
      icon: Icons.chat_bubble_outline,
      title: agent == null
          ? 'No conversation selected'
          : 'Start a conversation',
      detail: agent == null
          ? 'Add or select an agent to start.'
          : 'Send a message to ${agent!.name}.',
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
                ? 'Parameter confirmation'
                : approval.summary,
            fields: fields,
            submitting: resolving,
            onSubmit: (values) => resolve(true, parameters: values),
            onReject: () => resolve(false),
          );
  }
}

class _Composer extends StatefulWidget {
  const _Composer({required this.controller, required this.draftKey});

  final WorkspaceController controller;
  final String draftKey;

  @override
  State<_Composer> createState() => _ComposerState();
}

class _ComposerState extends State<_Composer> {
  final _input = TextEditingController();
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
        padding: const EdgeInsets.fromLTRB(14, 3, 14, 14),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 802),
          child: DecoratedBox(
            decoration: theme.group(),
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
                        enabled: agentName != null,
                        minLines: 1,
                        maxLines: 5,
                        decoration: InputDecoration(
                          hintText: agentName == null
                              ? 'Select an agent'
                              : online
                              ? 'Message $agentName…'
                              : 'Waiting for connection…',
                          border: InputBorder.none,
                          enabledBorder: InputBorder.none,
                          focusedBorder: InputBorder.none,
                          disabledBorder: InputBorder.none,
                          contentPadding: const EdgeInsets.symmetric(
                            vertical: 12,
                          ),
                        ),
                        style: const TextStyle(fontSize: 13),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  ValueListenableBuilder(
                    valueListenable: _input,
                    builder: (context, value, _) => IconButton.filled(
                      style: IconButton.styleFrom(
                        backgroundColor: theme.accentText,
                        foregroundColor: Colors.white,
                      ),
                      tooltip: controller.isStreaming
                          ? 'Stop response'
                          : 'Send message',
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
    return ColoredBox(
      key: const ValueKey('workspace-context'),
      color: theme.bgSidebar,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const Padding(
            padding: EdgeInsets.fromLTRB(16, 21, 16, 17),
            child: Text(
              'Task & Context',
              style: TextStyle(fontSize: 14, fontWeight: FontWeight.w700),
            ),
          ),
          const Divider(height: 1),
          Expanded(
            child: ListView(
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 16),
              children: [
                const _SectionLabel(label: 'Status / Run'),
                DecoratedBox(
                  decoration: theme.group(),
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
                                status,
                                style: const TextStyle(fontSize: 12),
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
                const _SectionLabel(label: 'Conversation tasks'),
                if (tasks.isEmpty) const _MutedLine('No linked tasks'),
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
                    child: const Text('View tasks'),
                  ),
                ),
                const SizedBox(height: 10),
                const _SectionLabel(label: 'Trace summary'),
                if (metrics != null)
                  Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    child: TraceMetricsBadges(metrics: metrics),
                  )
                else
                  const _MutedLine('No trace metrics'),
                const SizedBox(height: 10),
                const _SectionLabel(label: 'Active Memory'),
                if (memories.isEmpty)
                  const _MutedLine('No active memory')
                else
                  Container(
                    decoration: theme.group(),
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
                            '+${memories.length - 3} more',
                            style: theme.monospace.copyWith(
                              color: theme.textMuted,
                            ),
                          ),
                      ],
                    ),
                  ),
                const SizedBox(height: 10),
                const _SectionLabel(label: 'Artifacts / Files'),
                if (artifacts.isEmpty) const _MutedLine('No artifacts'),
                for (final artifact in artifacts)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: ArtifactDiffCard(
                      artifact: artifact,
                      loadContent: controller.client.fetchArtifactContent,
                    ),
                  ),
                const SizedBox(height: 10),
                const _SectionLabel(label: 'Loaded skills'),
                const _MutedLine('No loaded skills'),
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
    final theme = EntraTheme.of(context);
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
    if (tab == WorkspaceTab.providers && controller.providers.isNotEmpty) {
      return Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 830),
          child: ListView(
            padding: const EdgeInsets.all(20),
            children: [
              Text(tab.label, style: Theme.of(context).textTheme.titleLarge),
              const SizedBox(height: 14),
              for (final provider in controller.providers)
                Container(
                  margin: const EdgeInsets.only(bottom: 9),
                  decoration: theme.group(),
                  child: ListTile(
                    leading: Icon(
                      Icons.extension_outlined,
                      color: theme.providerColor(provider.kind),
                    ),
                    title: Text(provider.name),
                    subtitle: Text(
                      provider.version ?? provider.kind,
                      style: theme.monospace,
                    ),
                    trailing: Text(
                      provider.status.replaceAll('_', ' '),
                      style: TextStyle(color: theme.textMuted, fontSize: 12),
                    ),
                  ),
                ),
            ],
          ),
        ),
      );
    }
    return _EmptyState(
      icon: tab.icon,
      title: tab.label,
      detail: 'No providers connected.',
    );
  }
}

class _EmptyState extends StatelessWidget {
  const _EmptyState({
    required this.icon,
    required this.title,
    required this.detail,
  });

  final IconData icon;
  final String title;
  final String detail;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(18),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 46,
              height: 46,
              decoration: theme.group(),
              child: Icon(icon, size: 21, color: theme.textMuted),
            ),
            const SizedBox(height: 12),
            Text(
              title,
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
            ),
            const SizedBox(height: 5),
            Text(
              detail,
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 12, color: theme.textMuted),
            ),
          ],
        ),
      ),
    );
  }
}

bool _isAuthError(String error) {
  final lower = error.toLowerCase();
  return lower.contains('local access or device token required') ||
      lower.contains('local access token required') ||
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
    return ColoredBox(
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
                    message: widget.error,
                    child: Text(
                      widget.error,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(color: theme.textPrimary, fontSize: 12),
                    ),
                  ),
                ),
                TextButton(
                  onPressed: widget.onRetry,
                  child: const Text('Retry'),
                ),
                IconButton(
                  tooltip: 'Dismiss error',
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
                          decoration: const InputDecoration(
                            isDense: true,
                            hintText: 'Local access token',
                            contentPadding: EdgeInsets.symmetric(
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
                      onPressed: _submitting ? null : () => unawaited(_submit()),
                      child: const Text('Sign in'),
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
