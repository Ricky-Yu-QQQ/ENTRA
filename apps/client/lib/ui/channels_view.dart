import 'dart:async';

import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../services/entra_api_client.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/chat_layout.dart';
import 'widgets/entra_brand.dart';
import 'widgets/message_card.dart';

class ChannelsView extends StatefulWidget {
  const ChannelsView({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  State<ChannelsView> createState() => _ChannelsViewState();
}

class _ChannelsViewState extends State<ChannelsView> {
  final _editor = TextEditingController();
  final _focus = FocusNode();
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
    _focus.dispose();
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

  bool _sameAuthor(ChannelMessageModel? before, ChannelMessageModel? after) =>
      before?.authorAgentId != null &&
      before!.authorAgentId == after?.authorAgentId &&
      DateUtils.isSameDay(
        DateTime.tryParse(before.createdAt)?.toLocal(),
        DateTime.tryParse(after!.createdAt)?.toLocal(),
      );

  Widget _message(
    BuildContext context,
    ChannelMessageModel message, {
    required bool continues,
    required bool followed,
    required bool canReply,
  }) {
    final theme = EntraTheme.of(context);
    final user = message.authorAgentId == null;
    final author = controller.agents
        .where((agent) => agent.id == message.authorAgentId)
        .firstOrNull;
    final reply = canReply
        ? SizedBox.square(
            dimension: 36,
            child: IconButton(
              padding: EdgeInsets.zero,
              icon: const Icon(Icons.reply, size: 16),
              tooltip: context.l10n(UiText.channelReply),
              onPressed: () {
                setState(() => _reply = message);
                _focus.requestFocus();
              },
            ),
          )
        : null;
    return LayoutBuilder(
      builder: (context, bounds) => Padding(
        padding: EdgeInsets.only(top: continues ? 3 : 12),
        child: Row(
          mainAxisAlignment: user
              ? MainAxisAlignment.end
              : MainAxisAlignment.start,
          crossAxisAlignment: CrossAxisAlignment.end,
          spacing: chatAvatarGap,
          children: [
            if (user)
              ?reply
            else
              SizedBox(
                width: chatAvatarSize,
                child: followed
                    ? null
                    : AgentAvatar(
                        agentId: message.authorAgentId!,
                        avatarId: author?.avatarId,
                        size: chatAvatarSize,
                        showBadge: false,
                      ),
              ),
            Flexible(
              child: Column(
                crossAxisAlignment: user
                    ? CrossAxisAlignment.end
                    : CrossAxisAlignment.start,
                spacing: 4,
                children: [
                  if (!user && !continues)
                    Padding(
                      padding: const EdgeInsets.only(left: 12),
                      child: Text(
                        _author(context, message.authorAgentId),
                        style: theme.meta,
                      ),
                    ),
                  ChatBubble(
                    maxWidth: chatBubbleWidth(bounds.maxWidth),
                    continues: continues,
                    followed: followed,
                    color: user ? theme.bgControlActive : theme.bgSurface,
                    child: SelectionArea(
                      child: WorkspaceMarkdown(
                        content: message.content,
                        textStyle: chatTextStyle(theme),
                      ),
                    ),
                  ),
                ],
              ),
            ),
            if (!user) ?reply,
          ],
        ),
      ),
    );
  }

  Widget _compose(BuildContext context) {
    final theme = EntraTheme.of(context);
    return ListenableBuilder(
      listenable: Listenable.merge([_editor, _focus]),
      builder: (context, _) => ChatComposerSurface(
        focused: _focus.hasFocus,
        child: Padding(
          padding: const EdgeInsets.all(8),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            spacing: 4,
            children: [
              if (_reply case final message?)
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        message.content,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.meta,
                      ),
                    ),
                    IconButton(
                      tooltip: context.l10n(UiText.cancel),
                      onPressed: () => setState(() => _reply = null),
                      icon: const Icon(Icons.close, size: 16),
                      visualDensity: VisualDensity.compact,
                    ),
                  ],
                ),
              Row(
                spacing: 6,
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  Expanded(
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(
                        minHeight: 28,
                        maxHeight: 120,
                      ),
                      child: TextField(
                        controller: _editor,
                        focusNode: _focus,
                        minLines: 1,
                        maxLines: null,
                        textInputAction: TextInputAction.send,
                        onSubmitted: (_) => _send(),
                        style: chatTextStyle(theme),
                        decoration: InputDecoration(
                          isDense: true,
                          filled: false,
                          border: InputBorder.none,
                          enabledBorder: InputBorder.none,
                          focusedBorder: InputBorder.none,
                          contentPadding: const EdgeInsets.symmetric(
                            horizontal: 3,
                            vertical: 3,
                          ),
                          hintText: context.l10n(UiText.channelMessage),
                        ),
                      ),
                    ),
                  ),
                  SizedBox.square(
                    dimension: 28,
                    child: IconButton.filled(
                      padding: EdgeInsets.zero,
                      tooltip: context.l10n(UiText.sendMessage),
                      onPressed: _sending || _editor.text.trim().isEmpty
                          ? null
                          : _send,
                      icon: const Icon(Icons.arrow_upward, size: 17),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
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
      padding: const EdgeInsets.all(chatGutter),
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
              child: ListView.builder(
                itemCount: messages.length,
                itemBuilder: (context, index) => _message(
                  context,
                  messages[index],
                  continues:
                      index > 0 &&
                      _sameAuthor(messages[index - 1], messages[index]),
                  followed:
                      index + 1 < messages.length &&
                      _sameAuthor(messages[index], messages[index + 1]),
                  canReply: room.channel.archivedAt == null,
                ),
              ),
            ),
            if (room.pending > 0)
              Text(
                context.l10n(UiText.channelTurns, [room.pending]),
                style: theme.meta,
              ),
            if (room.channel.archivedAt == null)
              SafeArea(
                top: false,
                minimum: const EdgeInsets.only(top: 8),
                child: _compose(context),
              ),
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
