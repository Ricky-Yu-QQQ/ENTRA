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
import 'settings_view.dart';
import 'tasks_view.dart';
import 'widgets/command_palette.dart';
import 'widgets/entra_brand.dart';
import 'widgets/text_attachment.dart';
import 'widgets/workspace_manager.dart';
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
  final _scaffold = GlobalKey<ScaffoldState>();
  Map<String, _ChatDraft> _drafts = {};
  int? _draftGeneration;
  bool _paletteOpen = false;

  WorkspaceController get controller => widget.controller;

  Future<void> _showPalette(BuildContext context, [String query = '']) async {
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
      ], query: query);
    } finally {
      _paletteOpen = false;
    }
  }

  void _toggleTheme(BuildContext context) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    controller.setThemeMode(isDark ? ThemeMode.light : ThemeMode.dark);
  }

  @override
  void didUpdateWidget(covariant WorkspaceShell oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != controller) _draftGeneration = null;
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: controller,
    builder: (context, _) => LayoutBuilder(
      builder: (context, constraints) {
        if (_draftGeneration != controller.workspaceGeneration) {
          _drafts = {};
          _draftGeneration = controller.workspaceGeneration;
        }
        final workspaceKey = ValueKey((
          controller,
          controller.workspaceGeneration,
        ));
        final listKey = ValueKey((
          controller,
          controller.workspaceGeneration,
          controller.replayGeneration,
        ));
        final desktop = constraints.maxWidth >= 840;
        final chat = controller.activeTab == WorkspaceTab.chat;
        final mobileList = !desktop && chat && controller.mobileShowingList;
        final theme = EntraTheme.of(context);
        void showContext() {
          if (desktop) {
            controller.toggleRightPanel();
          } else {
            _scaffold.currentState?.openEndDrawer();
          }
        }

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
              drawer: desktop
                  ? null
                  : _NavigationDrawer(
                      controller: controller,
                      onTheme: () => _toggleTheme(context),
                    ),
              endDrawer: desktop || !chat || mobileList
                  ? null
                  : Drawer(
                      backgroundColor: theme.bgSidebar,
                      shape: const RoundedRectangleBorder(),
                      child: SafeArea(
                        child: _ContextPanel(controller: controller),
                      ),
                    ),
              body: SafeArea(
                bottom: false,
                child: Column(
                  children: [
                    if (desktop)
                      _TopBar(
                        controller: controller,
                        onTheme: () => _toggleTheme(context),
                        onContext: chat ? showContext : null,
                      ),
                    if (!desktop && !chat)
                      _MobilePageBar(
                        controller: controller,
                        label: context.l10n(controller.activeTab.title),
                        onMenu: () => _scaffold.currentState?.openDrawer(),
                      ),
                    Expanded(
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          if (desktop) _GlobalRail(controller: controller),
                          if (desktop && chat)
                            SizedBox(
                              width: 268,
                              child: _ConversationList(
                                key: listKey,
                                controller: controller,
                                onSearch: (query) =>
                                    _showPalette(context, query),
                              ),
                            ),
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
                                  child: mobileList
                                      ? _ConversationList(
                                          key: listKey,
                                          controller: controller,
                                          onSearch: (query) =>
                                              _showPalette(context, query),
                                          onMenu: () => _scaffold.currentState
                                              ?.openDrawer(),
                                        )
                                      : chat
                                      ? _ConversationPane(
                                          key: workspaceKey,
                                          controller: controller,
                                          desktop: desktop,
                                          drafts: _drafts,
                                          onContext: showContext,
                                        )
                                      : _WorkspacePage(controller: controller),
                                ),
                              ],
                            ),
                          ),
                          if (desktop && chat && controller.rightPanelOpen)
                            Container(
                              width: constraints.maxWidth >= 1200 ? 296 : 252,
                              decoration: BoxDecoration(
                                border: Border(
                                  left: BorderSide(color: theme.border),
                                ),
                              ),
                              child: _ContextPanel(controller: controller),
                            ),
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
    required this.onTheme,
    this.onContext,
  });

  final WorkspaceController controller;
  final VoidCallback onTheme;
  final VoidCallback? onContext;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      key: const ValueKey('workspace-top-bar'),
      height: 41,
      padding: const EdgeInsets.symmetric(horizontal: 13),
      decoration: BoxDecoration(
        color: theme.bgTopBar,
        border: Border(bottom: BorderSide(color: theme.topBarBorder)),
      ),
      child: Row(
        spacing: 6,
        children: [
          const _Brand(),
          const Spacer(),
          _ConnectionBadge(controller: controller, sequence: true),
          const SizedBox(width: 6),
          _LocaleToggle(controller: controller),
          _ThemeToggle(onPressed: onTheme),
          if (onContext != null)
            IconButton(
              key: const ValueKey('workspace-context-toggle'),
              tooltip: context.l10n(
                controller.rightPanelOpen
                    ? UiText.collapseContext
                    : UiText.openContext,
              ),
              onPressed: onContext,
              icon: const Icon(Icons.vertical_split_outlined),
            ),
        ],
      ),
    );
  }
}

class _Brand extends StatelessWidget {
  const _Brand();

  @override
  Widget build(BuildContext context) => const Row(
    mainAxisSize: MainAxisSize.min,
    spacing: 9,
    children: [
      EntraLogoMark(size: 20),
      Text(
        'ENTRA',
        style: TextStyle(
          fontWeight: FontWeight.w800,
          letterSpacing: 2,
          fontSize: 13,
        ),
      ),
    ],
  );
}

class _LocaleToggle extends StatelessWidget {
  const _LocaleToggle({required this.controller});

  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return OutlinedButton(
      key: const ValueKey('workspace-locale-toggle'),
      onPressed: controller.toggleLocale,
      style: OutlinedButton.styleFrom(
        minimumSize: const Size(0, 27),
        backgroundColor: theme.bgSurface,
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
              const TextSpan(text: ' / '),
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
    );
  }
}

class _ThemeToggle extends StatelessWidget {
  const _ThemeToggle({required this.onPressed});

  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) => IconButton(
    onPressed: () {
      Tooltip.dismissAllToolTips();
      onPressed();
    },
    tooltip: context.l10n(UiText.toggleTheme),
    icon: Icon(
      EntraTheme.of(context).isDark
          ? Icons.light_mode_outlined
          : Icons.dark_mode_outlined,
    ),
  );
}

class _ConnectionBadge extends StatelessWidget {
  const _ConnectionBadge({required this.controller, this.sequence = false});

  final WorkspaceController controller;
  final bool sequence;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final (label, color) = switch (controller.connection) {
      EntraConnection.connected => (UiText.connected, theme.accent),
      EntraConnection.connecting => (UiText.connecting, theme.textMuted),
      EntraConnection.reconnecting => (UiText.reconnecting, theme.warning),
      EntraConnection.disconnected => (UiText.offline, theme.textMuted),
    };
    final text = context.l10n(label);
    final detail = '$text · Seq ${controller.lastSeq}';
    return Tooltip(
      message: detail,
      child: Row(
        key: sequence ? const ValueKey('workspace-connection-status') : null,
        mainAxisSize: MainAxisSize.min,
        spacing: 7,
        children: [
          Icon(Icons.circle, size: 7, color: color),
          Text(sequence ? detail : text, style: theme.meta),
        ],
      ),
    );
  }
}

class _GlobalRail extends StatelessWidget {
  const _GlobalRail({required this.controller});

  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    Widget item(WorkspaceTab tab) {
      final active = controller.activeTab == tab;
      return Semantics(
        selected: active,
        child: SizedBox.square(
          dimension: 34,
          child: IconButton(
            key: ValueKey('rail-${tab.name}'),
            tooltip: context.l10n(tab.title),
            onPressed: () {
              Tooltip.dismissAllToolTips();
              controller.setTab(tab);
            },
            style: IconButton.styleFrom(
              backgroundColor: active
                  ? theme.accentOrangeSoft
                  : Colors.transparent,
              foregroundColor: active ? theme.orangeLabel : theme.textSecondary,
              iconSize: 18,
              padding: EdgeInsets.zero,
            ),
            icon: Icon(tab.icon),
          ),
        ),
      );
    }

    return Container(
      key: const ValueKey('workspace-rail'),
      width: 54,
      padding: const EdgeInsets.fromLTRB(0, 13, 0, 10),
      decoration: BoxDecoration(
        color: theme.bgRail,
        border: Border(right: BorderSide(color: theme.railBorder)),
      ),
      child: Column(
        spacing: 8,
        children: [
          Expanded(
            child: SingleChildScrollView(
              child: Column(
                spacing: 8,
                children: [
                  for (final tab in WorkspaceTab.values)
                    if (tab != WorkspaceTab.settings) item(tab),
                ],
              ),
            ),
          ),
          item(WorkspaceTab.settings),
          SizedBox.square(
            dimension: 30,
            child: IconButton(
              tooltip: context.l10n(UiText.settings),
              onPressed: () => controller.setTab(WorkspaceTab.settings),
              style: IconButton.styleFrom(
                minimumSize: Size.zero,
                padding: EdgeInsets.zero,
                shape: const CircleBorder(),
                backgroundColor: theme.bgSurfaceRaised,
                foregroundColor: theme.textPrimary,
              ),
              icon: const Text(
                'U',
                style: TextStyle(fontWeight: FontWeight.w700),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _NavigationDrawer extends StatelessWidget {
  const _NavigationDrawer({required this.controller, required this.onTheme});

  final WorkspaceController controller;
  final VoidCallback onTheme;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Drawer(
      key: const ValueKey('workspace-drawer'),
      width: 285,
      backgroundColor: theme.bgDrawer,
      shape: const RoundedRectangleBorder(),
      child: SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  const _Brand(),
                  IconButton(
                    onPressed: () => Scaffold.of(context).closeDrawer(),
                    tooltip: context.l10n(UiText.closeNavigation),
                    icon: const Icon(Icons.close),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              Expanded(
                child: ListView(
                  padding: EdgeInsets.zero,
                  children: [
                    for (final tab in WorkspaceTab.values)
                      TextButton(
                        key: ValueKey('drawer-${tab.name}'),
                        style: TextButton.styleFrom(
                          alignment: Alignment.centerLeft,
                          minimumSize: const Size(0, 43),
                          foregroundColor: tab == controller.activeTab
                              ? theme.orangeLabel
                              : theme.textSecondary,
                          backgroundColor: tab == controller.activeTab
                              ? theme.accentOrangeSoft
                              : null,
                        ),
                        onPressed: () {
                          Scaffold.of(context).closeDrawer();
                          if (tab == WorkspaceTab.chat) {
                            controller.showMobileList();
                          }
                          controller.setTab(tab);
                        },
                        child: Row(
                          spacing: 9,
                          children: [
                            Icon(tab.icon, size: 18),
                            Text(context.l10n(tab.title)),
                          ],
                        ),
                      ),
                  ],
                ),
              ),
              const Divider(),
              Row(
                spacing: 6,
                children: [
                  _LocaleToggle(controller: controller),
                  _ThemeToggle(onPressed: onTheme),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _MobilePageBar extends StatelessWidget {
  const _MobilePageBar({
    required this.controller,
    required this.label,
    required this.onMenu,
  });

  final WorkspaceController controller;
  final String label;
  final VoidCallback onMenu;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      height: 51,
      padding: const EdgeInsets.symmetric(horizontal: 10),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: theme.border)),
      ),
      child: Row(
        spacing: 8,
        children: [
          IconButton(
            tooltip: context.l10n(UiText.openNavigation),
            onPressed: onMenu,
            icon: const Icon(Icons.menu),
          ),
          Expanded(child: Text(label, style: theme.heading)),
          if (controller.activeTab == WorkspaceTab.devices)
            _ConnectionBadge(controller: controller, sequence: true),
        ],
      ),
    );
  }
}

AgentPresence _presence(
  WorkspaceController controller,
  AgentModel? agent, {
  bool activeRun = false,
}) {
  if (controller.connection != EntraConnection.connected) {
    return AgentPresence.offline;
  }
  final provider = controller.providerFor(agent?.providerId);
  if (provider?.status == 'error' || provider?.status == 'unavailable') {
    return AgentPresence.offline;
  }
  if (provider?.status == 'auth_required' ||
      (activeRun &&
          controller.pendingApprovals.any(
            (item) => item.conversationId == controller.activeConversationId,
          ))) {
    return AgentPresence.waiting;
  }
  if (activeRun && controller.isStreaming) {
    return controller.traceSteps.any((step) => step.kind == 'tool')
        ? AgentPresence.working
        : AgentPresence.thinking;
  }
  if (agent?.status == 'running') return AgentPresence.working;
  return AgentPresence.idle;
}

AgentAvatar _avatar(
  WorkspaceController controller,
  AgentModel? agent,
  double size, {
  AgentPresence? presence,
}) => AgentAvatar(
  agentId: agent?.id ?? '',
  provider: controller.providerFor(agent?.providerId)?.kind,
  size: size,
  status: presence,
  animateAvatars: controller.animateAvatars,
  reducedMotion: controller.reducedMotion,
);

enum _ConversationFilter { all, unread, agents }

class _ConversationList extends StatefulWidget {
  const _ConversationList({
    super.key,
    required this.controller,
    required this.onSearch,
    this.onMenu,
  });

  final WorkspaceController controller;
  final ValueChanged<String> onSearch;
  final VoidCallback? onMenu;

  @override
  State<_ConversationList> createState() => _ConversationListState();
}

class _ConversationListState extends State<_ConversationList> {
  final _query = TextEditingController();
  _ConversationFilter _filter = _ConversationFilter.all;
  final _previews = <(int, String), (String, Future<String?>)>{};

  Future<String?>? _loadPreview(ConversationModel conversation, bool active) {
    final controller = widget.controller;
    if (active || controller.connection != EntraConnection.connected) {
      return null;
    }
    final key = (controller.workspaceGeneration, conversation.id);
    if (_previews[key] case (final revision, final request)
        when revision == conversation.updatedAt) {
      return request;
    }
    final request = _fetchPreview(controller.client, conversation.id);
    _previews[key] = (conversation.updatedAt, request);
    return request;
  }

  Future<String?> _fetchPreview(EntraClient client, String id) async {
    try {
      final messages = await client.listMessages(id);
      MessageModel? latest;
      for (final message in messages) {
        if (message.content.trim().isNotEmpty &&
            (latest == null ||
                message.createdAt.compareTo(latest.createdAt) >= 0)) {
          latest = message;
        }
      }
      return latest?.content;
    } catch (_) {
      return null;
    }
  }

  @override
  void dispose() {
    _query.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    final theme = EntraTheme.of(context);
    final mobile = widget.onMenu != null;
    final query = _query.text.trim().toLowerCase();
    final agents = {for (final agent in controller.agents) agent.id: agent};
    final conversations = controller.conversations;
    final showAgents = _filter == _ConversationFilter.agents;
    final conversationRows = [
      for (final conversation in conversations)
        if (!showAgents &&
            (_filter != _ConversationFilter.unread ||
                controller.isUnread(conversation)) &&
            '${conversation.title} ${agents[conversation.agentId]?.name ?? ''} ${controller.conversationPreview(conversation.id) ?? ''}'
                .toLowerCase()
                .contains(query))
          conversation,
    ];
    final agentRows = [
      for (final agent in agents.values)
        if ((showAgents ||
                _filter == _ConversationFilter.all &&
                    (query.isNotEmpty ||
                        !conversations.any(
                          (item) => item.agentId == agent.id,
                        ))) &&
            '${agent.name} ${agent.description} ${agent.role} ${controller.providerFor(agent.providerId)?.name ?? ''}'
                .toLowerCase()
                .contains(query))
          agent,
    ];
    final search = Padding(
      padding: EdgeInsets.fromLTRB(3, mobile ? 10 : 0, 3, mobile ? 0 : 12),
      child: SizedBox(
        height: 35,
        child: TextField(
          key: const ValueKey('workspace-conversation-search'),
          controller: _query,
          style: theme.body,
          textInputAction: TextInputAction.search,
          onChanged: (_) => setState(() {}),
          onSubmitted: widget.onSearch,
          decoration: InputDecoration(
            hintText: context.l10n(UiText.searchConversations),
            constraints: const BoxConstraints.tightFor(height: 35),
            prefixIcon: const Icon(Icons.search, size: 16),
            prefixIconConstraints: const BoxConstraints.tightFor(
              width: 30,
              height: 33,
            ),
            suffixIcon: mobile
                ? null
                : TextButton(
                    onPressed: () => widget.onSearch(_query.text),
                    style: TextButton.styleFrom(
                      padding: const EdgeInsets.symmetric(horizontal: 8),
                      minimumSize: Size.zero,
                    ),
                    child: Text(
                      Theme.of(context).platform == TargetPlatform.macOS
                          ? '⌘K'
                          : 'Ctrl K',
                      style: theme.meta.copyWith(fontSize: 11),
                    ),
                  ),
            contentPadding: const EdgeInsets.symmetric(horizontal: 8),
            enabledBorder: OutlineInputBorder(
              borderRadius: BorderRadius.circular(9),
              borderSide: BorderSide(color: theme.searchBorder),
            ),
          ),
        ),
      ),
    );

    return Container(
      key: ValueKey(mobile ? 'workspace-mobile-list' : 'workspace-sidebar'),
      decoration: BoxDecoration(
        color: mobile ? theme.bgCanvas : theme.bgSidebar,
        border: mobile ? null : Border(right: BorderSide(color: theme.border)),
      ),
      padding: EdgeInsets.fromLTRB(10, mobile ? 3 : 13, 10, 10),
      child: SafeArea(
        top: false,
        bottom: mobile,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(4, 0, 2, 9),
              child: Row(
                children: [
                  if (widget.onMenu != null)
                    IconButton(
                      tooltip: context.l10n(UiText.openNavigation),
                      onPressed: widget.onMenu,
                      icon: const Icon(Icons.menu),
                    ),
                  Expanded(
                    child: Text(
                      context.l10n(UiText.chat),
                      style: theme.heading,
                    ),
                  ),
                  IconButton(
                    tooltip: context.l10n(UiText.newConversation),
                    onPressed: controller.activeAgentId == null
                        ? null
                        : controller.newConversation,
                    icon: const Icon(Icons.add),
                  ),
                  if (!mobile || showAgents)
                    IconButton(
                      tooltip: context.l10n(UiText.addAgent),
                      onPressed:
                          controller.providers.isEmpty ||
                              controller.connection != EntraConnection.connected
                          ? null
                          : () => showDialog<void>(
                              context: context,
                              builder: (context) =>
                                  _NewAgentDialog(controller: controller),
                            ),
                      icon: const Icon(Icons.person_add_alt_outlined, size: 17),
                    ),
                ],
              ),
            ),
            if (!mobile) search,
            Padding(
              padding: const EdgeInsets.fromLTRB(4, 0, 4, 5),
              child: Row(
                children: [
                  for (final (filter, label) in [
                    (_ConversationFilter.all, UiText.all),
                    (_ConversationFilter.unread, UiText.unread),
                    (_ConversationFilter.agents, UiText.agents),
                  ])
                    Flexible(
                      child: ManagerSegment(
                        label: context.l10n(label),
                        selected: _filter == filter,
                        onPressed: () => setState(() => _filter = filter),
                      ),
                    ),
                ],
              ),
            ),
            Expanded(
              child: ListView.builder(
                padding: const EdgeInsets.only(top: 3),
                itemCount: conversationRows.isEmpty && agentRows.isEmpty
                    ? 1
                    : (showAgents ? 0 : conversationRows.length) +
                          agentRows.length,
                itemBuilder: (context, index) {
                  if (conversationRows.isEmpty && agentRows.isEmpty) {
                    return _MutedLine(
                      context.l10n(
                        query.isNotEmpty ||
                                _filter == _ConversationFilter.unread
                            ? UiText.noMatchingConversations
                            : showAgents
                            ? UiText.noAgents
                            : UiText.noConversations,
                      ),
                    );
                  }
                  if (!showAgents && index < conversationRows.length) {
                    final conversation = conversationRows[index];
                    final agent = agents[conversation.agentId];
                    final active =
                        conversation.id == controller.activeConversationId;
                    final running = active
                        ? controller.isStreaming
                        : conversation.activeRunId != null;
                    return FutureBuilder<String?>(
                      key: ValueKey('conversation-preview-${conversation.id}'),
                      future: _loadPreview(conversation, active),
                      builder: (context, snapshot) => _ConversationEntry(
                        key: ValueKey('conversation-${conversation.id}'),
                        title: conversation.title,
                        subtitle:
                            controller.conversationPreview(conversation.id) ??
                            snapshot.data ??
                            agent?.name ??
                            '',
                        avatar: _avatar(
                          controller,
                          agent,
                          36,
                          presence: running
                              ? AgentPresence.working
                              : _presence(controller, agent),
                        ),
                        stamp: _dateStamp(
                          context,
                          controller.now(),
                          conversation.updatedAt,
                          recent: true,
                        ),
                        selected: active,
                        onTap: () =>
                            controller.selectConversation(conversation.id),
                      ),
                    );
                  }
                  final agent =
                      agentRows[index -
                          (showAgents ? 0 : conversationRows.length)];
                  final provider = controller.providerFor(agent.providerId);
                  return _ConversationEntry(
                    key: ValueKey('agent-${agent.id}'),
                    title: agent.name,
                    subtitle: agent.description.isNotEmpty
                        ? agent.description
                        : provider == null
                        ? agent.role
                        : _providerLabel(context, provider),
                    avatar: _avatar(
                      controller,
                      agent,
                      36,
                      presence: _presence(controller, agent),
                    ),
                    stamp: _dateStamp(
                      context,
                      controller.now(),
                      agent.updatedAt,
                      recent: true,
                    ),
                    selected:
                        agent.id == controller.activeAgentId &&
                        (showAgents || controller.activeConversationId == null),
                    onTap: () => controller.selectAgent(agent.id),
                  );
                },
              ),
            ),
            if (mobile) search,
            if (!mobile)
              Container(
                padding: const EdgeInsets.fromLTRB(5, 7, 0, 0),
                decoration: BoxDecoration(
                  border: Border(
                    top: BorderSide(
                      color: theme.isDark
                          ? const Color(0xFF28282A)
                          : theme.border,
                    ),
                  ),
                ),
                child: Row(
                  children: [
                    Expanded(child: _ConnectionBadge(controller: controller)),
                    IconButton(
                      tooltip: context.l10n(UiText.settings),
                      onPressed: () => controller.setTab(WorkspaceTab.settings),
                      icon: const Icon(Icons.settings_outlined),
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

String _dateStamp(
  BuildContext context,
  DateTime now,
  String value, {
  bool recent = false,
}) {
  final date = DateTime.tryParse(value)?.toLocal();
  if (date == null) return '';
  final today = DateUtils.dateOnly(now.toLocal());
  if (recent &&
      DateUtils.isSameDay(today, date) &&
      !date.isAfter(now) &&
      now.difference(date) < const Duration(minutes: 1)) {
    return context.l10n(UiText.justNow);
  }
  if (DateUtils.isSameDay(today, date)) return context.l10n(UiText.today);
  if (DateUtils.isSameDay(DateUtils.addDaysToDate(today, -1), date)) {
    return context.l10n(UiText.yesterday);
  }
  return MaterialLocalizations.of(context).formatShortDate(date);
}

class _ConversationEntry extends StatelessWidget {
  const _ConversationEntry({
    super.key,
    required this.title,
    required this.subtitle,
    required this.avatar,
    required this.stamp,
    required this.selected,
    required this.onTap,
  });

  final String title;
  final String subtitle;
  final AgentAvatar avatar;
  final String stamp;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final shape = BorderRadius.circular(8);
    return Padding(
      padding: const EdgeInsets.only(bottom: 3),
      child: Semantics(
        selected: selected,
        child: Material(
          color: selected ? theme.sidebarSelection : Colors.transparent,
          borderRadius: shape,
          child: InkWell(
            onTap: onTap,
            borderRadius: shape,
            child: SizedBox(
              height: 62,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 8),
                child: Row(
                  spacing: 10,
                  children: [
                    avatar,
                    Expanded(
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Row(
                            spacing: 6,
                            children: [
                              Expanded(
                                child: Text(
                                  title,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: theme.heading.copyWith(fontSize: 14),
                                ),
                              ),
                              if (stamp.isNotEmpty)
                                Text(
                                  stamp,
                                  style: theme.meta.copyWith(fontSize: 11),
                                ),
                            ],
                          ),
                          if (subtitle.isNotEmpty)
                            Text(
                              subtitle,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: theme.meta,
                            ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _SectionLabel extends StatelessWidget {
  const _SectionLabel({required this.label});

  final String label;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.fromLTRB(8, 7, 8, 7),
    child: Text(
      label,
      style: EntraTheme.of(context).meta.copyWith(fontWeight: FontWeight.w600),
    ),
  );
}

class _MutedLine extends StatelessWidget {
  const _MutedLine(this.label);

  final String label;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
    child: Text(label, style: EntraTheme.of(context).meta),
  );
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
  const _ConversationPane({
    super.key,
    required this.controller,
    required this.desktop,
    required this.drafts,
    required this.onContext,
  });

  final WorkspaceController controller;
  final bool desktop;
  final Map<String, _ChatDraft> drafts;
  final VoidCallback onContext;

  @override
  State<_ConversationPane> createState() => _ConversationPaneState();
}

class _ConversationPaneState extends State<_ConversationPane> {
  final _scroll = ScrollController();
  (Key?, int, int, int)? _lastContent;
  String? _scrollConversation;

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  WorkspaceController get controller => widget.controller;

  @override
  Widget build(BuildContext context) {
    final conversation = controller.activeConversation;
    final agent = controller.activeAgent;
    final messages = controller.messages;
    final liveRunId = controller.activeRunId;
    final replay = controller.replayGeneration;
    Key runKey(String? runId) =>
        ValueKey((replay, conversation?.id, 'run', runId));
    final presence = _presence(controller, agent, activeRun: true);
    final latestReply = messages.reversed
        .where((message) => message.role == 'assistant')
        .firstOrNull;
    final memories = controller.activeMemories;
    final entries = <({Key key, Widget child})>[
      for (final (index, message) in messages.indexed)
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
                if (index == 0 ||
                    !DateUtils.isSameDay(
                      DateTime.tryParse(messages[index - 1].createdAt)
                          ?.toLocal(),
                      DateTime.tryParse(message.createdAt)?.toLocal(),
                    ))
                  _DayDivider(
                    _dateStamp(
                      context,
                      controller.now(),
                      message.createdAt,
                    ).replaceFirst(RegExp(r'^$'), context.l10n(UiText.today)),
                  ),
                MessageCard(
                  key: const ValueKey('message-card'),
                  message: message,
                  author: message.role == 'assistant' ? agent?.name : null,
                  avatar: message.role == 'assistant'
                      ? _avatar(controller, agent, 29)
                      : null,
                  activeMemories:
                      !controller.isStreaming && message.id == latestReply?.id
                      ? memories
                      : const [],
                  onOpenMemory: () => controller.setTab(WorkspaceTab.memory),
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
              if (messages.isEmpty) _DayDivider(context.l10n(UiText.today)),
              MessageCard(
                key: const ValueKey('message-card'),
                streaming: true,
                avatar: _avatar(controller, agent, 29, presence: presence),
                animateTyping:
                    controller.animateTyping && !controller.reducedMotion,
                animateTools:
                    controller.animateTools && !controller.reducedMotion,
                activeMemories: memories,
                onOpenMemory: () => controller.setTab(WorkspaceTab.memory),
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

    final newestContent = (
      entries.lastOrNull?.key,
      controller.streamingContent.length,
      controller.streamingA2uiSurfaces.length,
      controller.traceSteps.length,
    );
    if (_lastContent != newestContent) {
      final atEnd =
          !_scroll.hasClients ||
          _scroll.position.extentAfter < 90 ||
          _scrollConversation != conversation?.id;
      _lastContent = newestContent;
      _scrollConversation = conversation?.id;
      if (atEnd) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && _scroll.hasClients && _lastContent == newestContent) {
            _scroll.jumpTo(_scroll.position.maxScrollExtent);
          }
        });
      }
    }

    return PopScope(
      canPop: widget.desktop,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && !widget.desktop) controller.showMobileList();
      },
      child: Column(
        key: const ValueKey('workspace-conversation'),
        children: [
          _ChatHeader(
            controller: controller,
            desktop: widget.desktop,
            onContext: widget.onContext,
          ),
          Expanded(
            child: entries.isEmpty
                ? _ConversationEmpty(
                    loading:
                        controller.loadingMessages ||
                        (controller.refreshing && agent == null),
                    avatar: _avatar(controller, agent, 59),
                  )
                : LayoutBuilder(
                    builder: (context, constraints) {
                      final inset = ((constraints.maxWidth - 820) / 2).clamp(
                        widget.desktop ? 24.0 : 12.0,
                        double.infinity,
                      );
                      final indices = {
                        for (final (index, entry) in entries.indexed)
                          entry.key: index,
                      };
                      return ListView.builder(
                        key: PageStorageKey(
                          conversation?.id ?? 'new-conversation',
                        ),
                        controller: _scroll,
                        padding: EdgeInsets.fromLTRB(
                          inset,
                          widget.desktop ? 24 : 15,
                          inset,
                          8,
                        ),
                        itemCount: entries.length,
                        findChildIndexCallback: (key) => indices[key],
                        itemBuilder: (context, index) {
                          final entry = entries[index];
                          return Padding(
                            key: entry.key,
                            padding: const EdgeInsets.only(bottom: 17),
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
            drafts: widget.drafts,
            desktop: widget.desktop,
          ),
        ],
      ),
    );
  }
}

enum _ChatAction { newConversation, switchAgent, context, providers }

class _ChatHeader extends StatelessWidget {
  const _ChatHeader({
    required this.controller,
    required this.desktop,
    required this.onContext,
  });

  final WorkspaceController controller;
  final bool desktop;
  final VoidCallback onContext;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final agent = controller.activeAgent;
    final provider = controller.providerFor(agent?.providerId);
    final presence = _presence(controller, agent, activeRun: true);
    final providerName = provider == null
        ? null
        : _providerLabel(context, provider);
    final status = context.l10n(switch (presence) {
      AgentPresence.offline => UiText.offline,
      AgentPresence.waiting => UiText.waitingApproval,
      AgentPresence.thinking || AgentPresence.working => UiText.agentWorking,
      AgentPresence.idle => UiText.agentOnline,
    });
    return Container(
      key: const ValueKey('workspace-chat-header'),
      height: desktop ? 58 : 51,
      padding: EdgeInsets.symmetric(horizontal: desktop ? 20 : 10),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: theme.border)),
      ),
      child: Row(
        spacing: 8,
        children: [
          if (!desktop)
            IconButton(
              onPressed: controller.showMobileList,
              tooltip: context.l10n(UiText.backToConversations),
              icon: const Icon(Icons.arrow_back),
            ),
          _avatar(controller, agent, 29, presence: presence),
          Expanded(
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  agent?.name ?? 'ENTRA',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: theme.heading.copyWith(height: 1.15),
                ),
                if (desktop)
                  Row(
                    spacing: 4,
                    children: [
                      Icon(
                        Icons.circle,
                        size: 5,
                        color: switch (presence) {
                          AgentPresence.idle => theme.accent,
                          AgentPresence.offline => theme.textMuted,
                          _ => theme.orangeLabel,
                        },
                      ),
                      Expanded(
                        child: Text(
                          [status, ?providerName].join(' · '),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: theme.meta.copyWith(fontSize: 11),
                        ),
                      ),
                    ],
                  ),
              ],
            ),
          ),
          if (desktop && providerName != null)
            ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 112),
              child: OutlinedButton(
                onPressed: () => _showAgentSwitcher(context, controller),
                style: OutlinedButton.styleFrom(
                  minimumSize: const Size(0, 28),
                  padding: const EdgeInsets.symmetric(horizontal: 8),
                  textStyle: theme.meta,
                ),
                child: Text(
                  providerName,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ),
          PopupMenuButton<_ChatAction>(
            tooltip: context.l10n(UiText.chatActions),
            icon: const Icon(Icons.more_horiz, size: 20),
            onSelected: (action) {
              switch (action) {
                case _ChatAction.newConversation:
                  controller.newConversation();
                case _ChatAction.switchAgent:
                  _showAgentSwitcher(context, controller);
                case _ChatAction.context:
                  onContext();
                case _ChatAction.providers:
                  controller.setTab(WorkspaceTab.providers);
              }
            },
            itemBuilder: (context) => [
              PopupMenuItem(
                value: _ChatAction.newConversation,
                enabled: agent != null,
                child: Text(context.l10n(UiText.newConversation)),
              ),
              PopupMenuItem(
                value: _ChatAction.switchAgent,
                child: Text(context.l10n(UiText.switchAgent)),
              ),
              PopupMenuItem(
                value: _ChatAction.context,
                child: Text(
                  context.l10n(
                    desktop && controller.rightPanelOpen
                        ? UiText.collapseContext
                        : UiText.openContext,
                  ),
                ),
              ),
              PopupMenuItem(
                value: _ChatAction.providers,
                child: Text(
                  context.l10n(UiText.openTab, [
                    context.l10n(UiText.providers),
                  ]),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

Future<void> _showAgentSwitcher(
  BuildContext context,
  WorkspaceController controller,
) => showDialog<void>(
  context: context,
  builder: (dialogContext) => SimpleDialog(
    title: Text(context.l10n(UiText.switchAgent)),
    children: [
      if (controller.agents.isEmpty) _MutedLine(context.l10n(UiText.noAgents)),
      for (final agent in controller.agents)
        ListTile(
          leading: _avatar(controller, agent, 36),
          title: Text(agent.name),
          subtitle: Text(
            [
              if (controller.providerFor(agent.providerId) case final provider?)
                _providerLabel(context, provider),
              ?agent.modelName,
            ].join(' · '),
          ),
          trailing: agent.id == controller.activeAgentId
              ? const Icon(Icons.check)
              : null,
          onTap: () {
            Navigator.pop(dialogContext);
            if (agent.id != controller.activeAgentId) {
              controller.selectAgent(agent.id);
            }
          },
        ),
      Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
        child: OutlinedButton(
          onPressed: () {
            Navigator.pop(dialogContext);
            controller.setTab(WorkspaceTab.providers);
          },
          child: Text(context.l10n(UiText.manageProviders)),
        ),
      ),
    ],
  ),
);

class _DayDivider extends StatelessWidget {
  const _DayDivider(this.label);

  final String label;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 23),
      child: Row(
        spacing: 14,
        children: [
          Expanded(child: Divider(color: theme.dayBorder, height: 1)),
          Text(label, style: theme.meta),
          Expanded(child: Divider(color: theme.dayBorder, height: 1)),
        ],
      ),
    );
  }
}

class _ConversationEmpty extends StatelessWidget {
  const _ConversationEmpty({required this.loading, required this.avatar});

  final bool loading;
  final AgentAvatar avatar;

  @override
  Widget build(BuildContext context) {
    if (loading) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    final theme = EntraTheme.of(context);
    return LayoutBuilder(
      builder: (context, constraints) => Align(
        alignment: Alignment.topCenter,
        child: SingleChildScrollView(
          padding: EdgeInsets.fromLTRB(
            18,
            (MediaQuery.sizeOf(context).height * .12)
                .clamp(40.0, 115.0)
                .clamp(0.0, constraints.maxHeight / 3),
            18,
            20,
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              avatar,
              const SizedBox(height: 15),
              Text(
                context.l10n(UiText.welcome),
                style: theme.pageTitle,
                textAlign: TextAlign.center,
              ),
              const SizedBox(height: 8),
              Text(
                context.l10n(UiText.welcomeDetail),
                style: theme.body.copyWith(color: theme.textMuted),
                textAlign: TextAlign.center,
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

typedef _ChatDraft = ({String text, TextAttachment? attachment});

class _Composer extends StatefulWidget {
  const _Composer({
    required this.controller,
    required this.draftKey,
    required this.drafts,
    required this.desktop,
  });

  final WorkspaceController controller;
  final String draftKey;
  final Map<String, _ChatDraft> drafts;
  final bool desktop;

  @override
  State<_Composer> createState() => _ComposerState();
}

class _ComposerState extends State<_Composer> {
  late final _input = TextEditingController(
    text: widget.drafts[widget.draftKey]?.text,
  );
  final _focus = FocusNode();

  TextAttachment? get _attachment => widget.drafts[widget.draftKey]?.attachment;

  @override
  void didUpdateWidget(covariant _Composer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.draftKey != widget.draftKey) {
      _input.text = widget.drafts[widget.draftKey]?.text ?? '';
    }
  }

  void _saveDraft(String text, TextAttachment? attachment) {
    if (text.isEmpty && attachment == null) {
      widget.drafts.remove(widget.draftKey);
    } else {
      widget.drafts[widget.draftKey] = (text: text, attachment: attachment);
    }
  }

  Future<void> _pickSkill() async {
    final controller = widget.controller;
    final agentId = controller.activeAgentId;
    final key = widget.draftKey;
    unawaited(controller.refreshSkills());
    final skill = await showDialog<SkillModel>(
      context: context,
      builder: (dialogContext) => SimpleDialog(
        title: Text(dialogContext.l10n(UiText.chooseSkill)),
        children: [
          ListenableBuilder(
            listenable: controller,
            builder: (context, _) {
              final agent = controller.activeAgent;
              final skills = controller.skills.where(
                (skill) =>
                    skill.installedAgentIds.contains(agentId) ||
                    (skill.validationStatus == 'verified' &&
                        (agent?.skillScopes.contains(skill.scope) ?? false) &&
                        switch (skill.scope) {
                          'agent.private' => skill.ownerId == agentId,
                          'project.shared' =>
                            skill.ownerId == controller.activeProjectId,
                          _ => true,
                        }),
              );
              return Column(
                children: [
                  if (controller.loadingSkills) const LinearProgressIndicator(),
                  if (controller.skillError case final error?)
                    _MutedLine(context.l10n.error(error))
                  else if (skills.isEmpty && !controller.loadingSkills)
                    _MutedLine(context.l10n(UiText.noSkills)),
                  for (final skill in skills)
                    ListTile(
                      leading: ManagerIconWell(Icons.auto_awesome_outlined),
                      title: Text(skill.name),
                      subtitle: skill.description.isEmpty
                          ? null
                          : Text(skill.description),
                      onTap: () => Navigator.pop(dialogContext, skill),
                    ),
                ],
              );
            },
          ),
        ],
      ),
    );
    if (!mounted || skill == null || widget.draftKey != key) return;
    _insertText('@${skill.slug} ');
    _focus.requestFocus();
  }

  void _insertText(String insertion) {
    final selection = _input.selection;
    final start = selection.isValid ? selection.start : _input.text.length;
    final end = selection.isValid ? selection.end : start;
    final text = _input.text.replaceRange(start, end, insertion);
    _input.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: start + insertion.length),
    );
    _saveDraft(text, _attachment);
  }

  Future<void> _attach() async {
    final key = widget.draftKey;
    final attachment = await showTextAttachment(
      context,
      attachment: _attachment,
    );
    if (!mounted || attachment == null || widget.draftKey != key) return;
    setState(() => _saveDraft(_input.text, attachment));
  }

  bool get _canSend {
    final controller = widget.controller;
    return controller.connection == EntraConnection.connected &&
        controller.activeAgentId != null &&
        !controller.isStreaming &&
        !controller.isSending &&
        !controller.creating &&
        (_input.text.trim().isNotEmpty || _attachment != null);
  }

  Future<void> _send() async {
    if (!_canSend) return;
    final drafts = widget.drafts;
    final key = widget.draftKey;
    final draft = (text: _input.text, attachment: _attachment);
    final content = [
      if (draft.text.trim().isNotEmpty) draft.text,
      if (draft.attachment case final attachment?)
        '[${attachment.name}]\n${attachment.text}',
    ].join('\n\n');
    final result = await widget.controller.sendPrompt(content);

    if (result.accepted) {
      if (drafts[key] == draft) {
        drafts.remove(key);
        if (mounted && key == widget.draftKey && _input.text == draft.text) {
          setState(_input.clear);
        }
      }
    } else if (result.conversationId case final String id
        when key.startsWith('new-')) {
      // A failed first prompt can leave a newly created conversation to retry in.
      if (drafts[key] == draft) drafts.remove(key);
      final retryDraft = drafts.putIfAbsent(id, () => draft);
      if (mounted && widget.draftKey == id && _input.text.isEmpty) {
        setState(() => _input.text = retryDraft.text);
      }
    }
  }

  KeyEventResult _onKey(FocusNode node, KeyEvent event) {
    final keyboard = HardwareKeyboard.instance;
    if (event.logicalKey != LogicalKeyboardKey.enter &&
        event.logicalKey != LogicalKeyboardKey.numpadEnter) {
      return KeyEventResult.ignored;
    }
    if (_input.value.isComposingRangeValid &&
        !_input.value.composing.isCollapsed) {
      return KeyEventResult.ignored;
    }
    if (keyboard.isShiftPressed &&
        (event is KeyDownEvent || event is KeyRepeatEvent)) {
      _insertText('\n');
    } else if (event is KeyDownEvent) {
      unawaited(_send());
    }
    return KeyEventResult.handled;
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    final theme = EntraTheme.of(context);
    final online = controller.connection == EntraConnection.connected;
    final agent = controller.activeAgent;
    final agentName = agent?.name;
    final provider = controller.providerFor(agent?.providerId);
    final model =
        agent?.modelName ??
        (provider == null ? null : _providerLabel(context, provider));
    return SafeArea(
      top: false,
      minimum: EdgeInsets.fromLTRB(
        widget.desktop ? 24 : 12,
        9,
        widget.desktop ? 24 : 12,
        10,
      ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 820),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            ListenableBuilder(
              listenable: _focus,
              builder: (context, child) => DecoratedBox(
                key: const ValueKey('workspace-composer-box'),
                decoration: BoxDecoration(
                  color: theme.bgComposer,
                  borderRadius: BorderRadius.circular(13),
                  border: Border.all(
                    color: _focus.hasFocus
                        ? (theme.isDark
                              ? const Color(0xFF6D5546)
                              : theme.orangeLabel)
                        : theme.composerBorder,
                  ),
                  boxShadow: const [
                    BoxShadow(
                      color: Color(0x22000000),
                      blurRadius: 16,
                      offset: Offset(0, 4),
                    ),
                  ],
                ),
                child: child,
              ),
              child: Padding(
                padding: const EdgeInsets.fromLTRB(10, 8, 10, 8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Focus(
                      onKeyEvent: _onKey,
                      child: TextField(
                        key: const ValueKey('workspace-composer'),
                        controller: _input,
                        focusNode: _focus,
                        enabled: agentName != null,
                        onChanged: (value) => _saveDraft(value, _attachment),
                        minLines: 1,
                        maxLines: 5,
                        keyboardType: TextInputType.multiline,
                        textInputAction: TextInputAction.send,
                        onSubmitted: (_) => _send(),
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
                          contentPadding: const EdgeInsets.fromLTRB(
                            3,
                            6,
                            3,
                            10,
                          ),
                        ),
                        style: theme.body.copyWith(fontSize: 14),
                      ),
                    ),
                    LayoutBuilder(
                      builder: (context, constraints) {
                        final reserved = _attachment == null ? 43.0 : 72.0;
                        final tagWidth = ((constraints.maxWidth - reserved) / 3)
                            .clamp(0.0, 150.0);
                        return Row(
                          spacing: 3,
                          children: [
                            ConstrainedBox(
                              constraints: BoxConstraints(maxWidth: tagWidth),
                              child: _ComposerTag(
                                icon: Icons.build_outlined,
                                label: context.l10n(UiText.composerSkill),
                                onPressed: agent != null ? _pickSkill : null,
                              ),
                            ),
                            ConstrainedBox(
                              constraints: BoxConstraints(maxWidth: tagWidth),
                              child: _ComposerTag(
                                icon: Icons.auto_awesome_outlined,
                                label: model ?? context.l10n(UiText.model),
                                tooltip: context.l10n(UiText.switchAgent),
                                onPressed: () =>
                                    _showAgentSwitcher(context, controller),
                              ),
                            ),
                            ConstrainedBox(
                              constraints: BoxConstraints(maxWidth: tagWidth),
                              child: _ComposerTag(
                                icon: Icons.attach_file,
                                label:
                                    _attachment?.name ??
                                    context.l10n(UiText.attachment),
                                tooltip: context.l10n(UiText.attachment),
                                onPressed: agent != null ? _attach : null,
                              ),
                            ),
                            if (_attachment != null)
                              IconButton(
                                tooltip: context.l10n(UiText.delete),
                                onPressed: () => setState(
                                  () => _saveDraft(_input.text, null),
                                ),
                                style: IconButton.styleFrom(
                                  minimumSize: const Size.square(26),
                                  padding: EdgeInsets.zero,
                                ),
                                icon: const Icon(Icons.close, size: 15),
                              ),
                            const Spacer(),
                            ValueListenableBuilder(
                              valueListenable: _input,
                              builder: (context, value, _) => SizedBox.square(
                                dimension: 31,
                                child: IconButton.filled(
                                  key: const ValueKey('workspace-send'),
                                  style:
                                      IconButton.styleFrom(
                                        backgroundColor: theme.accentOrange,
                                        foregroundColor: theme.accentOrangeText,
                                        disabledBackgroundColor:
                                            theme.accentOrange,
                                        disabledForegroundColor:
                                            theme.accentOrangeText,
                                        padding: EdgeInsets.zero,
                                        minimumSize: Size.zero,
                                        shape: RoundedRectangleBorder(
                                          borderRadius: BorderRadius.circular(
                                            9,
                                          ),
                                        ),
                                      ).copyWith(
                                        backgroundColor:
                                            WidgetStateProperty.resolveWith(
                                              (states) =>
                                                  states.contains(
                                                        WidgetState.hovered,
                                                      ) &&
                                                      !states.contains(
                                                        WidgetState.disabled,
                                                      )
                                                  ? theme.accentOrangeHover
                                                  : theme.accentOrange,
                                            ),
                                      ),
                                  tooltip: context.l10n(
                                    controller.isStreaming
                                        ? UiText.stopResponse
                                        : UiText.sendMessage,
                                  ),
                                  onPressed: controller.isStreaming
                                      ? online && !controller.isCancelling
                                            ? controller.cancelRun
                                            : null
                                      : _canSend
                                      ? _send
                                      : null,
                                  icon: Icon(
                                    controller.isStreaming
                                        ? Icons.stop_rounded
                                        : Icons.arrow_upward,
                                    size: 17,
                                  ),
                                ),
                              ),
                            ),
                          ],
                        );
                      },
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 7),
            Text(
              context.l10n(UiText.composerHint),
              textAlign: TextAlign.center,
              style: theme.meta.copyWith(fontSize: 11),
            ),
          ],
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

class _ComposerTag extends StatelessWidget {
  const _ComposerTag({
    required this.icon,
    required this.label,
    required this.onPressed,
    this.tooltip,
  });

  final IconData icon;
  final String label;
  final VoidCallback? onPressed;
  final String? tooltip;

  @override
  Widget build(BuildContext context) => Tooltip(
    message: tooltip ?? label,
    child: TextButton(
      onPressed: onPressed,
      style: TextButton.styleFrom(
        minimumSize: const Size(0, 30),
        padding: const EdgeInsets.symmetric(horizontal: 5),
        textStyle: EntraTheme.of(context).meta,
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        spacing: 4,
        children: [
          Icon(icon, size: 15),
          Flexible(
            child: Text(label, maxLines: 1, overflow: TextOverflow.ellipsis),
          ),
        ],
      ),
    ),
  );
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
    if (tab == WorkspaceTab.settings) {
      return SettingsView(key: key, controller: controller);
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
