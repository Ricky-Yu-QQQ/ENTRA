import 'dart:async';

import 'package:flutter/cupertino.dart' show CupertinoIcons;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../services/entra_api_client.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'agent_profile_view.dart';
import 'assistant_chat_view.dart';
import 'channels_view.dart';
import 'devices_view.dart';
import 'dream_view.dart';
import 'memory_view.dart';
import 'outcomes_view.dart';
import 'providers_view.dart';
import 'skills_view.dart';
import 'settings_view.dart';
import 'tasks_view.dart';
import 'usage_view.dart';
import 'widgets/command_palette.dart';
import 'widgets/chat_layout.dart';
import 'widgets/entra_brand.dart';
import 'widgets/text_attachment.dart';
import 'widgets/v3_side_nav.dart';
import 'widgets/workspace_manager.dart';
import 'widgets/message_card.dart';
import 'widgets/trace_waterfall.dart';

String _providerLabel(BuildContext context, ProviderProfile provider) =>
    switch (provider.kind) {
      'simulated' => context.l10n(UiText.simulated),
      'codex-app-server' => 'Codex',
      'grok-acp' => 'Grok',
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
  bool _workspacePanelOpen = false;
  final _scheduleAnchors = {
    for (final section in ScheduleSection.values) section: GlobalKey(),
  };
  ScheduleSection _scheduleSection = ScheduleSection.agenda;

  void _openScheduleSection(ScheduleSection section) {
    setState(() => _scheduleSection = section);
    controller.setTab(WorkspaceTab.outcomes);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _scheduleSection != section) return;
      final anchor = _scheduleAnchors[section]?.currentContext;
      if (anchor != null) {
        unawaited(
          Scrollable.ensureVisible(
            anchor,
            duration:
                controller.animateTransitions &&
                    !controller.reducedMotion &&
                    !MediaQuery.disableAnimationsOf(anchor)
                ? const Duration(milliseconds: 180)
                : Duration.zero,
            curve: Curves.easeOut,
          ),
        );
      }
    });
  }

  WorkspaceController get controller => widget.controller;

  Future<void> _showPalette(BuildContext context, [String query = '']) async {
    if (_paletteOpen) return;
    _paletteOpen = true;
    try {
      await CommandPalette.show(
        context,
        [
          if (controller.activeAgentId != null)
            CommandPaletteEntry(
              label: context.l10n(_newConversationLabel(controller)),
              category: context.l10n(UiText.command),
              icon: Icons.add,
              onSelected: () => _startConversation(context, controller),
            ),
          for (final agent in controller.agents)
            CommandPaletteEntry(
              label: agent.name,
              category: context.l10n(UiText.agent),
              keywords:
                  '${agent.role} ${controller.providerFor(agent.providerId)?.name ?? ''}',
              icon: Icons.smart_toy_outlined,
              leading: _avatar(
                controller,
                agent,
                30,
                presence: _presence(controller, agent),
              ),
              subtitle: EntraStatusBadge(_presence(controller, agent)),
              trailing: controller.providerFor(agent.providerId)?.name,
              trailingIcon: ProviderGlyph(
                controller.providerFor(agent.providerId)?.kind,
                size: 13,
              ),
              onSelected: () => controller.selectAgent(agent.id),
            ),
          for (final conversation in controller.conversations)
            if (controller.threadFor(conversation.id)?.kind != 'main')
              CommandPaletteEntry(
                label: conversation.title,
                category: context.l10n(UiText.conversation),
                icon: controller.threadFor(conversation.id)?.kind == 'side'
                    ? Icons.account_tree_outlined
                    : Icons.chat_bubble_outline,
                trailing: _dateStamp(
                  context,
                  controller.now(),
                  conversation.updatedAt,
                  recent: true,
                ),
                onSelected: () =>
                    controller.selectConversation(conversation.id),
              ),
          CommandPaletteEntry(
            label: context.l10n(UiText.newAgent),
            category: context.l10n(UiText.command),
            icon: Icons.person_add_alt_outlined,
            onSelected: () => _showNewAgent(context, controller),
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
        ],
        query: query,
        animate: controller.animateTransitions && !controller.reducedMotion,
      );
    } finally {
      _paletteOpen = false;
    }
  }

  Future<void> _showWorkspacePanel(
    BuildContext context, {
    required Alignment alignment,
    required String barrierLabel,
    required WidgetBuilder builder,
    bool animate = false,
  }) async {
    if (_workspacePanelOpen) return;
    _workspacePanelOpen = true;
    try {
      await showGeneralDialog<void>(
        context: context,
        barrierLabel: barrierLabel,
        barrierDismissible: true,
        barrierColor: const Color(0x99000000),
        transitionDuration: animate ? workspacePanelDuration : Duration.zero,
        pageBuilder: (context, _, _) => Align(
          alignment: alignment,
          child: ListenableBuilder(
            listenable: controller,
            builder: (context, _) => builder(context),
          ),
        ),
        transitionBuilder: (context, animation, _, child) {
          if (!animate) return child;
          final progress = animation.drive(
            CurveTween(curve: workspacePanelCurve),
          );
          return FadeTransition(
            opacity: progress,
            child: AnimatedBuilder(
              animation: progress,
              builder: (context, child) => Transform.translate(
                offset: Offset(alignment.x * 6 * (1 - progress.value), 0),
                child: child,
              ),
              child: child,
            ),
          );
        },
      );
    } finally {
      _workspacePanelOpen = false;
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
        final profile = controller.showingAgentProfile
            ? controller.profileAgent
            : null;
        final mobileList = !desktop && chat && controller.mobileShowingList;
        final animate =
            controller.animateTransitions &&
            !controller.reducedMotion &&
            !MediaQuery.disableAnimationsOf(context);
        Future<void> switchRunner(BuildContext anchor, AgentModel agent) async {
          final workspace = controller;
          final result = await _showRunnerSwitcher(anchor, workspace, agent);
          if (!mounted ||
              workspace != controller ||
              result == null ||
              result.generation != controller.workspaceGeneration) {
            return;
          }
          if (result.summary.isNotEmpty) {
            final key = 'new-${result.agentId}';
            final previous = _drafts[key];
            _drafts[key] = (
              text: [
                if (previous != null && previous.text.isNotEmpty) previous.text,
                result.summary,
              ].join('\n\n'),
              attachment: previous?.attachment,
            );
          }
          controller.selectAgent(result.agentId, fresh: true);
        }

        final theme = EntraTheme.of(context);
        Widget contextDrawer() => Drawer(
          backgroundColor: theme.bgSidebar,
          shape: const RoundedRectangleBorder(),
          child: SafeArea(child: _ContextPanel(controller: controller)),
        );
        void showContext() {
          if (desktop) {
            controller.toggleRightPanel();
          } else if (animate) {
            _scaffold.currentState?.openEndDrawer();
          } else {
            _showWorkspacePanel(
              context,
              alignment: Alignment.centerRight,
              barrierLabel: context.l10n(UiText.collapseContext),
              builder: (_) => contextDrawer(),
            );
          }
        }

        void showNavigation() {
          _showWorkspacePanel(
            context,
            alignment: Alignment.centerLeft,
            barrierLabel: context.l10n(UiText.closeNavigation),
            animate: animate,
            builder: (dialogContext) => _NavigationDrawer(
              controller: controller,
              onSchedule: _openScheduleSection,
              onClose: () => Navigator.of(dialogContext).pop(),
            ),
          );
        }

        final sidebarWidth = constraints.maxWidth < 1000
            ? 236.0
            : EntraTheme.chatSidebarWidth;
        final showSignIn =
            chat &&
            profile == null &&
            controller.activeAgent == null &&
            controller.error != null &&
            _isAuthError(controller.error!);
        final workspace = Row(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (desktop && chat)
              SizedBox(
                width: sidebarWidth,
                child: _ConversationList(
                  key: listKey,
                  controller: controller,
                  onSearch: (query) => _showPalette(context, query),
                ),
              ),
            if (desktop && !chat)
              ..._secondaryNavigation(
                context,
                controller,
                scheduleSection: _scheduleSection,
                onSchedule: _openScheduleSection,
              ),
            Expanded(
              child: Column(
                children: [
                  if (controller.error case final String error when !showSignIn)
                    _ErrorBar(
                      error: error,
                      onRetry: controller.refresh,
                      onDismiss: controller.dismissError,
                      onSignInToken: _isAuthError(error)
                          ? controller.signInWithLocalToken
                          : null,
                    ),
                  Expanded(
                    child: TweenAnimationBuilder<double>(
                      key: ValueKey((
                        controller.activeTab,
                        mobileList,
                        profile?.id,
                      )),
                      tween: Tween(begin: animate ? .85 : 1, end: 1),
                      duration: animate
                          ? workspacePanelDuration
                          : Duration.zero,
                      curve: workspacePanelCurve,
                      builder: (context, opacity, child) =>
                          Opacity(opacity: opacity, child: child),
                      child: showSignIn
                          ? _ErrorBar(
                              error: controller.error!,
                              onRetry: controller.refresh,
                              onDismiss: controller.dismissError,
                              onSignInToken: controller.signInWithLocalToken,
                              centered: true,
                            )
                          : mobileList
                          ? _ConversationList(
                              key: listKey,
                              controller: controller,
                              onSearch: (query) => _showPalette(context, query),
                              onMenu: showNavigation,
                            )
                          : profile != null
                          ? Builder(
                              builder: (context) => AgentProfileView(
                                controller: controller,
                                agent: profile,
                                presence: _presence(
                                  controller,
                                  profile,
                                  activeRun:
                                      profile.id == controller.activeAgentId,
                                ),
                                desktop: desktop,
                                onSwitchRunner: () =>
                                    switchRunner(context, profile),
                              ),
                            )
                          : chat
                          ? _ConversationPane(
                              key: workspaceKey,
                              controller: controller,
                              desktop: desktop,
                              drafts: _drafts,
                              onContext: showContext,
                              onSwitchRunner: switchRunner,
                            )
                          : _WorkspacePage(
                              controller: controller,
                              desktop: desktop,
                              scheduleAnchors: _scheduleAnchors,
                            ),
                    ),
                  ),
                ],
              ),
            ),
            if (desktop && chat && profile == null && controller.rightPanelOpen)
              Container(
                width: constraints.maxWidth >= 1200 ? 340 : 252,
                decoration: BoxDecoration(
                  border: Border(left: BorderSide(color: theme.border)),
                ),
                child: TweenAnimationBuilder<double>(
                  tween: Tween(begin: animate ? .65 : 1, end: 1),
                  duration: animate
                      ? const Duration(milliseconds: 160)
                      : Duration.zero,
                  builder: (context, opacity, child) =>
                      Opacity(opacity: opacity, child: child),
                  child: _ContextPanel(controller: controller),
                ),
              ),
          ],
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
              backgroundColor: desktop ? theme.bgRail : theme.bgCanvas,
              endDrawer:
                  desktop || !chat || mobileList || profile != null || !animate
                  ? null
                  : contextDrawer(),
              body: SafeArea(
                bottom: false,
                child: Column(
                  children: [
                    if (desktop)
                      _TopBar(
                        controller: controller,
                        onTheme: () => _toggleTheme(context),
                        sidebarWidth: chat ? sidebarWidth : 250,
                        header: chat && profile == null
                            ? _ChatHeader(
                                controller: controller,
                                desktop: true,
                                onContext: showContext,
                                onSwitchRunner: switchRunner,
                              )
                            : null,
                        onContext: chat && profile == null ? showContext : null,
                      ),
                    if (!desktop && (!chat || showSignIn))
                      _MobilePageBar(
                        controller: controller,
                        label: context.l10n(
                          showSignIn
                              ? UiText.personalSpace
                              : controller.activeTab.title,
                        ),
                        showMenu: showSignIn,
                        onBack: showSignIn
                            ? showNavigation
                            : () => controller.setTab(
                                _mobileBackTab(controller.activeTab),
                              ),
                      ),
                    Expanded(
                      child: desktop
                          ? Row(
                              children: [
                                _GlobalRail(
                                  controller: controller,
                                  onSchedule: () => _openScheduleSection(
                                    ScheduleSection.agenda,
                                  ),
                                ),
                                Expanded(
                                  child: Padding(
                                    padding: const EdgeInsets.only(
                                      right: 4,
                                      bottom: 4,
                                    ),
                                    child: Container(
                                      decoration: BoxDecoration(
                                        color: theme.bgCanvas,
                                        borderRadius: BorderRadius.circular(14),
                                        border: Border.all(color: theme.border),
                                      ),
                                      clipBehavior: Clip.antiAlias,
                                      child: workspace,
                                    ),
                                  ),
                                ),
                              ],
                            )
                          : workspace,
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
    required this.sidebarWidth,
    this.header,
    this.onContext,
  });

  final WorkspaceController controller;
  final VoidCallback onTheme;
  final double sidebarWidth;
  final Widget? header;
  final VoidCallback? onContext;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return ColoredBox(
      color: theme.bgTopBar,
      child: SizedBox(
        key: const ValueKey('workspace-top-bar'),
        height: EntraTheme.toolbarHeight,
        child: Row(
          children: [
            SizedBox(
              width: EntraTheme.railWidth + sidebarWidth,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 14),
                child: Row(
                  spacing: 10,
                  children: [
                    const _Brand(),
                    Container(width: 1, height: 14, color: theme.borderStrong),
                    _ConnectionBadge(
                      controller: controller,
                      sequence: true,
                      iconOnly: true,
                    ),
                    Flexible(
                      child: _WorkspaceQuickActions(
                        controller: controller,
                        mobile: false,
                        onAgents: () => _showAgentSwitcher(context, controller),
                      ),
                    ),
                  ],
                ),
              ),
            ),
            Expanded(
              child:
                  header ??
                  Align(
                    alignment: Alignment.bottomLeft,
                    child: _WorkspaceTabLabel(
                      icon: Icon(controller.activeTab.icon, size: 15),
                      label:
                          controller.profileAgent?.name ??
                          context.l10n(_shellLabel(controller.activeTab)),
                    ),
                  ),
            ),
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
                icon: const Icon(Icons.vertical_split_outlined, size: 16),
              ),
            const SizedBox(width: 6),
          ],
        ),
      ),
    );
  }
}

class _WorkspaceTabLabel extends StatelessWidget {
  const _WorkspaceTabLabel({
    required this.icon,
    required this.label,
    this.onTap,
  });

  final Widget icon;
  final String label;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    const radius = BorderRadius.vertical(top: Radius.circular(9));
    return Material(
      color: theme.bgCanvas,
      borderRadius: radius,
      child: InkWell(
        borderRadius: radius,
        onTap: onTap,
        child: Container(
          height: 31,
          padding: const EdgeInsets.symmetric(horizontal: 10),
          child: Row(
            spacing: 6,
            mainAxisSize: MainAxisSize.min,
            children: [
              icon,
              Flexible(
                child: Text(
                  label,
                  style: theme.body.copyWith(fontWeight: FontWeight.w500),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
        ),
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
      EntraLogoMark(size: 16),
      Text(
        'ENTRA',
        style: TextStyle(
          fontWeight: FontWeight.w700,
          letterSpacing: 1.35,
          fontSize: 12,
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
        backgroundColor: Colors.transparent,
        side: BorderSide.none,
        padding: const EdgeInsets.symmetric(horizontal: 5),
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

UiText _shellLabel(WorkspaceTab tab) => switch (tab) {
  WorkspaceTab.chat => UiText.assistantTab,
  WorkspaceTab.outcomes => UiText.workflows,
  WorkspaceTab.devices => UiText.more,
  _ => tab.title,
};

const _primaryTabs = [
  WorkspaceTab.chat,
  WorkspaceTab.channels,
  WorkspaceTab.outcomes,
  WorkspaceTab.tasks,
  WorkspaceTab.usage,
  WorkspaceTab.memory,
  WorkspaceTab.devices,
];

bool _railActive(WorkspaceTab tab, WorkspaceTab active) =>
    tab == active ||
    tab == WorkspaceTab.memory &&
        (active == WorkspaceTab.dream || active == WorkspaceTab.skills) ||
    tab == WorkspaceTab.devices && active == WorkspaceTab.providers;

List<Widget> _secondaryNavigation(
  BuildContext context,
  WorkspaceController controller, {
  required ScheduleSection scheduleSection,
  required ValueChanged<ScheduleSection> onSchedule,
}) {
  final active = controller.activeTab;
  if (active == WorkspaceTab.tasks || active == WorkspaceTab.outcomes) {
    return [
      V3SideNav(
        title: context.l10n(UiText.tasks),
        groups: [
          V3SideNavGroup(
            items: [
              for (final (section, label, icon, count) in [
                (
                  ScheduleSection.agenda,
                  UiText.taskSchedule,
                  Icons.calendar_today_outlined,
                  null,
                ),
                (
                  ScheduleSection.routines,
                  UiText.recurringTasks,
                  Icons.repeat,
                  controller.routines.length,
                ),
                (
                  ScheduleSection.outcomes,
                  UiText.longTermGoals,
                  Icons.track_changes,
                  controller.outcomes.length,
                ),
              ])
                V3SideNavItem(
                  id: 'schedule-${section.name}',
                  label: context.l10n(label),
                  icon: icon,
                  count: count,
                  active:
                      active == WorkspaceTab.outcomes &&
                      scheduleSection == section,
                  onTap: () => onSchedule(section),
                ),
              V3SideNavItem(
                id: 'schedule-in-progress',
                label: context.l10n(UiText.inProgress),
                icon: WorkspaceTab.tasks.icon,
                count: controller.tasks
                    .where((task) => task.status == 'RUNNING')
                    .length,
                active: active == WorkspaceTab.tasks,
                onTap: () => controller.setTab(WorkspaceTab.tasks),
              ),
            ],
          ),
        ],
      ),
    ];
  }
  final library = _railActive(WorkspaceTab.memory, active);
  if (!library && !_railActive(WorkspaceTab.devices, active)) return [];
  V3SideNavItem item(
    WorkspaceTab tab, {
    UiText? label,
    int? count,
    int? reviewCount,
  }) => V3SideNavItem(
    id: tab.name,
    controlKey:
        tab == WorkspaceTab.dream ||
            tab == WorkspaceTab.skills ||
            tab == WorkspaceTab.providers
        ? ValueKey('rail-${tab.name}')
        : null,
    label: context.l10n(label ?? tab.title),
    icon: tab.icon,
    active:
        active == tab &&
        (tab != WorkspaceTab.memory || controller.memoryScope == null),
    count: count,
    reviewCount: reviewCount,
    onTap: () {
      final scope = controller.memoryScope;
      controller.setTab(tab);
      if (tab == WorkspaceTab.memory && scope != null) {
        unawaited(controller.refreshMemories(query: controller.memoryQuery));
      }
    },
  );
  final reviews = pendingDreamProposals(controller.dreamRuns);
  return [
    V3SideNav(
      title: context.l10n(library ? UiText.library : UiText.more),
      groups: library
          ? [
              V3SideNavGroup(
                label: context.l10n(UiText.memory),
                items: [
                  item(WorkspaceTab.memory),
                  for (final (scope, label, icon) in [
                    (
                      'user.public',
                      UiText.personalShared,
                      Icons.person_outline,
                    ),
                    (
                      'project.shared',
                      UiText.projectShared,
                      Icons.folder_outlined,
                    ),
                    ('agent.private', UiText.agentPrivate, Icons.lock_outline),
                  ])
                    V3SideNavItem(
                      id: scope,
                      label: context.l10n(label),
                      icon: icon,
                      active:
                          active == WorkspaceTab.memory &&
                          controller.memoryScope == scope,
                      onTap: () {
                        controller.setTab(WorkspaceTab.memory);
                        unawaited(
                          controller.refreshMemories(
                            scope: scope,
                            query: controller.memoryQuery,
                          ),
                        );
                      },
                    ),
                ],
              ),
              V3SideNavGroup(
                items: [
                  item(WorkspaceTab.dream, reviewCount: reviews),
                  item(WorkspaceTab.skills, count: controller.skills.length),
                ],
              ),
            ]
          : [
              V3SideNavGroup(
                items: [
                  item(
                    WorkspaceTab.devices,
                    label: UiText.controlComputer,
                    count: controller.devices.length,
                  ),
                  item(
                    WorkspaceTab.providers,
                    label: UiText.runner,
                    count: controller.providers.length,
                  ),
                ],
              ),
            ],
    ),
  ];
}

String _accountName(BuildContext context, WorkspaceController controller) {
  final id = controller.deviceCredentials?.deviceId;
  return controller.devices
          .where((device) => device.id == id)
          .firstOrNull
          ?.name ??
      context.l10n(UiText.localAccount);
}

class _UserAvatar extends StatelessWidget {
  const _UserAvatar(this.name, {this.size = 28});

  final String name;
  final double size;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: theme.bgSurfaceRaised,
        shape: BoxShape.circle,
        border: Border.all(color: theme.border),
      ),
      child: Text(
        name.characters.firstOrNull?.toUpperCase() ?? 'U',
        style: theme.heading.copyWith(fontSize: 12),
      ),
    );
  }
}

class _ConnectionBadge extends StatelessWidget {
  const _ConnectionBadge({
    required this.controller,
    this.sequence = false,
    this.iconOnly = false,
  });

  final WorkspaceController controller;
  final bool sequence;
  final bool iconOnly;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final connected = controller.connection == EntraConnection.connected;
    final label = switch (controller.connection) {
      EntraConnection.connected => UiText.connected,
      EntraConnection.connecting => UiText.connecting,
      EntraConnection.reconnecting => UiText.reconnecting,
      EntraConnection.disconnected => UiText.offline,
    };
    final text = context.l10n(label);
    return Tooltip(
      message: sequence ? '$text · Seq ${controller.lastSeq}' : text,
      child: SizedBox(
        key: sequence ? const ValueKey('workspace-connection-status') : null,
        height: iconOnly ? 26 : null,
        child: iconOnly
            ? Center(
                child: Semantics(
                  label: text,
                  child: DecoratedBox(
                    decoration: BoxDecoration(
                      color: connected ? theme.success : theme.warning,
                      shape: BoxShape.circle,
                    ),
                    child: const SizedBox.square(dimension: 7),
                  ),
                ),
              )
            : EntraStatusBadge(
                connected ? AgentPresence.online : AgentPresence.offline,
                label: sequence ? '$text · Seq ${controller.lastSeq}' : text,
              ),
      ),
    );
  }
}

class _GlobalRail extends StatelessWidget {
  const _GlobalRail({required this.controller, required this.onSchedule});

  final WorkspaceController controller;
  final VoidCallback onSchedule;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    Widget item(WorkspaceTab tab) {
      final active = _railActive(tab, controller.activeTab);
      return Semantics(
        selected: active,
        child: SizedBox.square(
          dimension: 36,
          child: IconButton(
            key: ValueKey('rail-${tab.name}'),
            tooltip: context.l10n(
              tab == WorkspaceTab.memory ? UiText.library : _shellLabel(tab),
            ),
            onPressed: () {
              Tooltip.dismissAllToolTips();
              if (tab == WorkspaceTab.outcomes) {
                onSchedule();
              } else {
                controller.setTab(tab);
              }
            },
            style: IconButton.styleFrom(
              backgroundColor: active
                  ? theme.bgControlActive
                  : Colors.transparent,
              foregroundColor: active ? theme.textPrimary : theme.textMuted,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(11),
              ),
              iconSize: 20,
              padding: EdgeInsets.zero,
            ),
            icon: tab == WorkspaceTab.chat
                ? const AssistantGlyph()
                : Icon(switch (tab) {
                    WorkspaceTab.outcomes => CupertinoIcons.arrow_branch,
                    WorkspaceTab.tasks => Icons.checklist_rounded,
                    WorkspaceTab.usage => CupertinoIcons.graph_square,
                    WorkspaceTab.memory => CupertinoIcons.archivebox,
                    WorkspaceTab.devices => CupertinoIcons.ellipsis,
                    WorkspaceTab.settings => CupertinoIcons.gear_alt,
                    _ => tab.icon,
                  }),
          ),
        ),
      );
    }

    return Container(
      key: const ValueKey('workspace-rail'),
      width: EntraTheme.railWidth,
      padding: const EdgeInsets.fromLTRB(0, 4, 0, 14),
      color: theme.bgRail,
      child: Column(
        spacing: 4,
        children: [
          Expanded(
            child: SingleChildScrollView(
              child: Column(
                spacing: 4,
                children: [
                  for (final tab in _primaryTabs)
                    if (tab != WorkspaceTab.channels ||
                        controller.hasCollaboration)
                      item(tab),
                ],
              ),
            ),
          ),
          item(WorkspaceTab.settings),
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 6),
            child: SizedBox(
              width: 23,
              child: Divider(color: theme.border, height: 1),
            ),
          ),
          InkWell(
            onTap: () => controller.setTab(WorkspaceTab.settings),
            customBorder: const CircleBorder(),
            child: _UserAvatar(_accountName(context, controller)),
          ),
        ],
      ),
    );
  }
}

class _NavigationDrawer extends StatelessWidget {
  const _NavigationDrawer({
    required this.controller,
    required this.onSchedule,
    required this.onClose,
  });

  final WorkspaceController controller;
  final ValueChanged<ScheduleSection> onSchedule;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final account = _accountName(context, controller);
    final connected = controller.connection == EntraConnection.connected;
    void settings() {
      onClose();
      controller.setTab(WorkspaceTab.settings);
    }

    return Drawer(
      key: const ValueKey('workspace-drawer'),
      width: (MediaQuery.sizeOf(context).width * .85).clamp(0, 360).toDouble(),
      backgroundColor: theme.bgDrawer,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.horizontal(right: Radius.circular(12)),
      ),
      child: SafeArea(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 15, 16, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                spacing: 12,
                children: [
                  Tooltip(
                    message: context.l10n(UiText.closeNavigation),
                    child: InkWell(
                      onTap: onClose,
                      borderRadius: BorderRadius.circular(12),
                      child: const EntraAppIconWell(size: 48, markSize: 26),
                    ),
                  ),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          'ENTRA',
                          style: theme.heading.copyWith(fontSize: 23),
                        ),
                        Text(
                          context.l10n(
                            connected
                                ? UiText.connected
                                : UiText.waitingConnection,
                          ),
                          style: theme.meta,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ],
                    ),
                  ),
                  _MobileHeaderButton(
                    key: const ValueKey('drawer-settings'),
                    label: context.l10n(UiText.settings),
                    onPressed: settings,
                    icon: Icons.settings_outlined,
                  ),
                ],
              ),
              const SizedBox(height: 22),
              Expanded(
                child: ListView(
                  padding: EdgeInsets.zero,
                  children: [
                    for (final (section, label, icon) in [
                      (
                        ScheduleSection.outcomes,
                        UiText.outcome,
                        Icons.track_changes,
                      ),
                      (
                        ScheduleSection.routines,
                        UiText.routineShortcut,
                        Icons.repeat,
                      ),
                    ])
                      TextButton(
                        key: ValueKey('drawer-${section.name}'),
                        style: TextButton.styleFrom(
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(10),
                          ),
                          minimumSize: const Size(double.infinity, 48),
                          alignment: Alignment.centerLeft,
                        ),
                        onPressed: () {
                          onClose();
                          onSchedule(section);
                        },
                        child: Row(
                          spacing: 12,
                          children: [
                            Icon(icon, size: 20, color: theme.textSecondary),
                            Text(
                              context.l10n(label),
                              style: theme.body.copyWith(fontSize: 16),
                            ),
                          ],
                        ),
                      ),
                  ],
                ),
              ),
              Row(
                spacing: 10,
                children: [
                  _UserAvatar(account, size: 36),
                  Expanded(
                    child: Text(
                      account,
                      style: theme.body,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}

WorkspaceTab _mobileBackTab(WorkspaceTab tab) => switch (tab) {
  WorkspaceTab.usage ||
  WorkspaceTab.memory ||
  WorkspaceTab.skills ||
  WorkspaceTab.dream ||
  WorkspaceTab.tasks ||
  WorkspaceTab.channels ||
  WorkspaceTab.devices ||
  WorkspaceTab.providers => WorkspaceTab.settings,
  _ => WorkspaceTab.chat,
};

class _MobilePageBar extends StatelessWidget {
  const _MobilePageBar({
    required this.controller,
    required this.label,
    required this.onBack,
    required this.showMenu,
  });

  final WorkspaceController controller;
  final String label;
  final VoidCallback onBack;
  final bool showMenu;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      height: 52,
      padding: const EdgeInsets.symmetric(horizontal: 10),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: theme.border)),
      ),
      child: Row(
        spacing: 8,
        children: [
          if (showMenu)
            _MobileNavigationButton(onPressed: onBack)
          else
            _MobileHeaderButton(
              key: const ValueKey('workspace-mobile-page-back'),
              label: context.l10n(
                _mobileBackTab(controller.activeTab) == WorkspaceTab.chat
                    ? UiText.backToConversations
                    : UiText.backToSettings,
              ),
              onPressed: onBack,
              icon: Icons.arrow_back,
            ),
          Expanded(child: Text(label, style: theme.heading)),
          if (controller.activeTab == WorkspaceTab.devices ||
              controller.activeTab == WorkspaceTab.settings)
            _ConnectionBadge(controller: controller, sequence: true),
        ],
      ),
    );
  }
}

class _MobileNavigationButton extends StatelessWidget {
  const _MobileNavigationButton({required this.onPressed});

  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) => _MobileHeaderButton(
    label: context.l10n(UiText.openNavigation),
    onPressed: onPressed,
    icon: Icons.view_sidebar_outlined,
  );
}

class _MobileHeaderButton extends StatelessWidget {
  const _MobileHeaderButton({
    super.key,
    required this.label,
    required this.icon,
    required this.onPressed,
  });

  final String label;
  final IconData icon;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) => SizedBox.square(
    dimension: 42,
    child: IconButton(
      tooltip: label,
      onPressed: onPressed,
      style: IconButton.styleFrom(
        padding: EdgeInsets.zero,
        backgroundColor: EntraTheme.of(context).bgSurfaceRaised,
        shape: const CircleBorder(),
      ),
      icon: Icon(icon, size: 20),
    ),
  );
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
  if (agent?.status == 'offline') return AgentPresence.offline;
  return agent == null ? AgentPresence.idle : AgentPresence.online;
}

AgentAvatar _avatar(
  WorkspaceController controller,
  AgentModel? agent,
  double size, {
  AgentPresence? presence,
  bool showBadge = true,
  Color? badgeBackground,
}) => AgentAvatar(
  agentId: agent?.id ?? '',
  avatarId: agent?.avatarId,
  size: size,
  status: presence,
  showBadge: showBadge,
  badgeBgColor: badgeBackground,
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
    final groupByAgent = mobile;
    final filter = mobile ? _ConversationFilter.all : _filter;
    final visibleAgents = <String>{};
    final agents = {for (final agent in controller.agents) agent.id: agent};
    final conversations = controller.conversations;
    final showAgents = filter == _ConversationFilter.agents;
    final conversationRows = [
      for (final conversation in conversations)
        if (!showAgents &&
            (filter != _ConversationFilter.unread ||
                controller.isUnread(conversation)) &&
            '${conversation.title} ${agents[conversation.agentId]?.name ?? ''} ${controller.conversationPreview(conversation.id) ?? ''}'
                .toLowerCase()
                .contains(query) &&
            (!groupByAgent || visibleAgents.add(conversation.agentId)))
          conversation,
    ];
    final agentRows = [
      for (final agent in agents.values)
        if ((showAgents ||
                filter == _ConversationFilter.all &&
                    (mobile
                        ? !visibleAgents.contains(agent.id)
                        : query.isNotEmpty ||
                              !conversations.any(
                                (item) => item.agentId == agent.id,
                              ))) &&
            '${agent.name} ${agent.role} ${controller.providerFor(agent.providerId)?.name ?? ''}'
                .toLowerCase()
                .contains(query))
          agent,
    ];
    final unreadCount = conversations.where(controller.isUnread).length;
    final searchHeight = mobile ? 44.0 : 32.0;
    final searchRadius = BorderRadius.circular(searchHeight / 2);
    OutlineInputBorder searchBorder(Color color) => OutlineInputBorder(
      borderRadius: searchRadius,
      borderSide: BorderSide(color: color),
    );
    final search = SizedBox(
      height: searchHeight,
      child: TextField(
        key: const ValueKey('workspace-conversation-search'),
        controller: _query,
        style: theme.body.copyWith(fontSize: mobile ? 14 : 13),
        textInputAction: TextInputAction.search,
        onChanged: (_) => setState(() {}),
        onSubmitted: widget.onSearch,
        decoration: InputDecoration(
          fillColor: theme.bgSurface,
          hintText: context.l10n(UiText.searchShort),
          prefixIcon: Icon(Icons.search, size: mobile ? 18 : 15),
          prefixIconConstraints: BoxConstraints.tightFor(
            width: mobile ? 38 : 28,
            height: searchHeight,
          ),
          suffixIconConstraints: const BoxConstraints(
            minWidth: 34,
            minHeight: 28,
          ),
          suffixIcon: mobile || query.isNotEmpty
              ? null
              : Center(
                  widthFactor: 1,
                  child: InkWell(
                    onTap: () => widget.onSearch(_query.text),
                    borderRadius: BorderRadius.circular(4),
                    child: Container(
                      margin: const EdgeInsets.only(right: 4),
                      padding: const EdgeInsets.symmetric(
                        horizontal: 3,
                        vertical: 1,
                      ),
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(4),
                        border: Border.all(color: theme.border),
                      ),
                      child: Text(
                        '⌘K',
                        style: theme.code.copyWith(fontSize: 10),
                      ),
                    ),
                  ),
                ),
          contentPadding: const EdgeInsets.only(right: 5),
          enabledBorder: searchBorder(Colors.transparent),
          focusedBorder: searchBorder(theme.accent),
        ),
      ),
    );

    Widget segment(_ConversationFilter filter, UiText label) {
      final selected =
          _filter == filter || filter == _ConversationFilter.all && showAgents;
      return DecoratedBox(
        decoration: BoxDecoration(
          border: !mobile && selected
              ? Border(bottom: BorderSide(color: theme.textPrimary, width: 2))
              : null,
        ),
        child: TextButton(
          onPressed: () => setState(() => _filter = filter),
          style: TextButton.styleFrom(
            minimumSize: Size(0, 32),
            padding: const EdgeInsets.symmetric(horizontal: 8),
            backgroundColor: mobile && selected
                ? theme.bgSurface
                : Colors.transparent,
            foregroundColor: selected ? theme.textPrimary : theme.textMuted,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(mobile ? 16 : 6),
            ),
            textStyle: theme.meta.copyWith(fontWeight: FontWeight.w500),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            spacing: 5,
            children: [
              Text(context.l10n(label)),
              if (filter == _ConversationFilter.unread && unreadCount > 0)
                _UnreadCount(unreadCount),
              if (mobile && filter == _ConversationFilter.all)
                const Icon(Icons.keyboard_arrow_down, size: 14),
            ],
          ),
        ),
      );
    }

    final filters = Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        segment(
          _ConversationFilter.all,
          mobile ? UiText.assistantTab : UiText.all,
        ),
        segment(_ConversationFilter.unread, UiText.unread),
      ],
    );
    final compose = SizedBox.square(
      dimension: 32,
      child: IconButton(
        tooltip: context.l10n(UiText.newAgent),
        onPressed: controller.providers.isEmpty
            ? null
            : () => _showNewAgent(context, controller),
        style: IconButton.styleFrom(
          padding: EdgeInsets.zero,
          minimumSize: Size.zero,
          backgroundColor: theme.actionFill,
          foregroundColor: theme.actionInk,
          disabledBackgroundColor: theme.bgControlActive,
          disabledForegroundColor: theme.textMuted,
          shape: const CircleBorder(),
        ),
        icon: const Icon(Icons.add, size: 17),
      ),
    );
    return Container(
      key: ValueKey(mobile ? 'workspace-mobile-list' : 'workspace-sidebar'),
      decoration: BoxDecoration(
        color: mobile ? theme.bgCanvas : theme.bgSidebar,
        border: mobile ? null : Border(right: BorderSide(color: theme.border)),
      ),
      child: SafeArea(
        top: false,
        bottom: mobile,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (mobile)
              Container(
                height: 58,
                padding: const EdgeInsets.symmetric(horizontal: 16),
                child: Row(
                  spacing: 6,
                  children: [
                    if (widget.onMenu case final open?)
                      _MobileNavigationButton(onPressed: open),
                    const Spacer(),
                    SizedBox.square(
                      dimension: 42,
                      child: PopupMenuButton<UiText>(
                        tooltip: context.l10n(UiText.createConversation),
                        padding: EdgeInsets.zero,
                        icon: const Icon(Icons.add, size: 21),
                        style: IconButton.styleFrom(
                          backgroundColor: theme.bgSurfaceRaised,
                          shape: const CircleBorder(),
                        ),
                        position: PopupMenuPosition.under,
                        popUpAnimationStyle: _chatMenuAnimation(
                          context,
                          controller,
                        ),
                        onSelected: (action) {
                          if (action == UiText.newAgent) {
                            _showNewAgent(context, controller);
                          } else {
                            _startConversation(context, controller);
                          }
                        },
                        itemBuilder: (context) => [
                          PopupMenuItem(
                            value: UiText.newAgent,
                            enabled: controller.providers.isNotEmpty,
                            child: Text(context.l10n(UiText.newAgent)),
                          ),
                          if (controller.activeAgentId != null)
                            PopupMenuItem(
                              value: _newConversationLabel(controller),
                              child: Text(
                                context.l10n(_newConversationLabel(controller)),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            if (!mobile)
              Padding(
                padding: const EdgeInsets.fromLTRB(9, 11, 8, 6),
                child: Row(
                  spacing: 6,
                  children: [
                    Expanded(child: search),
                    compose,
                  ],
                ),
              ),
            if (mobile)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 9, 16, 4),
                child: Text(
                  context.l10n(UiText.assistantTab),
                  style: theme.meta,
                ),
              )
            else
              Padding(
                padding: EdgeInsets.fromLTRB(
                  mobile ? 16 : 5,
                  mobile ? 5 : 0,
                  mobile ? 16 : 5,
                  mobile ? 8 : 0,
                ),
                child: Row(
                  children: [
                    if (!mobile) filters,
                    if (!mobile) const Spacer(),
                    PopupMenuButton<_ConversationFilter>(
                      tooltip: context.l10n(UiText.searchAgentsChats),
                      padding: EdgeInsets.zero,
                      icon: mobile
                          ? null
                          : const Icon(
                              CupertinoIcons.slider_horizontal_3,
                              size: 16,
                            ),
                      child: mobile
                          ? Padding(
                              padding: const EdgeInsets.symmetric(vertical: 6),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                spacing: 4,
                                children: [
                                  Text(
                                    context.l10n(switch (_filter) {
                                      _ConversationFilter.all =>
                                        UiText.assistantTab,
                                      _ConversationFilter.unread =>
                                        UiText.unread,
                                      _ConversationFilter.agents =>
                                        UiText.agents,
                                    }),
                                    style: theme.meta,
                                  ),
                                  const Icon(
                                    Icons.keyboard_arrow_down,
                                    size: 16,
                                  ),
                                ],
                              ),
                            )
                          : null,
                      onSelected: (value) => setState(() => _filter = value),
                      itemBuilder: (context) => [
                        for (final (filter, label) in [
                          (_ConversationFilter.all, UiText.all),
                          (_ConversationFilter.unread, UiText.unread),
                          (_ConversationFilter.agents, UiText.agents),
                        ])
                          CheckedPopupMenuItem(
                            value: filter,
                            checked: _filter == filter,
                            child: Text(context.l10n(label)),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
            if (!mobile)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 5),
                child: Divider(height: 1, color: theme.borderStrong),
              ),
            Expanded(
              child: ListView.builder(
                padding: EdgeInsets.fromLTRB(
                  mobile ? 8 : 4,
                  mobile ? 0 : 6,
                  mobile ? 8 : 4,
                  4,
                ),
                itemCount: conversationRows.isEmpty && agentRows.isEmpty
                    ? 1
                    : (showAgents ? 0 : conversationRows.length) +
                          agentRows.length,
                itemBuilder: (context, index) {
                  if (conversationRows.isEmpty && agentRows.isEmpty) {
                    if (controller.refreshing) {
                      return const Padding(
                        padding: EdgeInsets.all(12),
                        child: LinearProgressIndicator(),
                      );
                    }
                    return _MutedLine(
                      context.l10n(
                        query.isNotEmpty || filter == _ConversationFilter.unread
                            ? UiText.noMatchingConversations
                            : showAgents
                            ? UiText.noAgents
                            : controller.error != null &&
                                  _isAuthError(controller.error!)
                            ? UiText.signInForChats
                            : UiText.noConversations,
                      ),
                    );
                  }
                  if (!showAgents && index < conversationRows.length) {
                    final conversation = conversationRows[index];
                    final agent = agents[conversation.agentId];
                    final active =
                        conversation.id == controller.activeConversationId;
                    final presence =
                        controller.pendingApprovals.any(
                          (item) => item.conversationId == conversation.id,
                        )
                        ? AgentPresence.waiting
                        : !active && conversation.activeRunId != null
                        ? AgentPresence.working
                        : _presence(controller, agent, activeRun: active);
                    return FutureBuilder<String?>(
                      key: ValueKey('conversation-preview-${conversation.id}'),
                      future: _loadPreview(conversation, active),
                      builder: (context, snapshot) => _ConversationEntry(
                        key: ValueKey('conversation-${conversation.id}'),
                        title: groupByAgent
                            ? agent?.name ?? conversation.title
                            : conversation.title,
                        subtitle:
                            controller.conversationPreview(conversation.id) ??
                            snapshot.data ??
                            agent?.name ??
                            '',
                        avatar: _avatar(
                          controller,
                          agent,
                          mobile ? 48 : 44,
                          presence: presence,
                          showBadge: presence != AgentPresence.online,
                          badgeBackground: active
                              ? theme.bgSurface
                              : theme.bgCanvas,
                        ),
                        stamp: _dateStamp(
                          context,
                          controller.now(),
                          conversation.updatedAt,
                          recent: true,
                        ),
                        selected: active,
                        mobile: mobile,
                        presence: presence,
                        unread: controller.isUnread(conversation),
                        onTap: () =>
                            controller.selectConversation(conversation.id),
                      ),
                    );
                  }
                  final agent =
                      agentRows[index -
                          (showAgents ? 0 : conversationRows.length)];
                  final provider = controller.providerFor(agent.providerId);
                  final presence = _presence(controller, agent);
                  return _ConversationEntry(
                    key: ValueKey('agent-${agent.id}'),
                    title: agent.name,
                    subtitle: provider == null
                        ? agent.role
                        : _providerLabel(context, provider),
                    avatar: _avatar(
                      controller,
                      agent,
                      mobile ? 48 : 44,
                      presence: presence,
                      showBadge: presence != AgentPresence.online,
                    ),
                    mobile: mobile,
                    presence: presence,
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
            if (mobile)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
                child: search,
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
  if (DateUtils.isSameDay(today, date)) {
    return recent
        ? MaterialLocalizations.of(context).formatTimeOfDay(
            TimeOfDay.fromDateTime(date),
            alwaysUse24HourFormat:
                context.l10n.isChinese ||
                MediaQuery.alwaysUse24HourFormatOf(context),
          )
        : context.l10n(UiText.today);
  }
  if (DateUtils.isSameDay(DateUtils.addDaysToDate(today, -1), date)) {
    return context.l10n(UiText.yesterday);
  }
  return MaterialLocalizations.of(context).formatShortDate(date);
}

enum _WorkspaceAction { agents, settings, newAgent }

class _WorkspaceQuickActions extends StatelessWidget {
  const _WorkspaceQuickActions({
    required this.controller,
    required this.mobile,
    required this.onAgents,
  });

  final WorkspaceController controller;
  final bool mobile;
  final VoidCallback onAgents;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final summary = context.l10n(UiText.workspaceCounts, [
      controller.agents.length,
      controller.conversations.length,
    ]);
    final kinds = controller.providers.map((profile) => profile.kind).toSet();
    return PopupMenuButton<_WorkspaceAction>(
      tooltip: context.l10n(UiText.personalSpace),
      position: PopupMenuPosition.under,
      constraints: const BoxConstraints(minWidth: 244, maxWidth: 300),
      onSelected: (action) {
        switch (action) {
          case _WorkspaceAction.agents:
            onAgents();
          case _WorkspaceAction.settings:
            controller.setTab(WorkspaceTab.settings);
          case _WorkspaceAction.newAgent:
            _showNewAgent(context, controller);
        }
      },
      itemBuilder: (context) => [
        PopupMenuItem(
          enabled: false,
          child: Row(
            spacing: 10,
            children: [
              const EntraAppIconWell(size: 32, markSize: 18),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      context.l10n(UiText.personalSpace),
                      style: theme.heading.copyWith(fontSize: 13.5),
                    ),
                    Text(summary, style: theme.meta),
                  ],
                ),
              ),
              Icon(Icons.check, size: 16, color: theme.accent),
            ],
          ),
        ),
        const PopupMenuDivider(),
        for (final (action, label, icon) in [
          (_WorkspaceAction.agents, UiText.agents, Icons.people_outline),
          (_WorkspaceAction.settings, UiText.settings, Icons.settings_outlined),
          (
            _WorkspaceAction.newAgent,
            UiText.newAgent,
            Icons.person_add_alt_outlined,
          ),
        ])
          PopupMenuItem(
            value: action,
            enabled:
                action != _WorkspaceAction.newAgent ||
                controller.providers.isNotEmpty,
            child: Row(
              spacing: 10,
              children: [Icon(icon, size: 16), Text(context.l10n(label))],
            ),
          ),
      ],
      child: !mobile
          ? Row(
              mainAxisSize: MainAxisSize.min,
              spacing: 4,
              children: [
                Flexible(
                  child: Text(
                    context.l10n(UiText.personalSpace),
                    style: theme.meta,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                Icon(Icons.expand_more, size: 13, color: theme.textMuted),
              ],
            )
          : Container(
              height: 44,
              padding: const EdgeInsets.symmetric(horizontal: 12),
              decoration: BoxDecoration(
                color: theme.bgSurface,
                borderRadius: BorderRadius.circular(22),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                spacing: 8,
                children: [
                  for (final kind in ['grok-acp', 'codex-app-server'])
                    if (kinds.contains(kind)) ProviderGlyph(kind, size: 17),
                  Icon(Icons.more_horiz, size: 19, color: theme.textMuted),
                ],
              ),
            ),
    );
  }
}

class _UnreadCount extends StatelessWidget {
  const _UnreadCount(this.count);

  final int count;

  @override
  Widget build(BuildContext context) => Container(
    constraints: const BoxConstraints(minWidth: 16, minHeight: 16),
    alignment: Alignment.center,
    padding: const EdgeInsets.symmetric(horizontal: 4),
    decoration: BoxDecoration(
      color: EntraTheme.of(context).accent,
      borderRadius: BorderRadius.circular(8),
    ),
    child: Text(
      '$count',
      style: const TextStyle(
        color: Color(0xFF111112),
        height: 1,
        fontSize: 10.5,
        fontWeight: FontWeight.w700,
      ),
    ),
  );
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
    required this.mobile,
    required this.presence,
    this.unread = false,
  });

  final String title;
  final String subtitle;
  final AgentAvatar avatar;
  final String stamp;
  final bool selected;
  final bool mobile;
  final AgentPresence presence;
  final bool unread;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final shape = BorderRadius.circular(10);
    final prefix = switch (presence) {
      AgentPresence.working => (UiText.working, theme.orangeLabel),
      AgentPresence.thinking => (UiText.thinking, theme.purple),
      AgentPresence.waiting => (UiText.waitingForYou, theme.accentText),
      AgentPresence.offline => (UiText.agentOffline, theme.textSecondary),
      _ => null,
    };
    return Semantics(
      selected: selected,
      child: Material(
        color: selected ? theme.sidebarSelection : Colors.transparent,
        shape: RoundedRectangleBorder(borderRadius: shape),
        child: InkWell(
          onTap: onTap,
          borderRadius: shape,
          child: SizedBox(
            height: mobile ? 73 : 62,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 8),
              child: Row(
                spacing: mobile ? 12 : 10,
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
                                style: theme.heading.copyWith(
                                  fontSize: mobile ? 16 : 14,
                                ),
                              ),
                            ),
                            if (stamp.isNotEmpty)
                              Text(
                                stamp,
                                style: theme.meta.copyWith(
                                  fontSize: mobile ? 12 : 11,
                                ),
                              ),
                          ],
                        ),
                        Row(
                          spacing: 4,
                          children: [
                            if (prefix != null)
                              Text(
                                '${context.l10n(prefix.$1)} ·',
                                style: theme.meta.copyWith(color: prefix.$2),
                              ),
                            Expanded(
                              child: Text(
                                subtitle,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: theme.meta.copyWith(
                                  fontSize: mobile ? 13 : 12.5,
                                ),
                              ),
                            ),
                            if (unread) const _UnreadCount(1),
                          ],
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

Future<String?> _showNewAgent(
  BuildContext context,
  WorkspaceController controller, {
  ProviderProfile? provider,
  AgentModel? template,
}) {
  if (controller.providers.isEmpty) return Future.value();
  return showDialog<String>(
    context: context,
    builder: (context) => _NewAgentDialog(
      controller: controller,
      provider: provider,
      template: template,
    ),
  );
}

class _NewAgentDialog extends StatefulWidget {
  const _NewAgentDialog({
    required this.controller,
    this.provider,
    this.template,
  });

  final WorkspaceController controller;
  final ProviderProfile? provider;
  final AgentModel? template;

  @override
  State<_NewAgentDialog> createState() => _NewAgentDialogState();
}

class _NewAgentDialogState extends State<_NewAgentDialog> {
  final _form = GlobalKey<FormState>();
  late final _generation = widget.controller.workspaceGeneration;
  String _name = '';
  String? _role;
  String? _workspace;
  late String? _providerId =
      widget.provider?.id ?? widget.controller.providers.firstOrNull?.id;
  late final Set<String> _scopes = {
    ...(widget.template?.memoryScopes ??
        const ['user.public', 'project.shared', 'agent.private']),
  };

  Future<void> _create() async {
    final controller = widget.controller;
    if (controller.workspaceGeneration != _generation ||
        !_form.currentState!.validate()) {
      return;
    }
    _form.currentState!.save();
    final providerId = _providerId;
    if (providerId == null || controller.providerFor(providerId) == null) {
      return;
    }
    final created = await controller.createAgent(
      _name,
      providerId,
      role: _role,
      workspacePath: _workspace,
      projectId: _workspace == widget.template?.workspacePath
          ? widget.template?.projectId
          : null,
      memoryScopes: _scopes.toList(),
    );
    if (mounted && created && controller.workspaceGeneration == _generation) {
      Navigator.of(context).pop(controller.activeAgentId);
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: widget.controller,
    builder: (context, _) {
      final controller = widget.controller;
      final theme = EntraTheme.of(context);
      final provider = controller.providerFor(_providerId);
      final busy = controller.creating;
      final template = widget.template;
      String? optional(String? value) =>
          (value?.trim().isEmpty ?? true) ? null : value!.trim();
      return PopScope(
        canPop: !busy,
        child: AlertDialog(
          backgroundColor: theme.bgSurface,
          scrollable: true,
          insetPadding: const EdgeInsets.symmetric(
            horizontal: 16,
            vertical: 16,
          ),
          title: Row(
            spacing: 10,
            children: [
              const ManagerIconWell(Icons.person_add_alt_outlined),
              Expanded(child: Text(context.l10n(UiText.createAgentV3))),
              const _A2FormTag(),
            ],
          ),
          content: SizedBox(
            width: 480,
            child: Form(
              key: _form,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                spacing: 13,
                children: [
                  TextFormField(
                    autofocus: true,
                    enabled: !busy,
                    initialValue: template == null
                        ? null
                        : '${template.name} · ${provider?.name ?? ''}',
                    decoration: InputDecoration(
                      labelText: context.l10n(UiText.name),
                    ),
                    onSaved: (value) => _name = value?.trim() ?? '',
                    validator: (value) => optional(value) == null
                        ? context.l10n(UiText.enterName)
                        : null,
                  ),
                  TextFormField(
                    enabled: !busy,
                    initialValue: template?.role,
                    decoration: InputDecoration(
                      labelText: context.l10n(UiText.roleLabel),
                    ),
                    onSaved: (value) => _role = optional(value),
                  ),
                  DropdownButtonFormField<String>(
                    initialValue: provider?.id,
                    isExpanded: true,
                    dropdownColor: theme.bgSurfaceRaised,
                    borderRadius: BorderRadius.circular(8),
                    decoration: InputDecoration(
                      labelText: context.l10n(UiText.runner),
                    ),
                    items: [
                      for (final runner in controller.providers)
                        DropdownMenuItem(
                          value: runner.id,
                          child: Row(
                            spacing: 8,
                            children: [
                              ProviderGlyph(runner.kind),
                              Expanded(
                                child: Text(
                                  _providerLabel(context, runner),
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                            ],
                          ),
                        ),
                    ],
                    onChanged: busy
                        ? null
                        : (value) => setState(() => _providerId = value),
                  ),
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 8,
                    ),
                    decoration: BoxDecoration(
                      color: theme.bgSurfaceRaised,
                      border: Border.all(color: theme.border),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Row(
                      spacing: 10,
                      children: [
                        Text(context.l10n(UiText.model), style: theme.meta),
                        Expanded(
                          child: Text(
                            context.l10n(UiText.runnerDefaults),
                            style: theme.body,
                          ),
                        ),
                      ],
                    ),
                  ),
                  TextFormField(
                    enabled: !busy,
                    initialValue: template?.workspacePath,
                    decoration: InputDecoration(
                      labelText: context.l10n(UiText.workingDirectory),
                      prefixIcon: const Icon(Icons.folder_outlined, size: 16),
                    ),
                    onSaved: (value) => _workspace = optional(value),
                  ),
                  Text(context.l10n(UiText.memory), style: theme.meta),
                  Wrap(
                    spacing: 7,
                    runSpacing: 5,
                    children: [
                      for (final (scope, label) in [
                        ('user.public', UiText.personalPublicMemory),
                        ('project.shared', UiText.projectShared),
                        ('agent.private', UiText.agentPrivate),
                      ])
                        FilterChip(
                          label: Text(context.l10n(label)),
                          visualDensity: VisualDensity.compact,
                          selected: _scopes.contains(scope),
                          selectedColor: theme.blueSoft,
                          onSelected: busy
                              ? null
                              : (selected) => setState(() {
                                  if (selected) {
                                    _scopes.add(scope);
                                  } else {
                                    _scopes.remove(scope);
                                  }
                                }),
                        ),
                    ],
                  ),
                  Text(
                    context.l10n(UiText.toolsAndPermissions),
                    style: theme.meta,
                  ),
                  Wrap(
                    spacing: 7,
                    runSpacing: 5,
                    children: [
                      for (final (label, available) in [
                        (
                          UiText.runnerResume,
                          provider?.capabilities.supportsResume == true,
                        ),
                        (
                          UiText.runnerMcp,
                          provider?.capabilities.supportsMcp == true,
                        ),
                        (
                          UiText.runnerMedia,
                          provider?.capabilities.supportsMediaInput == true,
                        ),
                      ])
                        if (available)
                          Chip(
                            label: Text(context.l10n(label)),
                            visualDensity: VisualDensity.compact,
                          ),
                    ],
                  ),
                  Text(
                    context.l10n(UiText.agentPermissionsAutomatic),
                    style: theme.meta,
                  ),
                  if (controller.error case final String error)
                    Text(
                      context.l10n.error(error),
                      style: theme.meta.copyWith(color: theme.danger),
                    ),
                ],
              ),
            ),
          ),
          actions: [
            TextButton(
              onPressed: busy ? null : () => Navigator.of(context).pop(),
              child: Text(context.l10n(UiText.cancel)),
            ),
            FilledButton(
              onPressed:
                  busy ||
                      provider == null ||
                      controller.connection != EntraConnection.connected ||
                      controller.workspaceGeneration != _generation
                  ? null
                  : _create,
              child: Text(context.l10n(UiText.createAgentV3)),
            ),
          ],
        ),
      );
    },
  );
}

class _A2FormTag extends StatelessWidget {
  const _A2FormTag();

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
      decoration: BoxDecoration(
        border: Border.all(color: theme.border),
        borderRadius: BorderRadius.circular(4),
      ),
      child: Text('A2UI · Form', style: theme.code.copyWith(fontSize: 10)),
    );
  }
}

class _ConversationPane extends StatefulWidget {
  const _ConversationPane({
    super.key,
    required this.controller,
    required this.desktop,
    required this.drafts,
    required this.onContext,
    required this.onSwitchRunner,
  });

  final WorkspaceController controller;
  final bool desktop;
  final Map<String, _ChatDraft> drafts;
  final VoidCallback onContext;
  final Future<void> Function(BuildContext, AgentModel) onSwitchRunner;

  @override
  State<_ConversationPane> createState() => _ConversationPaneState();
}

class _ConversationPaneState extends State<_ConversationPane> {
  final _scroll = ScrollController();
  (Key?, int, int, int)? _lastContent;
  String? _scrollConversation;
  ({String conversationId, AssistantInteractionModel interaction})?
  _messageLink;

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  WorkspaceController get controller => widget.controller;

  void _openLinkedMessage(
    String conversationId,
    AssistantInteractionModel interaction,
  ) {
    setState(
      () => _messageLink = (
        conversationId: conversationId,
        interaction: interaction,
      ),
    );
    unawaited(controller.selectConversation(conversationId));
  }

  void _openAssistantChat(MessageModel message) {
    final duration =
        controller.animateTransitions &&
            !controller.reducedMotion &&
            !MediaQuery.disableAnimationsOf(context)
        ? const Duration(milliseconds: 150)
        : Duration.zero;
    Navigator.of(context).push<void>(
      PageRouteBuilder(
        transitionDuration: duration,
        reverseTransitionDuration: duration,
        pageBuilder: (_, _, _) =>
            AssistantChatView(controller: controller, source: message),
        transitionsBuilder: (_, animation, _, child) =>
            FadeTransition(opacity: animation, child: child),
      ),
    );
  }

  Future<void> _archive(String id, bool archived) async {
    try {
      await controller.archiveThread(id, archived);
      final main = controller.activeMainConversation;
      if (mounted &&
          archived &&
          controller.activeConversationId == id &&
          main != null) {
        await controller.selectConversation(main.id);
      }
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(error.toString())));
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final conversation = controller.activeConversation;
    final thread = controller.threadFor(conversation?.id);
    final agent = controller.activeAgent;
    final botChats = {
      for (final chat in [
        ...controller.conversations,
        ...controller.archivedThreads,
      ])
        if (chat.agentId == agent?.id) chat.id: chat,
    };
    UiText completionLabel(AssistantInteractionModel interaction) {
      if (interaction.taskId == null || interaction.workspaceDelegationId != null) {
        return UiText.workspaceTaskCompleted;
      }
      return switch (interaction.workspaceDelivery) {
        'reported' when interaction.reportMessageId?.trim().isNotEmpty == true =>
          UiText.workspaceResultDelivered,
        'queued' || 'context' => UiText.workspaceResultReceived,
        _ => UiText.workspaceTaskCompleted,
      };
    }

    bool isOwnInteraction(AssistantInteractionModel? interaction) =>
        interaction != null && interaction.peerAgentId == agent?.id;
    ConversationModel? linkedChat(MessageModel message) =>
        isOwnInteraction(message.assistantInteraction)
        ? botChats[message.assistantInteraction?.peerConversationId]
        : null;
    bool showBody(MessageModel message) {
      final interaction = message.assistantInteraction;
      if (interaction == null) return true;
      if (!isOwnInteraction(interaction)) return !controller.hasCollaboration;
      final target = linkedChat(message);
      return target == null ||
          target.id == conversation?.id ||
          interaction.kind == 'received';
    }

    String? peerAvatarId(AssistantInteractionModel interaction) => controller
        .agents
        .where((agent) => agent.id == interaction.peerAgentId)
        .firstOrNull
        ?.avatarId;
    final messages = controller.messages;
    final workspaceResults = {
      for (final message in messages)
        if (message.assistantInteraction case final interaction?
            when isOwnInteraction(interaction) &&
                interaction.kind == 'reply' &&
                interaction.workspaceTitle != null &&
                interaction.peerConversationId != null)
          message.id: interaction,
    };
    final link = _messageLink?.conversationId == conversation?.id
        ? _messageLink?.interaction
        : null;
    if (link == null && _scrollConversation != conversation?.id) {
      _messageLink = null;
    }
    final peerKind = switch (link?.kind) {
      'received' => 'sent',
      'sent' => 'received',
      _ => 'reply',
    };
    final focused = link == null
        ? null
        : messages
                  .where((message) => message.id == link.peerMessageId)
                  .firstOrNull ??
              messages
                  .where(
                    (message) =>
                        message.assistantInteraction?.requestId ==
                            link.requestId &&
                        message.assistantInteraction?.kind == peerKind,
                  )
                  .firstOrNull ??
              (peerKind == 'reply' && link.traceRunId != null
                  ? messages
                        .where(
                          (message) =>
                              message.runId == link.traceRunId &&
                              message.role == 'assistant',
                        )
                        .lastOrNull
                  : null);
    final liveRunId = controller.activeRunId;
    final replay = controller.replayGeneration;
    Key runKey(String? runId) =>
        ValueKey((replay, conversation?.id, 'run', runId));
    final presence = _presence(controller, agent, activeRun: true);
    final latestReply = messages.reversed
        .where((message) => message.role == 'assistant')
        .firstOrNull;
    final memories = controller.activeMemories;
    final task = controller.tasks
        .where(
          (task) =>
              task.conversationId == conversation?.id &&
              conversation != null &&
              !task.reviewPending && task.status == 'COMPLETED',
        )
        .firstOrNull;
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
                if (message.assistantInteraction case final interaction?
                    when controller.hasCollaboration &&
                        !isOwnInteraction(interaction))
                  ChatActivityNotice(
                    label: context.l10n(
                      interaction.kind == 'sent'
                          ? UiText.sentToAssistant
                          : UiText.receivedFromAssistant,
                    ),
                    peer: interaction,
                    peerAvatarId: peerAvatarId(interaction),
                    onOpen: () => _openAssistantChat(message),
                  ),
                if (linkedChat(message) case final workspace?
                    when workspace.id != conversation?.id &&
                        message.assistantInteraction?.kind != 'received')
                  ChatActivityNotice(
                    onOpen: () => _openLinkedMessage(
                      workspace.id,
                      message.assistantInteraction!,
                    ),
                    label: context.l10n(
                      switch (message.assistantInteraction?.workspaceActivity) {
                        'updated' => UiText.workspaceTaskUpdated,
                        'progress' => UiText.workspaceTaskProgress,
                        'completed' => completionLabel(
                          message.assistantInteraction!,
                        ),
                        'failed' => UiText.workspaceTaskFailed,
                        'cancelled' => UiText.workspaceTaskCancelled,
                        _ =>
                          message.assistantInteraction?.kind == 'sent'
                              ? UiText.workspaceTaskSent
                              : UiText.workspaceTaskReply,
                      },
                    ),
                    workspace:
                        message.assistantInteraction?.workspaceTitle ??
                        workspace.title,
                  ),
                if (linkedChat(message) case final source?
                    when source.id != conversation?.id &&
                        message.assistantInteraction?.kind == 'received')
                  ChatActivityNotice(
                    onOpen: () => _openLinkedMessage(
                      source.id,
                      message.assistantInteraction!,
                    ),
                    label: context.l10n(UiText.viewOriginatingMessage),
                  ),
                if (workspaceResults[message.replyToMessageId] case final result?
                    when message.role == 'assistant')
                  ChatActivityNotice(
                    onOpen: () =>
                        _openLinkedMessage(result.peerConversationId!, result),
                    label: context.l10n(UiText.viewWorkspaceResult),
                  ),
                if (showBody(message))
                  MessageCard(
                    key: const ValueKey('message-card'),
                    message: message,
                    author: message.role == 'assistant' ? agent?.name : null,
                    animateMenus:
                        controller.animateTransitions &&
                        !controller.reducedMotion,
                    avatar: message.role == 'assistant'
                        ? _avatar(controller, agent, 28, showBadge: false)
                        : null,
                    activeMemories:
                        !controller.isStreaming && message.id == latestReply?.id
                        ? memories
                        : const [],
                    savedMemories: [
                      for (final memory in memories)
                        if (memory.sources.any(
                          (source) => source.messageId == message.id,
                        ))
                          memory,
                    ],
                    onOpenMemory: () => controller.setTab(WorkspaceTab.memory),
                    onBranch:
                        conversation != null &&
                            thread != null &&
                            thread.kind == 'side' &&
                            thread.archivedAt == null
                        ? () => _createSideThread(
                            context,
                            controller,
                            conversation.id,
                            message.id,
                          )
                        : null,
                    onSaveSkill:
                        message.role == 'assistant' &&
                            message.content.trim().isNotEmpty &&
                            (task != null ||
                                message.traceSteps.isNotEmpty ||
                                message.artifacts.isNotEmpty)
                        ? () => showSkillDraft(
                            context,
                            controller,
                            title:
                                task?.title ??
                                conversation?.title ??
                                agent?.name ??
                                context.l10n(UiText.saveAsSkill),
                            content: message.content,
                            sourceTask: task,
                          )
                        : null,
                    onA2uiAction:
                        (surfaceId, componentId, actionName, payload) =>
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
                if (showBody(message))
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
                avatar: _avatar(controller, agent, 28, showBadge: false),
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

    final indices = {
      for (final (index, entry) in entries.indexed) entry.key: index,
    };
    final focusIndex = focused == null
        ? null
        : indices[controller.isStreamedReply(focused)
              ? runKey(focused.runId)
              : ValueKey((replay, conversation?.id, 'message', focused.id))];
    final padding = EdgeInsets.fromLTRB(
      chatGutter,
      widget.desktop ? 14 : 10,
      chatGutter,
      8,
    );
    Widget displayEntry(int index) {
      final entry = entries[index];
      return Container(
        key: entry.key,
        margin: EdgeInsets.only(bottom: widget.desktop ? 17 : 12),
        decoration: index == focusIndex
            ? BoxDecoration(
                border: Border.all(color: EntraTheme.of(context).border),
                borderRadius: BorderRadius.circular(8),
              )
            : null,
        child: entry.child,
      );
    }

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
      if (atEnd && link == null) {
        void revealNewest(Duration _) {
          if (!mounted ||
              !_scroll.hasClients ||
              _lastContent != newestContent) {
            return;
          }
          final position = _scroll.position;
          if (position.isScrollingNotifier.value || position.extentAfter < 1) {
            return;
          }
          position.jumpTo(position.maxScrollExtent);
          // Variable-height rows can change the estimated extent after the jump.
          WidgetsBinding.instance.addPostFrameCallback(revealNewest);
        }

        WidgetsBinding.instance.addPostFrameCallback(revealNewest);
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
          if (!widget.desktop)
            _ChatHeader(
              controller: controller,
              desktop: false,
              onContext: widget.onContext,
              onSwitchRunner: widget.onSwitchRunner,
            ),
          if (thread != null && thread.kind != 'channel')
            _ThreadTabs(
              controller: controller,
              thread: thread,
              onArchive: _archive,
            ),
          Expanded(
            child: entries.isEmpty
                ? _ConversationEmpty(
                    loading:
                        controller.loadingMessages ||
                        (controller.refreshing && agent == null),
                    avatar: _avatar(
                      controller,
                      agent,
                      64,
                      presence: agent == null ? null : presence,
                    ),
                    controller: controller,
                  )
                : focusIndex != null
                ? FocusedChatList(
                    key: ValueKey((conversation?.id, focused?.id)),
                    controller: _scroll,
                    padding: padding,
                    start: focusIndex,
                    count: entries.length,
                    entry: displayEntry,
                  )
                : ListView.builder(
                    key: PageStorageKey(conversation?.id ?? 'new-conversation'),
                    controller: _scroll,
                    padding: padding,
                    itemCount: entries.length,
                    findChildIndexCallback: (key) => indices[key],
                    itemBuilder: (_, index) => displayEntry(index),
                  ),
          ),
          if (thread?.archivedAt != null && conversation != null)
            TextButton(
              onPressed: () => _archive(conversation.id, false),
              child: Text(context.l10n(UiText.reopenThread)),
            )
          else if (thread?.kind != 'channel')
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

UiText _newConversationLabel(WorkspaceController controller) =>
    controller.activeMainConversation == null
    ? UiText.newConversation
    : UiText.newSideThread;

Future<void> _startConversation(
  BuildContext context,
  WorkspaceController controller,
) async {
  final main = controller.activeMainConversation;
  if (main == null) {
    controller.newConversation();
  } else {
    await _createSideThread(context, controller, main.id);
  }
}

Future<void> _createSideThread(
  BuildContext context,
  WorkspaceController controller,
  String parentId, [
  String? messageId,
]) async {
  var name = '';
  final title = await showDialog<String>(
    context: context,
    builder: (context) => AlertDialog(
      title: Text(
        context.l10n(
          messageId == null ? UiText.newSideThread : UiText.branchFromMessage,
        ),
      ),
      content: TextField(
        autofocus: true,
        maxLength: 160,
        onChanged: (value) => name = value,
        decoration: InputDecoration(labelText: context.l10n(UiText.name)),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(context.l10n(UiText.cancel)),
        ),
        FilledButton(
          onPressed: () {
            if (name.trim().isNotEmpty) {
              Navigator.of(context).pop(name.trim());
            }
          },
          child: Text(context.l10n(UiText.save)),
        ),
      ],
    ),
  );
  if (!context.mounted || title == null) return;
  try {
    await controller.createSideThread(
      parentId,
      title,
      branchMessageId: messageId,
    );
  } catch (error) {
    if (context.mounted) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(error.toString())));
    }
  }
}

class _ThreadTabs extends StatelessWidget {
  const _ThreadTabs({
    required this.controller,
    required this.thread,
    required this.onArchive,
  });

  final WorkspaceController controller;
  final ConversationThreadModel thread;
  final Future<void> Function(String, bool) onArchive;

  Future<void> _showActions(
    BuildContext context,
    ConversationModel chat, [
    Offset? point,
  ]) async {
    final selected = controller.threadFor(chat.id);
    if (selected == null ||
        (selected.kind == 'main' && selected.archivedAt == null)) {
      return;
    }
    final overlay =
        Overlay.of(context).context.findRenderObject()! as RenderBox;
    final anchor = context.findRenderObject()! as RenderBox;
    final position = overlay.globalToLocal(
      point ?? anchor.localToGlobal(anchor.size.bottomLeft(Offset.zero)),
    );
    final archived = selected.archivedAt != null;
    final action = await showMenu<bool>(
      context: context,
      position: RelativeRect.fromSize(position & Size.zero, overlay.size),
      popUpAnimationStyle: _chatMenuAnimation(context, controller),
      items: [
        PopupMenuItem(
          value: !archived,
          enabled:
              chat.activeRunId == null &&
              (chat.id != controller.activeConversationId ||
                  !controller.isStreaming),
          child: Text(
            context.l10n(archived ? UiText.reopenThread : UiText.archiveThread),
          ),
        ),
      ],
    );
    if (context.mounted && action != null) await onArchive(chat.id, action);
  }

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final chats = [
      ...controller.conversations.where(
        (chat) => controller.threadFor(chat.id)?.spaceId == thread.spaceId,
      ),
      if (controller.activeConversation case final active?
          when thread.archivedAt != null)
        active,
    ]..sort((a, b) => a.createdAt.compareTo(b.createdAt));
    if (chats.length < 2 &&
        thread.kind != 'side' &&
        thread.archivedAt == null) {
      return const SizedBox.shrink();
    }
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      padding: const EdgeInsets.fromLTRB(chatGutter, 4, chatGutter, 4),
      child: Row(
        spacing: 6,
        children: [
          for (final chat in chats)
            Builder(
              builder: (context) {
                final selected = chat.id == controller.activeConversationId;
                final model = controller.threadFor(chat.id);
                final agent = controller.activeAgent;
                final actions =
                    model?.kind == 'side' || model?.archivedAt != null;
                final shape = BorderRadius.circular(8);
                void showActions() => unawaited(_showActions(context, chat));
                return CallbackShortcuts(
                  bindings: {
                    if (actions)
                      const SingleActivator(
                        LogicalKeyboardKey.f10,
                        shift: true,
                      ): showActions,
                  },
                  child: Material(
                    color: selected
                        ? theme.bgSurfaceRaised
                        : Colors.transparent,
                    borderRadius: shape,
                    child: InkWell(
                      key: ValueKey('conversation-thread-${chat.id}'),
                      onTap: () => controller.selectConversation(chat.id),
                      onLongPress: actions ? showActions : null,
                      onSecondaryTapDown: actions
                          ? (event) => _showActions(
                              context,
                              chat,
                              event.globalPosition,
                            )
                          : null,
                      borderRadius: shape,
                      child: ConstrainedBox(
                        constraints: const BoxConstraints(
                          maxWidth: 184,
                          minHeight: 32,
                        ),
                        child: Padding(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 10,
                            vertical: 6,
                          ),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            spacing: 5,
                            children: [
                              if (model?.kind == 'side')
                                Icon(
                                  Icons.account_tree_outlined,
                                  size: 14,
                                  color: theme.meta.color,
                                ),
                              if (model?.kind == 'main' && agent != null)
                                _avatar(
                                  controller,
                                  agent,
                                  19,
                                  showBadge: false,
                                ),
                              Flexible(
                                child: Text(
                                  model?.kind == 'main'
                                      ? agent?.name ??
                                            context.l10n(
                                              UiText.mainConversation,
                                            )
                                      : chat.title,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: selected ? theme.body : theme.meta,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                );
              },
            ),
        ],
      ),
    );
  }
}

AnimationStyle _chatMenuAnimation(
  BuildContext context,
  WorkspaceController controller,
) =>
    controller.animateTransitions &&
        !controller.reducedMotion &&
        !MediaQuery.disableAnimationsOf(context)
    ? const AnimationStyle(curve: Curves.easeOut, duration: chatMenuDuration)
    : AnimationStyle.noAnimation;

class _ConversationCreateMenu extends StatelessWidget {
  const _ConversationCreateMenu({
    required this.controller,
    required this.desktop,
  });

  final WorkspaceController controller;
  final bool desktop;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final archived = controller.archivedThreads;
    return SizedBox.square(
      dimension: desktop ? 32 : 42,
      child: PopupMenuButton<UiText>(
        tooltip: context.l10n(UiText.createConversation),
        padding: EdgeInsets.zero,
        icon: const Icon(Icons.add, size: 18),
        style: IconButton.styleFrom(
          backgroundColor: theme.bgSurfaceRaised,
          shape: const CircleBorder(),
          padding: EdgeInsets.zero,
        ),
        popUpAnimationStyle: _chatMenuAnimation(context, controller),
        onSelected: (action) async {
          if (action == UiText.archivedThreads) {
            final id = await showDialog<String>(
              context: context,
              builder: (context) => SimpleDialog(
                title: Text(context.l10n(UiText.archivedThreads)),
                children: [
                  for (final chat in archived)
                    SimpleDialogOption(
                      onPressed: () => Navigator.pop(context, chat.id),
                      child: Text(chat.title),
                    ),
                ],
              ),
            );
            if (context.mounted && id != null) {
              await controller.selectConversation(id);
            }
          } else {
            await _startConversation(context, controller);
          }
        },
        itemBuilder: (context) => [
          for (final label in [
            _newConversationLabel(controller),
            if (archived.isNotEmpty) UiText.archivedThreads,
          ])
            PopupMenuItem(value: label, child: Text(context.l10n(label))),
        ],
      ),
    );
  }
}

enum _ChatAction {
  profile,
  switchAgent,
  context,
  switchRunner,
  refresh,
  providers,
}

class _ChatHeader extends StatelessWidget {
  const _ChatHeader({
    required this.controller,
    required this.desktop,
    required this.onContext,
    required this.onSwitchRunner,
  });

  final WorkspaceController controller;
  final bool desktop;
  final VoidCallback onContext;
  final Future<void> Function(BuildContext, AgentModel) onSwitchRunner;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final agent = controller.activeAgent;
    final provider = controller.providerFor(agent?.providerId);
    final presence = _presence(controller, agent, activeRun: true);
    final side =
        controller.threadFor(controller.activeConversationId)?.kind == 'side';
    final title = side ? controller.activeConversation?.title : agent?.name;
    Widget identityIcon(double size) => side
        ? Icon(
            Icons.account_tree_outlined,
            size: size * .72,
            color: theme.meta.color,
          )
        : _avatar(
            controller,
            agent,
            size,
            presence: agent == null ? null : presence,
            showBadge: false,
          );
    final providerName = provider == null
        ? null
        : _providerLabel(context, provider);
    return Container(
      key: const ValueKey('workspace-chat-header'),
      height: desktop ? EntraTheme.toolbarHeight : 54,
      padding: EdgeInsets.symmetric(horizontal: desktop ? 5 : 8),
      decoration: desktop
          ? null
          : BoxDecoration(
              border: Border(bottom: BorderSide(color: theme.border)),
            ),
      child: LayoutBuilder(
        builder: (context, constraints) => Row(
          spacing: 5,
          children: [
            if (!desktop)
              _MobileHeaderButton(
                onPressed: controller.showMobileList,
                label: context.l10n(UiText.backToConversations),
                icon: Icons.arrow_back,
              ),
            if (desktop)
              Expanded(
                child: Row(
                  children: [
                    Flexible(
                      child: Align(
                        alignment: Alignment.centerLeft,
                        widthFactor: 1,
                        child: _WorkspaceTabLabel(
                          label: title ?? context.l10n(UiText.assistantTab),
                          icon: agent == null
                              ? const Icon(Icons.chat_bubble_outline, size: 15)
                              : identityIcon(21),
                          onTap: agent == null
                              ? null
                              : controller.openAgentProfile,
                        ),
                      ),
                    ),
                    if (agent != null)
                      _ConversationCreateMenu(
                        controller: controller,
                        desktop: true,
                      ),
                  ],
                ),
              )
            else
              Expanded(
                child: Center(
                  child: Material(
                    color: theme.bgSurfaceRaised,
                    borderRadius: BorderRadius.circular(20),
                    child: InkWell(
                      borderRadius: BorderRadius.circular(20),
                      onTap: agent == null ? null : controller.openAgentProfile,
                      child: Container(
                        height: 40,
                        padding: const EdgeInsets.symmetric(horizontal: 10),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          spacing: 8,
                          children: [
                            identityIcon(24),
                            Flexible(
                              child: Text(
                                title ?? 'ENTRA',
                                style: theme.heading.copyWith(fontSize: 13),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            if (!desktop && agent != null)
              _ConversationCreateMenu(controller: controller, desktop: false),
            if (desktop && agent != null)
              Builder(
                builder: (context) => ConstrainedBox(
                  constraints: BoxConstraints(
                    maxWidth: (constraints.maxWidth * .43).clamp(66, 248),
                  ),
                  child: OutlinedButton(
                    onPressed: () => onSwitchRunner(context, agent),
                    style: OutlinedButton.styleFrom(
                      minimumSize: const Size(0, 30),
                      backgroundColor: Colors.transparent,
                      side: BorderSide.none,
                      padding: const EdgeInsets.symmetric(horizontal: 7),
                    ),
                    child: Row(
                      spacing: 5,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        ProviderGlyph(provider?.kind),
                        Flexible(
                          child: Text.rich(
                            TextSpan(
                              text: providerName ?? context.l10n(UiText.runner),
                              children: [
                                if (agent.modelName case final model?
                                    when model.isNotEmpty)
                                  TextSpan(
                                    text: ' · $model',
                                    style: theme.meta,
                                  ),
                              ],
                            ),
                            style: theme.body.copyWith(fontSize: 12.5),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                        const Icon(Icons.keyboard_arrow_down, size: 14),
                      ],
                    ),
                  ),
                ),
              ),
            PopupMenuButton<_ChatAction>(
              tooltip: context.l10n(UiText.chatActions),
              icon: const Icon(Icons.more_horiz, size: 20),
              padding: EdgeInsets.zero,
              position: PopupMenuPosition.under,
              popUpAnimationStyle: _chatMenuAnimation(context, controller),
              onSelected: (action) {
                switch (action) {
                  case _ChatAction.profile:
                    controller.openAgentProfile();
                  case _ChatAction.switchAgent:
                    _showAgentSwitcher(context, controller);
                  case _ChatAction.context:
                    onContext();
                  case _ChatAction.switchRunner:
                    if (agent != null) onSwitchRunner(context, agent);
                  case _ChatAction.refresh:
                    controller.refresh();
                  case _ChatAction.providers:
                    controller.setTab(WorkspaceTab.providers);
                }
              },
              itemBuilder: (context) => [
                for (final (action, label, enabled) in [
                  (_ChatAction.profile, UiText.agentProfile, agent != null),
                  (
                    _ChatAction.context,
                    desktop && controller.rightPanelOpen
                        ? UiText.collapseContext
                        : UiText.openContext,
                    true,
                  ),
                  if (!desktop)
                    (
                      _ChatAction.switchRunner,
                      UiText.switchRunner,
                      agent != null,
                    ),
                  (_ChatAction.switchAgent, UiText.switchAgent, true),
                  (_ChatAction.refresh, UiText.refresh, !controller.refreshing),
                  (_ChatAction.providers, UiText.manageProviders, true),
                ])
                  PopupMenuItem(
                    key: !desktop && action == _ChatAction.context
                        ? const ValueKey('workspace-context-toggle')
                        : null,
                    value: action,
                    enabled: enabled,
                    child: Text(context.l10n(label)),
                  ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

typedef _RunnerSelection = ({String agentId, String summary, int generation});

Future<_RunnerSelection?> _showRunnerSwitcher(
  BuildContext context,
  WorkspaceController controller,
  AgentModel agent,
) {
  final viewport = MediaQuery.sizeOf(context);
  final desktop = viewport.width >= 840;
  var top = desktop ? 86.0 : 12.0;
  var right = desktop ? 54.0 : 12.0;
  if (context.findRenderObject() case final RenderBox box
      when desktop && box.hasSize && box.size.height < 60) {
    final corner = box.localToGlobal(box.size.bottomRight(Offset.zero));
    top = (corner.dy + 6).clamp(12, 110);
    right = (viewport.width - corner.dx).clamp(12, viewport.width - 392);
  }
  return showDialog<_RunnerSelection>(
    context: context,
    builder: (context) => _RunnerPicker(
      controller: controller,
      agent: agent,
      insets: EdgeInsets.fromLTRB(12, top, right, 12),
    ),
  );
}

class _RunnerPicker extends StatefulWidget {
  const _RunnerPicker({
    required this.controller,
    required this.agent,
    required this.insets,
  });

  final WorkspaceController controller;
  final AgentModel agent;
  final EdgeInsets insets;

  @override
  State<_RunnerPicker> createState() => _RunnerPickerState();
}

class _RunnerPickerState extends State<_RunnerPicker> {
  late final int _generation = widget.controller.workspaceGeneration;
  late String _providerId = widget.agent.providerId;
  late String? _agentId = widget.agent.id;
  bool _migrate = true;

  String _summary() {
    if (!_migrate) return '';
    final controller = widget.controller;
    final source = controller.activeConversation;
    final current = source?.agentId == widget.agent.id;
    final sourceTask = controller.tasks
        .where(
          (task) => current
              ? task.conversationId == source?.id
              : task.agentId == widget.agent.id,
        )
        .firstOrNull;
    final entries = [
      if (current && source != null) source.title,
      if (sourceTask != null) ...[sourceTask.title, sourceTask.description],
      if (current)
        for (final role in ['user', 'assistant'])
          if (controller.messages.reversed
                  .where(
                    (message) =>
                        message.role == role &&
                        message.content.trim().isNotEmpty,
                  )
                  .firstOrNull
              case final message?)
            message.content.characters.take(1600).toString(),
    ].where((entry) => entry.trim().isNotEmpty).toList();
    if (entries.isEmpty) return '';
    return '${context.l10n(UiText.sessionContext)}\n\n${entries.join('\n\n')}';
  }

  Future<void> _confirm(ProviderProfile provider) async {
    final summary = _summary();
    final agentId =
        _agentId ??
        await _showNewAgent(
          context,
          widget.controller,
          provider: provider,
          template: widget.agent,
        );
    if (!mounted ||
        agentId == null ||
        widget.controller.workspaceGeneration != _generation) {
      return;
    }
    Navigator.of(context)
        .pop((agentId: agentId, summary: summary, generation: _generation));
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    final theme = EntraTheme.of(context);
    final provider = controller.providerFor(_providerId);
    final targets = controller.agents.where(
      (agent) => agent.providerId == _providerId,
    );
    final desktop = MediaQuery.sizeOf(context).width >= 840;
    return Dialog(
      alignment: desktop ? Alignment.topRight : Alignment.center,
      backgroundColor: theme.bgSurfaceRaised,
      elevation: 20,
      insetPadding: widget.insets,
      constraints: const BoxConstraints(maxWidth: 380),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: BorderSide(color: theme.border),
      ),
      child: SizedBox(
        width: 380,
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(10),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Padding(
                padding: const EdgeInsets.all(6),
                child: Text(
                  '${widget.agent.name} · ${context.l10n(UiText.runner)}',
                  style: theme.heading,
                ),
              ),
              for (final runner in controller.providers)
                Material(
                  color: runner.id == _providerId
                      ? theme.bgControlHover
                      : Colors.transparent,
                  borderRadius: BorderRadius.circular(8),
                  child: ListTile(
                    dense: true,
                    visualDensity: VisualDensity.compact,
                    leading: ProviderGlyph(runner.kind, size: 22),
                    title: Text(_providerLabel(context, runner)),
                    subtitle: Text(
                      [
                        controller.agents
                                .where((agent) => agent.providerId == runner.id)
                                .map((agent) => agent.modelName)
                                .nonNulls
                                .firstOrNull ??
                            context.l10n(UiText.runnerDefaults),
                        ?runner.version,
                      ].join(' · '),
                      style: theme.meta,
                    ),
                    trailing: runner.id == widget.agent.providerId
                        ? Row(
                            mainAxisSize: MainAxisSize.min,
                            spacing: 4,
                            children: [
                              Text(
                                context.l10n(UiText.providerCurrent),
                                style: theme.meta,
                              ),
                              Icon(Icons.check, size: 15, color: theme.accent),
                            ],
                          )
                        : EntraStatusBadge(
                            runner.status == 'ready'
                                ? AgentPresence.online
                                : AgentPresence.offline,
                            label: runner.status == 'ready'
                                ? context.l10n(UiText.connected)
                                : null,
                          ),
                    onTap: () => setState(() {
                      _providerId = runner.id;
                      _agentId = runner.id == widget.agent.providerId
                          ? widget.agent.id
                          : null;
                    }),
                  ),
                ),
              if (controller.providers.isEmpty)
                _MutedLine(context.l10n(UiText.noProviders)),
              const Divider(height: 15),
              if (_providerId != widget.agent.providerId) ...[
                Padding(
                  padding: const EdgeInsets.all(6),
                  child: Text(
                    context.l10n(UiText.differentRunnerSession),
                    style: theme.meta,
                  ),
                ),
                DropdownButtonFormField<String>(
                  key: ValueKey(_providerId),
                  initialValue: _agentId ?? '',
                  isExpanded: true,
                  decoration: InputDecoration(
                    labelText: context.l10n(UiText.agent),
                  ),
                  items: [
                    for (final agent in targets)
                      DropdownMenuItem(
                        value: agent.id,
                        child: Text(
                          agent.name,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                    DropdownMenuItem(
                      value: '',
                      child: Text(context.l10n(UiText.newAgent)),
                    ),
                  ],
                  onChanged: (value) =>
                      setState(() => _agentId = value == '' ? null : value),
                ),
              ],
              RadioGroup<bool>(
                groupValue: _migrate,
                onChanged: (value) => setState(() => _migrate = value ?? true),
                child: Column(
                  children: [
                    for (final (value, label, subtitle) in [
                      (true, UiText.migrateContext, UiText.migrateContextSub),
                      (false, UiText.freshSession, UiText.freshSessionSub),
                    ])
                      RadioListTile<bool>(
                        dense: true,
                        value: value,
                        title: Text(context.l10n(label)),
                        subtitle: Text(
                          context.l10n(subtitle),
                          style: theme.meta,
                        ),
                      ),
                  ],
                ),
              ),
              if (_migrate && _summary().isNotEmpty)
                Padding(
                  padding: const EdgeInsets.fromLTRB(8, 0, 8, 6),
                  child: Text(
                    context.l10n(UiText.migrationDraft),
                    style: theme.meta,
                  ),
                ),
              Wrap(
                alignment: WrapAlignment.end,
                spacing: 8,
                children: [
                  TextButton(
                    onPressed: () => Navigator.of(context).pop(),
                    child: Text(context.l10n(UiText.cancel)),
                  ),
                  FilledButton(
                    onPressed:
                        provider == null ||
                            provider.status != 'ready' ||
                            controller.connection !=
                                EntraConnection.connected ||
                            controller.workspaceGeneration != _generation
                        ? null
                        : () => _confirm(provider),
                    child: Text(context.l10n(UiText.switchRunner)),
                  ),
                ],
              ),
            ],
          ),
        ),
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
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 6),
    child: Center(child: Text(label, style: EntraTheme.of(context).meta)),
  );
}

class _ConversationEmpty extends StatelessWidget {
  const _ConversationEmpty({
    required this.loading,
    required this.avatar,
    required this.controller,
  });

  final bool loading;
  final AgentAvatar avatar;
  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    if (loading) {
      return const Center(child: CircularProgressIndicator(strokeWidth: 2));
    }
    final theme = EntraTheme.of(context);
    final hour = controller.now().toLocal().hour;
    final greeting = !context.l10n.isChinese
        ? UiText.welcomeV3
        : hour < 12
        ? UiText.goodMorning
        : hour < 18
        ? UiText.goodAfternoon
        : UiText.goodEvening;
    final running = controller.tasks
        .where((task) => task.status == 'RUNNING')
        .length;
    final pending = controller.pendingApprovals.length;
    return Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 22),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            avatar,
            const SizedBox(height: 18),
            Text(
              context.l10n(greeting),
              style: theme.pageTitle.copyWith(fontSize: 26),
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 6),
            Text(
              context.l10n(UiText.welcomeDetail),
              style: theme.body.copyWith(color: theme.textSecondary),
              textAlign: TextAlign.center,
            ),
            if (running > 0 || pending > 0)
              Padding(
                padding: const EdgeInsets.only(top: 14),
                child: Wrap(
                  alignment: WrapAlignment.center,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  spacing: 8,
                  children: [
                    if (running > 0)
                      EntraStatusBadge(
                        AgentPresence.working,
                        label: context.l10n(UiText.workingCount, [running]),
                        animate:
                            controller.animateTools &&
                            !controller.reducedMotion,
                      ),
                    if (pending > 0)
                      EntraStatusBadge(
                        AgentPresence.waiting,
                        label: context.l10n(UiText.approvalCount, [pending]),
                      ),
                    TextButton(
                      onPressed: () => controller.setTab(WorkspaceTab.tasks),
                      style: TextButton.styleFrom(
                        foregroundColor: theme.accentText,
                      ),
                      child: Text(context.l10n(UiText.viewTasks)),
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
            key: ValueKey(approval.id),
            approval: approval,
            loadMemory: controller.client.fetchMemoryApprovalPreview,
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
    final desktop = widget.desktop;
    final attachment = _attachment;
    final size = desktop ? 30.0 : 28.0;
    return SafeArea(
      top: false,
      minimum: EdgeInsets.fromLTRB(
        desktop ? 6 : 12,
        6,
        desktop ? 6 : 12,
        desktop ? 6 : 10,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ListenableBuilder(
            listenable: _focus,
            builder: (context, child) => !desktop
                ? ChatComposerSurface(
                    key: const ValueKey('workspace-composer-box'),
                    focused: _focus.hasFocus,
                    child: child!,
                  )
                : DecoratedBox(
                    key: const ValueKey('workspace-composer-box'),
                    decoration: BoxDecoration(
                      color: theme.bgComposer,
                      borderRadius: BorderRadius.circular(25),
                      border: Border.all(
                        color: _focus.hasFocus
                            ? theme.accent
                            : theme.composerBorder,
                      ),
                    ),
                    child: child,
                  ),
            child: ValueListenableBuilder(
              valueListenable: _input,
              builder: (context, value, _) {
                final skill = controller.skills
                    .where(
                      (skill) => RegExp(
                        '(^|\\s)@${RegExp.escape(skill.slug)}(?=\\s|\$)',
                      ).hasMatch(value.text),
                    )
                    .firstOrNull;
                return Padding(
                  padding: EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: desktop ? 4 : 8,
                  ),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (skill != null || attachment != null)
                        Wrap(
                          crossAxisAlignment: WrapCrossAlignment.center,
                          spacing: 6,
                          runSpacing: 4,
                          children: [
                            if (skill != null)
                              _ComposerTag(
                                icon: Icons.auto_awesome_outlined,
                                label: skill.name,
                                onPressed: _pickSkill,
                              ),
                            if (attachment != null) ...[
                              _ComposerTag(
                                icon: Icons.attach_file,
                                label: attachment.name,
                                onPressed: _attach,
                              ),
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
                            ],
                          ],
                        ),
                      ConstrainedBox(
                        constraints: BoxConstraints(
                          minHeight: desktop ? 38 : 28,
                        ),
                        child: Row(
                          spacing: desktop ? 3 : 6,
                          crossAxisAlignment: desktop
                              ? CrossAxisAlignment.center
                              : CrossAxisAlignment.end,
                          children: [
                            ConstrainedBox(
                              constraints: desktop
                                  ? const BoxConstraints()
                                  : const BoxConstraints.tightFor(
                                      width: 28,
                                      height: 28,
                                    ),
                              child: PopupMenuButton<UiText>(
                                enabled: agent != null,
                                tooltip: context.l10n(UiText.composerAdd),
                                icon: DecoratedBox(
                                  decoration: BoxDecoration(
                                    color: theme.bgControlActive,
                                    shape: BoxShape.circle,
                                  ),
                                  child: const Padding(
                                    padding: EdgeInsets.all(5),
                                    child: Icon(Icons.add, size: 17),
                                  ),
                                ),
                                padding: EdgeInsets.zero,
                                popUpAnimationStyle: _chatMenuAnimation(
                                  context,
                                  controller,
                                ),
                                onSelected: (value) =>
                                    value == UiText.attachment
                                    ? _attach()
                                    : _pickSkill(),
                                itemBuilder: (context) => [
                                  for (final (label, icon) in [
                                    (UiText.attachment, Icons.attach_file),
                                    (
                                      UiText.composerSkill,
                                      Icons.auto_awesome_outlined,
                                    ),
                                  ])
                                    PopupMenuItem(
                                      value: label,
                                      child: Row(
                                        spacing: 8,
                                        children: [
                                          Icon(icon, size: 16),
                                          Text(context.l10n(label)),
                                        ],
                                      ),
                                    ),
                                ],
                              ),
                            ),
                            Expanded(
                              child: Focus(
                                onKeyEvent: _onKey,
                                child: ConstrainedBox(
                                  constraints: desktop
                                      ? const BoxConstraints()
                                      : const BoxConstraints(maxHeight: 120),
                                  child: TextField(
                                    key: const ValueKey('workspace-composer'),
                                    controller: _input,
                                    focusNode: _focus,
                                    enabled: agent != null,
                                    onChanged: (value) =>
                                        _saveDraft(value, _attachment),
                                    minLines: 1,
                                    maxLines: desktop ? 5 : null,
                                    keyboardType: TextInputType.multiline,
                                    textInputAction: TextInputAction.send,
                                    onSubmitted: (_) => _send(),
                                    decoration: InputDecoration(
                                      isDense: !desktop,
                                      filled: false,
                                      hintText: agent == null
                                          ? context.l10n(UiText.selectAgent)
                                          : online
                                          ? context.l10n(UiText.messageAgent, [
                                              agent.name,
                                            ])
                                          : context.l10n(
                                              UiText.waitingConnection,
                                            ),
                                      border: InputBorder.none,
                                      enabledBorder: InputBorder.none,
                                      focusedBorder: InputBorder.none,
                                      disabledBorder: InputBorder.none,
                                      contentPadding: EdgeInsets.symmetric(
                                        vertical: desktop ? 7 : 3,
                                      ),
                                    ),
                                    style: desktop
                                        ? theme.body.copyWith(fontSize: 14)
                                        : chatTextStyle(theme),
                                  ),
                                ),
                              ),
                            ),
                            SizedBox.square(
                              dimension: size,
                              child: IconButton.filled(
                                key: const ValueKey('workspace-send'),
                                style: IconButton.styleFrom(
                                  backgroundColor: theme.actionFill,
                                  foregroundColor: theme.actionInk,
                                  disabledBackgroundColor:
                                      theme.bgControlActive,
                                  disabledForegroundColor: theme.textMuted,
                                  padding: EdgeInsets.zero,
                                  minimumSize: Size.zero,
                                  shape: const CircleBorder(),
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
                          ],
                        ),
                      ),
                    ],
                  ),
                );
              },
            ),
          ),
        ],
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
  });

  final IconData icon;
  final String label;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) => Tooltip(
    message: label,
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
                              style: theme.code.copyWith(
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
                        TaskStatusBadge(task.reviewPending ? 'FOR_REVIEW' : task.status),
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
                            style: theme.code.copyWith(color: theme.textMuted),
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
  const _WorkspacePage({
    required this.controller,
    required this.desktop,
    required this.scheduleAnchors,
  });

  final WorkspaceController controller;
  final bool desktop;
  final Map<ScheduleSection, GlobalKey> scheduleAnchors;

  @override
  Widget build(BuildContext context) {
    final tab = controller.activeTab;
    final key = ValueKey((controller, controller.workspaceGeneration));
    if (tab == WorkspaceTab.usage) {
      return UsageView(key: key, controller: controller, desktop: desktop);
    }
    if (tab == WorkspaceTab.devices) return DevicesView(controller: controller);
    if (tab == WorkspaceTab.channels) {
      return ChannelsView(key: key, controller: controller);
    }
    if (tab == WorkspaceTab.memory) {
      return MemoryView(key: key, controller: controller);
    }
    if (tab == WorkspaceTab.dream) {
      return DreamView(key: key, controller: controller);
    }
    if (tab == WorkspaceTab.tasks) {
      return TasksView(key: key, controller: controller);
    }
    if (tab == WorkspaceTab.skills) {
      return SkillsView(key: key, controller: controller);
    }
    if (tab == WorkspaceTab.outcomes) {
      return OutcomesView(
        key: key,
        controller: controller,
        anchors: scheduleAnchors,
      );
    }
    if (tab == WorkspaceTab.settings) {
      return SettingsView(key: ValueKey(controller), controller: controller);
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
    this.centered = false,
  });

  final String error;
  final bool centered;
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
    final field = TextField(
      controller: _tokenController,
      obscureText: true,
      autocorrect: false,
      enableSuggestions: false,
      textInputAction: TextInputAction.done,
      style: theme.body,
      decoration: InputDecoration(
        hintText: strings(UiText.accessToken),
        prefixIcon: widget.centered
            ? const Icon(Icons.key_outlined, size: 17)
            : null,
        contentPadding: EdgeInsets.symmetric(
          horizontal: 12,
          vertical: widget.centered ? 14 : 8,
        ),
      ),
      onSubmitted: (_) => unawaited(_submit()),
    );
    final submit = FilledButton(
      onPressed: _submitting ? null : () => unawaited(_submit()),
      child: Text(strings(UiText.signIn)),
    );
    if (widget.centered) {
      return Center(
        key: const ValueKey('workspace-error-banner'),
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 324),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                const Center(child: EntraAppIconWell(size: 56, markSize: 31)),
                const SizedBox(height: 18),
                Text(
                  strings(UiText.connectWorkspace),
                  textAlign: TextAlign.center,
                  style: theme.pageTitle,
                ),
                const SizedBox(height: 7),
                Text(
                  error,
                  textAlign: TextAlign.center,
                  style: theme.body.copyWith(color: theme.textMuted),
                ),
                const SizedBox(height: 23),
                field,
                const SizedBox(height: 9),
                SizedBox(height: 40, child: submit),
                const SizedBox(height: 8),
                Row(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    TextButton(
                      onPressed: widget.onRetry,
                      child: Text(strings(UiText.retry)),
                    ),
                    TextButton(
                      onPressed: widget.onDismiss,
                      child: Text(strings(UiText.later)),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      );
    }
    return ColoredBox(
      key: const ValueKey('workspace-error-banner'),
      color: widget.onSignInToken == null
          ? theme.danger.withValues(alpha: .10)
          : theme.bgSurface,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 4, 4, 6),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(
                  widget.onSignInToken == null
                      ? Icons.error_outline
                      : Icons.lock_outline,
                  color: widget.onSignInToken == null
                      ? theme.danger
                      : theme.textMuted,
                  size: 16,
                ),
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
                    Expanded(child: SizedBox(height: 34, child: field)),
                    const SizedBox(width: 8),
                    submit,
                  ],
                ),
              ),
          ],
        ),
      ),
    );
  }
}
