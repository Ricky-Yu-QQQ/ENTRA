import 'package:flutter/material.dart';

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
  });

  final MessageModel message;
  final String? author;
  final bool streaming;

  @override
  Widget build(BuildContext context) {
    final tokens = EntraTheme.of(context);
    final user = message.role == 'user';
    final name =
        author ??
        switch (message.role) {
          'user' => 'You',
          'tool' => 'Tool',
          'system' => 'System',
          _ => 'Agent',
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
        constraints: BoxConstraints(maxWidth: user ? 530 : 740),
        child: DecoratedBox(
          decoration: tokens.group(color: user ? tokens.bgSurfaceRaised : null),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(14, 6, 10, 12),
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
                        style: const TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                    if (streaming)
                      Padding(
                        padding: const EdgeInsets.only(left: 8),
                        child: Text(
                          'Streaming',
                          style: TextStyle(
                            color: tokens.textMuted,
                            fontSize: 11,
                          ),
                        ),
                      ),
                    if (content.isNotEmpty) ...[
                      const SizedBox(width: 6),
                      CopyContentButton(
                        content: content,
                        tooltip: 'Copy message',
                      ),
                      if (canExpand)
                        _PreviewButton(
                          content: content,
                          title: '$name response',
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
                else if (streaming)
                  Text(
                    'Waiting for a response…',
                    style: TextStyle(color: tokens.textMuted),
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
      title: pending ? 'Approval required' : 'Approval ${approval.status}',
      subtitle: [
        approval.toolName,
        if (approval.riskLevel.isNotEmpty) '${approval.riskLevel} risk',
      ].where((value) => value.isNotEmpty).join(' · '),
      children: [
        if (approval.summary.isNotEmpty) Text(approval.summary),
        if (command.isNotEmpty)
          _CodeBlock(content: command, title: 'Command', compact: true),
        if (pending)
          Wrap(
            spacing: 8,
            runSpacing: 6,
            children: [
              FilledButton(
                onPressed: resolving ? null : () => onResolve(true),
                child: const Text('Approve'),
              ),
              OutlinedButton(
                onPressed: resolving ? null : () => onResolve(false),
                child: const Text('Reject'),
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
          decoration: InputDecoration(labelText: field.key),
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
            child: const Text('Confirm parameters'),
          ),
          if (widget.onReject != null)
            OutlinedButton(
              onPressed: widget.submitting ? null : widget.onReject,
              child: const Text('Reject'),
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
      title: artifact.name.isEmpty ? 'Artifact' : artifact.name,
      subtitle: artifact.path,
      children: [
        if (preview != null && preview.isNotEmpty)
          _CodeBlock(
            content: preview,
            title: diff ? 'Diff' : 'Preview',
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
      return const LinearProgressIndicator(semanticsLabel: 'Loading preview');
    }
    if (_content case final content?) {
      if (content.isEmpty) return const Text('This artifact is empty.');
      return _CodeBlock(
        content: content,
        title: widget.diff ? 'Diff' : 'Preview',
        compact: true,
        diff: widget.diff,
      );
    }
    return Align(
      alignment: Alignment.centerLeft,
      child: TextButton(
        onPressed: _load,
        child: Text(_failed ? 'Retry loading preview' : 'Load preview'),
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
      decoration: theme.group(),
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
final _heading = RegExp(r'^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$');
final _bullet = RegExp(r'^ {0,3}[-+*][ \t]+(.+)$');
final _inlineMarkdown = RegExp(
  r'\\([\\*`])|`([^`]+)`|\*\*(?!\s)(.+?)(?<!\s)\*\*|\*(?![\s*])([^*]+?)(?<!\s)\*',
);

TextSpan _proseSpan(String prose, EntraTheme theme) {
  final lines = prose.split('\n');
  return TextSpan(
    children: [
      for (final (index, line) in lines.indexed) ...[
        if (index > 0) const TextSpan(text: '\n'),
        if (_heading.firstMatch(line) case final heading?)
          TextSpan(
            style: TextStyle(
              color: theme.textPrimary,
              fontSize: (23 - 2 * heading.group(1)!.length)
                  .clamp(14, 21)
                  .toDouble(),
              fontWeight: FontWeight.w700,
            ),
            children: _inlineSpans(heading.group(2)!, theme),
          )
        else if (_bullet.firstMatch(line) case final bullet?) ...[
          const TextSpan(text: '•  '),
          ..._inlineSpans(bullet.group(1)!, theme),
        ] else
          ..._inlineSpans(line, theme),
      ],
    ],
  );
}

List<TextSpan> _inlineSpans(String text, EntraTheme theme) {
  final spans = <TextSpan>[];
  var cursor = 0;
  for (final match in _inlineMarkdown.allMatches(text)) {
    if (match.start > cursor) {
      spans.add(TextSpan(text: text.substring(cursor, match.start)));
    }
    spans.add(switch ((match.group(1), match.group(2), match.group(3))) {
      (final escaped?, _, _) => TextSpan(text: escaped),
      (_, final code?, _) => TextSpan(text: code, style: theme.monospace),
      (_, _, final bold?) => TextSpan(
        children: _inlineSpans(bold, theme),
        style: const TextStyle(fontWeight: FontWeight.w700),
      ),
      _ => TextSpan(
        children: _inlineSpans(match.group(4)!, theme),
        style: const TextStyle(fontStyle: FontStyle.italic),
      ),
    });
    cursor = match.end;
  }
  if (cursor < text.length) spans.add(TextSpan(text: text.substring(cursor)));
  return spans;
}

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
    final theme = EntraTheme.of(context);
    if (tool) {
      return _CodeBlock(
        content: content,
        compact: compact,
        title: 'Tool output',
      );
    }
    final blocks = <Widget>[];
    void addText(String value) {
      if (value.trim().isEmpty) return;
      blocks.add(
        Text.rich(
          _proseSpan(value.trim(), theme),
          maxLines: compact ? 12 : null,
          overflow: compact ? TextOverflow.ellipsis : null,
          style: TextStyle(
            color: theme.textSecondary,
            height: 1.55,
            fontSize: 13,
          ),
        ),
      );
    }

    var cursor = 0;
    for (final match in _fencedCode.allMatches(content)) {
      addText(content.substring(cursor, match.start));
      final language = match.group(1)!.trim();
      blocks.add(
        _CodeBlock(
          content: match.group(2)!.trimRight(),
          title: language.isEmpty ? 'Code' : language,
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
                CopyContentButton(content: content, tooltip: 'Copy $title'),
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
    tooltip: 'Expand preview',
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
