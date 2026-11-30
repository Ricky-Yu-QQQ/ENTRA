import 'dart:async';

import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../services/entra_api_client.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';

const _memoryScopes = ['user.public', 'project.shared', 'agent.private'];
const _memoryTypes = ['profile', 'log', 'note', 'outcome_ref'];

class MemoryView extends StatefulWidget {
  const MemoryView({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  State<MemoryView> createState() => _MemoryViewState();
}

class _MemoryViewState extends State<MemoryView> {
  WorkspaceController get _controller => widget.controller;
  late final int _workspaceGeneration;
  late final _search = TextEditingController(text: _controller.memoryQuery);
  Timer? _searchTimer;

  @override
  void initState() {
    super.initState();
    _workspaceGeneration = _controller.workspaceGeneration;
  }

  void _searchMemories(String? scope) {
    _searchTimer?.cancel();
    if (_controller.workspaceGeneration != _workspaceGeneration) return;
    final query = _search.text.trim();
    unawaited(
      _controller.refreshMemories(
        scope: scope,
        query: query.isEmpty ? null : query,
      ),
    );
  }

  void _openDialog({MemoryItem? memory, bool deleting = false}) {
    final controller = _controller;
    final generation = _workspaceGeneration;
    showDialog<void>(
      context: context,
      barrierDismissible: false,
      builder: (context) => _MemoryDialog(
        controller: controller,
        workspaceGeneration: generation,
        memory: memory,
        deleting: deleting,
      ),
    );
  }

  @override
  void dispose() {
    _searchTimer?.cancel();
    _search.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: _controller,
    builder: (context, _) {
      final theme = EntraTheme.of(context);
      final scope = _controller.memoryScope;
      final memories = _controller.memories;
      final error = _controller.memoryError;
      final loading = _controller.loadingMemories;
      return Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 830),
          child: ListView.builder(
            key: const PageStorageKey('memory-view'),
            padding: const EdgeInsets.fromLTRB(16, 16, 16, 24),
            itemCount: memories.length + 1,
            itemBuilder: (context, index) {
              if (index > 0) {
                final memory = memories[index - 1];
                return _MemoryCard(
                  key: ValueKey(memory.id),
                  memory: memory,
                  onEdit: () => _openDialog(memory: memory),
                  onDelete: () => _openDialog(memory: memory, deleting: true),
                );
              }
              return Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          'Memory',
                          style: Theme.of(context).textTheme.headlineSmall,
                        ),
                      ),
                      FilledButton.icon(
                        onPressed: () => _openDialog(),
                        icon: const Icon(Icons.add, size: 18),
                        label: const Text('New memory'),
                      ),
                    ],
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: _search,
                    textInputAction: TextInputAction.search,
                    decoration: InputDecoration(
                      labelText: 'Search memories',
                      prefixIcon: const Icon(Icons.search, size: 18),
                      suffixIcon: ValueListenableBuilder(
                        valueListenable: _search,
                        builder: (context, value, _) => value.text.isEmpty
                            ? const SizedBox.shrink()
                            : IconButton(
                                tooltip: 'Clear memory search',
                                onPressed: () {
                                  _search.clear();
                                  _searchMemories(scope);
                                },
                                icon: const Icon(Icons.clear, size: 18),
                              ),
                      ),
                      fillColor: theme.bgSurface,
                      filled: true,
                    ),
                    onChanged: (_) {
                      _searchTimer?.cancel();
                      _searchTimer = Timer(
                        const Duration(milliseconds: 300),
                        () => _searchMemories(_controller.memoryScope),
                      );
                    },
                    onSubmitted: (_) => _searchMemories(scope),
                  ),
                  const SizedBox(height: 8),
                  Wrap(
                    spacing: 6,
                    children: [
                      for (final filter in <String?>[null, ..._memoryScopes])
                        ChoiceChip(
                          label: Text(filter ?? 'All'),
                          selected: scope == filter,
                          backgroundColor: theme.bgSurface,
                          selectedColor: theme.bgControlActive,
                          onSelected: (_) => _searchMemories(filter),
                        ),
                    ],
                  ),
                  const SizedBox(height: 12),
                  if (loading)
                    const LinearProgressIndicator(
                      semanticsLabel: 'Loading memories',
                    ),
                  if (error != null)
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            'Could not load memories. $error',
                            style: TextStyle(color: theme.danger),
                          ),
                        ),
                        TextButton(
                          onPressed: () => _searchMemories(scope),
                          child: const Text('Retry'),
                        ),
                      ],
                    )
                  else if (!loading && memories.isEmpty)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 20),
                      child: Text(
                        scope == null && _controller.memoryQuery == null
                            ? 'No memory entries yet.'
                            : 'No matching memories.',
                        style: TextStyle(color: theme.textMuted),
                      ),
                    ),
                ],
              );
            },
          ),
        ),
      );
    },
  );
}

class _MemoryCard extends StatelessWidget {
  const _MemoryCard({
    super.key,
    required this.memory,
    required this.onEdit,
    required this.onDelete,
  });

  final MemoryItem memory;
  final VoidCallback onEdit;
  final VoidCallback onDelete;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final protected = memory.editedBy == 'user';
    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.fromLTRB(14, 6, 14, 13),
      decoration: theme.group(),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  memory.title,
                  style: const TextStyle(
                    fontWeight: FontWeight.w700,
                    fontSize: 15,
                  ),
                ),
              ),
              IconButton(
                tooltip: 'Edit memory',
                onPressed: onEdit,
                icon: const Icon(Icons.edit_outlined, size: 18),
              ),
              IconButton(
                tooltip: 'Delete memory',
                onPressed: onDelete,
                icon: const Icon(Icons.delete_outline, size: 18),
              ),
            ],
          ),
          Wrap(
            spacing: 6,
            runSpacing: 5,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              _MemoryBadge(memory.scope, color: theme.accent),
              _MemoryBadge(memory.type),
              _MemoryBadge(
                protected ? 'user · protected' : memory.editedBy,
                color: switch (memory.editedBy) {
                  'user' => theme.warning,
                  'dream' => theme.providerCodex,
                  'agent' => theme.providerGrok,
                  _ => null,
                },
              ),
              Text('v${memory.version}', style: theme.monospace),
            ],
          ),
          const SizedBox(height: 10),
          Text(
            memory.content,
            maxLines: 3,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(color: theme.textSecondary, height: 1.45),
          ),
          if (memory.sources.isNotEmpty)
            ExpansionTile(
              key: PageStorageKey('memory-evidence-${memory.id}'),
              tilePadding: EdgeInsets.zero,
              dense: true,
              shape: const Border(),
              collapsedShape: const Border(),
              title: Text('Evidence (${memory.sources.length})'),
              expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                for (final source in memory.sources)
                  Container(
                    margin: const EdgeInsets.only(bottom: 8),
                    padding: const EdgeInsets.all(10),
                    decoration: theme.group(color: theme.bgSurfaceRaised),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(source.transcriptId, style: theme.monospace),
                        const SizedBox(height: 4),
                        Text('“${source.quote}”'),
                      ],
                    ),
                  ),
              ],
            ),
        ],
      ),
    );
  }
}

class _MemoryBadge extends StatelessWidget {
  const _MemoryBadge(this.label, {this.color});

  final String label;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
      decoration: BoxDecoration(
        color: color?.withValues(alpha: .14) ?? theme.bgControlActive,
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(label, style: theme.monospace.copyWith(fontSize: 11)),
    );
  }
}

class _MemoryDialog extends StatefulWidget {
  const _MemoryDialog({
    required this.controller,
    required this.workspaceGeneration,
    required this.memory,
    required this.deleting,
  });

  final WorkspaceController controller;
  final int workspaceGeneration;
  final MemoryItem? memory;
  final bool deleting;

  @override
  State<_MemoryDialog> createState() => _MemoryDialogState();
}

class _MemoryDialogState extends State<_MemoryDialog> {
  final _form = GlobalKey<FormState>();
  late String _scope = widget.controller.memoryScope ?? _memoryScopes.first;
  late String _type = widget.memory?.type ?? 'note';
  late final _title = TextEditingController(text: widget.memory?.title);
  late final _content = TextEditingController(text: widget.memory?.content);
  late final _owner = TextEditingController(text: _defaultOwner(_scope));
  MemoryItem? _latestMemory;
  bool _saving = false;
  bool _submitBlocked = false;
  String? _error;

  bool get _workspaceChanged =>
      widget.workspaceGeneration != widget.controller.workspaceGeneration;

  String _defaultOwner(String scope) => switch (scope) {
    'user.public' => 'user',
    'project.shared' => widget.controller.activeProjectId ?? '',
    'agent.private' => widget.controller.activeAgentId ?? '',
    _ => '',
  };

  String? _required(String? value) =>
      value == null || value.trim().isEmpty ? 'Required' : null;

  Future<void> _submit() async {
    if (_saving || _submitBlocked) return;
    final controller = widget.controller;
    if (_workspaceChanged) {
      setState(() {
        _submitBlocked = true;
        _error = 'The workspace changed. Close this dialog and reopen Memory.';
      });
      return;
    }
    if (!widget.deleting && !_form.currentState!.validate()) return;
    final memory = _latestMemory ?? widget.memory;
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      if (widget.deleting) {
        await controller.deleteMemory(
          memory!.id,
          expectedVersion: memory.version,
        );
      } else if (memory == null) {
        await controller.createMemory(
          scope: _scope,
          ownerId: _owner.text.trim(),
          type: _type,
          title: _title.text.trim(),
          content: _content.text,
        );
      } else {
        await controller.updateMemory(
          memory.id,
          expectedVersion: memory.version,
          title: _title.text.trim(),
          content: _content.text,
          type: _type,
        );
      }
      if (mounted) Navigator.of(context).pop();
    } catch (error) {
      if (!mounted) return;
      var message = error.toString();
      var blocked = false;
      MemoryItem? latest;
      if (!_workspaceChanged && memory != null && error is EntraApiException) {
        switch (error.statusCode) {
          case 404:
            message = 'This memory was already deleted elsewhere.';
            blocked = true;
          case 409 when widget.deleting:
            message = 'Memory version conflict. Reopen the memory to review the latest version before deleting.';
            blocked = true;
          case 409:
            try {
              latest = await _readLatestMemory(memory);
              if (latest == null) {
                message = 'This memory is no longer available.';
                blocked = true;
              } else {
                message = 'Memory version conflict. Review the server version below, then save your draft to retry.';
              }
            } catch (_) {
              message = 'Memory version conflict. Could not load the latest version. Try saving again.';
            }
        }
      }
      if (!mounted) return;
      setState(() {
        _saving = false;
        _submitBlocked = blocked || _workspaceChanged;
        _error = _workspaceChanged
            ? 'The workspace changed. Close this dialog and reopen Memory.'
            : message;
        if (!_submitBlocked && latest != null) _latestMemory = latest;
      });
    }
  }

  Future<MemoryItem?> _readLatestMemory(MemoryItem memory) async {
    final controller = widget.controller;
    if (!controller.loadingMemories && controller.memoryError == null) {
      final listed = controller.memories
          .where(
            (item) => item.id == memory.id && item.version > memory.version,
          )
          .firstOrNull;
      if (listed != null) return listed;
    }
    // Read without the search query in case the record stopped matching it.
    final records = await controller.listMemories(
      scope: memory.scope,
      ownerId: memory.ownerId,
    );
    return records.where((item) => item.id == memory.id).firstOrNull;
  }

  @override
  void dispose() {
    _owner.dispose();
    _title.dispose();
    _content.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final memory = _latestMemory ?? widget.memory;
    final deleting = widget.deleting;
    return PopScope(
      canPop: !_saving,
      child: AlertDialog(
        scrollable: true,
        title: Text(
          deleting
              ? 'Delete memory?'
              : memory == null
              ? 'New memory'
              : 'Edit memory',
        ),
        content: SizedBox(
          width: 440,
          child: Form(
            key: _form,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              mainAxisSize: MainAxisSize.min,
              children: [
                if (deleting)
                  Text('Delete “${memory!.title}” (v${memory.version})?')
                else ...[
                  if (memory == null) ...[
                    DropdownButtonFormField<String>(
                      decoration: const InputDecoration(labelText: 'Scope'),
                      isExpanded: true,
                      initialValue: _scope,
                      items: [
                        for (final scope in _memoryScopes)
                          DropdownMenuItem(value: scope, child: Text(scope)),
                      ],
                      onChanged: _saving
                          ? null
                          : (scope) {
                              if (scope == null) return;
                              _scope = scope;
                              _owner.text = _defaultOwner(scope);
                            },
                    ),
                    const SizedBox(height: 12),
                    TextFormField(
                      controller: _owner,
                      decoration: const InputDecoration(labelText: 'Owner ID'),
                      enabled: !_saving,
                      validator: _required,
                    ),
                  ] else
                    Text(
                      '${memory.scope} · ${memory.ownerId} · v${memory.version}',
                      style: theme.monospace,
                    ),
                  const SizedBox(height: 12),
                  DropdownButtonFormField<String>(
                    decoration: const InputDecoration(labelText: 'Type'),
                    initialValue: _type,
                    items: [
                      for (final type in {..._memoryTypes, _type})
                        DropdownMenuItem(value: type, child: Text(type)),
                    ],
                    onChanged: _saving
                        ? null
                        : (type) {
                            if (type != null) _type = type;
                          },
                  ),
                  const SizedBox(height: 12),
                  TextFormField(
                    controller: _title,
                    decoration: const InputDecoration(labelText: 'Title'),
                    enabled: !_saving,
                    validator: _required,
                  ),
                  const SizedBox(height: 12),
                  TextFormField(
                    controller: _content,
                    decoration: const InputDecoration(
                      labelText: 'Content',
                      alignLabelWithHint: true,
                    ),
                    enabled: !_saving,
                    validator: _required,
                    minLines: 3,
                    maxLines: 6,
                  ),
                ],
                if (_saving) ...[
                  const SizedBox(height: 12),
                  const LinearProgressIndicator(),
                ],
                if (_error case final String error)
                  Padding(
                    padding: const EdgeInsets.only(top: 12),
                    child: Semantics(
                      liveRegion: true,
                      child: Text(error, style: TextStyle(color: theme.danger)),
                    ),
                  ),
                if (_latestMemory case final latest? when !_submitBlocked)
                  Container(
                    margin: const EdgeInsets.only(top: 8),
                    padding: const EdgeInsets.all(10),
                    decoration: theme.group(color: theme.bgSurfaceRaised),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          'Server version v${latest.version}',
                          style: theme.monospace,
                        ),
                        Text(latest.title),
                        SelectableText(latest.content),
                      ],
                    ),
                  ),
              ],
            ),
          ),
        ),
        actions: [
          TextButton(
            onPressed: _saving ? null : () => Navigator.of(context).pop(),
            child: Text(_submitBlocked ? 'Close' : 'Cancel'),
          ),
          FilledButton(
            style: deleting
                ? FilledButton.styleFrom(backgroundColor: theme.danger)
                : null,
            onPressed: _saving || _submitBlocked ? null : _submit,
            child: Text(deleting ? 'Delete' : 'Save'),
          ),
        ],
      ),
    );
  }
}
