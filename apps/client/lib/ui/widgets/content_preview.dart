import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../theme/entra_theme.dart';

Future<void> copyContent(BuildContext context, String content) async {
  final messenger = ScaffoldMessenger.maybeOf(context);
  String result;
  try {
    await Clipboard.setData(ClipboardData(text: content));
    result = 'Copied to clipboard';
  } catch (_) {
    result = 'Clipboard unavailable';
  }
  if (context.mounted) {
    messenger?.showSnackBar(
      SnackBar(content: Text(result), duration: const Duration(seconds: 2)),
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
                    'Preview · $title',
                    style: Theme.of(dialogContext).textTheme.titleMedium,
                  ),
                ),
                CopyContentButton(content: content, tooltip: 'Copy preview'),
                IconButton(
                  tooltip: 'Close preview',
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
