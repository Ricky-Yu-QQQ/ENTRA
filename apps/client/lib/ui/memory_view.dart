import 'dart:async';

import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../services/entra_api_client.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'dream_view.dart';
import 'widgets/entra_brand.dart';
import 'widgets/v3_workspace.dart';
import 'widgets/workspace_manager.dart';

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
  String? _selectedId;
  bool _inspectorClosed = false;
  bool _requestedDreamHistory = false;
  bool _showMobileSearch = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_requestedDreamHistory && MediaQuery.sizeOf(context).width < 840) {
      _requestedDreamHistory = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && _controller.activeTab == WorkspaceTab.memory) {
          unawaited(_controller.refreshDreamRuns());
        }
      });
    }
  }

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
    builder: (context, _) => LayoutBuilder(
      builder: (context, constraints) {
        final desktop = MediaQuery.sizeOf(context).width >= 840;
        final split =
            desktop && constraints.maxWidth >= V3Inspector.minimumSplitWidth;
        final scope = _controller.memoryScope;
        final memories = _controller.memories;
        final selected = _inspectorClosed
            ? null
            : memories
                      .where((memory) => memory.id == _selectedId)
                      .firstOrNull ??
                  memories.firstOrNull;
        final side = split ? selected : null;
        final listWidth =
            constraints.maxWidth - (side == null ? 0 : V3Inspector.width);
        final theme = EntraTheme.of(context);
        final pending = pendingDreamProposals(_controller.dreamRuns);
        final title = switch (scope) {
          'user.public' => context.l10n(UiText.personalPublicMemory),
          'project.shared' => context.l10n(UiText.projectShared),
          'agent.private' => context.l10n(UiText.agentPrivate),
          _ => context.l10n(UiText.memory),
        };
        return Row(
          children: [
            Expanded(
              child: Stack(
                children: [
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (desktop)
                        V3PageHeader(
                          title: title,
                          detail: context.l10n(UiText.memoryCount, [
                            memories.length,
                          ]),
                          actions: [
                            SizedBox(
                              width: listWidth < 480 ? 152 : 200,
                              child: _searchField(context),
                            ),
                            OutlinedButton.icon(
                              onPressed: _openDialog,
                              icon: const Icon(Icons.add, size: 15),
                              label: Text(context.l10n(UiText.addMemory)),
                            ),
                          ],
                        ),
                      Expanded(
                        child: ManagerPage.builder(
                          key: const PageStorageKey('memory-view'),
                          width: double.infinity,
                          top: 12,
                          itemCount: memories.length + 1,
                          itemBuilder: (context, index) {
                            if (index > 0) {
                              final memory = memories[index - 1];
                              return _MemoryRow(
                                key: ValueKey(memory.id),
                                memory: memory,
                                controller: _controller,
                                selected: memory.id == side?.id,
                                desktop: desktop,
                                onTap: () => _select(memory, split),
                              );
                            }
                            return Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              spacing: 9,
                              children: [
                                if (desktop)
                                  _scopeControl(context, scope, desktop: true)
                                else
                                  Row(
                                    children: [
                                      Expanded(
                                        child: _scopeControl(
                                          context,
                                          scope,
                                          desktop: false,
                                        ),
                                      ),
                                      IconButton(
                                        tooltip: context.l10n(
                                          UiText.searchMemories,
                                        ),
                                        onPressed: () => setState(
                                          () => _showMobileSearch =
                                              !_showMobileSearch,
                                        ),
                                        icon: const Icon(
                                          Icons.search,
                                          size: 18,
                                        ),
                                      ),
                                    ],
                                  ),
                                if (!desktop &&
                                    (_showMobileSearch ||
                                        _search.text.isNotEmpty))
                                  _searchField(context),
                                if (!desktop)
                                  Material(
                                    color: pending > 0
                                        ? theme.purpleSoft
                                        : theme.bgSurface,
                                    shape: RoundedRectangleBorder(
                                      borderRadius: BorderRadius.circular(12),
                                      side: BorderSide(
                                        color: pending > 0
                                            ? theme.purple.withValues(
                                                alpha: .35,
                                              )
                                            : theme.border,
                                      ),
                                    ),
                                    child: ListTile(
                                      key: const ValueKey('memory-open-dream'),
                                      dense: true,
                                      leading: Icon(
                                        Icons.nightlight_outlined,
                                        color: theme.purple,
                                        size: 18,
                                      ),
                                      title: Text(
                                        context.l10n(
                                          pending > 0
                                              ? UiText.memoryReview
                                              : UiText.openDream,
                                          [pending],
                                        ),
                                      ),
                                      trailing: const Icon(
                                        Icons.chevron_right,
                                        size: 18,
                                      ),
                                      onTap: () => _controller.setTab(
                                        WorkspaceTab.dream,
                                      ),
                                    ),
                                  ),
                                ManagerLoadState(
                                  loading: _controller.loadingMemories,
                                  error: _controller.memoryError == null
                                      ? null
                                      : context.l10n(UiText.loadMemoryError, [
                                          context.l10n.error(
                                            _controller.memoryError!,
                                          ),
                                        ]),
                                  emptyMessage: memories.isEmpty
                                      ? context.l10n(
                                          scope == null &&
                                                  _controller.memoryQuery ==
                                                      null
                                              ? UiText.noMemories
                                              : UiText.noMatchingMemories,
                                        )
                                      : null,
                                ),
                                if (_controller.memoryError != null)
                                  Align(
                                    alignment: Alignment.centerLeft,
                                    child: TextButton(
                                      onPressed: () => _searchMemories(scope),
                                      child: Text(context.l10n(UiText.retry)),
                                    ),
                                  ),
                              ],
                            );
                          },
                        ),
                      ),
                      if (!desktop) const SizedBox(height: 62),
                    ],
                  ),
                  if (!desktop)
                    Positioned(
                      right: 16,
                      bottom: 16,
                      child: FloatingActionButton(
                        key: const ValueKey('memory-create'),
                        shape: const CircleBorder(),
                        backgroundColor: theme.textPrimary,
                        foregroundColor: theme.bgCanvas,
                        tooltip: context.l10n(UiText.newMemory),
                        onPressed: _openDialog,
                        child: const Icon(Icons.add),
                      ),
                    ),
                ],
              ),
            ),
            if (side != null)
              _inspector(
                side,
                side: true,
                onClose: () => setState(() => _inspectorClosed = true),
              ),
          ],
        );
      },
    ),
  );

  Widget _scopeControl(
    BuildContext context,
    String? scope, {
    required bool desktop,
  }) => ManagerSegmentedControl<String?>(
    segments: {
      if (desktop) null: context.l10n(UiText.all),
      for (final filter in _memoryScopes)
        filter: desktop && !context.l10n.isChinese
            ? context.l10n.code(filter)
            : _scopeLabel(context, filter),
    },
    value: scope,
    onChanged: (value) =>
        _searchMemories(!desktop && scope == value ? null : value),
  );

  Widget _searchField(BuildContext context) {
    final theme = EntraTheme.of(context);
    final scope = _controller.memoryScope;
    return TextField(
      controller: _search,
      textInputAction: TextInputAction.search,
      style: theme.body,
      decoration: InputDecoration(
        labelText: context.l10n(UiText.searchMemories),
        isDense: true,
        contentPadding: const EdgeInsets.symmetric(vertical: 8),
        prefixIcon: const Icon(Icons.search, size: 16),
        prefixIconConstraints: const BoxConstraints(minWidth: 30),
        suffixIconConstraints: const BoxConstraints(minWidth: 30),
        suffixIcon: ValueListenableBuilder(
          valueListenable: _search,
          builder: (context, value, _) => value.text.isEmpty
              ? const SizedBox.shrink()
              : IconButton(
                  visualDensity: VisualDensity.compact,
                  tooltip: context.l10n(UiText.clearMemorySearch),
                  onPressed: () {
                    _search.clear();
                    _searchMemories(scope);
                  },
                  icon: const Icon(Icons.clear, size: 16),
                ),
        ),
        fillColor: theme.bgSurfaceRaised,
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
    );
  }

  void _select(MemoryItem memory, bool split) {
    if (split) {
      setState(() {
        _selectedId = memory.id;
        _inspectorClosed = false;
      });
      return;
    }
    showV3Inspector(
      context,
      (context) => ListenableBuilder(
        listenable: _controller,
        builder: (context, _) {
          final current = _controller.memories
              .where((item) => item.id == memory.id)
              .firstOrNull;
          if (current == null ||
              _controller.workspaceGeneration != _workspaceGeneration) {
            return Center(child: Text(context.l10n(UiText.noMatchingMemories)));
          }
          return _inspector(
            current,
            onClose: () => Navigator.of(context).pop(),
          );
        },
      ),
    );
  }

  Widget _inspector(
    MemoryItem memory, {
    bool side = false,
    required VoidCallback onClose,
  }) {
    final theme = EntraTheme.of(context);
    return V3Inspector(
      key: const ValueKey('memory-inspector'),
      title: context.l10n(UiText.memoryDetails),
      onClose: onClose,
      side: side,
      children: [
        if (!side) Text(memory.title, style: theme.heading),
        Text(context.l10n(UiText.content), style: theme.meta),
        const SizedBox(height: 5),
        Container(
          padding: const EdgeInsets.all(10),
          decoration: theme.group(color: theme.bgSurfaceRaised),
          child: SelectableText(memory.content),
        ),
        const SizedBox(height: 14),
        Text(context.l10n(UiText.sharedScope), style: theme.meta),
        const SizedBox(height: 5),
        Align(
          alignment: Alignment.centerLeft,
          child: V3Tag(
            _scopeLabel(context, memory.scope),
            icon: Icons.layers_outlined,
          ),
        ),
        const SizedBox(height: 16),
        Text(context.l10n(UiText.memorySource), style: theme.meta),
        const SizedBox(height: 5),
        ManagerCard(
          children: [
            _MemorySourceLabel(
              memory: memory,
              controller: _controller,
              size: 18,
            ),
            Wrap(
              spacing: 8,
              runSpacing: 5,
              children: [
                V3Tag(context.l10n.code(memory.type)),
                if (memory.editedBy == 'user')
                  V3Tag(
                    context.l10n(UiText.protectedMemory),
                    color: theme.warning,
                  ),
                Text('v${memory.version}', style: theme.monospace),
              ],
            ),
            Text(
              managerTimestamp(context, memory.createdAt),
              style: theme.meta,
            ),
            if (memory.sources.isNotEmpty)
              ExpansionTile(
                key: PageStorageKey('memory-evidence-${memory.id}'),
                tilePadding: EdgeInsets.zero,
                dense: true,
                shape: const Border(),
                collapsedShape: const Border(),
                title: Text(
                  context.l10n(UiText.evidenceCount, [memory.sources.length]),
                ),
                expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (final source in memory.sources)
                    Container(
                      margin: const EdgeInsets.only(bottom: 8),
                      padding: const EdgeInsets.all(10),
                      decoration: BoxDecoration(
                        color: theme.bgSurfaceRaised,
                        border: Border(
                          left: BorderSide(color: theme.purple, width: 2),
                        ),
                      ),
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
        Wrap(
          spacing: 8,
          runSpacing: 6,
          children: [
            OutlinedButton.icon(
              onPressed: () => _openDialog(memory: memory),
              icon: const Icon(Icons.edit_outlined, size: 15),
              label: Text(context.l10n(UiText.editMemory)),
            ),
            OutlinedButton.icon(
              onPressed: () => _openDialog(memory: memory, deleting: true),
              style: OutlinedButton.styleFrom(foregroundColor: theme.danger),
              icon: const Icon(Icons.delete_outline, size: 15),
              label: Text(context.l10n(UiText.deleteMemory)),
            ),
          ],
        ),
      ],
    );
  }
}

String _scopeLabel(BuildContext context, String scope) => switch (scope) {
  'user.public' => context.l10n(UiText.personalShared),
  'project.shared' => context.l10n(UiText.projectShared),
  'agent.private' => context.l10n(UiText.agentPrivate),
  _ => context.l10n.code(scope),
};

class _MemorySourceLabel extends StatelessWidget {
  const _MemorySourceLabel({
    required this.memory,
    required this.controller,
    this.size = 14,
  });

  final MemoryItem memory;
  final WorkspaceController controller;
  final double size;

  @override
  Widget build(BuildContext context) {
    final sourceIds = memory.sources
        .map((source) => source.transcriptId)
        .toSet();
    final messageIds = memory.sources
        .map((source) => source.messageId)
        .nonNulls
        .toSet();
    final conversationId = messageIds.isEmpty
        ? null
        : controller.observedMessages
              .where((message) => messageIds.contains(message.id))
              .firstOrNull
              ?.conversationId;
    final agentId = controller.conversations
        .where(
          (conversation) =>
              conversation.id == conversationId ||
              sourceIds.contains(conversation.id),
        )
        .firstOrNull
        ?.agentId;
    return Row(
      spacing: 6,
      children: [
        if (agentId != null)
          AgentAvatar(agentId: agentId, size: size, showBadge: false)
        else
          Icon(
            Icons.source_outlined,
            size: size,
            color: EntraTheme.of(context).textSecondary,
          ),
        Expanded(
          child: Text(
            agentId == null
                ? context.l10n.code(memory.editedBy)
                : managerAgentName(controller, agentId),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: EntraTheme.of(context).meta,
          ),
        ),
      ],
    );
  }
}

class _MemoryRow extends StatelessWidget {
  const _MemoryRow({
    super.key,
    required this.memory,
    required this.controller,
    required this.selected,
    required this.desktop,
    required this.onTap,
  });

  final MemoryItem memory;
  final WorkspaceController controller;
  final bool selected;
  final bool desktop;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final date = DateTime.tryParse(memory.createdAt)?.toLocal();
    return Semantics(
      selected: selected,
      child: Material(
        color: selected ? theme.bgSurface : Colors.transparent,
        shape: selected
            ? RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(10),
                side: BorderSide(color: theme.hairline),
              )
            : Border(bottom: BorderSide(color: theme.hairline)),
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(10),
          child: Padding(
            padding: EdgeInsets.symmetric(
              horizontal: desktop ? 12 : 4,
              vertical: 12,
            ),
            child: Row(
              spacing: 10,
              children: [
                Icon(Icons.hub_outlined, size: 16, color: theme.purple),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    spacing: 4,
                    children: [
                      Text(
                        memory.title.isEmpty ? memory.content : memory.title,
                        style: theme.body,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                      ),
                      if (memory.title.isNotEmpty &&
                          memory.content != memory.title &&
                          memory.content.isNotEmpty)
                        Text(
                          memory.content,
                          style: theme.meta,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      Row(
                        spacing: 8,
                        children: [
                          Flexible(
                            child: _MemorySourceLabel(
                              memory: memory,
                              controller: controller,
                            ),
                          ),
                          if (!desktop && date != null)
                            Text(
                              MaterialLocalizations.of(context)
                                  .formatCompactDate(date),
                              style: theme.meta,
                            ),
                        ],
                      ),
                    ],
                  ),
                ),
                if (desktop) ...[
                  V3Tag(_scopeLabel(context, memory.scope)),
                  if (date != null)
                    Text(
                      MaterialLocalizations.of(context).formatCompactDate(date),
                      style: theme.meta,
                    ),
                ],
              ],
            ),
          ),
        ),
      ),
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

  String? _required(String? value) => value == null || value.trim().isEmpty
      ? context.l10n(UiText.required)
      : null;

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
              ? context.l10n(UiText.deleteMemoryTitle)
              : memory == null
              ? context.l10n(UiText.newMemory)
              : context.l10n(UiText.editMemory),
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
                  Text(
                    context.l10n(UiText.deleteMemoryConfirm, [
                      memory!.title,
                      memory.version,
                    ]),
                  )
                else ...[
                  if (memory == null) ...[
                    DropdownButtonFormField<String>(
                      decoration: InputDecoration(
                        labelText: context.l10n(UiText.scope),
                      ),
                      dropdownColor: theme.bgSurfaceRaised,
                      borderRadius: BorderRadius.circular(8),
                      isExpanded: true,
                      initialValue: _scope,
                      items: [
                        for (final scope in _memoryScopes)
                          DropdownMenuItem(
                            value: scope,
                            child: Text(context.l10n.code(scope)),
                          ),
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
                      decoration: InputDecoration(
                        labelText: context.l10n(UiText.ownerId),
                      ),
                      enabled: !_saving,
                      validator: _required,
                    ),
                  ] else
                    Text(
                      '${context.l10n.code(memory.scope)} · ${memory.ownerId} · v${memory.version}',
                      style: theme.monospace,
                    ),
                  const SizedBox(height: 12),
                  DropdownButtonFormField<String>(
                    decoration: InputDecoration(
                      labelText: context.l10n(UiText.type),
                    ),
                    dropdownColor: theme.bgSurfaceRaised,
                    borderRadius: BorderRadius.circular(8),
                    isExpanded: true,
                    initialValue: _type,
                    items: [
                      for (final type in {..._memoryTypes, _type})
                        DropdownMenuItem(
                          value: type,
                          child: Text(context.l10n.code(type)),
                        ),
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
                    decoration: InputDecoration(
                      labelText: context.l10n(UiText.title),
                    ),
                    enabled: !_saving,
                    validator: _required,
                  ),
                  const SizedBox(height: 12),
                  TextFormField(
                    controller: _content,
                    decoration: InputDecoration(
                      labelText: context.l10n(UiText.content),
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
                      child: Text(
                        context.l10n.error(error),
                        style: TextStyle(color: theme.danger),
                      ),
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
                          context.l10n(UiText.serverVersion, [latest.version]),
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
            child: Text(
              _submitBlocked
                  ? context.l10n(UiText.close)
                  : context.l10n(UiText.cancel),
            ),
          ),
          FilledButton(
            style: deleting
                ? FilledButton.styleFrom(backgroundColor: theme.danger)
                : null,
            onPressed: _saving || _submitBlocked ? null : _submit,
            child: Text(
              deleting
                  ? context.l10n(UiText.delete)
                  : context.l10n(UiText.save),
            ),
          ),
        ],
      ),
    );
  }
}
