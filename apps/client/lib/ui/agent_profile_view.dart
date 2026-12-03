import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/entra_brand.dart';

class AgentProfileView extends StatelessWidget {
  const AgentProfileView({
    super.key,
    required this.controller,
    required this.agent,
    required this.presence,
    required this.desktop,
    required this.onSwitchRunner,
  });

  final WorkspaceController controller;
  final AgentModel agent;
  final AgentPresence presence;
  final bool desktop;
  final VoidCallback onSwitchRunner;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final provider = controller.providerFor(agent.providerId);
    final skills = controller.skills.where(
      (skill) => skill.installedAgentIds.contains(agent.id),
    );
    final conversations = controller.conversations.where(
      (row) => row.agentId == agent.id,
    );
    final memories = {
      for (final item in [
        ...controller.memories,
        ...controller.profileMemories,
      ])
        if (agent.memoryScopes.contains(item.scope) &&
            switch (item.scope) {
              'agent.private' => item.ownerId == agent.id,
              'project.shared' => item.ownerId == agent.projectId,
              'user.public' => true,
              _ => false,
            })
          item.id: item,
    }.values.toList()..sort((a, b) => b.updatedAt.compareTo(a.updatedAt));

    final summary = Column(
      crossAxisAlignment: desktop
          ? CrossAxisAlignment.start
          : CrossAxisAlignment.center,
      spacing: 4,
      children: [
        Text(
          agent.name,
          style: theme.pageTitle,
          textAlign: desktop ? null : TextAlign.center,
        ),
        if (agent.role.isNotEmpty || agent.description.isNotEmpty)
          Text(
            [
              agent.role,
              agent.description,
            ].where((text) => text.isNotEmpty).join(' · '),
            style: theme.body.copyWith(color: theme.textSecondary),
            textAlign: desktop ? null : TextAlign.center,
          ),
        EntraStatusPill(presence),
      ],
    );
    final avatar = AgentAvatar(
      agentId: agent.id,
      avatarId: agent.avatarId,
      status: presence,
      size: desktop ? 76 : 84,
      animateAvatars: controller.animateAvatars,
      reducedMotion: controller.reducedMotion,
    );
    final message = FilledButton.icon(
      onPressed: () {
        if (controller.activeAgentId == agent.id) {
          controller.closeAgentProfile();
        } else {
          controller.selectAgent(agent.id);
        }
      },
      icon: const Icon(Icons.chat_bubble_outline, size: 15),
      label: Text(context.l10n(UiText.sendMessage)),
    );
    final runner = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 15,
      children: [
        _ProfileGroup(
          title: context.l10n(UiText.runner),
          children: [
            _ProfileRow(
              leading: ProviderGlyph(
                provider?.kind ?? provider?.name,
                size: 30,
              ),
              title: provider?.name ?? agent.providerId,
              subtitle: [
                agent.modelName ?? context.l10n(UiText.runnerDefaults),
                ?provider?.version,
              ].join(' · '),
              trailing: EntraStatusBadge(
                provider?.status == 'ready'
                    ? AgentPresence.online
                    : AgentPresence.offline,
                label: provider?.status == 'ready'
                    ? context.l10n(UiText.connected)
                    : null,
              ),
              onTap: onSwitchRunner,
            ),
            _ProfileRow(
              icon: Icons.folder_outlined,
              title: context.l10n(UiText.workingDirectory),
              subtitle: agent.workspacePath.isEmpty ? '—' : agent.workspacePath,
            ),
          ],
        ),
        _ProfileGroup(
          title: context.l10n(UiText.toolsAndPermissions),
          children: agent.toolPermissions.isEmpty
              ? [
                  _ProfileRow(
                    icon: Icons.shield_outlined,
                    title: context.l10n(UiText.noProfileTools),
                  ),
                ]
              : [
                  for (final permission in agent.toolPermissions)
                    _ProfileRow(
                      icon: Icons.build_outlined,
                      title: permission,
                      trailing: Text(
                        context.l10n(UiText.allowed),
                        style: theme.meta,
                      ),
                    ),
                ],
        ),
      ],
    );
    final details = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 15,
      children: [
        _ProfileGroup(
          title: context.l10n(UiText.skills),
          count: skills.length,
          action: () => controller.setTab(WorkspaceTab.skills),
          children: [
            if (controller.loadingSkills) const LinearProgressIndicator(),
            if (!controller.loadingSkills && skills.isEmpty)
              _ProfileRow(
                icon: Icons.auto_awesome_outlined,
                title: context.l10n(UiText.noProfileSkills),
              ),
            for (final skill in skills)
              _ProfileRow(
                icon: Icons.auto_awesome_outlined,
                title: skill.name,
                subtitle:
                    'v${skill.currentVersion} · ${context.l10n.code(skill.validationStatus)}',
                onTap: () => controller.setTab(WorkspaceTab.skills),
              ),
          ],
        ),
        _ProfileGroup(
          title: context.l10n(UiText.memory),
          count: memories.length,
          action: () {
            controller.setTab(WorkspaceTab.memory);
            controller.refreshMemories();
          },
          children: [
            if (controller.loadingProfileMemories)
              const LinearProgressIndicator(),
            if (memories.isEmpty && !controller.loadingProfileMemories)
              _ProfileRow(
                icon: Icons.memory_outlined,
                title: context.l10n(UiText.noMemories),
              ),
            for (final memory in memories.take(5))
              _ProfileRow(
                icon: Icons.memory_outlined,
                title: memory.title,
                subtitle: context.l10n.code(memory.scope),
                onTap: () {
                  controller.setTab(WorkspaceTab.memory);
                  controller.refreshMemories(
                    scope: memory.scope,
                    query: memory.title,
                  );
                },
              ),
          ],
        ),
        _ProfileGroup(
          title: context.l10n(UiText.conversationHistory),
          count: conversations.length,
          children: [
            if (conversations.isEmpty)
              _ProfileRow(
                icon: Icons.chat_bubble_outline,
                title: context.l10n(UiText.noConversations),
              ),
            for (final conversation in conversations)
              _ProfileRow(
                icon: Icons.chat_bubble_outline,
                title: conversation.title,
                subtitle: _date(context, conversation.updatedAt),
                onTap: () => controller.selectConversation(conversation.id),
              ),
          ],
        ),
      ],
    );
    return PopScope(
      canPop: desktop,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && !desktop) controller.closeAgentProfile();
      },
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Container(
            height: desktop ? 56 : 52,
            padding: const EdgeInsets.symmetric(horizontal: 10),
            decoration: BoxDecoration(
              border: Border(bottom: BorderSide(color: theme.border)),
            ),
            child: Row(
              children: [
                TextButton.icon(
                  onPressed: controller.closeAgentProfile,
                  icon: const Icon(Icons.arrow_back, size: 16),
                  label: Text(context.l10n(UiText.backToChat)),
                ),
                const Spacer(),
                IconButton(
                  tooltip: context.l10n(UiText.switchRunner),
                  onPressed: onSwitchRunner,
                  icon: const Icon(Icons.swap_horiz),
                ),
              ],
            ),
          ),
          Expanded(
            child: LayoutBuilder(
              builder: (context, constraints) => SingleChildScrollView(
                padding: EdgeInsets.symmetric(
                  horizontal: desktop ? 28 : 16,
                  vertical: 24,
                ),
                child: Center(
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 1040),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      spacing: 22,
                      children: [
                        if (desktop)
                          Row(
                            spacing: 18,
                            children: [
                              avatar,
                              Expanded(child: summary),
                              message,
                            ],
                          )
                        else
                          Column(
                            spacing: 12,
                            children: [
                              avatar,
                              summary,
                              SizedBox(width: double.infinity, child: message),
                            ],
                          ),
                        if (desktop && constraints.maxWidth >= 730)
                          Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            spacing: 20,
                            children: [
                              Expanded(child: details),
                              SizedBox(width: 320, child: runner),
                            ],
                          )
                        else ...[
                          runner,
                          details,
                        ],
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  String? _date(BuildContext context, String value) {
    final date = DateTime.tryParse(value)?.toLocal();
    return date == null
        ? null
        : MaterialLocalizations.of(context).formatShortDate(date);
  }
}

class _ProfileGroup extends StatelessWidget {
  const _ProfileGroup({
    required this.title,
    required this.children,
    this.count,
    this.action,
  });

  final String title;
  final List<Widget> children;
  final int? count;
  final VoidCallback? action;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 6,
      children: [
        Row(
          spacing: 7,
          children: [
            Text(title, style: theme.heading.copyWith(fontSize: 13)),
            if (count != null) Text('$count', style: theme.meta),
            const Spacer(),
            if (action != null)
              TextButton(
                onPressed: action,
                style: TextButton.styleFrom(foregroundColor: theme.accentText),
                child: Text(context.l10n(UiText.all)),
              ),
          ],
        ),
        DecoratedBox(
          decoration: theme.group(),
          child: Column(
            children: [
              for (final (index, child) in children.indexed) ...[
                if (index > 0) const Divider(height: 1),
                child,
              ],
            ],
          ),
        ),
      ],
    );
  }
}

class _ProfileRow extends StatelessWidget {
  const _ProfileRow({
    required this.title,
    this.subtitle,
    this.icon,
    this.leading,
    this.trailing,
    this.onTap,
  });

  final String title;
  final String? subtitle;
  final IconData? icon;
  final Widget? leading;
  final Widget? trailing;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(12),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
        child: Row(
          spacing: 10,
          children: [
            leading ??
                Container(
                  width: 30,
                  height: 30,
                  decoration: BoxDecoration(
                    color: theme.bgSurfaceRaised,
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Icon(icon, size: 16),
                ),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(title, style: theme.body),
                  if (subtitle case final text?)
                    Text(
                      text,
                      style: theme.meta,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                ],
              ),
            ),
            ?trailing,
            if (onTap != null) const Icon(Icons.chevron_right, size: 15),
          ],
        ),
      ),
    );
  }
}
