import 'package:flutter/material.dart';

import '../../services/entra_api_client.dart';
import '../../state/workspace_controller.dart';
import '../../theme/entra_theme.dart';

class ManagerPage extends StatelessWidget {
  const ManagerPage({super.key, required this.children, this.maxWidth = 900});

  final List<Widget> children;
  final double maxWidth;

  @override
  Widget build(BuildContext context) => Align(
    alignment: Alignment.topCenter,
    child: ConstrainedBox(
      constraints: BoxConstraints(maxWidth: maxWidth),
      child: ListView(
        padding: const EdgeInsets.fromLTRB(16, 18, 16, 24),
        children: children,
      ),
    ),
  );
}

class ManagerHeader extends StatelessWidget {
  const ManagerHeader({
    super.key,
    required this.title,
    required this.addLabel,
    required this.onAdd,
    required this.onRefresh,
  });

  final String title;
  final String addLabel;
  final VoidCallback? onAdd;
  final VoidCallback? onRefresh;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(bottom: 12),
    child: Row(
      children: [
        Expanded(
          child: Text(title, style: Theme.of(context).textTheme.headlineSmall),
        ),
        IconButton(
          onPressed: onRefresh,
          tooltip: 'Refresh ${title.toLowerCase()}',
          icon: const Icon(Icons.refresh, size: 18),
        ),
        FilledButton.icon(
          onPressed: onAdd,
          icon: const Icon(Icons.add, size: 18),
          label: Text(addLabel),
        ),
      ],
    ),
  );
}

class ManagerCard extends StatelessWidget {
  const ManagerCard({super.key, required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) => Container(
    margin: const EdgeInsets.only(bottom: 10),
    padding: const EdgeInsets.all(14),
    decoration: EntraTheme.of(context).group(),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 8,
      children: children,
    ),
  );
}

class ManagerBadge extends StatelessWidget {
  const ManagerBadge(this.label, {super.key, this.color});

  final String label;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return DecoratedBox(
      decoration: BoxDecoration(
        color: color?.withValues(alpha: .13) ?? theme.bgControlActive,
        borderRadius: BorderRadius.circular(6),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
        child: Text(
          label,
          style: TextStyle(
            color: theme.textSecondary,
            fontSize: 11,
            fontWeight: FontWeight.w600,
          ),
        ),
      ),
    );
  }
}

class ManagerLoadState extends StatelessWidget {
  const ManagerLoadState({
    super.key,
    required this.loading,
    required this.error,
    this.emptyMessage,
  });

  final bool loading;
  final String? error;
  final String? emptyMessage;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    if (loading) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: 6),
        child: LinearProgressIndicator(),
      );
    }
    final message = error ?? emptyMessage;
    if (message == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 10),
      child: Semantics(
        liveRegion: error != null,
        child: Text(
          message,
          style: TextStyle(
            color: error == null ? theme.textMuted : theme.danger,
          ),
        ),
      ),
    );
  }
}

String managerTimestamp(BuildContext context, String? value) {
  if (value == null || value.isEmpty) return '—';
  final time = DateTime.tryParse(value)?.toLocal();
  if (time == null) return value;
  final local = MaterialLocalizations.of(context);
  return '${local.formatShortDate(time)} · '
      '${local.formatTimeOfDay(TimeOfDay.fromDateTime(time))}';
}

String managerAgentName(WorkspaceController controller, String id) =>
    controller.agents.where((agent) => agent.id == id).firstOrNull?.name ?? id;

void showManagerMessage(BuildContext context, String message) {
  if (!context.mounted) return;
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(message)));
}

Future<void> runManagerAction(
  BuildContext context,
  Future<void> Function() action,
) async {
  try {
    await action();
  } catch (error) {
    if (context.mounted) showManagerMessage(context, error.toString());
  }
}

Future<T?> showManagerForm<T>(
  BuildContext context, {
  required WorkspaceController controller,
  required String title,
  required String submitLabel,
  required List<Widget> Function(bool enabled) fields,
  required Future<T> Function() submit,
  String? Function(T result)? failureMessage,
}) {
  final generation = controller.workspaceGeneration;
  return showDialog<T>(
    context: context,
    barrierDismissible: false,
    builder: (context) => _ManagerForm<T>(
      title: title,
      submitLabel: submitLabel,
      fields: fields,
      failureMessage: failureMessage,
      submit: () {
        if (generation != controller.workspaceGeneration) {
          throw const EntraApiException(
            'The workspace changed. Reopen the form.',
          );
        }
        return submit();
      },
    ),
  );
}

class _ManagerForm<T> extends StatefulWidget {
  const _ManagerForm({
    required this.title,
    required this.submitLabel,
    required this.fields,
    required this.submit,
    this.failureMessage,
  });

  final String title;
  final String submitLabel;
  final List<Widget> Function(bool enabled) fields;
  final Future<T> Function() submit;
  final String? Function(T result)? failureMessage;

  @override
  State<_ManagerForm<T>> createState() => _ManagerFormState<T>();
}

class _ManagerFormState<T> extends State<_ManagerForm<T>> {
  final _form = GlobalKey<FormState>();
  bool _saving = false;
  String? _error;

  Future<void> _save() async {
    if (_saving || !_form.currentState!.validate()) return;
    _form.currentState!.save();
    setState(() {
      _saving = true;
      _error = null;
    });
    String error;
    try {
      final result = await widget.submit();
      if (!mounted) return;
      final message = widget.failureMessage?.call(result);
      if (message == null) {
        Navigator.of(context).pop(result);
        return;
      }
      error = message;
    } catch (exception) {
      error = exception.toString();
    }
    if (!mounted) return;
    setState(() {
      _saving = false;
      _error = error;
    });
  }

  @override
  Widget build(BuildContext context) => PopScope(
    canPop: !_saving,
    child: AlertDialog(
      scrollable: true,
      title: Text(widget.title),
      content: SizedBox(
        width: 460,
        child: Form(
          key: _form,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            spacing: 12,
            children: [
              ...widget.fields(!_saving),
              if (_saving) const LinearProgressIndicator(),
              if (_error case final error?)
                Semantics(
                  liveRegion: true,
                  child: Text(
                    error,
                    style: TextStyle(color: EntraTheme.of(context).danger),
                  ),
                ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(
          onPressed: _saving ? null : () => Navigator.of(context).pop(),
          child: const Text('Cancel'),
        ),
        FilledButton(
          onPressed: _saving ? null : _save,
          child: Text(widget.submitLabel),
        ),
      ],
    ),
  );
}

class ManagerField extends StatelessWidget {
  const ManagerField({
    super.key,
    required this.label,
    required this.enabled,
    required this.onSaved,
    this.initialValue,
    this.optional = false,
    this.lines = 1,
    this.hint,
    this.validator,
    this.keyboardType,
    this.preserveWhitespace = false,
  });

  final String label;
  final bool enabled;
  final ValueChanged<String> onSaved;
  final String? initialValue;
  final bool optional;
  final int lines;
  final String? hint;
  final FormFieldValidator<String>? validator;
  final TextInputType? keyboardType;
  final bool preserveWhitespace;

  @override
  Widget build(BuildContext context) => TextFormField(
    enabled: enabled,
    initialValue: initialValue,
    minLines: lines,
    maxLines: lines == 1 ? 1 : lines + 2,
    keyboardType: keyboardType,
    decoration: InputDecoration(
      labelText: label,
      hintText: hint,
      alignLabelWithHint: lines > 1,
    ),
    validator: (value) {
      if (!optional && (value == null || value.trim().isEmpty)) {
        return 'Enter ${label.toLowerCase()}.';
      }
      return validator?.call(value?.trim());
    },
    onSaved: (value) =>
        onSaved(preserveWhitespace ? (value ?? '') : (value?.trim() ?? '')),
  );
}

class ManagerSelect extends StatelessWidget {
  const ManagerSelect({
    super.key,
    required this.label,
    required this.enabled,
    required this.choices,
    required this.onSaved,
    this.initialValue,
    this.optional = false,
  });

  final String label;
  final bool enabled;
  final Map<String, String> choices;
  final ValueChanged<String?> onSaved;
  final String? initialValue;
  final bool optional;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final textStyle = TextStyle(color: theme.textPrimary);
    return DropdownButtonFormField<String>(
      initialValue: initialValue ?? (optional ? '' : null),
      isExpanded: true,
      dropdownColor: theme.bgSurfaceRaised,
      decoration: InputDecoration(labelText: label),
      items: [
        if (optional)
          DropdownMenuItem(
            value: '',
            child: Text('None', style: textStyle),
          ),
        for (final MapEntry(:key, :value) in choices.entries)
          DropdownMenuItem(
            value: key,
            child: Text(
              value,
              style: textStyle,
              overflow: TextOverflow.ellipsis,
            ),
          ),
      ],
      validator: (value) =>
          value == null && !optional ? 'Select ${label.toLowerCase()}.' : null,
      onChanged: enabled ? (_) {} : null,
      onSaved: (value) => onSaved(value == '' ? null : value),
    );
  }
}
