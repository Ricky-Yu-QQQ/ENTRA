import 'package:flutter/material.dart';

import '../../l10n/app_strings.dart';
import '../../theme/entra_theme.dart';

class V3PageHeader extends StatelessWidget {
  const V3PageHeader({
    super.key,
    required this.title,
    this.detail,
    this.detailBadge = false,
    this.leading,
    this.actions = const [],
  });

  final String title;
  final String? detail;
  final bool detailBadge;
  final Widget? leading;
  final List<Widget> actions;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      height: 56,
      padding: const EdgeInsets.symmetric(horizontal: 16),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: theme.hairline)),
      ),
      child: Row(
        spacing: 8,
        children: [
          ?leading,
          Expanded(
            child: LayoutBuilder(
              builder: (context, constraints) {
                final heading = Text(
                  title,
                  style: theme.heading,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                );
                if (detail == null) return heading;
                final caption = detailBadge
                    ? V3Tag(detail!)
                    : Text(
                        detail!,
                        style: theme.meta,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      );
                if (constraints.maxWidth < 290) {
                  return Column(
                    mainAxisAlignment: MainAxisAlignment.center,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [heading, caption],
                  );
                }
                return Row(
                  spacing: 8,
                  children: [
                    Flexible(flex: 2, child: heading),
                    Flexible(child: caption),
                  ],
                );
              },
            ),
          ),
          ...actions,
        ],
      ),
    );
  }
}

class V3Inspector extends StatelessWidget {
  const V3Inspector({
    super.key,
    required this.title,
    required this.onClose,
    required this.children,
    this.detail,
    this.side = false,
  });

  static const width = 340.0;
  static const minimumSplitWidth = 820.0;

  final String title;
  final String? detail;
  final VoidCallback onClose;
  final List<Widget> children;
  final bool side;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      width: side ? width : double.infinity,
      color: theme.bgCanvas,
      foregroundDecoration: side
          ? BoxDecoration(
              border: Border(left: BorderSide(color: theme.border)),
            )
          : null,
      child: Column(
        children: [
          V3PageHeader(
            title: title,
            detail: detail,
            detailBadge: true,
            actions: [
              IconButton(
                tooltip: context.l10n(UiText.close),
                icon: const Icon(Icons.close, size: 18),
                onPressed: onClose,
              ),
            ],
          ),
          Expanded(
            child: SingleChildScrollView(
              padding: const EdgeInsets.fromLTRB(18, 14, 18, 24),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: children,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

Future<void> showV3Inspector(BuildContext context, WidgetBuilder builder) =>
    showModalBottomSheet<void>(
      context: context,
      useSafeArea: true,
      isScrollControlled: true,
      showDragHandle: true,
      constraints: const BoxConstraints(maxWidth: 600),
      builder: (context) => FractionallySizedBox(
        heightFactor: .88,
        child: SafeArea(top: false, child: builder(context)),
      ),
    );

class V3Tag extends StatelessWidget {
  const V3Tag(this.label, {super.key, this.color, this.fill, this.icon});

  final String label;
  final Color? color;
  final Color? fill;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: fill ?? theme.bgSurfaceRaised,
        borderRadius: BorderRadius.circular(11),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        spacing: 4,
        children: [
          if (icon case final glyph?)
            Icon(glyph, size: 12, color: color ?? theme.textSecondary),
          Flexible(
            child: Text(
              label,
              style: theme.meta.copyWith(color: color ?? theme.textSecondary),
            ),
          ),
        ],
      ),
    );
  }
}

class V3CardGrid extends StatelessWidget {
  const V3CardGrid({
    super.key,
    required this.children,
    required this.twoColumns,
    this.minimumCardWidth = 260,
  });

  final List<Widget> children;
  final bool twoColumns;
  final double minimumCardWidth;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      const gap = 12.0;
      final split =
          twoColumns && constraints.maxWidth >= minimumCardWidth * 2 + gap;
      final width = split
          ? (constraints.maxWidth - gap) / 2
          : constraints.maxWidth;
      return Wrap(
        spacing: gap,
        runSpacing: gap,
        children: [
          for (final child in children) SizedBox(width: width, child: child),
        ],
      );
    },
  );
}
