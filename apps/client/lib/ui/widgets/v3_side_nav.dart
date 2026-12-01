import 'package:flutter/material.dart';

import '../../l10n/app_strings.dart';
import '../../theme/entra_theme.dart';

class V3SideNav extends StatelessWidget {
  const V3SideNav({
    super.key,
    required this.title,
    required this.groups,
    this.width = 250,
  });

  final String title;
  final List<V3SideNavGroup> groups;
  final double width;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      width: width,
      decoration: BoxDecoration(
        color: theme.bgSidebar,
        border: Border(right: BorderSide(color: theme.border)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Container(
            height: 56,
            alignment: Alignment.centerLeft,
            padding: const EdgeInsets.symmetric(horizontal: 14),
            child: Text(title, style: theme.heading),
          ),
          Expanded(
            child: ListView(
              padding: const EdgeInsets.symmetric(horizontal: 8),
              children: [
                for (final group in groups) ...[
                  if (group.label case final label?)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(8, 10, 8, 6),
                      child: Text(
                        label,
                        style: theme.meta.copyWith(fontSize: 11.5),
                      ),
                    ),
                  for (final item in group.items) _NavRow(item),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class V3SideNavGroup {
  const V3SideNavGroup({this.label, required this.items});

  final String? label;
  final List<V3SideNavItem> items;
}

class V3SideNavItem {
  const V3SideNavItem({
    this.id,
    this.controlKey,
    required this.label,
    required this.icon,
    required this.onTap,
    this.active = false,
    this.count,
    this.reviewCount,
  });

  final String? id;
  final Key? controlKey;
  final String label;
  final IconData icon;
  final VoidCallback onTap;
  final bool active;
  final int? count;
  final int? reviewCount;
}

class _NavRow extends StatelessWidget {
  const _NavRow(this.item);

  final V3SideNavItem item;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final radius = BorderRadius.circular(8);
    return Semantics(
      key: item.controlKey,
      selected: item.active,
      child: Material(
        color: item.active ? theme.bgSurface : Colors.transparent,
        shape: RoundedRectangleBorder(
          borderRadius: radius,
          side: item.active
              ? BorderSide(color: theme.hairline)
              : BorderSide.none,
        ),
        child: InkWell(
          key: item.id == null ? null : ValueKey('nav-${item.id}'),
          borderRadius: radius,
          onTap: item.onTap,
          child: Container(
            height: 34,
            padding: const EdgeInsets.symmetric(horizontal: 9),
            child: Row(
              spacing: 10,
              children: [
                Icon(
                  item.icon,
                  size: 16,
                  color: item.active ? theme.textPrimary : theme.textSecondary,
                ),
                Expanded(
                  child: Text(
                    item.label,
                    overflow: TextOverflow.ellipsis,
                    style: theme.body.copyWith(
                      fontSize: 13,
                      color: item.active || !theme.isDark
                          ? theme.textPrimary
                          : const Color(0xFFC9C9CE),
                    ),
                  ),
                ),
                if (item.reviewCount case final count? when count > 0)
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 2,
                    ),
                    decoration: BoxDecoration(
                      color: theme.blueSoft,
                      borderRadius: BorderRadius.circular(11),
                    ),
                    child: Text(
                      context.l10n(UiText.reviewCount, [count]),
                      style: theme.meta.copyWith(
                        fontSize: 11.5,
                        color: theme.accentText,
                      ),
                    ),
                  )
                else if (item.count case final count?)
                  Text('$count', style: theme.meta.copyWith(fontSize: 11.5)),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
