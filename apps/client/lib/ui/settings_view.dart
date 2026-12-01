import 'package:flutter/material.dart';

import '../l10n/app_strings.dart';
import '../services/entra_api_client.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/workspace_manager.dart';

class SettingsView extends StatelessWidget {
  const SettingsView({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final baseUrl = controller.client.baseUrl;
    final server = Uri(
      scheme: baseUrl.scheme,
      host: baseUrl.host,
      port: baseUrl.port,
    );
    final connection = switch (controller.connection) {
      EntraConnection.connected => UiText.connected,
      EntraConnection.connecting => UiText.connecting,
      EntraConnection.reconnecting => UiText.reconnecting,
      EntraConnection.disconnected => UiText.offline,
    };
    return ManagerPage(
      key: const PageStorageKey('settings-view'),
      children: [
        ManagerHeader(
          title: context.l10n(UiText.settings),
          subtitle: context.l10n(UiText.settingsSubtitle),
        ),
        ManagerCard(
          icon: Icons.palette_outlined,
          children: [
            Text(context.l10n(UiText.appearance), style: theme.heading),
            ManagerSegmentedControl<ThemeMode>(
              value: theme.isDark ? ThemeMode.dark : ThemeMode.light,
              segments: {
                ThemeMode.dark: context.l10n(UiText.deepDark),
                ThemeMode.light: context.l10n(UiText.lightAppearance),
              },
              onChanged: controller.setThemeMode,
            ),
          ],
        ),
        ManagerCard(
          icon: Icons.auto_awesome_outlined,
          children: [
            Text(context.l10n(UiText.animationSettings), style: theme.heading),
            ManagerSegmentedControl<bool>(
              value: controller.reducedMotion,
              segments: {
                false: context.l10n(UiText.fullMotion),
                true: context.l10n(UiText.reducedMotion),
              },
              onChanged: (value) =>
                  controller.setAnimationPreferences(reducedMotion: value),
            ),
            for (final (label, enabled, onChanged)
                in <(UiText, bool, ValueChanged<bool>)>[
                  (
                    UiText.animateAvatars,
                    controller.animateAvatars,
                    (value) => controller.setAnimationPreferences(
                      animateAvatars: value,
                    ),
                  ),
                  (
                    UiText.animateTyping,
                    controller.animateTyping,
                    (value) => controller.setAnimationPreferences(
                      animateTyping: value,
                    ),
                  ),
                  (
                    UiText.animateTools,
                    controller.animateTools,
                    (value) =>
                        controller.setAnimationPreferences(animateTools: value),
                  ),
                ])
              SwitchListTile(
                key: ValueKey(label.name),
                contentPadding: EdgeInsets.zero,
                dense: true,
                title: Text(context.l10n(label)),
                value: enabled,
                onChanged: onChanged,
              ),
          ],
        ),
        ManagerCard(
          icon: Icons.language,
          children: [
            Text(context.l10n(UiText.language), style: theme.heading),
            ManagerSegmentedControl<AppLocale>(
              value: controller.locale,
              segments: const {AppLocale.zh: '简体中文', AppLocale.en: 'English'},
              onChanged: controller.setLocale,
            ),
          ],
        ),
        for (final (tab, label) in [
          (WorkspaceTab.providers, UiText.manageProviders),
          (WorkspaceTab.devices, UiText.manageDevices),
        ])
          ManagerCard(
            icon: tab.icon,
            children: [
              Align(
                alignment: Alignment.centerLeft,
                child: OutlinedButton(
                  onPressed: () => controller.setTab(tab),
                  child: Text(context.l10n(label)),
                ),
              ),
            ],
          ),
        ManagerCard(
          icon: Icons.info_outline,
          children: [
            Text(context.l10n(UiText.versionConnection), style: theme.heading),
            Text(
              context.l10n(UiText.clientVersion, [
                const String.fromEnvironment(
                  'ENTRA_VERSION',
                  defaultValue: '1.0.0',
                ),
              ]),
              style: theme.meta,
            ),
            Text(
              '${context.l10n(connection)} · Seq ${controller.lastSeq}',
              style: theme.meta.copyWith(
                color: controller.connection == EntraConnection.connected
                    ? theme.accentText
                    : theme.textMuted,
              ),
            ),
            Text(server.toString(), style: theme.monospace),
          ],
        ),
      ],
    );
  }
}
