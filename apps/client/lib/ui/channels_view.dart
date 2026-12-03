import 'dart:async';

import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../services/entra_api_client.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/message_card.dart';

class ChannelsView extends StatefulWidget {
  const ChannelsView({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  State<ChannelsView> createState() => _ChannelsViewState();
}

class _ChannelsViewState extends State<ChannelsView> {
  final _editor = TextEditingController();
  final _drafts = <String, String>{};
  List<ChannelModel> _channels = [];
  ChannelSnapshot? _room;
  List<ChannelMessageModel> _older = [];
  int? _olderBefore;
  ChannelMessageModel? _reply;
  String? _id;
  String? _error;
  bool _sending = false;
  int _request = 0;
  int _revision = 0;

  WorkspaceController get controller => widget.controller;

  @override
  void initState() {
    super.initState();
    _revision = controller.channelRevision;
    controller.addListener(_changed);
    unawaited(_refresh());
  }

  void _changed() {
    if (_revision == controller.channelRevision) return;
    _revision = controller.channelRevision;
    unawaited(_refresh());
  }

  @override
  void dispose() {
    controller.removeListener(_changed);
    _editor.dispose();
    super.dispose();
  }

  Future<void> _refresh() async {
    final request = ++_request;
    try {
      final channels = await controller.listChannels();
      if (!mounted || request != _request) return;
      final id =
          _id ??
          channels.where((row) => row.archivedAt == null).firstOrNull?.id ??
          channels.firstOrNull?.id;
      final room = id == null ? null : await controller.readChannel(id);
      if (!mounted || request != _request) return;
      setState(() {
        _id = id;
        _channels = channels;
        _room = room;
        _error = null;
      });
    } catch (error) {
      if (mounted && request == _request) {
        setState(() => _error = error.toString());
      }
    }
  }

  void _select(String id) {
    if (_id case final String previous) _drafts[previous] = _editor.text;
    _editor.text = _drafts[id] ?? '';
    setState(() {
      _id = id;
      _reply = null;
      _room = null;
      _older = [];
      _olderBefore = null;
    });
    unawaited(_refresh());
  }

  Future<void> _loadOlder() async {
    final id = _id;
    final before = _older.isEmpty ? _room?.nextBefore : _olderBefore;
    if (id == null || before == null) return;
    try {
      final page = await controller.readChannel(id, before: before);
      if (!mounted || id != _id) return;
      setState(() {
        _older = [...page.messages, ..._older];
        _olderBefore = page.nextBefore;
      });
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    }
  }

  Future<void> _send() async {
    final id = _id, content = _editor.text.trim();
    if (id == null || content.isEmpty || _sending) return;
    setState(() => _sending = true);
    try {
      await controller.sendChannelMessage(id, content, replyTo: _reply?.id);
      if (!mounted) return;
      if (_id == id && _editor.text.trim() == content) _editor.clear();
      if (_id == id) setState(() => _reply = null);
      await _refresh();
    } catch (error) {
      if (mounted) setState(() => _error = error.toString());
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _manage([ChannelModel? channel]) async {
    final id = await showDialog<String>(
      context: context,
      builder: (context) =>
          _ChannelEditor(controller: controller, channel: channel),
    );
    if (mounted && id != null) _select(id);
  }

  String _author(BuildContext context, String? id) {
    if (id == null) return context.l10n(UiText.you);
    return controller.agents
            .where((agent) => agent.id == id)
            .firstOrNull
            ?.name ??
        context.l10n(UiText.assistantTab);
  }

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final room = _room;
    final messages = {
      for (final message in [..._older, ...?room?.messages])
        message.id: message,
    }.values.toList()..sort((a, b) => a.seq.compareTo(b.seq));
    return Padding(
      padding: const EdgeInsets.all(12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: DropdownButton<String>(
                  isExpanded: true,
                  hint: Text(context.l10n(UiText.channels)),
                  value: _channels.any((channel) => channel.id == _id)
                      ? _id
                      : null,
                  items: [
                    for (final channel in _channels)
                      DropdownMenuItem(
                        value: channel.id,
                        child: Text(
                          channel.title,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                  ],
                  onChanged: (id) {
                    if (id != null) _select(id);
                  },
                ),
              ),
              if (room != null)
                IconButton(
                  tooltip: context.l10n(UiText.manageChannel),
                  icon: const Icon(Icons.edit_outlined),
                  onPressed: () => _manage(room.channel),
                ),
              if (room != null && room.memberThreads.isNotEmpty)
                PopupMenuButton<String>(
                  tooltip: context.l10n(UiText.channelMemberThreads),
                  icon: const Icon(Icons.account_tree_outlined),
                  onSelected: controller.openLinkedConversation,
                  itemBuilder: (context) => [
                    for (final member in room.memberThreads.entries)
                      PopupMenuItem(
                        value: member.value,
                        child: Text(_author(context, member.key)),
                      ),
                  ],
                ),
              IconButton(
                tooltip: context.l10n(UiText.newChannel),
                onPressed: controller.agents.isEmpty ? null : () => _manage(),
                icon: const Icon(Icons.add),
              ),
            ],
          ),
          if (_error case final String message)
            Text(message, style: theme.meta.copyWith(color: theme.danger)),
          if (room != null) ...[
            Text(
              room.channel.memberIds
                  .map((id) => _author(context, id))
                  .join(' · '),
              style: theme.meta,
            ),
            if ((_older.isEmpty ? room.nextBefore : _olderBefore) != null)
              TextButton(
                onPressed: _loadOlder,
                child: Text(context.l10n(UiText.earlierMessages)),
              ),
            Expanded(
              child: ListView.separated(
                itemCount: messages.length,
                separatorBuilder: (_, _) => const Divider(height: 16),
                itemBuilder: (context, index) {
                  final message = messages[index];
                  return Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Expanded(
                            child: Text(
                              _author(context, message.authorAgentId),
                              style: theme.meta,
                            ),
                          ),
                          if (room.channel.archivedAt == null)
                            IconButton(
                              icon: const Icon(Icons.reply, size: 18),
                              tooltip: context.l10n(UiText.channelReply),
                              onPressed: () => setState(() => _reply = message),
                            ),
                        ],
                      ),
                      WorkspaceMarkdown(content: message.content),
                    ],
                  );
                },
              ),
            ),
            if (room.pending > 0)
              Text(
                context.l10n(UiText.channelTurns, [room.pending]),
                style: theme.meta,
              ),
            if (room.channel.archivedAt == null) ...[
              if (_reply case final ChannelMessageModel message)
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        message.content,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    IconButton(
                      tooltip: context.l10n(UiText.cancel),
                      onPressed: () => setState(() => _reply = null),
                      icon: const Icon(Icons.close),
                    ),
                  ],
                ),
              Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: _editor,
                      minLines: 1,
                      maxLines: 4,
                      decoration: InputDecoration(
                        hintText: context.l10n(UiText.channelMessage),
                      ),
                    ),
                  ),
                  IconButton(
                    tooltip: context.l10n(UiText.sendMessage),
                    onPressed: _sending ? null : _send,
                    icon: const Icon(Icons.arrow_upward),
                  ),
                ],
              ),
            ],
          ],
        ],
      ),
    );
  }
}

class _ChannelEditor extends StatefulWidget {
  const _ChannelEditor({required this.controller, this.channel});

  final WorkspaceController controller;
  final ChannelModel? channel;

  @override
  State<_ChannelEditor> createState() => _ChannelEditorState();
}

class _ChannelEditorState extends State<_ChannelEditor> {
  late final _name = TextEditingController(text: widget.channel?.title);
  late final _instructions = TextEditingController(
    text: widget.channel?.instructions,
  );
  late final _members = <String>{...?widget.channel?.memberIds};
  late String? _lead = widget.channel?.leadAgentId;
  String? _error;
  bool _busy = false;

  @override
  void dispose() {
    _name.dispose();
    _instructions.dispose();
    super.dispose();
  }

  Future<void> _save({bool? archived}) async {
    if (_busy ||
        (archived == null &&
            (_name.text.trim().isEmpty || !_members.contains(_lead)))) {
      return;
    }
    setState(() => _busy = true);
    try {
      final channel = await widget.controller.writeChannel(
        widget.channel?.id,
        archived == null
            ? {
                'title': _name.text.trim(),
                'instructions': _instructions.text,
                'leadAgentId': _lead,
                'memberIds': _members.toList(),
              }
            : {'archived': archived},
      );
      if (mounted) Navigator.of(context).pop(channel.id);
    } catch (error) {
      if (mounted) {
        setState(() {
          _error = error.toString();
          _busy = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final channel = widget.channel;
    return AlertDialog(
      title: Text(
        context.l10n(
          channel == null ? UiText.newChannel : UiText.manageChannel,
        ),
      ),
      content: SizedBox(
        width: 390,
        child: SingleChildScrollView(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              TextField(
                controller: _name,
                maxLength: 160,
                decoration: InputDecoration(
                  labelText: context.l10n(UiText.name),
                ),
              ),
              TextField(
                controller: _instructions,
                maxLines: 2,
                decoration: InputDecoration(
                  labelText: context.l10n(UiText.channelInstructions),
                ),
              ),
              Text(context.l10n(UiText.members)),
              for (final agent in widget.controller.agents)
                CheckboxListTile(
                  dense: true,
                  title: Text(agent.name),
                  value: _members.contains(agent.id),
                  onChanged: _busy
                      ? null
                      : (selected) => setState(() {
                          if (selected == true) {
                            _members.add(agent.id);
                          } else {
                            _members.remove(agent.id);
                          }
                          if (!_members.contains(_lead)) {
                            _lead = _members.firstOrNull;
                          }
                        }),
                ),
              DropdownButton<String>(
                value: _lead,
                hint: Text(context.l10n(UiText.channelLead)),
                items: [
                  for (final agent in widget.controller.agents)
                    if (_members.contains(agent.id))
                      DropdownMenuItem(
                        value: agent.id,
                        child: Text(agent.name),
                      ),
                ],
                onChanged: _busy ? null : (id) => setState(() => _lead = id),
              ),
              if (_error case final String error) Text(error),
            ],
          ),
        ),
      ),
      actions: [
        if (channel != null)
          TextButton(
            onPressed: _busy
                ? null
                : () => _save(archived: channel.archivedAt == null),
            child: Text(
              context.l10n(
                channel.archivedAt == null
                    ? UiText.archiveChannel
                    : UiText.restoreChannel,
              ),
            ),
          ),
        TextButton(
          onPressed: _busy ? null : () => Navigator.of(context).pop(),
          child: Text(context.l10n(UiText.cancel)),
        ),
        FilledButton(
          onPressed: _busy ? null : _save,
          child: Text(context.l10n(UiText.save)),
        ),
      ],
    );
  }
}
