import 'package:flutter/material.dart';

import '../../l10n/app_strings.dart';
import '../../services/entra_api_client.dart';
import '../../state/workspace_controller.dart';
import '../../theme/entra_theme.dart';

class ManagerPage extends StatelessWidget {
  const ManagerPage({
    super.key,
    required this.children,
    this.width = 820,
    this.top = 30,
  }) : itemBuilder = null,
       itemCount = null;

  const ManagerPage.builder({
    super.key,
    required this.itemBuilder,
    required this.itemCount,
    this.width = 820,
    this.top = 30,
  }) : children = null;

  final List<Widget>? children;
  final IndexedWidgetBuilder? itemBuilder;
  final int? itemCount;
  final double width;
  final double top;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      final desktop = MediaQuery.sizeOf(context).width >= 840;
      final inset = ((constraints.maxWidth - width) / 2).clamp(
        desktop ? 24.0 : 12.0,
        double.infinity,
      );
      final padding = EdgeInsets.fromLTRB(
        inset,
        desktop ? top : top.clamp(0, 19).toDouble(),
        inset,
        28,
      );
      final scroll = switch (children) {
        final children? => ListView(padding: padding, children: children),
        null => ListView.builder(
          padding: padding,
          itemCount: itemCount,
          itemBuilder: itemBuilder!,
        ),
      };
      return scroll;
    },
  );
}

class ManagerHeader extends StatelessWidget {
  const ManagerHeader({
    super.key,
    required this.title,
    this.addLabel,
    this.onAdd,
    this.subtitle,
    this.onRefresh,
    this.refreshLabel,
    this.icon = const Icon(Icons.add, size: 16),
    this.secondary = false,
  });

  final String title;
  final String? addLabel;
  final String? subtitle;
  final VoidCallback? onAdd;
  final VoidCallback? onRefresh;
  final String? refreshLabel;
  final Widget icon;
  final bool secondary;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final heading = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: 4,
      children: [
        Text(title, style: secondary ? theme.heading : theme.pageTitle),
        if (subtitle case final subtitle?)
          Text(subtitle, style: theme.body.copyWith(color: theme.textMuted)),
      ],
    );
    final actions = [
      if (onRefresh != null || refreshLabel != null)
        IconButton(
          onPressed: onRefresh,
          tooltip:
              refreshLabel ??
              context.l10n(UiText.refreshPage, [
                context.l10n.isChinese ? title : title.toLowerCase(),
              ]),
          icon: const Icon(Icons.refresh, size: 17),
        ),
      if (addLabel case final label?)
        if (secondary)
          OutlinedButton.icon(onPressed: onAdd, icon: icon, label: Text(label))
        else
          FilledButton.icon(onPressed: onAdd, icon: icon, label: Text(label)),
    ];
    return Padding(
      padding: EdgeInsets.only(bottom: secondary ? 12 : 20),
      child: LayoutBuilder(
        builder: (context, constraints) {
          if (actions.isEmpty) return heading;
          if (constraints.maxWidth < 325 && !secondary) {
            return Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              spacing: 10,
              children: [
                heading,
                Wrap(spacing: 5, children: actions),
              ],
            );
          }
          return Row(
            spacing: 6,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(child: heading),
              ...actions,
            ],
          );
        },
      ),
    );
  }
}

class ManagerSegmentedControl<T> extends StatelessWidget {
  const ManagerSegmentedControl({
    super.key,
    required this.segments,
    required this.value,
    required this.onChanged,
    this.pill = false,
  });

  final Map<T, String> segments;
  final T value;
  final ValueChanged<T> onChanged;
  final bool pill;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final row = Row(
      mainAxisSize: MainAxisSize.min,
      spacing: pill ? 6 : 2,
      children: [
        for (final MapEntry(:key, :value) in segments.entries)
          ManagerSegment(
            label: value,
            selected: key == this.value,
            pill: pill,
            onPressed: () => onChanged(key),
          ),
      ],
    );
    return Align(
      alignment: Alignment.centerLeft,
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: pill
            ? row
            : DecoratedBox(
                decoration: BoxDecoration(
                  color: theme.bgSurface,
                  border: Border.all(color: theme.border),
                  borderRadius: BorderRadius.circular(8),
                ),
                child: Padding(padding: const EdgeInsets.all(3), child: row),
              ),
      ),
    );
  }
}

class ManagerSegment extends StatelessWidget {
  const ManagerSegment({
    super.key,
    required this.label,
    required this.selected,
    required this.onPressed,
    this.pill = false,
  });

  final String label;
  final bool selected;
  final VoidCallback onPressed;
  final bool pill;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final shape = RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(pill ? 30 : 6),
    );
    return Semantics(
      selected: selected,
      child: TextButton(
        onPressed: onPressed,
        style: TextButton.styleFrom(
          minimumSize: const Size(0, 29),
          padding: const EdgeInsets.symmetric(horizontal: 10),
          shape: shape,
          backgroundColor: selected
              ? (pill ? theme.primaryFill : theme.bgSurfaceRaised)
              : Colors.transparent,
          foregroundColor: selected
              ? (pill ? theme.primaryInk : theme.textPrimary)
              : theme.textSecondary,
          side: BorderSide(
            color: pill && !selected ? theme.border : Colors.transparent,
          ),
          textStyle: theme.meta.copyWith(
            fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
          ),
        ),
        child: Text(label),
      ),
    );
  }
}

class ManagerCard extends StatelessWidget {
  const ManagerCard({
    super.key,
    this.icon,
    this.detail = false,
    required this.children,
  });

  final IconData? icon;
  final bool detail;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final content = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 7,
      children: children,
    );
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: Material(
        color: detail ? theme.bgDetail : theme.bgSurface,
        shape: RoundedRectangleBorder(
          borderRadius: theme.groupedRadius,
          side: BorderSide(color: theme.border),
        ),
        child: Padding(
          padding: const EdgeInsets.all(13),
          child: icon == null
              ? content
              : Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  spacing: 12,
                  children: [
                    ManagerIconWell(icon!),
                    Expanded(child: content),
                  ],
                ),
        ),
      ),
    );
  }
}

class ManagerIconWell extends StatelessWidget {
  const ManagerIconWell(this.icon, {super.key});

  final IconData icon;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      width: 36,
      height: 36,
      decoration: BoxDecoration(
        color: theme.bgIconWell,
        borderRadius: BorderRadius.circular(12),
      ),
      alignment: Alignment.center,
      child: Icon(icon, size: 18, color: theme.orangeLabel),
    );
  }
}

class ManagerBadge extends StatelessWidget {
  const ManagerBadge(this.label, {super.key, this.color});

  final String label;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Text(
      label,
      style: theme.meta.copyWith(color: color ?? theme.textSecondary),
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
    final message = error == null ? emptyMessage : context.l10n.error(error!);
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
    ..showSnackBar(SnackBar(content: Text(context.l10n.error(message))));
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
  bool asSheet = false,
}) {
  final generation = controller.workspaceGeneration;
  Widget buildForm(BuildContext context) => _ManagerForm<T>(
    title: title,
    submitLabel: submitLabel,
    fields: fields,
    failureMessage: failureMessage,
    asSheet: asSheet,
    submit: () {
      if (generation != controller.workspaceGeneration) {
        throw const EntraApiException(
          'The workspace changed. Reopen the form.',
        );
      }
      return submit();
    },
  );
  return asSheet
      ? showModalBottomSheet<T>(
          context: context,
          builder: buildForm,
          isScrollControlled: true,
          isDismissible: false,
          enableDrag: false,
          useSafeArea: true,
          constraints: const BoxConstraints(maxWidth: 560),
          backgroundColor: EntraTheme.of(context).bgSurface,
        )
      : showDialog<T>(
          context: context,
          barrierDismissible: false,
          builder: buildForm,
        );
}

class _ManagerForm<T> extends StatefulWidget {
  const _ManagerForm({
    required this.title,
    required this.submitLabel,
    required this.fields,
    required this.submit,
    this.failureMessage,
    required this.asSheet,
  });

  final String title;
  final String submitLabel;
  final List<Widget> Function(bool enabled) fields;
  final Future<T> Function() submit;
  final String? Function(T result)? failureMessage;
  final bool asSheet;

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
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final form = Form(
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
                context.l10n.error(error),
                style: TextStyle(color: theme.danger),
              ),
            ),
        ],
      ),
    );
    final actions = [
      TextButton(
        onPressed: _saving ? null : () => Navigator.of(context).pop(),
        child: Text(context.l10n(UiText.cancel)),
      ),
      FilledButton(
        onPressed: _saving ? null : _save,
        child: Text(widget.submitLabel),
      ),
    ];
    return PopScope(
      canPop: !_saving,
      child: widget.asSheet
          ? Padding(
              padding: EdgeInsets.only(
                bottom: MediaQuery.viewInsetsOf(context).bottom,
              ),
              child: SafeArea(
                top: false,
                child: SingleChildScrollView(
                  padding: const EdgeInsets.fromLTRB(20, 20, 20, 14),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    mainAxisSize: MainAxisSize.min,
                    spacing: 14,
                    children: [
                      Text(widget.title, style: theme.heading),
                      form,
                      const Divider(height: 1),
                      Wrap(
                        alignment: WrapAlignment.end,
                        spacing: 8,
                        children: actions,
                      ),
                    ],
                  ),
                ),
              ),
            )
          : AlertDialog(
              scrollable: true,
              title: Text(widget.title),
              content: SizedBox(width: 460, child: form),
              actions: actions,
            ),
    );
  }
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
        return context.l10n(UiText.enterField, [
          context.l10n.isChinese ? label : label.toLowerCase(),
        ]);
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
      borderRadius: BorderRadius.circular(8),
      decoration: InputDecoration(labelText: label),
      items: [
        if (optional)
          DropdownMenuItem(
            value: '',
            child: Text(context.l10n(UiText.none), style: textStyle),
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
      validator: (value) => value == null && !optional
          ? context.l10n(UiText.selectField, [
              context.l10n.isChinese ? label : label.toLowerCase(),
            ])
          : null,
      onChanged: enabled ? (_) {} : null,
      onSaved: (value) => onSaved(value == '' ? null : value),
    );
  }
}
