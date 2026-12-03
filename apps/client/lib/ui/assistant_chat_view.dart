import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/entra_brand.dart';
import 'widgets/chat_layout.dart';
import 'widgets/message_card.dart';

class AssistantChatNotice extends StatelessWidget {
  const AssistantChatNotice({
    super.key,
    required this.interaction,
    required this.onOpen,
    this.peerAvatarId,
  });

  final AssistantInteractionModel interaction;
  final VoidCallback onOpen;
  final String? peerAvatarId;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Align(
      child: TextButton.icon(
        onPressed: onOpen,
        style: TextButton.styleFrom(
          foregroundColor: theme.textMuted,
          textStyle: theme.meta,
        ),
        icon: AgentAvatar(
          agentId: interaction.peerAgentId,
          avatarId: peerAvatarId,
          size: 17,
          showBadge: false,
        ),
        label: Row(
          mainAxisSize: MainAxisSize.min,
          spacing: 6,
          children: [
            Flexible(
              child: Text(
                context.l10n(
                  interaction.kind == 'sent'
                      ? UiText.sentToAssistant
                      : UiText.receivedFromAssistant,
                  [interaction.peerName],
                ),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
            const Icon(Icons.chevron_right, size: 16),
          ],
        ),
      ),
    );
  }
}

class AssistantChatView extends StatefulWidget {
  const AssistantChatView({
    super.key,
    required this.controller,
    required this.source,
  });

  final WorkspaceController controller;
  final MessageModel source;

  @override
  State<AssistantChatView> createState() => _AssistantChatViewState();
}

class _AssistantChatViewState extends State<AssistantChatView> {
  late Future<AssistantChat> _history = widget.controller.readAssistantChat(
    widget.source,
  );

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final avatars = {
      for (final agent in widget.controller.agents) agent.id: agent.avatarId,
    };
    void close() => Navigator.of(context).pop();
    return Scaffold(
      backgroundColor: theme.bgCanvas,
      body: SafeArea(
        child: FutureBuilder<AssistantChat>(
          future: _history,
          builder: (context, snapshot) {
            final chat = snapshot.data;
            return Column(
              children: [
                Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 12,
                  ),
                  child: chat == null
                      ? Text(
                          context.l10n(UiText.assistantChat),
                          style: theme.heading,
                        )
                      : Row(
                          mainAxisAlignment: MainAxisAlignment.center,
                          children: [
                            for (final (index, participant)
                                in chat.participants.indexed) ...[
                              if (index != 0)
                                Padding(
                                  padding: const EdgeInsets.symmetric(
                                    horizontal: 10,
                                  ),
                                  child: Icon(
                                    Icons.swap_horiz,
                                    size: 20,
                                    color: theme.textMuted,
                                  ),
                                ),
                              Flexible(
                                child: _ParticipantName(
                                  participant,
                                  avatars[participant.id],
                                ),
                              ),
                            ],
                          ],
                        ),
                ),
                Divider(height: 1, color: theme.border),
                Expanded(
                  child: switch (snapshot) {
                    AsyncSnapshot(connectionState: ConnectionState.waiting) =>
                      const Center(child: CircularProgressIndicator()),
                    AsyncSnapshot(data: final AssistantChat value) =>
                      _AssistantMessages(
                        chat: value,
                        controller: widget.controller,
                        avatars: avatars,
                      ),
                    _ => Center(
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(context.l10n(UiText.loadAssistantChatFailed)),
                          TextButton(
                            onPressed: () => setState(
                              () => _history = widget.controller
                                  .readAssistantChat(widget.source),
                            ),
                            child: Text(context.l10n(UiText.retry)),
                          ),
                        ],
                      ),
                    ),
                  },
                ),
                Divider(height: 1, color: theme.border),
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: TextButton(
                    onPressed: close,
                    child: Text(context.l10n(UiText.closeAssistantChat)),
                  ),
                ),
              ],
            );
          },
        ),
      ),
    );
  }
}

class _ParticipantName extends StatelessWidget {
  const _ParticipantName(this.participant, this.avatarId);

  final AssistantChatParticipant participant;
  final String? avatarId;

  @override
  Widget build(BuildContext context) => Row(
    mainAxisSize: MainAxisSize.min,
    spacing: 7,
    children: [
      AgentAvatar(
        agentId: participant.id,
        avatarId: avatarId,
        size: 28,
        showBadge: false,
      ),
      Flexible(
        child: Text(
          participant.name,
          style: EntraTheme.of(context).heading,
          overflow: TextOverflow.ellipsis,
        ),
      ),
    ],
  );
}

class _AssistantMessages extends StatelessWidget {
  const _AssistantMessages({
    required this.chat,
    required this.controller,
    required this.avatars,
  });

  final AssistantChat chat;
  final WorkspaceController controller;
  final Map<String, String?> avatars;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    const focus = ValueKey('assistant-chat-focus');
    final index = chat.messages.indexWhere(
      (message) => message.id == chat.focusMessageId,
    );
    final start = index < 0 ? 0 : index;
    final names = {
      for (final participant in chat.participants)
        participant.id: participant.name,
    };
    Widget entry(int index) {
      final message = chat.messages[index];
      final date = DateTime.tryParse(message.createdAt)?.toLocal();
      final time = date == null
          ? ''
          : MaterialLocalizations.of(context).formatTimeOfDay(
              TimeOfDay.fromDateTime(date),
              alwaysUse24HourFormat:
                  context.l10n.isChinese ||
                  MediaQuery.alwaysUse24HourFormatOf(context),
            );
      return Center(
        child: Container(
          constraints: const BoxConstraints(maxWidth: 650),
          padding: const EdgeInsets.fromLTRB(chatGutter, 8, chatGutter, 6),
          child: LayoutBuilder(
            builder: (context, bounds) => Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              spacing: chatAvatarGap,
              children: [
                AgentAvatar(
                  agentId: message.authorAgentId,
                  avatarId: avatars[message.authorAgentId],
                  size: chatAvatarSize,
                  showBadge: false,
                ),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    spacing: 4,
                    children: [
                      Wrap(
                        spacing: 8,
                        children: [
                          Text(
                            names[message.authorAgentId] ?? '',
                            style: theme.meta.copyWith(
                              color: theme.textPrimary,
                            ),
                          ),
                          if (time.isNotEmpty) Text(time, style: theme.meta),
                        ],
                      ),
                      ChatBubble(
                        maxWidth: chatBubbleWidth(bounds.maxWidth),
                        color: theme.bgSurface,
                        child: SelectionArea(
                          child: WorkspaceMarkdown(
                            content: message.content,
                            textStyle: chatTextStyle(theme),
                          ),
                        ),
                      ),
                      for (final artifact in message.artifacts)
                        ArtifactDiffCard(
                          artifact: artifact,
                          loadContent: controller.client.fetchArtifactContent,
                        ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    }

    return CustomScrollView(
      center: focus,
      anchor: start == 0 ? 0 : .22,
      slivers: [
        if (start > 0)
          SliverList.builder(
            itemCount: start,
            itemBuilder: (_, i) => entry(start - i - 1),
          ),
        SliverList.builder(
          key: focus,
          itemCount: chat.messages.length - start,
          itemBuilder: (_, i) => entry(start + i),
        ),
      ],
    );
  }
}
