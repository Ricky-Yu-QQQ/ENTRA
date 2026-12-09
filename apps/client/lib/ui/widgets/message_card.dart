import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show RendererBinding;

import '../../a2ui/a2ui_renderer.dart';
import '../../l10n/app_strings.dart';
import '../../contracts/entra_contracts.g.dart';
import '../../theme/entra_theme.dart';
import 'chat_layout.dart';
import 'content_preview.dart';
import 'entra_brand.dart';
import 'trace_waterfall.dart';

class MessageCard extends StatelessWidget {
  const MessageCard({
    super.key,
    required this.message,
    this.author,
    this.avatar,
    this.streaming = false,
    this.animateTyping = false,
    this.animateTools = false,
    this.animateMenus = true,
    this.activeMemories = const [],
    this.savedMemories = const [],
    this.onOpenMemory,
    this.onSaveSkill,
    this.onBranch,
    this.onA2uiAction,
  });

  final MessageModel message;
  final String? author;
  final AgentAvatar? avatar;
  final bool streaming;
  final bool animateTyping;
  final bool animateTools;
  final bool animateMenus;
  final List<MemoryItem> activeMemories;
  final List<MemoryItem> savedMemories;
  final VoidCallback? onOpenMemory;
  final VoidCallback? onSaveSkill;
  final VoidCallback? onBranch;
  final A2uiActionCallback? onA2uiAction;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final user = message.role == 'user';
    final mobile = MediaQuery.sizeOf(context).width < 840;
    final name =
        author ??
        context.l10n(switch (message.role) {
          'user' => UiText.you,
          'tool' => UiText.tool,
          'system' => UiText.system,
          _ => UiText.agent,
        });
    final peer = message.assistantInteraction;
    final prefix = peer == null
        ? ''
        : "${peer.kind == 'sent' ? '→' : '←'} ${peer.peerName}\n";
    final content = message.content.startsWith(prefix)
        ? message.content.substring(prefix.length)
        : message.content;
    final canExpand =
        content.length > 360 ||
        '\n'.allMatches(content).length > 7 ||
        _fencedCode.hasMatch(content) ||
        message.role == 'tool';
    final time = DateTime.tryParse(message.createdAt)?.toLocal();
    final animations = !MediaQuery.disableAnimationsOf(context);
    final surfaces = [
      for (final surface in message.a2uiSurfaces)
        Padding(
          key: ValueKey(surface.surfaceId),
          padding: const EdgeInsets.only(top: 8),
          child: A2uiSurfaceView(surface: surface, onAction: onA2uiAction),
        ),
    ];
    Widget actions() => Wrap(
      children: [
        CopyContentButton(
          content: content,
          tooltip: context.l10n(UiText.copyMessage),
        ),
        if (onSaveSkill != null)
          IconButton(
            tooltip: context.l10n(UiText.saveAsSkill),
            onPressed: onSaveSkill,
            icon: const Icon(Icons.auto_awesome_outlined, size: 15),
            visualDensity: VisualDensity.compact,
          ),
        if (onBranch != null)
          IconButton(
            tooltip: context.l10n(UiText.branchFromMessage),
            onPressed: onBranch,
            icon: const Icon(Icons.account_tree_outlined, size: 15),
            visualDensity: VisualDensity.compact,
          ),
        if (canExpand)
          _PreviewButton(
            key: const ValueKey('workspace-expand-message'),
            content: content,
            title: context.l10n(UiText.responseTitle, [name]),
            formatted: message.role != 'tool',
          ),
      ],
    );
    if (user && !mobile) {
      return Align(
        alignment: Alignment.centerRight,
        child: LayoutBuilder(
          builder: (context, constraints) => Container(
            key: const ValueKey('workspace-user-bubble'),
            constraints: BoxConstraints(
              maxWidth: math.min(560, constraints.maxWidth * .88),
            ),
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
            decoration: BoxDecoration(
              color: theme.bgUserBubble,
              borderRadius: BorderRadius.circular(20),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (content.isNotEmpty)
                  SelectionArea(
                    child: WorkspaceMarkdown(
                      content: content,
                      compact: canExpand,
                    ),
                  ),
                ...surfaces,
                if (canExpand || onBranch != null) actions(),
                if (savedMemories.isNotEmpty)
                  _SavedMemories(
                    memories: savedMemories,
                    onOpenMemory: onOpenMemory,
                  ),
              ],
            ),
          ),
        ),
      );
    }
    final directReply = message.role == 'assistant' && !mobile;
    final clock = time == null
        ? null
        : MaterialLocalizations.of(context)
              .formatTimeOfDay(TimeOfDay.fromDateTime(time));
    final metadata = [
      name,
      ?clock,
      if (streaming) context.l10n(UiText.streaming),
    ].join(' · ');
    final hasBubble = content.isNotEmpty || streaming && surfaces.isEmpty;
    Widget mobileBubble() => LayoutBuilder(
      builder: (context, bounds) {
        final menu = <(UiText, VoidCallback)>[
          (UiText.copyMessage, () => copyContent(context, content)),
          if (onSaveSkill != null) (UiText.saveAsSkill, onSaveSkill!),
          if (onBranch != null) (UiText.branchFromMessage, onBranch!),
          if (canExpand)
            (
              UiText.expandPreview,
              () => showContentPreview(
                context,
                title: context.l10n(UiText.responseTitle, [name]),
                content: content,
                body: WorkspaceMarkdown(
                  content: content,
                  tool: message.role == 'tool',
                ),
              ),
            ),
        ];
        final bubble = ChatBubble(
          key: ValueKey(
            user ? 'workspace-user-bubble' : 'workspace-agent-bubble',
          ),
          maxWidth: chatBubbleWidth(bounds.maxWidth),
          color: user ? theme.bgUserBubble : theme.bgSurface,
          child: SelectionArea(
            child: WorkspaceMarkdown(
              content: content,
              tool: message.role == 'tool',
              compact: canExpand,
              textStyle: chatTextStyle(theme),
            ),
          ),
        );
        final more = !streaming && content.isNotEmpty
            ? SizedBox.square(
                dimension: 36,
                child: PopupMenuButton<VoidCallback>(
                  tooltip: context.l10n(UiText.messageActions),
                  icon: const Icon(Icons.more_horiz, size: 17),
                  padding: EdgeInsets.zero,
                  popUpAnimationStyle: animations && animateMenus
                      ? const AnimationStyle(
                          curve: Curves.easeOut,
                          duration: chatMenuDuration,
                        )
                      : AnimationStyle.noAnimation,
                  onSelected: (action) => action(),
                  itemBuilder: (context) => [
                    for (final (label, run) in menu)
                      PopupMenuItem(
                        value: run,
                        child: Text(context.l10n(label)),
                      ),
                  ],
                ),
              )
            : null;
        return Row(
          mainAxisAlignment: user
              ? MainAxisAlignment.end
              : MainAxisAlignment.start,
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: 6,
          children: user ? [?more, bubble] : [bubble, ?more],
        );
      },
    );
    final reply = Container(
      constraints: const BoxConstraints(maxWidth: 720),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
      decoration: BoxDecoration(
        color: theme.bgSurface,
        borderRadius: BorderRadius.circular(20),
      ),
      child: SelectionArea(
        child: content.isNotEmpty
            ? WorkspaceMarkdown(
                content: content,
                tool: message.role == 'tool',
                compact: canExpand,
              )
            : Text(context.l10n(UiText.waitingResponse), style: theme.meta),
      ),
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (mobile && streaming)
          Align(
            alignment: Alignment.center,
            child: Semantics(
              liveRegion: true,
              child: Text(context.l10n(UiText.streaming), style: theme.meta),
            ),
          ),
        if (!directReply && !mobile)
          Padding(
            padding: const EdgeInsets.only(top: 3, bottom: 6),
            child: Wrap(
              crossAxisAlignment: WrapCrossAlignment.center,
              spacing: 8,
              children: [
                avatar ??
                    AgentAvatar(agentId: name, size: 24, showBadge: false),
                Text(name, style: theme.heading.copyWith(fontSize: 13.5)),
                if (clock != null) Text(clock, style: theme.meta),
                if (streaming)
                  Text(context.l10n(UiText.streaming), style: theme.meta),
              ],
            ),
          ),
        if (streaming ||
            message.traceSteps.isNotEmpty ||
            message.traceMetrics != null)
          Align(
            key: const ValueKey('message-trace'),
            alignment: mobile ? Alignment.center : Alignment.centerLeft,
            child: TraceWaterfall(
              steps: message.traceSteps,
              metrics: message.traceMetrics,
              streaming: streaming,
              animateTools: animateTools && animations,
            ),
          ),
        if (hasBubble)
          Padding(
            padding: const EdgeInsets.only(top: 3),
            child: mobile
                ? mobileBubble()
                : directReply
                ? _DesktopReply(
                    metadata: metadata,
                    actions: content.isNotEmpty && !streaming
                        ? actions()
                        : null,
                    child: reply,
                  )
                : reply,
          ),
        if (streaming && animateTyping && animations)
          Padding(
            padding: const EdgeInsets.only(top: 3),
            child: EntraPulse(
              key: const ValueKey('workspace-typing-animation'),
              fade: true,
              child: Container(width: 6, height: 14, color: theme.accentOrange),
            ),
          ),
        ...surfaces,
        if (savedMemories.isNotEmpty)
          _SavedMemories(memories: savedMemories, onOpenMemory: onOpenMemory),
        if (activeMemories.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 5),
            child: ActivityPill(
              icon: Icons.memory_outlined,
              label: context.l10n(UiText.memory),
              state: context.l10n(UiText.memoryEffective, [
                activeMemories.length,
              ]),
              color: theme.purple,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                spacing: 4,
                children: [
                  for (final memory in activeMemories.take(5))
                    Text(memory.title),
                  if (onOpenMemory != null)
                    TextButton(
                      onPressed: onOpenMemory,
                      style: TextButton.styleFrom(
                        foregroundColor: theme.accentText,
                      ),
                      child: Text(context.l10n(UiText.viewInLibrary)),
                    ),
                ],
              ),
            ),
          ),
        if (!directReply && !mobile && content.isNotEmpty && !streaming)
          actions(),
      ],
    );
  }
}

class _DesktopReply extends StatefulWidget {
  const _DesktopReply({
    required this.metadata,
    required this.child,
    this.actions,
  });
  final String metadata;
  final Widget child;
  final Widget? actions;

  @override
  State<_DesktopReply> createState() => _DesktopReplyState();
}

class _DesktopReplyState extends State<_DesktopReply> {
  bool _hovered = false;
  bool _focused = false;

  @override
  Widget build(BuildContext context) {
    final bubble = Tooltip(message: widget.metadata, child: widget.child);
    final actions = widget.actions;
    if (actions == null) return bubble;
    return Focus(
      skipTraversal: true,
      onFocusChange: (value) => setState(() => _focused = value),
      child: MouseRegion(
        onEnter: (_) => setState(() => _hovered = true),
        onExit: (_) => setState(() => _hovered = false),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Flexible(child: bubble),
            const SizedBox(width: 4),
            ListenableBuilder(
              listenable: RendererBinding.instance.mouseTracker,
              builder: (context, child) => Opacity(
                opacity:
                    _hovered ||
                        _focused ||
                        !RendererBinding.instance.mouseTracker.mouseIsConnected
                    ? 1
                    : 0,
                alwaysIncludeSemantics: true,
                child: child,
              ),
              child: actions,
            ),
          ],
        ),
      ),
    );
  }
}

class _SavedMemories extends StatelessWidget {
  const _SavedMemories({required this.memories, this.onOpenMemory});

  final List<MemoryItem> memories;
  final VoidCallback? onOpenMemory;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final label = context.l10n(UiText.memorySavedToast, [memories.length]);
    return PopupMenuButton<bool>(
      position: PopupMenuPosition.under,
      constraints: const BoxConstraints(maxWidth: 400),
      onSelected: (_) => onOpenMemory?.call(),
      itemBuilder: (context) => [
        PopupMenuItem(
          enabled: false,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            spacing: 8,
            children: [
              Text(label, style: theme.heading.copyWith(fontSize: 13.5)),
              for (final memory in memories.take(5))
                Container(
                  padding: const EdgeInsets.all(9),
                  decoration: theme.group(color: theme.bgCanvas),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        memory.content.isEmpty ? memory.title : memory.content,
                        maxLines: 4,
                        overflow: TextOverflow.ellipsis,
                        style: theme.body,
                      ),
                      Text(context.l10n.code(memory.scope), style: theme.meta),
                    ],
                  ),
                ),
            ],
          ),
        ),
        if (onOpenMemory != null)
          PopupMenuItem(
            value: true,
            child: Text(
              context.l10n(UiText.viewInLibrary),
              style: TextStyle(color: theme.accentText),
            ),
          ),
      ],
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 6),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          spacing: 5,
          children: [
            Icon(Icons.memory_outlined, color: theme.purple, size: 15),
            Flexible(
              child: Text(
                label,
                style: theme.meta.copyWith(fontSize: 12.5),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
            const Icon(Icons.chevron_right, size: 14),
          ],
        ),
      ),
    );
  }
}

class ApprovalCard extends StatefulWidget {
  const ApprovalCard({
    super.key,
    required this.approval,
    required this.loadMemory,
    required this.onResolve,
    this.resolving = false,
  });

  final ApprovalModel approval;
  final Future<({String title, String content})> Function(String) loadMemory;
  final ValueChanged<bool> onResolve;
  final bool resolving;

  @override
  State<ApprovalCard> createState() => _ApprovalCardState();
}

class _ApprovalCardState extends State<ApprovalCard> {
  bool get _forgetMemory => widget.approval.toolName == 'entra.forget_memory';
  late final _preview = widget.loadMemory(widget.approval.id);

  @override
  Widget build(BuildContext context) => _forgetMemory
      ? FutureBuilder(
          future: _preview,
          builder: (context, snapshot) => _card(
            context,
            memory: snapshot.data,
            loading: snapshot.connectionState != ConnectionState.done,
          ),
        )
      : _card(context);

  Widget _card(
    BuildContext context, {
    ({String title, String content})? memory,
    bool loading = false,
  }) {
    final theme = EntraTheme.of(context);
    final approval = widget.approval;
    final command = approval.commandOrArgs;
    final pending = approval.status == 'pending';
    return _Card(
      icon: _forgetMemory ? Icons.delete_outline : Icons.shield_outlined,
      iconColor: pending ? theme.accentText : theme.textMuted,
      highlighted: pending,
      title: _forgetMemory
          ? context.l10n(UiText.forgetMemory)
          : pending
          ? context.l10n(UiText.approvalRequired)
          : context.l10n(UiText.approvalStatus, [
              context.l10n.code(approval.status),
            ]),
      subtitle: _forgetMemory
          ? ''
          : [
              approval.toolName,
              if (approval.riskLevel.isNotEmpty)
                context.l10n(UiText.riskLevel, [
                  context.l10n.code(approval.riskLevel),
                ]),
            ].where((value) => value.isNotEmpty).join(' · '),
      children: [
        if (_forgetMemory) ...[
          if (memory == null)
            Text(
              context.l10n(
                loading ? UiText.loadingMemory : UiText.memoryUnavailable,
              ),
            )
          else ...[
            Text(
              memory.title,
              style: const TextStyle(fontWeight: FontWeight.w600),
            ),
            Text(memory.content),
          ],
        ] else ...[
          if (approval.summary.isNotEmpty) Text(approval.summary),
          if (command.isNotEmpty)
            _CodeBlock(
              content: command,
              title: context.l10n(UiText.command),
              compact: true,
            ),
        ],
        if (pending)
          Wrap(
            spacing: 8,
            runSpacing: 6,
            children: [
              FilledButton(
                style: FilledButton.styleFrom(
                  backgroundColor: theme.accent,
                  foregroundColor: theme.accentOrangeText,
                ),
                onPressed: widget.resolving || (_forgetMemory && memory == null)
                    ? null
                    : () => widget.onResolve(true),
                child: Text(context.l10n(UiText.approve)),
              ),
              OutlinedButton(
                onPressed: widget.resolving
                    ? null
                    : () => widget.onResolve(false),
                child: Text(context.l10n(UiText.reject)),
              ),
            ],
          ),
      ],
    );
  }
}

class ParamFormCard extends StatefulWidget {
  const ParamFormCard({
    super.key,
    required this.title,
    required this.fields,
    required this.onSubmit,
    this.onReject,
    this.submitting = false,
  });

  final String title;
  final Map<String, String> fields;
  final ValueChanged<Map<String, String>> onSubmit;
  final VoidCallback? onReject;
  final bool submitting;

  @override
  State<ParamFormCard> createState() => _ParamFormCardState();
}

class _ParamFormCardState extends State<ParamFormCard> {
  final _values = <String, String>{};

  @override
  Widget build(BuildContext context) => _Card(
    icon: Icons.tune,
    title: widget.title,
    children: [
      for (final field in widget.fields.entries)
        TextFormField(
          key: ValueKey(field.key),
          initialValue: field.value,
          enabled: !widget.submitting,
          onChanged: (value) => _values[field.key] = value,
          decoration: InputDecoration(labelText: context.l10n.code(field.key)),
        ),
      Wrap(
        spacing: 8,
        children: [
          FilledButton(
            onPressed: widget.submitting
                ? null
                : () => widget.onSubmit({
                    for (final field in widget.fields.entries)
                      field.key: _values[field.key] ?? field.value,
                  }),
            child: Text(context.l10n(UiText.confirmParams)),
          ),
          if (widget.onReject != null)
            OutlinedButton(
              onPressed: widget.submitting ? null : widget.onReject,
              child: Text(context.l10n(UiText.reject)),
            ),
        ],
      ),
    ],
  );
}

class ArtifactDiffCard extends StatelessWidget {
  const ArtifactDiffCard({super.key, required this.artifact, this.loadContent});

  final ArtifactRef artifact;
  final Future<String> Function(String id)? loadContent;

  @override
  Widget build(BuildContext context) {
    final diff = artifact.kind == 'diff';
    final preview = artifact.preview;
    final load = loadContent;
    return _Card(
      icon: diff ? Icons.difference_outlined : Icons.description_outlined,
      title: artifact.name.isEmpty
          ? context.l10n(UiText.artifact)
          : artifact.name,
      subtitle: artifact.path,
      children: [
        if (preview != null && preview.isNotEmpty)
          _CodeBlock(
            content: preview,
            title: diff
                ? context.l10n(UiText.diff)
                : context.l10n(UiText.preview),
            compact: true,
            diff: diff,
          )
        else if (preview == null && load != null)
          _ArtifactPreview(
            key: ValueKey((artifact.id, load)),
            load: () => load(artifact.id),
            diff: diff,
          ),
      ],
    );
  }
}

class _ArtifactPreview extends StatefulWidget {
  const _ArtifactPreview({super.key, required this.load, required this.diff});

  final Future<String> Function() load;
  final bool diff;

  @override
  State<_ArtifactPreview> createState() => _ArtifactPreviewState();
}

class _ArtifactPreviewState extends State<_ArtifactPreview> {
  String? _content;
  bool _loading = false;
  bool _failed = false;

  Future<void> _load() async {
    if (_loading) return;
    setState(() => _loading = true);
    try {
      final content = await widget.load();
      if (!mounted) return;
      setState(() {
        _content = content;
        _loading = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _failed = true;
        _loading = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) {
      return LinearProgressIndicator(
        semanticsLabel: context.l10n(UiText.loadingPreview),
      );
    }
    if (_content case final content?) {
      if (content.isEmpty) return Text(context.l10n(UiText.artifactEmpty));
      return _CodeBlock(
        content: content,
        title: widget.diff
            ? context.l10n(UiText.diff)
            : context.l10n(UiText.preview),
        compact: true,
        diff: widget.diff,
      );
    }
    return Align(
      alignment: Alignment.centerLeft,
      child: TextButton(
        onPressed: _load,
        child: Text(
          _failed
              ? context.l10n(UiText.retryPreview)
              : context.l10n(UiText.loadPreview),
        ),
      ),
    );
  }
}

class _Card extends StatelessWidget {
  const _Card({
    required this.icon,
    required this.title,
    required this.children,
    this.iconColor,
    this.subtitle = '',
    this.highlighted = false,
  });

  final IconData icon;
  final Color? iconColor;
  final String title;
  final String subtitle;
  final List<Widget> children;
  final bool highlighted;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return DecoratedBox(
      decoration: theme.group().copyWith(
        border: Border.all(color: highlighted ? theme.accent : theme.border),
        boxShadow: highlighted
            ? [BoxShadow(blurRadius: 12, color: theme.blueSoft)]
            : null,
      ),
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Container(
                  width: 28,
                  height: 28,
                  decoration: BoxDecoration(
                    color: theme.bgSurfaceRaised,
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Icon(
                    icon,
                    size: 16,
                    color: iconColor ?? theme.textMuted,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    title,
                    style: const TextStyle(fontWeight: FontWeight.w600),
                  ),
                ),
              ],
            ),
            if (subtitle.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text(
                  subtitle,
                  style: TextStyle(fontSize: 12, color: theme.textMuted),
                ),
              ),
            for (final child in children)
              Padding(padding: const EdgeInsets.only(top: 10), child: child),
          ],
        ),
      ),
    );
  }
}

final _fencedCode = RegExp(r'```([^\n`]*)\n([\s\S]*?)(?:```|$)');

class WorkspaceMarkdown extends StatelessWidget {
  const WorkspaceMarkdown({
    super.key,
    required this.content,
    this.tool = false,
    this.compact = false,
    this.textStyle,
  });

  final String content;
  final bool tool;
  final bool compact;
  final TextStyle? textStyle;

  @override
  Widget build(BuildContext context) {
    if (tool) {
      return _CodeBlock(
        content: content,
        compact: compact,
        title: context.l10n(UiText.toolOutput),
      );
    }
    final blocks = <Widget>[];
    void addText(String value) {
      if (value.trim().isEmpty) return;
      final lines = value.trim().split('\n');
      var proseStart = 0;
      for (var index = 0; index + 1 < lines.length; index++) {
        final header = _markdownCells(lines[index]);
        if (header.length < 2 || !lines[index + 1].contains('|')) continue;
        final separator = _markdownCells(lines[index + 1]);
        if (separator.length != header.length ||
            !separator.every(_tableSeparator.hasMatch)) {
          continue;
        }
        if (proseStart < index) {
          blocks.add(
            MarkdownProse(
              content: lines.sublist(proseStart, index).join('\n').trimRight(),
              maxLines: compact ? 12 : null,
              style: textStyle,
            ),
          );
        }
        final rows = <List<String>>[];
        index += 2;
        while (index < lines.length &&
            lines[index].trim().isNotEmpty &&
            lines[index].contains('|')) {
          rows.add(_markdownCells(lines[index++]));
        }
        blocks.add(_MarkdownTable(header: header, rows: rows));
        proseStart = index;
        index--;
      }
      if (proseStart < lines.length) {
        blocks.add(
          MarkdownProse(
            content: lines.skip(proseStart).join('\n').trimLeft(),
            maxLines: compact ? 12 : null,
            style: textStyle,
          ),
        );
      }
    }

    var cursor = 0;
    for (final match in _fencedCode.allMatches(content)) {
      addText(content.substring(cursor, match.start));
      final language = match.group(1)!.trim();
      blocks.add(
        _CodeBlock(
          content: match.group(2)!.trimRight(),
          title: language.isEmpty ? context.l10n(UiText.code) : language,
          compact: compact,
          diff: language == 'diff',
        ),
      );
      cursor = match.end;
    }
    addText(content.substring(cursor));
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: 9,
      children: blocks,
    );
  }
}

final _tableSeparator = RegExp(r'^:?-{3,}:?$');
final _cellBoundary = RegExp(r'(?<!\\)\|');

List<String> _markdownCells(String line) {
  final cells = line.trim().split(_cellBoundary);
  if (cells.length == 1) return const [];
  if (cells.first.isEmpty) cells.removeAt(0);
  if (cells.isNotEmpty && cells.last.isEmpty) cells.removeLast();
  return [for (final cell in cells) cell.trim().replaceAll(r'\|', '|')];
}

class _MarkdownTable extends StatelessWidget {
  const _MarkdownTable({required this.header, required this.rows});

  final List<String> header;
  final List<List<String>> rows;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return LayoutBuilder(
      builder: (context, bounds) => SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: SizedBox(
          width: math.max(bounds.maxWidth, header.length * 94.0),
          child: ClipRRect(
            borderRadius: BorderRadius.circular(8),
            child: Table(
              border: TableBorder.all(
                color: theme.border,
                borderRadius: BorderRadius.circular(8),
              ),
              children: [
                TableRow(
                  decoration: BoxDecoration(color: theme.bgSurfaceRaised),
                  children: [
                    for (final cell in header)
                      Padding(
                        padding: const EdgeInsets.all(8),
                        child: Text(
                          cell,
                          style: theme.heading.copyWith(fontSize: 13),
                        ),
                      ),
                  ],
                ),
                for (final row in rows)
                  TableRow(
                    children: [
                      for (var i = 0; i < header.length; i++)
                        Padding(
                          padding: const EdgeInsets.all(8),
                          child: MarkdownProse(
                            content: i < row.length ? row[i] : '',
                          ),
                        ),
                    ],
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _CodeBlock extends StatelessWidget {
  const _CodeBlock({
    required this.content,
    required this.title,
    required this.compact,
    this.diff = false,
  });

  final String content;
  final String title;
  final bool compact;
  final bool diff;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return DecoratedBox(
      decoration: BoxDecoration(
        color: theme.isDark ? const Color(0xFF161618) : theme.bgSurface,
        border: Border.all(color: theme.borderStrong),
        borderRadius: BorderRadius.circular(10),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(10, 1, 6, 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.code.copyWith(color: theme.textMuted),
                  ),
                ),
                CopyContentButton(
                  content: content,
                  tooltip: context.l10n(UiText.copyTitle, [title]),
                ),
                if (compact)
                  _PreviewButton(content: content, title: title, diff: diff),
              ],
            ),
            _CodeText(
              content: content,
              diff: diff,
              maxLines: compact ? 8 : null,
            ),
          ],
        ),
      ),
    );
  }
}

class _CodeText extends StatelessWidget {
  const _CodeText({required this.content, required this.diff, this.maxLines});

  final String content;
  final bool diff;
  final int? maxLines;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final style = theme.code;
    if (!diff) {
      return Text(
        content,
        style: style,
        maxLines: maxLines,
        overflow: maxLines == null ? null : TextOverflow.ellipsis,
      );
    }
    return Text.rich(
      TextSpan(
        children: [
          for (final line in content.split('\n'))
            TextSpan(
              text: '$line\n',
              style: TextStyle(
                color: switch (line) {
                  String value
                      when value.startsWith('+') && !value.startsWith('+++') =>
                    theme.success,
                  String value
                      when value.startsWith('-') && !value.startsWith('---') =>
                    theme.danger,
                  String value when value.startsWith('@@') => theme.textMuted,
                  _ => theme.textSecondary,
                },
              ),
            ),
        ],
      ),
      style: style,
      maxLines: maxLines,
      overflow: maxLines == null ? null : TextOverflow.ellipsis,
    );
  }
}

class _PreviewButton extends StatelessWidget {
  const _PreviewButton({
    super.key,
    required this.content,
    required this.title,
    this.formatted = false,
    this.diff = false,
  });

  final String content;
  final String title;
  final bool formatted;
  final bool diff;

  @override
  Widget build(BuildContext context) => IconButton(
    tooltip: context.l10n(UiText.expandPreview),
    visualDensity: VisualDensity.compact,
    icon: const Icon(Icons.open_in_full, size: 15),
    color: EntraTheme.of(context).textMuted,
    onPressed: () => showContentPreview(
      context,
      title: title,
      content: content,
      body: formatted
          ? WorkspaceMarkdown(content: content)
          : _CodeText(content: content, diff: diff),
    ),
  );
}
