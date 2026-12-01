import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../theme/entra_theme.dart';
import '../../l10n/app_strings.dart';

Future<void> copyContent(BuildContext context, String content) async {
  final messenger = ScaffoldMessenger.maybeOf(context);
  UiText result;
  try {
    await Clipboard.setData(ClipboardData(text: content));
    result = UiText.copied;
  } catch (_) {
    result = UiText.clipboardUnavailable;
  }
  if (context.mounted) {
    messenger?.showSnackBar(
      SnackBar(
        content: Text(context.l10n(result)),
        duration: const Duration(seconds: 2),
      ),
    );
  }
}

class CopyContentButton extends StatelessWidget {
  const CopyContentButton({
    super.key,
    required this.content,
    required this.tooltip,
  });

  final String content;
  final String tooltip;

  @override
  Widget build(BuildContext context) => IconButton(
    tooltip: tooltip,
    visualDensity: VisualDensity.compact,
    icon: const Icon(Icons.content_copy_outlined, size: 15),
    color: EntraTheme.of(context).textMuted,
    onPressed: () => copyContent(context, content),
  );
}

Future<void> showContentPreview(
  BuildContext context, {
  required String title,
  required String content,
  Widget? body,
}) => showDialog<void>(
  context: context,
  builder: (dialogContext) => Dialog(
    insetPadding: const EdgeInsets.all(16),
    constraints: const BoxConstraints(maxWidth: 820),
    child: SizedBox(
      width: 820,
      height: 620,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    context.l10n(UiText.previewTitle, [title]),
                    style: Theme.of(dialogContext).textTheme.titleMedium,
                  ),
                ),
                CopyContentButton(
                  content: content,
                  tooltip: context.l10n(UiText.copyPreview),
                ),
                IconButton(
                  tooltip: context.l10n(UiText.closePreview),
                  icon: const Icon(Icons.close),
                  onPressed: () => Navigator.of(dialogContext).pop(),
                ),
              ],
            ),
            const Divider(),
            Expanded(
              child: SingleChildScrollView(
                child: SelectionArea(
                  child:
                      body ??
                      Text(
                        content,
                        style: EntraTheme.of(dialogContext).monospace,
                      ),
                ),
              ),
            ),
          ],
        ),
      ),
    ),
  ),
);

class MarkdownProse extends StatelessWidget {
  const MarkdownProse({super.key, required this.content, this.maxLines});

  final String content;
  final int? maxLines;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Text.rich(
      _proseSpan(content, theme),
      maxLines: maxLines,
      overflow: maxLines == null ? null : TextOverflow.ellipsis,
      style: theme.body.copyWith(fontSize: 14, height: 1.65),
    );
  }
}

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
              fontSize: 14.5,
              fontWeight: FontWeight.w600,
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
      (_, final code?, _) => TextSpan(
        text: code,
        style: theme.monospace.copyWith(
          fontSize: 12.5,
          color: theme.textPrimary,
          backgroundColor: theme.bgSurfaceRaised,
        ),
      ),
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
