import 'dart:convert';

import 'package:flutter/material.dart';

import '../../l10n/app_strings.dart';
import '../../services/text_file_picker_native.dart'
    if (dart.library.js_interop) '../../services/text_file_picker_web.dart'
    as picker;

typedef TextAttachment = ({String name, String text});

Future<TextAttachment?> showTextAttachment(
  BuildContext context, {
  TextAttachment? attachment,
}) => showDialog<TextAttachment>(
  context: context,
  builder: (context) => _AttachmentDialog(attachment: attachment),
);

class _AttachmentDialog extends StatefulWidget {
  const _AttachmentDialog({this.attachment});

  final TextAttachment? attachment;

  @override
  State<_AttachmentDialog> createState() => _AttachmentDialogState();
}

class _AttachmentDialogState extends State<_AttachmentDialog> {
  late final _name = TextEditingController(text: widget.attachment?.name);
  late final _text = TextEditingController(text: widget.attachment?.text);
  final _form = GlobalKey<FormState>();
  bool _picking = false;
  bool _fileError = false;

  bool _valid(String value) =>
      !value.contains('\u0000') && utf8.encode(value).length <= 64 * 1024;

  Future<void> _pick() async {
    setState(() {
      _picking = true;
      _fileError = false;
    });
    try {
      final file = await picker.pickFile();
      if (!mounted || file == null) return;
      final text = utf8.decode(file.bytes);
      if (!_valid(text)) throw const FormatException('Invalid text attachment');
      _name.text = file.name;
      _text.text = text;
    } catch (_) {
      if (mounted) setState(() => _fileError = true);
    } finally {
      if (mounted) setState(() => _picking = false);
    }
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text(context.l10n(UiText.attachText)),
    scrollable: true,
    content: SizedBox(
      width: 380,
      child: Form(
        key: _form,
        child: Column(
          spacing: 10,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (picker.canPickFile)
              OutlinedButton.icon(
                onPressed: _picking ? null : _pick,
                icon: const Icon(Icons.folder_open_outlined),
                label: Text(context.l10n(UiText.chooseFile)),
              ),
            if (_fileError)
              Text(
                context.l10n(UiText.attachmentTooLarge),
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            TextFormField(
              controller: _name,
              decoration: InputDecoration(
                labelText: context.l10n(UiText.attachmentName),
              ),
              validator: (value) => value == null || value.trim().isEmpty
                  ? context.l10n(UiText.required)
                  : null,
            ),
            TextFormField(
              controller: _text,
              minLines: 3,
              maxLines: 7,
              decoration: InputDecoration(
                labelText: context.l10n(UiText.content),
              ),
              validator: (value) => value == null || value.trim().isEmpty
                  ? context.l10n(UiText.required)
                  : _valid(value)
                  ? null
                  : context.l10n(UiText.attachmentTooLarge),
            ),
          ],
        ),
      ),
    ),
    actions: [
      TextButton(
        onPressed: () => Navigator.pop(context),
        child: Text(context.l10n(UiText.cancel)),
      ),
      FilledButton(
        onPressed: _picking
            ? null
            : () {
                if (!_form.currentState!.validate()) return;
                Navigator.pop(context, (
                  name: _name.text.trim(),
                  text: _text.text,
                ));
              },
        child: Text(context.l10n(UiText.attachText)),
      ),
    ],
  );

  @override
  void dispose() {
    _name.dispose();
    _text.dispose();
    super.dispose();
  }
}
