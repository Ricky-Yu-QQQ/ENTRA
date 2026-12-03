import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../theme/entra_theme.dart';
import '../../l10n/app_strings.dart';
import 'chat_layout.dart';

class CommandPaletteEntry {
  const CommandPaletteEntry({
    required this.label,
    required this.category,
    required this.icon,
    required this.onSelected,
    this.keywords = '',
    this.leading,
    this.trailing,
    this.subtitle,
    this.trailingIcon,
  });

  final String label;
  final String category;
  final String keywords;
  final IconData icon;
  final VoidCallback onSelected;
  final Widget? leading;
  final String? trailing;
  final Widget? subtitle;
  final Widget? trailingIcon;

  bool matches(String query) {
    final searchText = '$label $category $keywords ${trailing ?? ''}'
        .toLowerCase();
    return query
        .toLowerCase()
        .trim()
        .split(RegExp(r'\s+'))
        .every(searchText.contains);
  }
}

class CommandPalette extends StatefulWidget {
  const CommandPalette({super.key, required this.entries, this.query = ''});

  final List<CommandPaletteEntry> entries;
  final String query;

  static Future<void> show(
    BuildContext context,
    List<CommandPaletteEntry> entries, {
    String query = '',
    bool animate = true,
  }) async {
    final duration = animate && !MediaQuery.disableAnimationsOf(context)
        ? workspacePanelDuration
        : Duration.zero;
    final selected = await showGeneralDialog<CommandPaletteEntry>(
      context: context,
      barrierDismissible: true,
      barrierLabel: MaterialLocalizations.of(context).modalBarrierDismissLabel,
      transitionDuration: duration,
      pageBuilder: (context, _, _) => SafeArea(
        child: CommandPalette(entries: entries, query: query),
      ),
      transitionBuilder: (context, animation, _, child) {
        if (duration == Duration.zero) return child;
        final progress = animation.drive(
          CurveTween(curve: workspacePanelCurve),
        );
        return FadeTransition(
          opacity: progress,
          child: AnimatedBuilder(
            animation: progress,
            builder: (context, child) => Transform.translate(
              offset: Offset(0, 6 * (1 - progress.value)),
              child: child,
            ),
            child: child,
          ),
        );
      },
    );
    if (context.mounted) selected?.onSelected();
  }

  @override
  State<CommandPalette> createState() => _CommandPaletteState();
}

class _CommandPaletteState extends State<CommandPalette> {
  static const _rowHeight = 48.0;
  static const _groupHeight = 28.0;
  final _scroll = ScrollController();
  late final _input = TextEditingController(text: widget.query);
  String? _category;
  int _highlight = 0;

  Map<String, List<CommandPaletteEntry>> _groups(BuildContext context) {
    final groups = <String, List<CommandPaletteEntry>>{
      context.l10n(UiText.agent): [],
      context.l10n(UiText.conversation): [],
      context.l10n(UiText.command): [],
    };
    for (final entry in widget.entries) {
      if ((_category == null || _category == entry.category) &&
          entry.matches(_input.text)) {
        (groups[entry.category] ??= []).add(entry);
      }
    }
    groups.removeWhere((_, entries) => entries.isEmpty);
    return groups;
  }

  void _resetHighlight() {
    _highlight = 0;
    if (_scroll.hasClients) _scroll.jumpTo(0);
  }

  void _step(
    int delta,
    List<CommandPaletteEntry> results,
    List<double> offsets,
  ) {
    if (results.isEmpty) return;
    setState(
      () => _highlight = (_highlight + delta).clamp(0, results.length - 1),
    );
    if (!_scroll.hasClients) return;
    final position = _scroll.position;
    final start = offsets[_highlight];
    final end = start + _rowHeight;
    if (start < position.pixels) {
      _scroll.jumpTo(start);
    } else if (end > position.pixels + position.viewportDimension) {
      _scroll.jumpTo(
        (end - position.viewportDimension).clamp(0.0, position.maxScrollExtent),
      );
    }
  }

  @override
  void dispose() {
    _input.dispose();
    _scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final groups = _groups(context);
    final results = groups.values.expand((entries) => entries).toList();
    final offsets = <double>[];
    final rows = <Widget>[];
    var offset = 6.0;
    for (final group in groups.entries) {
      rows.add(
        SizedBox(
          height: _groupHeight,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 10),
            child: Align(
              alignment: Alignment.centerLeft,
              child: Text(
                group.key == context.l10n(UiText.agent)
                    ? context.l10n(UiText.switchAgentV3)
                    : group.key,
                style: theme.meta.copyWith(fontSize: 11.5),
              ),
            ),
          ),
        ),
      );
      offset += _groupHeight;
      for (final entry in group.value) {
        final selected = offsets.length == _highlight;
        offsets.add(offset);
        offset += _rowHeight;
        rows.add(
          SizedBox(
            height: _rowHeight,
            child: Material(
              color: selected ? theme.bgControlHover : Colors.transparent,
              borderRadius: BorderRadius.circular(8),
              child: InkWell(
                borderRadius: BorderRadius.circular(8),
                onTap: () => Navigator.of(context).pop(entry),
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                  child: Row(
                    spacing: 10,
                    children: [
                      entry.leading ?? Icon(entry.icon, size: 17),
                      Expanded(
                        child: Column(
                          mainAxisAlignment: MainAxisAlignment.center,
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              entry.label,
                              style: theme.heading.copyWith(fontSize: 13.5),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                            ?entry.subtitle,
                          ],
                        ),
                      ),
                      ?entry.trailingIcon,
                      if (entry.trailing case final trailing?)
                        Flexible(
                          child: Text(
                            trailing,
                            style: theme.meta,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                      if (selected) const _PaletteTag('↵'),
                    ],
                  ),
                ),
              ),
            ),
          ),
        );
      }
    }
    return CallbackShortcuts(
      bindings: {
        const SingleActivator(LogicalKeyboardKey.arrowDown): () =>
            _step(1, results, offsets),
        const SingleActivator(LogicalKeyboardKey.arrowUp): () =>
            _step(-1, results, offsets),
        const SingleActivator(LogicalKeyboardKey.escape): () =>
            Navigator.of(context).pop(),
      },
      child: Dialog(
        alignment: const Alignment(0, -.58),
        insetPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
        constraints: const BoxConstraints(maxWidth: 600),
        backgroundColor: theme.bgSurfaceRaised,
        elevation: 24,
        shadowColor: Colors.black87,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(12),
          side: BorderSide(color: theme.border),
        ),
        clipBehavior: Clip.antiAlias,
        child: SizedBox(
          width: 600,
          height: (offset + 94).clamp(160, 440),
          child: Column(
            children: [
              SizedBox(
                height: 51,
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12),
                  child: Row(
                    spacing: 7,
                    children: [
                      const Icon(Icons.search, size: 18),
                      Expanded(
                        child: TextField(
                          controller: _input,
                          autofocus: true,
                          key: const ValueKey('command-palette-query'),
                          decoration: InputDecoration(
                            filled: false,
                            hintText: context.l10n(UiText.searchWorkspace),
                            border: InputBorder.none,
                            enabledBorder: InputBorder.none,
                            focusedBorder: InputBorder.none,
                          ),
                          onChanged: (_) => setState(_resetHighlight),
                          onSubmitted: (_) {
                            if (results.isNotEmpty) {
                              Navigator.of(context).pop(results[_highlight]);
                            }
                          },
                        ),
                      ),
                      for (final label in [UiText.agent, UiText.conversation])
                        _PaletteTag(
                          label == UiText.agent ? 'Agent' : context.l10n(label),
                          selected: _category == context.l10n(label),
                          onTap: () => setState(() {
                            final category = context.l10n(label);
                            _category = _category == category ? null : category;
                            _resetHighlight();
                          }),
                        ),
                    ],
                  ),
                ),
              ),
              const Divider(height: 1),
              Expanded(
                child: results.isEmpty
                    ? Center(
                        child: Text(
                          context.l10n(UiText.noCommands),
                          style: theme.meta,
                        ),
                      )
                    : ListView(
                        controller: _scroll,
                        padding: const EdgeInsets.all(6),
                        children: rows,
                      ),
              ),
              const Divider(height: 1),
              SizedBox(
                height: 36,
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12),
                  child: Row(
                    spacing: 10,
                    children: [
                      Text(
                        context.l10n(UiText.paletteNavigate),
                        style: theme.meta,
                      ),
                      Text(context.l10n(UiText.paletteOpen), style: theme.meta),
                      const Spacer(),
                      InkWell(
                        onTap: () => Navigator.of(context).pop(),
                        child: Text(
                          context.l10n(UiText.paletteClose),
                          style: theme.meta,
                        ),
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

class _PaletteTag extends StatelessWidget {
  const _PaletteTag(this.label, {this.selected = false, this.onTap});

  final String label;
  final bool selected;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Material(
      color: selected ? theme.blueSoft : theme.bgSurface,
      borderRadius: BorderRadius.circular(5),
      child: InkWell(
        borderRadius: BorderRadius.circular(5),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
          child: Text(
            label,
            style: theme.meta.copyWith(
              fontSize: 11,
              color: selected ? theme.accentText : theme.textSecondary,
            ),
          ),
        ),
      ),
    );
  }
}
