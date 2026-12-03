import 'dart:async';

import 'package:flutter/material.dart';

import '../l10n/app_strings.dart';
import '../services/entra_api_client.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'devices_view.dart';
import 'providers_view.dart';
import 'widgets/entra_brand.dart';
import 'widgets/v3_side_nav.dart';
import 'widgets/v3_workspace.dart';
import 'widgets/workspace_manager.dart';

enum _SettingsSection {
  profile(UiText.profileSettings, Icons.person_outline),
  usage(UiText.usage, Icons.bar_chart),
  appearance(UiText.appearance, Icons.light_mode_outlined),
  motion(UiText.animationPage, Icons.play_circle_outline),
  language(UiText.language, Icons.translate),
  memory(UiText.memoryLearning, Icons.hub_outlined),
  skills(UiText.skills, Icons.auto_awesome_outlined),
  dream(UiText.dream, Icons.nightlight_outlined),
  tasks(UiText.tasks, Icons.checklist),
  channels(UiText.channels, Icons.forum_outlined),
  runners(UiText.runners, Icons.memory_outlined),
  devices(UiText.devicesNodes, Icons.devices_outlined),
  about(UiText.aboutEntra, Icons.info_outline);

  const _SettingsSection(this.label, this.icon);
  final UiText label;
  final IconData icon;
}

const _settingsGroups = {
  UiText.accountSection: [_SettingsSection.profile, _SettingsSection.usage],
  UiText.preferencesSection: [
    _SettingsSection.appearance,
    _SettingsSection.motion,
    _SettingsSection.language,
  ],
  UiText.agentSettingsSection: [
    _SettingsSection.memory,
    _SettingsSection.skills,
    _SettingsSection.dream,
    _SettingsSection.tasks,
    _SettingsSection.channels,
    _SettingsSection.runners,
    _SettingsSection.devices,
  ],
  UiText.aboutEntra: [_SettingsSection.about],
};

const _version = String.fromEnvironment('ENTRA_VERSION', defaultValue: '1.0.0');

class SettingsView extends StatefulWidget {
  const SettingsView({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  State<SettingsView> createState() => _SettingsViewState();
}

class _SettingsViewState extends State<SettingsView> {
  _SettingsSection? _section;

  WorkspaceController get controller => widget.controller;

  void _open(_SettingsSection section) {
    final tab = switch (section) {
      _SettingsSection.usage => WorkspaceTab.usage,
      _SettingsSection.memory => WorkspaceTab.memory,
      _SettingsSection.skills => WorkspaceTab.skills,
      _SettingsSection.dream => WorkspaceTab.dream,
      _SettingsSection.tasks => WorkspaceTab.tasks,
      _SettingsSection.channels => WorkspaceTab.channels,
      _ => null,
    };
    if (tab != null) {
      controller.setTab(tab);
      return;
    }
    if (section == _section) return;
    setState(() => _section = section);
    if (section == _SettingsSection.runners) {
      unawaited(controller.refreshEdgeRelayStatus());
    }
    if (section == _SettingsSection.devices) {
      unawaited(controller.refreshDevices());
    }
  }

  bool _isAvailable(_SettingsSection section) =>
      section != _SettingsSection.channels || controller.hasCollaboration;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: controller,
    builder: (context, _) {
      final desktop = MediaQuery.sizeOf(context).width >= 840;
      final content = _content(context, desktop);
      if (!desktop) {
        return Column(
          children: [
            if (_section case final section?)
              V3PageHeader(
                title: context.l10n(section.label),
                leading: IconButton(
                  tooltip: MaterialLocalizations.of(context).backButtonTooltip,
                  onPressed: () => setState(() => _section = null),
                  icon: const Icon(Icons.arrow_back),
                ),
              ),
            Expanded(child: content),
          ],
        );
      }
      return Row(
        children: [
          V3SideNav(
            key: const ValueKey('settings-side-nav'),
            title: context.l10n(UiText.settings),
            groups: [
              for (final MapEntry(:key, :value) in _settingsGroups.entries)
                V3SideNavGroup(
                  label: key == UiText.aboutEntra ? null : context.l10n(key),
                  items: [
                    for (final section in value.where(_isAvailable))
                      V3SideNavItem(
                        id: 'settings-${section.name}',
                        label: context.l10n(section.label),
                        icon: section.icon,
                        active: _section == section,
                        onTap: () => _open(section),
                      ),
                  ],
                ),
            ],
          ),
          Expanded(child: content),
        ],
      );
    },
  );

  Widget _content(BuildContext context, bool desktop) {
    if (_section == _SettingsSection.runners) {
      return ProvidersView(controller: controller, embedded: true);
    }
    if (_section == _SettingsSection.devices) {
      return DevicesView(controller: controller, embedded: true);
    }
    return ManagerPage(
      key: PageStorageKey(('settings-view', _section, desktop)),
      width: 760,
      top: 20,
      children: [
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: 16,
          children: [
            if (_section case final section?)
              _sectionContent(context, section, title: desktop)
            else if (desktop) ...[
              _sectionContent(context, _SettingsSection.appearance),
              _sectionContent(context, _SettingsSection.motion),
              _sectionContent(context, _SettingsSection.language),
              _sectionContent(context, _SettingsSection.profile),
              _links(context, UiText.accountSection, [_SettingsSection.usage]),
              _links(
                context,
                UiText.agentSettingsSection,
                _settingsGroups[UiText.agentSettingsSection]!,
              ),
              _sectionContent(context, _SettingsSection.about),
            ] else ...[
              _profile(context, onTap: () => _open(_SettingsSection.profile)),
              for (final MapEntry(:key, :value) in _settingsGroups.entries)
                _links(
                  context,
                  key,
                  value.where((section) => section != _SettingsSection.profile),
                ),
            ],
          ],
        ),
      ],
    );
  }

  Widget _sectionContent(
    BuildContext context,
    _SettingsSection section, {
    bool title = true,
  }) {
    final theme = EntraTheme.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 8,
      children: [
        if (title) Text(context.l10n(section.label), style: theme.heading),
        switch (section) {
          _SettingsSection.profile => _profile(context),
          _SettingsSection.appearance => _SettingsGroup(
            children: [
              Padding(
                padding: const EdgeInsets.all(12),
                child: ManagerSegmentedControl<ThemeMode>(
                  value: theme.isDark ? ThemeMode.dark : ThemeMode.light,
                  segments: {
                    ThemeMode.dark: context.l10n(UiText.deepDark),
                    ThemeMode.light: context.l10n(UiText.lightAppearance),
                  },
                  onChanged: controller.setThemeMode,
                ),
              ),
            ],
          ),
          _SettingsSection.motion => _AnimationSettings(controller: controller),
          _SettingsSection.language => _SettingsGroup(
            children: [
              Padding(
                padding: const EdgeInsets.all(12),
                child: ManagerSegmentedControl<AppLocale>(
                  value: controller.locale,
                  segments: const {
                    AppLocale.zh: '简体中文',
                    AppLocale.en: 'English',
                  },
                  onChanged: controller.setLocale,
                ),
              ),
            ],
          ),
          _SettingsSection.about => _SettingsGroup(
            children: [
              ListTile(
                title: Text(context.l10n(UiText.clientVersion, [_version])),
              ),
              ListTile(
                title: Text(context.l10n(UiText.versionConnection)),
                subtitle: Text(_server(), style: theme.code),
                trailing: EntraStatusBadge(
                  controller.connection == EntraConnection.connected
                      ? AgentPresence.online
                      : AgentPresence.offline,
                  label: '${_connection(context)} · Seq ${controller.lastSeq}',
                ),
              ),
            ],
          ),
          _ => const SizedBox.shrink(),
        },
      ],
    );
  }

  String _server() {
    final base = controller.client.baseUrl;
    return Uri(
      scheme: base.scheme,
      host: base.host,
      port: base.port,
    ).toString();
  }

  String _connection(BuildContext context) =>
      context.l10n(switch (controller.connection) {
        EntraConnection.connected => UiText.connected,
        EntraConnection.connecting => UiText.connecting,
        EntraConnection.reconnecting => UiText.reconnecting,
        EntraConnection.disconnected => UiText.offline,
      });

  Widget _profile(BuildContext context, {VoidCallback? onTap}) {
    final theme = EntraTheme.of(context);
    final deviceId = controller.deviceCredentials?.deviceId;
    final name =
        controller.devices
            .where((device) => device.id == deviceId)
            .firstOrNull
            ?.name ??
        context.l10n(UiText.localAccount);
    return _SettingsGroup(
      children: [
        ListTile(
          onTap: onTap,
          contentPadding: const EdgeInsets.symmetric(
            horizontal: 14,
            vertical: 6,
          ),
          leading: CircleAvatar(
            radius: 24,
            backgroundColor: theme.bgSurfaceRaised,
            foregroundColor: theme.textPrimary,
            child: Text(
              name.characters.firstOrNull?.toUpperCase() ?? 'U',
              style: theme.heading,
            ),
          ),
          title: Text(name, style: theme.heading),
          subtitle: Text(_server(), style: theme.meta),
          trailing: onTap == null
              ? null
              : const Icon(Icons.chevron_right, size: 18),
        ),
      ],
    );
  }

  Widget _links(
    BuildContext context,
    UiText group,
    Iterable<_SettingsSection> sections,
  ) {
    final theme = EntraTheme.of(context);
    final values = {
      _SettingsSection.appearance: context.l10n(
        theme.isDark ? UiText.deepDark : UiText.lightAppearance,
      ),
      _SettingsSection.motion: context.l10n(
        controller.reducedMotion ? UiText.reducedMotion : UiText.fullMotion,
      ),
      _SettingsSection.language: controller.locale == AppLocale.zh
          ? '简体中文'
          : 'English',
      _SettingsSection.skills: '${controller.skills.length}',
      _SettingsSection.runners:
          '${controller.providers.where((provider) => provider.status == 'ready').length}',
      _SettingsSection.devices:
          '${controller.devices.where((device) => !device.revoked).length}',
      _SettingsSection.about: '$_version · ${_connection(context)}',
    };
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 8,
      children: [
        Padding(
          padding: const EdgeInsets.only(left: 14),
          child: Text(context.l10n(group), style: theme.meta),
        ),
        _SettingsGroup(
          children: [
            for (final section in sections.where(_isAvailable))
              InkWell(
                key: ValueKey('settings-link-${section.name}'),
                onTap: () => _open(section),
                child: Container(
                  constraints: const BoxConstraints(minHeight: 50),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 13,
                    vertical: 8,
                  ),
                  child: Row(
                    spacing: 8,
                    children: [
                      Container(
                        width: 30,
                        height: 30,
                        decoration: BoxDecoration(
                          color: theme.bgSurfaceRaised,
                          borderRadius: BorderRadius.circular(9),
                        ),
                        child: Icon(
                          section.icon,
                          size: 16,
                          color: theme.textPrimary,
                        ),
                      ),
                      Expanded(
                        child: Text(
                          context.l10n(section.label),
                          style: theme.body,
                        ),
                      ),
                      if (values[section] case final value?)
                        Flexible(
                          child: Text(
                            value,
                            style: theme.meta,
                            textAlign: TextAlign.end,
                          ),
                        ),
                      Icon(
                        Icons.chevron_right,
                        size: 16,
                        color: theme.textSecondary,
                      ),
                    ],
                  ),
                ),
              ),
          ],
        ),
      ],
    );
  }
}

class _SettingsGroup extends StatelessWidget {
  const _SettingsGroup({required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Material(
      color: theme.bgSurface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: BorderSide(color: theme.border),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          for (final (index, child) in children.indexed) ...[
            if (index > 0) Divider(height: 1, color: theme.border),
            child,
          ],
        ],
      ),
    );
  }
}

class _AnimationSettings extends StatelessWidget {
  const _AnimationSettings({required this.controller});

  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final agent = controller.activeAgent ?? controller.agents.firstOrNull;
    final avatarId = agent?.id ?? 'entra';
    final provider = agent == null
        ? null
        : controller.providerFor(agent.providerId)?.kind;
    final options = <(String, UiText, UiText, bool, ValueChanged<bool>)>[
      (
        UiText.animateAvatars.name,
        UiText.animateAvatars,
        UiText.animateAvatarsDesc,
        controller.animateAvatars,
        (value) => controller.setAnimationPreferences(animateAvatars: value),
      ),
      (
        UiText.animateTyping.name,
        UiText.animateTyping,
        UiText.animateTypingDesc,
        controller.animateTyping,
        (value) => controller.setAnimationPreferences(animateTyping: value),
      ),
      (
        'animateTransitions',
        UiText.animateTransitionsLabel,
        UiText.animateTransitionsDesc,
        controller.animateTransitions,
        (value) =>
            controller.setAnimationPreferences(animateTransitions: value),
      ),
      (
        UiText.animateTools.name,
        UiText.animateTools,
        UiText.animateToolsDesc,
        controller.animateTools,
        (value) => controller.setAnimationPreferences(animateTools: value),
      ),
    ];
    final breathing =
        controller.animateAvatars &&
        !controller.reducedMotion &&
        !MediaQuery.disableAnimationsOf(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 12,
      children: [
        Row(
          spacing: 10,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            for (final reduced in [false, true])
              Expanded(
                child: _MotionChoice(
                  key: ValueKey(reduced ? 'motion-reduced' : 'motion-full'),
                  reduced: reduced,
                  selected: controller.reducedMotion == reduced,
                  avatarId: avatarId,
                  provider: provider,
                  animate: breathing,
                  onTap: () => controller.setAnimationPreferences(
                    reducedMotion: reduced,
                  ),
                ),
              ),
          ],
        ),
        Text(context.l10n(UiText.motionOptions), style: theme.meta),
        _SettingsGroup(
          children: [
            for (final (key, label, description, enabled, onChanged) in options)
              SwitchListTile(
                key: ValueKey(key),
                title: Text(context.l10n(label), style: theme.body),
                subtitle: Text(context.l10n(description), style: theme.meta),
                value: enabled,
                activeTrackColor: theme.accent,
                onChanged: onChanged,
              ),
          ],
        ),
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: 8,
          children: [
            Icon(Icons.info_outline, size: 15, color: theme.textSecondary),
            Expanded(
              child: Text(
                context.l10n(UiText.reducedMotionDesc),
                style: theme.meta,
              ),
            ),
          ],
        ),
        _SettingsGroup(
          children: [
            ListTile(
              key: const ValueKey('motion-preview'),
              leading: AgentAvatar(
                agentId: avatarId,
                provider: provider,
                size: 34,
                status: AgentPresence.thinking,
                animateAvatars: breathing,
                reducedMotion: controller.reducedMotion,
                badgeBgColor: theme.bgSurface,
              ),
              title: Text(
                context.l10n(UiText.motionPreview),
                style: theme.meta,
              ),
              subtitle: Text(
                [
                  context.l10n(UiText.thinking),
                  if (breathing) context.l10n(UiText.motionBreathing),
                ].join(' · '),
                style: theme.meta.copyWith(color: theme.purple),
              ),
            ),
          ],
        ),
      ],
    );
  }
}

class _MotionChoice extends StatelessWidget {
  const _MotionChoice({
    super.key,
    required this.reduced,
    required this.selected,
    required this.avatarId,
    required this.provider,
    required this.animate,
    required this.onTap,
  });

  final bool reduced;
  final bool selected;
  final String avatarId;
  final String? provider;
  final bool animate;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final radius = BorderRadius.circular(14);
    return Semantics(
      selected: selected,
      button: true,
      child: Material(
        color: theme.bgSurface,
        shape: RoundedRectangleBorder(
          borderRadius: radius,
          side: BorderSide(
            color: selected ? theme.accentBlueBorder : theme.border,
            width: selected ? 1.5 : 1,
          ),
        ),
        child: InkWell(
          borderRadius: radius,
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.all(12),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              spacing: 7,
              children: [
                Container(
                  height: 86,
                  decoration: BoxDecoration(
                    color: theme.bgCanvas,
                    borderRadius: BorderRadius.circular(10),
                  ),
                  alignment: Alignment.center,
                  child: SizedBox.expand(
                    child: Stack(
                      alignment: Alignment.center,
                      children: [
                        if (!reduced)
                          Positioned.fill(
                            child: CustomPaint(
                              painter: _MotionWave(theme.purple),
                            ),
                          ),
                        AgentAvatar(
                          agentId: avatarId,
                          provider: provider,
                          size: 46,
                          status: reduced
                              ? AgentPresence.idle
                              : AgentPresence.thinking,
                          animateAvatars: !reduced && animate,
                          showBadge: !reduced,
                        ),
                      ],
                    ),
                  ),
                ),
                Row(
                  spacing: 7,
                  children: [
                    Icon(
                      selected
                          ? Icons.radio_button_checked
                          : Icons.radio_button_unchecked,
                      size: 16,
                      color: selected ? theme.accent : theme.textSecondary,
                    ),
                    Flexible(
                      child: Text(
                        context.l10n(
                          reduced ? UiText.reducedMotion : UiText.fullMotion,
                        ),
                        style: theme.heading,
                      ),
                    ),
                  ],
                ),
                Padding(
                  padding: const EdgeInsets.only(left: 23),
                  child: Text(
                    context.l10n(
                      reduced
                          ? UiText.motionReducedDescription
                          : UiText.motionFullDescription,
                    ),
                    style: theme.meta,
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

class _MotionWave extends CustomPainter {
  const _MotionWave(this.color);

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final left = (size.width - 100) / 2;
    final center = size.height / 2;
    final path = Path()
      ..moveTo(left, center + 23)
      ..cubicTo(
        left + 42,
        center - 24,
        left + 60,
        center + 54,
        left + 100,
        center + 18,
      );
    final paint = Paint()
      ..color = color.withValues(alpha: .5)
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.5;
    for (final metric in path.computeMetrics()) {
      for (var start = 0.0; start < metric.length; start += 7) {
        canvas.drawPath(metric.extractPath(start, start + 3), paint);
      }
    }
  }

  @override
  bool shouldRepaint(_MotionWave oldDelegate) => oldDelegate.color != color;
}
