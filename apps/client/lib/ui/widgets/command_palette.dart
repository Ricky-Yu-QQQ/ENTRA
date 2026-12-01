import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../theme/entra_theme.dart';
import '../../l10n/app_strings.dart';

class CommandPaletteEntry {
  const CommandPaletteEntry({
    required this.label,
    required this.category,
    required this.icon,
    required this.onSelected,
    this.keywords = '',
  });

  final String label;
  final String category;
  final String keywords;
  final IconData icon;
  final VoidCallback onSelected;

  bool matches(String query) {
    final searchText = '$label $category $keywords'.toLowerCase();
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
  }) async {
    final selected = await showDialog<CommandPaletteEntry>(
      context: context,
      builder: (context) => CommandPalette(entries: entries, query: query),
    );
    if (context.mounted) selected?.onSelected();
  }

  @override
  State<CommandPalette> createState() => _CommandPaletteState();
}

class _CommandPaletteState extends State<CommandPalette> {
  static const _itemHeight = 39.0;
  final _scroll = ScrollController();
  late String _query = widget.query;
  late final _input = TextEditingController(text: widget.query);

  @override
  void dispose() {
    _input.dispose();
    _scroll.dispose();
    super.dispose();
  }

  int _highlight = 0;

  List<CommandPaletteEntry> get _results =>
      widget.entries.where((entry) => entry.matches(_query)).toList();

  void _step(int delta) {
    final results = _results;
    if (results.isEmpty) return;
    setState(
      () => _highlight = (_highlight + delta).clamp(0, results.length - 1),
    );
    if (!_scroll.hasClients) return;
    final position = _scroll.position;
    final start = _highlight * _itemHeight;
    final end = start + _itemHeight;
    if (start < position.pixels) {
      _scroll.jumpTo(start);
    } else if (end > position.pixels + position.viewportDimension) {
      _scroll.jumpTo(
        (end - position.viewportDimension).clamp(0.0, position.maxScrollExtent),
      );
    }
  }

  void _submit() {
    final results = _results;
    if (results.isNotEmpty) Navigator.of(context).pop(results[_highlight]);
  }

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final results = _results;
    return CallbackShortcuts(
      bindings: {
        const SingleActivator(LogicalKeyboardKey.arrowDown): () => _step(1),
        const SingleActivator(LogicalKeyboardKey.arrowUp): () => _step(-1),
      },
      child: Dialog(
        alignment: const Alignment(0, -.58),
        insetPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
        constraints: const BoxConstraints(maxWidth: 560),
        child: SizedBox(
          width: 560,
          height: 370,
          child: Padding(
            padding: const EdgeInsets.all(9),
            child: Column(
              children: [
                Row(
                  children: [
                    const SizedBox(width: 8),
                    Icon(Icons.search, color: theme.textMuted),
                    const SizedBox(width: 12),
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
                        onChanged: (value) {
                          setState(() {
                            _query = value;
                            _highlight = 0;
                          });
                          if (_scroll.hasClients) _scroll.jumpTo(0);
                        },
                        onSubmitted: (_) => _submit(),
                      ),
                    ),
                    IconButton(
                      tooltip: context.l10n(UiText.closePalette),
                      icon: const Icon(Icons.close, size: 18),
                      onPressed: () => Navigator.of(context).pop(),
                    ),
                  ],
                ),
                const Divider(height: 10),
                Expanded(
                  child: results.isEmpty
                      ? Center(
                          child: Text(
                            context.l10n(UiText.noCommands),
                            style: TextStyle(color: theme.textMuted),
                          ),
                        )
                      : ListView.builder(
                          controller: _scroll,
                          itemExtent: _itemHeight,
                          itemCount: results.length,
                          itemBuilder: (context, index) {
                            final entry = results[index];
                            return ListTile(
                              dense: true,
                              selected: index == _highlight,
                              selectedColor: theme.textPrimary,
                              selectedTileColor: theme.bgControlActive,
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(8),
                              ),
                              leading: Icon(
                                entry.icon,
                                size: 18,
                                color: theme.textMuted,
                              ),
                              title: Text(
                                entry.label,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                              trailing: Text(
                                entry.category,
                                style: TextStyle(
                                  fontSize: 12,
                                  color: theme.textMuted,
                                ),
                              ),
                              onTap: () => Navigator.of(context).pop(entry),
                            );
                          },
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
