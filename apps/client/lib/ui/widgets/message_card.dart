import 'package:flutter/material.dart';

import '../../a2ui/a2ui_renderer.dart';
import '../../l10n/app_strings.dart';
import '../../contracts/entra_contracts.g.dart';
import '../../theme/entra_theme.dart';
import 'content_preview.dart';
import 'trace_waterfall.dart';

class MessageCard extends StatelessWidget {
  const MessageCard({
    super.key,
    required this.message,
    this.author,
    this.streaming = false,
    this.onA2uiAction,
  });

  final MessageModel message;
  final String? author;
  final bool streaming;
  final A2uiActionCallback? onA2uiAction;

  @override
  Widget build(BuildContext context) {
    final tokens = EntraTheme.of(context);
    final user = message.role == 'user';
    final name =
        author ??
        switch (message.role) {
          'user' => context.l10n(UiText.you),
          'tool' => context.l10n(UiText.tool),
          'system' => context.l10n(UiText.system),
          _ => context.l10n(UiText.agent),
        };
    final hasTrace =
        message.traceSteps.isNotEmpty || message.traceMetrics != null;
    final content = message.content;
    final hasCode = _fencedCode.hasMatch(content);
    final canExpand =
        content.length > 360 ||
        '\n'.allMatches(content).length > 7 ||
        hasCode ||
        message.role == 'tool';
    return Align(
      alignment: user ? Alignment.centerRight : Alignment.centerLeft,
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: user ? 530 : 780),
        child: DecoratedBox(
          decoration: user
              ? BoxDecoration(
                  color: tokens.bgSurfaceRaised,
                  borderRadius: tokens.groupedRadius,
                )
              : const BoxDecoration(),
          child: Padding(
            padding: user
                ? const EdgeInsets.fromLTRB(13, 4, 9, 11)
                : const EdgeInsets.symmetric(vertical: 3),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Flexible(
                      child: Text(
                        name,
                        overflow: TextOverflow.ellipsis,
                        style: tokens.body.copyWith(
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                    if (streaming)
                      Padding(
                        padding: const EdgeInsets.only(left: 8),
                        child: Text(
                          context.l10n(UiText.streaming),
                          style: tokens.meta,
                        ),
                      ),
                    if (content.isNotEmpty) ...[
                      const SizedBox(width: 6),
                      CopyContentButton(
                        content: content,
                        tooltip: context.l10n(UiText.copyMessage),
                      ),
                      if (canExpand)
                        _PreviewButton(
                          content: content,
                          title: context.l10n(UiText.responseTitle, [name]),
                          formatted: message.role != 'tool',
                        ),
                    ] else
                      const SizedBox(height: 36),
                  ],
                ),
                if (content.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(right: 4, top: 2),
                    child: WorkspaceMarkdown(
                      content: content,
                      tool: message.role == 'tool',
                      compact: canExpand,
                    ),
                  )
                else if (streaming && message.a2uiSurfaces.isEmpty)
                  Text(
                    context.l10n(UiText.waitingResponse),
                    style: TextStyle(color: tokens.textMuted),
                  ),
                for (final surface in message.a2uiSurfaces)
                  Padding(
                    key: ValueKey(surface.surfaceId),
                    padding: const EdgeInsets.only(top: 10),
                    child: A2uiSurfaceView(
                      surface: surface,
                      onAction: onA2uiAction,
                    ),
                  ),
                if (hasTrace) ...[
                  const SizedBox(height: 12),
                  TraceWaterfall(
                    steps: message.traceSteps,
                    metrics: message.traceMetrics,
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

class ApprovalCard extends StatelessWidget {
  const ApprovalCard({
    super.key,
    required this.approval,
    required this.onResolve,
    this.resolving = false,
  });

  final ApprovalModel approval;
  final ValueChanged<bool> onResolve;
  final bool resolving;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final command = approval.commandOrArgs;
    final pending = approval.status == 'pending';
    return _Card(
      icon: Icons.shield_outlined,
      iconColor: theme.warning,
      title: pending
          ? context.l10n(UiText.approvalRequired)
          : context.l10n(UiText.approvalStatus, [
              context.l10n.code(approval.status),
            ]),
      subtitle: [
        approval.toolName,
        if (approval.riskLevel.isNotEmpty)
          context.l10n(UiText.riskLevel, [
            context.l10n.code(approval.riskLevel),
          ]),
      ].where((value) => value.isNotEmpty).join(' · '),
      children: [
        if (approval.summary.isNotEmpty) Text(approval.summary),
        if (command.isNotEmpty)
          _CodeBlock(
            content: command,
            title: context.l10n(UiText.command),
            compact: true,
          ),
        if (pending)
          Wrap(
            spacing: 8,
            runSpacing: 6,
            children: [
              FilledButton(
                onPressed: resolving ? null : () => onResolve(true),
                child: Text(context.l10n(UiText.approve)),
              ),
              OutlinedButton(
                onPressed: resolving ? null : () => onResolve(false),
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
  });

  final IconData icon;
  final Color? iconColor;
  final String title;
  final String subtitle;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return DecoratedBox(
      decoration: theme.group(color: theme.bgSurfaceRaised),
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(icon, size: 18, color: iconColor ?? theme.textMuted),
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
  });

  final String content;
  final bool tool;
  final bool compact;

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
      blocks.add(
        MarkdownProse(content: value.trim(), maxLines: compact ? 12 : null),
      );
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
        color: theme.bgCanvas,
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
                    style: theme.monospace.copyWith(color: theme.textMuted),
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
    final style = theme.monospace;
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
