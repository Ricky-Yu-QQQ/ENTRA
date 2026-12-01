import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../theme/entra_theme.dart';
import '../ui/widgets/content_preview.dart';

typedef A2uiActionCallback = Future<void> Function(
  String surfaceId,
  String componentId,
  String actionName,
  Map<String, Object?> payload,
);

class A2uiSurfaceView extends StatefulWidget {
  const A2uiSurfaceView({super.key, required this.surface, this.onAction});

  final A2uiSurface surface;
  final A2uiActionCallback? onAction;

  @override
  State<A2uiSurfaceView> createState() => _A2uiSurfaceViewState();
}

class _A2uiSurfaceViewState extends State<A2uiSurfaceView> {
  static const maxDepth = 12;

  final _inputs =
      <
        (String, String),
        ({TextEditingController controller, FocusNode focus})
      >{};
  final _selections = <String, String>{};
  final _formKeys = <String, GlobalKey<FormState>>{};
  int _surfaceRevision = 0;
  bool _submitting = false;
  bool _accepted = false;
  String? _error;

  bool get _submitted => widget.surface.submitted || _accepted;
  bool get _disabled => _submitted || _submitting;
  bool get _canAct => !_disabled && widget.onAction != null;

  @override
  void didUpdateWidget(A2uiSurfaceView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.surface.surfaceId != widget.surface.surfaceId) {
      _surfaceRevision++;
      final inputs = _inputs.values.toList();
      _inputs.clear();
      WidgetsBinding.instance.addPostFrameCallback(
        (_) => _disposeInputs(inputs),
      );
      _selections.clear();
      _formKeys.clear();
      _submitting = false;
      _accepted = false;
      _error = null;
    }
  }

  void _disposeInputs(
    Iterable<({TextEditingController controller, FocusNode focus})> inputs,
  ) {
    for (final input in inputs) {
      input.controller.dispose();
      input.focus.dispose();
    }
  }

  @override
  void dispose() {
    _disposeInputs(_inputs.values);
    super.dispose();
  }

  Future<void> _submit(
    A2uiComponent component,
    String actionName, {
    _FormScope? form,
  }) async {
    if (!_canAct ||
        (form != null && form.key.currentState?.validate() != true)) {
      return;
    }
    final revision = _surfaceRevision;
    final callback = widget.onAction!;
    final payload = <String, Object?>{
      ..._actionPayload(component),
      if (form != null)
        for (final field in form.fields) field.name: field.value(),
    };
    if (!_hasSafeActionUrls(payload)) {
      setState(() => _error = 'This action contains an unsafe link.');
      return;
    }
    setState(() {
      _submitting = true;
      _error = null;
    });
    try {
      await callback(
        widget.surface.surfaceId,
        component.id,
        actionName,
        payload,
      );
      if (mounted && _surfaceRevision == revision) _accepted = true;
    } catch (error) {
      if (mounted && _surfaceRevision == revision) {
        _error = error.toString();
      }
    } finally {
      if (mounted && _surfaceRevision == revision) {
        setState(() => _submitting = false);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final surface = widget.surface;
    final colors = EntraTheme.of(context);
    final budget = _RenderBudget();
    final components = <String, A2uiComponent>{};
    if (surface.components.length > _RenderBudget.maxComponents) {
      budget.truncated = true;
    }
    for (final component in surface.components.take(
      _RenderBudget.maxComponents,
    )) {
      components.putIfAbsent(component.id, () => component);
    }
    final title = budget.text(surface.title);
    final rootKind = surface.version == '0.9.1'
        ? components[surface.rootId]?.type
        : null;
    final kind = switch (rootKind) {
      'Text' ||
      'Markdown' ||
      'Card' ||
      'Button' ||
      'Input' ||
      'Select' ||
      'Form' ||
      'Table' ||
      'Chart' ||
      'Approval' ||
      'Progress' ||
      'FileList' => rootKind!,
      _ => 'Surface',
    };
    final surfaceBody = surface.version == '0.9.1'
        ? _render(context, surface.rootId, components, {}, 0, budget)
        : _StatusLabel(
            label: context.l10n(UiText.a2uiVersion, [
              budget.text(surface.version),
            ]),
            color: colors.warning,
          );
    final content = Semantics(
      container: true,
      child: _Group(
        kind: kind,
        title: title,
        approval: kind == 'Approval',
        children: [
          if (_submitted)
            _StatusLabel(
              label: context.l10n(UiText.submitted),
              color: colors.success,
            ),
          if (budget.truncated)
            Text(
              context.l10n(UiText.a2uiTruncated),
              style: Theme.of(context).textTheme.bodySmall
                  ?.copyWith(color: colors.textMuted),
            ),
          surfaceBody,
          if (_error case final String error when !_submitted)
            Semantics(
              liveRegion: true,
              child: Text(
                context.l10n.error(error),
                style: TextStyle(color: colors.danger),
              ),
            ),
        ],
      ),
    );
    return LayoutBuilder(
      builder: (context, constraints) => constraints.hasBoundedHeight
          ? SingleChildScrollView(child: content)
          : content,
    );
  }

  Widget _render(
    BuildContext context,
    String id,
    Map<String, A2uiComponent> components,
    Set<String> visited,
    int depth,
    _RenderBudget budget, [
    _FormScope? form,
  ]) {
    final colors = EntraTheme.of(context);
    final component = components[id];
    if (depth >= maxDepth || !visited.add(id) || component == null) {
      if (depth >= maxDepth) budget.truncated = true;
      return _StatusLabel(
        label: depth >= maxDepth
            ? context.l10n(UiText.a2uiNesting)
            : component == null
            ? context.l10n(UiText.a2uiMissing, [budget.text(id)])
            : context.l10n(UiText.a2uiRepeated, [budget.text(id)]),
        color: colors.warning,
      );
    }
    final props = component.props;
    List<Widget> children(_FormScope? scope) {
      final widgets = <Widget>[];
      for (final childId in component.children ?? const <String>[]) {
        if (budget.remainingChildren == 0) {
          budget.truncated = true;
          break;
        }
        budget.remainingChildren--;
        widgets.add(
          KeyedSubtree(
            key: depth + 1 < maxDepth && !visited.contains(childId)
                ? ValueKey(childId)
                : null,
            child: _render(
              context,
              childId,
              components,
              visited,
              depth + 1,
              budget,
              scope,
            ),
          ),
        );
      }
      return widgets;
    }

    switch (component.type) {
      case 'Text':
        final typography = Theme.of(context).textTheme;
        final style = switch (props['variant'] ?? props['style']) {
          'heading' || 'title' => typography.titleMedium,
          'caption' ||
          'muted' => typography.bodySmall?.copyWith(color: colors.textMuted),
          'code' || 'monospace' => colors.monospace,
          'bold' => const TextStyle(fontWeight: FontWeight.bold),
          _ => typography.bodyMedium,
        };
        return Text(
          budget.text(props['text'] ?? props['content']),
          style: style,
        );
      case 'Markdown':
        return MarkdownProse(
          content: _safeMarkdown(
            budget.text(props['text'] ?? props['content']),
            context.l10n,
          ),
        );
      case 'Card':
        final title = budget.text(props['title']);
        final subtitle = budget.text(props['subtitle']);
        final body = children(form);
        return depth == 0
            ? Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                spacing: 8,
                children: [
                  if (title.isNotEmpty)
                    Text(title, style: colors.heading.copyWith(fontSize: 14)),
                  if (subtitle.isNotEmpty) Text(subtitle, style: colors.meta),
                  ...body,
                ],
              )
            : _Group(
                kind: 'Card',
                title: title,
                subtitle: subtitle,
                children: body,
              );
      case 'Button':
        final declaredAction = _string(props['actionName']);
        final submitsForm =
            form != null &&
            (props['submit'] == true ||
                !form.hasDeclaredAction ||
                declaredAction.isEmpty ||
                declaredAction == form.action);
        if (submitsForm) form.hasSubmit = true;
        final action = declaredAction.isEmpty
            ? form?.action ?? 'submit'
            : declaredAction;
        final allowed = _hasSafeDeclaredActionUrls(component);
        return Align(
          alignment: Alignment.centerRight,
          child: FilledButton(
            style: _actionStyle(colors, props['variant']),
            onPressed: _canAct && allowed
                ? () => _submit(
                    component,
                    action,
                    form: submitsForm ? form : null,
                  )
                : null,
            child: Text(
              budget.text(props['label'], context.l10n(UiText.submit)),
            ),
          ),
        );
      case 'Input':
        final key = (id, _fieldName(component));
        final initial = budget.text(props['initialValue']);
        final input = _inputs.putIfAbsent(
          key,
          () => (
            controller: TextEditingController(text: initial),
            focus: FocusNode(),
          ),
        );
        _addField(form, component, () => input.controller.text);
        return TextFormField(
          key: ValueKey(key),
          controller: input.controller,
          focusNode: input.focus,
          enabled: !_disabled,
          decoration: InputDecoration(
            labelText: budget.text(props['label'], key.$2),
            hintText: props['placeholder'] is String
                ? budget.text(props['placeholder'])
                : null,
          ),
          validator: _validator(props, context.l10n),
        );
      case 'Select':
        final options = _selectOptions(props['options'], budget);
        final initial = _string(props['initialValue']);
        String? value() {
          final selection = _selections[id] ?? initial;
          return options.containsKey(selection) ? selection : null;
        }

        _addField(form, component, value);
        return DropdownButtonFormField<String>(
          key: ValueKey((id, Object.hashAll(options.keys))),
          initialValue: value(),
          isExpanded: true,
          dropdownColor: colors.bgSurfaceRaised,
          borderRadius: BorderRadius.circular(8),
          decoration: InputDecoration(
            labelText: budget.text(props['label'], _fieldName(component)),
          ),
          items: [
            for (final option in options.entries)
              DropdownMenuItem(
                value: option.key,
                child: Text(option.value, overflow: TextOverflow.ellipsis),
              ),
          ],
          onChanged: _disabled
              ? null
              : (value) {
                  if (value != null) _selections[id] = value;
                },
          validator: _validator(props, context.l10n),
        );
      case 'Form':
        final scope = _FormScope(
          _formKeys.putIfAbsent(id, GlobalKey<FormState>.new),
          _string(props['actionName']),
        );
        final fields = children(scope);
        final body = Form(
          key: scope.key,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            spacing: 10,
            children: [
              ...fields,
              if (!scope.hasSubmit)
                Align(
                  alignment: Alignment.centerRight,
                  child: FilledButton(
                    onPressed: _canAct && _hasSafeDeclaredActionUrls(component)
                        ? () => _submit(component, scope.action, form: scope)
                        : null,
                    child: Text(
                      budget.text(
                        props['submitLabel'],
                        context.l10n(UiText.submit),
                      ),
                    ),
                  ),
                ),
            ],
          ),
        );
        return depth == 0 ? body : _Group(kind: 'Form', children: [body]);
      case 'Table':
        final body = _table(context, props, budget);
        return depth == 0 ? body : _Group(kind: 'Table', children: [body]);
      case 'Chart':
        final points = [
          for (final entry in budget.items(props['data'], 64).whereType<Map>())
            if (_number(entry['value']) case final num value)
              (label: budget.text(entry['label'], '', 256), value: value),
        ];
        return _Chart(points: points, line: props['chartType'] == 'line');
      case 'Approval':
        final body = <Widget>[
          _StatusLabel(
            label: props['riskLevel'] is String
                ? context.l10n.code(budget.text(props['riskLevel']))
                : context.l10n(UiText.approvalRequired),
            color: colors.warning,
          ),
          if (props['summary'] case final String summary)
            Text(budget.text(summary)),
          if (props['commandOrArgs'] case final Object command)
            Text(
              command is List
                  ? '[${budget.items(command, 16).map((arg) => budget.display(arg, max: 256)).join(', ')}]'
                  : budget.display(command),
              style: colors.monospace,
            ),
        ];
        final actions = Wrap(
          alignment: WrapAlignment.end,
          spacing: 8,
          runSpacing: 6,
          children: [
            FilledButton(
              style: _actionStyle(colors, 'blue'),
              onPressed: _canAct && _hasSafeDeclaredActionUrls(component)
                  ? () => _submit(component, 'approve')
                  : null,
              child: Text(context.l10n(UiText.approve)),
            ),
            TextButton(
              onPressed: _canAct && _hasSafeDeclaredActionUrls(component)
                  ? () => _submit(component, 'reject')
                  : null,
              child: Text(context.l10n(UiText.reject)),
            ),
          ],
        );
        return _Group(
          kind: 'Approval',
          approval: depth > 0,
          framed: depth > 0,
          actions: actions,
          children: body,
        );
      case 'Progress':
        final label = budget.text(
          props['label'],
          context.l10n(UiText.progress),
        );
        final number =
            _number(props['value']) ?? (_number(props['percent']) ?? 0) / 100;
        final value = number.clamp(0.0, 1.0).toDouble();
        final body = Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: 6,
          children: [
            Wrap(
              spacing: 8,
              children: [
                Text(label),
                Text('${(value * 100).round()}%'),
                if (props['status'] case final String status)
                  Text(
                    context.l10n.code(budget.text(status)),
                    style: TextStyle(color: colors.textMuted),
                  ),
              ],
            ),
            LinearProgressIndicator(
              value: value,
              color: colors.accent,
              backgroundColor: colors.borderStrong,
              borderRadius: BorderRadius.circular(4),
              semanticsLabel: label,
            ),
          ],
        );
        return depth == 0 ? body : _Group(kind: 'Progress', children: [body]);
      case 'FileList':
        final body = _fileList(context, props['files'], budget);
        return depth == 0 ? body : _Group(kind: 'FileList', children: [body]);
      default:
        return _StatusLabel(
          label: context.l10n(UiText.a2uiComponent, [
            budget.text(component.type),
          ]),
          color: colors.warning,
        );
    }
  }
}

class _FormScope {
  _FormScope(this.key, this.declaredAction);

  final GlobalKey<FormState> key;
  final String declaredAction;
  final fields = <({String name, String? Function() value})>[];
  bool hasSubmit = false;

  bool get hasDeclaredAction => declaredAction.isNotEmpty;
  String get action => hasDeclaredAction ? declaredAction : 'submit';
}

class _RenderBudget {
  static const maxComponents = 128;
  int remainingChildren = maxComponents - 1;
  int _remainingItems = 768;
  bool truncated = false;

  Iterable<Object?> items(Object? source, int limit, {int weight = 1}) {
    if (source is! List) return const [];
    final count = math.min(
      source.length,
      math.min(limit, _remainingItems ~/ weight),
    );
    _remainingItems -= count * weight;
    if (count < source.length) truncated = true;
    return source.take(count);
  }

  String text(Object? value, [String fallback = '', int max = 4096]) {
    final text = _string(value, fallback);
    if (text.length <= max) return text;
    truncated = true;
    final last = text.codeUnitAt(max - 2);
    final end = last >= 0xd800 && last <= 0xdbff ? max - 2 : max - 1;
    return '${text.substring(0, end)}…';
  }

  String display(Object? value, {int max = 4096}) => switch (value) {
    null => '—',
    String() => text(value, '', max),
    num() || bool() => value.toString(),
    List() => '[…]',
    Map() => '{…}',
    _ => '—',
  };
}

String _fieldName(A2uiComponent component) => _string(
  component.props['name'] ?? component.props['fieldKey'],
  component.id,
);

void _addField(
  _FormScope? form,
  A2uiComponent component,
  String? Function() value,
) {
  form?.fields.add((name: _fieldName(component), value: value));
}

FormFieldValidator<String>? _validator(
  Map<String, dynamic> props,
  AppStrings strings,
) => props['required'] == true
    ? (value) => value == null || value.trim().isEmpty
          ? strings(UiText.required)
          : null
    : null;

Map<String, String> _selectOptions(Object? source, _RenderBudget budget) {
  final options = <String, String>{};
  for (final option in budget.items(source, 64)) {
    if (option is String) {
      options[option] = budget.text(option);
    } else if (option is Map && option['value'] is String) {
      final value = option['value'] as String;
      options[value] = budget.text(option['label'], value);
    }
  }
  return options;
}

Map<String, Object?> _actionPayload(A2uiComponent component) {
  final payload = component.props['payload'];
  if (payload is! Map) return const {};
  return {
    for (final entry in payload.entries)
      if (entry.key is String) entry.key as String: entry.value,
  };
}

const _urlFields = {'url', 'href', 'uri', 'link', 'src', 'redirecturl'};

bool _hasSafeDeclaredActionUrls(A2uiComponent component) {
  final props = component.props;
  for (final key in [..._urlFields, 'redirectUrl']) {
    if (props.containsKey(key) && _httpUrl(props[key]) == null) return false;
  }
  return _hasSafeActionUrls(props['payload']);
}

bool _hasSafeActionUrls(Object? payload) {
  var remaining = 4096;
  bool check(Object? value, int depth, {bool urlField = false}) {
    if (--remaining < 0 || depth > 24) return false;
    if (value is List) {
      return value.every((item) => check(item, depth + 1, urlField: urlField));
    }
    if (urlField) return _httpUrl(value) != null;
    if (value is Map) {
      return value.entries.every(
        (entry) => check(
          entry.value,
          depth + 1,
          urlField:
              entry.key is String &&
              _urlFields.contains((entry.key as String).toLowerCase()),
        ),
      );
    }
    if (value is! String) return true;
    final candidate = value.trimLeft().replaceAll(_embeddedUrlControl, '');
    return _drivePath.hasMatch(candidate) ||
        !_scheme.hasMatch(candidate) ||
        _httpUrl(value) != null;
  }

  return check(payload, 0);
}

final _controlOrSpace = RegExp(r'[\x00-\x20\x7f]');
final _embeddedUrlControl = RegExp(r'[\x00-\x1f\x7f]');
final _scheme = RegExp(r'^[a-z][a-z0-9+.-]*:', caseSensitive: false);
final _drivePath = RegExp(r'^[a-z]:[/\\]', caseSensitive: false);

Uri? _httpUrl(Object? value) {
  if (value is! String || _controlOrSpace.hasMatch(value)) return null;
  final uri = Uri.tryParse(value);
  if (uri == null ||
      (uri.scheme != 'http' && uri.scheme != 'https') ||
      uri.host.isEmpty) {
    return null;
  }
  return uri;
}

// Links are rendered as text and images as alt text. No remote content is loaded.
final _markdownLink = RegExp(
  r'(!?)\[([^\[\]\n]*)\]\([ \t]*(<[^<>\n]*>|(?:[^()\s]|\([^()\s]*\))*)(?:[ \t]+"[^"\n]*")?[ \t]*\)',
);
final _markdownAutolink = RegExp(r'<([a-zA-Z][a-zA-Z0-9+.-]*:[^<>\n]*)>');

String _safeMarkdown(String markdown, AppStrings strings) => markdown
    .replaceAllMapped(_markdownLink, (match) {
      final label = match.group(2)!;
      final target = match.group(3)!;
      final uri = _httpUrl(
        target.startsWith('<')
            ? target.substring(1, target.length - 1)
            : target,
      );
      return match.group(1) == '!' || uri == null ? label : '$label ($uri)';
    })
    .replaceAllMapped(_markdownAutolink, (match) {
      return _httpUrl(match.group(1))?.toString() ??
          strings(UiText.blockedLink);
    });

String _string(Object? value, [String fallback = '']) =>
    value is String ? value : fallback;

num? _number(Object? value) => value is num && value.isFinite ? value : null;

ButtonStyle? _actionStyle(EntraTheme colors, Object? variant) =>
    switch (variant) {
      'blue' => FilledButton.styleFrom(
        backgroundColor: colors.accent,
        foregroundColor: colors.accentOrangeText,
      ),
      'ghost' || 'secondary' => FilledButton.styleFrom(
        backgroundColor: Colors.transparent,
        foregroundColor: colors.textSecondary,
        side: BorderSide(color: colors.border),
      ),
      _ => null,
    };

class _Group extends StatelessWidget {
  const _Group({
    required this.kind,
    required this.children,
    this.title = '',
    this.subtitle = '',
    this.approval = false,
    this.framed = true,
    this.actions,
  });

  final String kind;
  final List<Widget> children;
  final String title;
  final String subtitle;
  final bool approval;
  final bool framed;
  final Widget? actions;

  @override
  Widget build(BuildContext context) {
    final colors = EntraTheme.of(context);
    final icon = switch (kind) {
      'Form' => Icons.fact_check_outlined,
      'Approval' => Icons.shield_outlined,
      'Table' => Icons.table_chart_outlined,
      'Progress' => Icons.timelapse,
      'Chart' => Icons.bar_chart_rounded,
      'FileList' => Icons.folder_outlined,
      _ => Icons.view_agenda_outlined,
    };
    return LayoutBuilder(
      builder: (context, constraints) {
        final inset = constraints.maxWidth < 250 ? 8.0 : 14.0;
        final body = Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (framed && title.isNotEmpty)
              Padding(
                padding: EdgeInsets.fromLTRB(inset, 10, inset, 1),
                child: Row(
                  spacing: 8,
                  children: [
                    Container(
                      width: 28,
                      height: 28,
                      decoration: BoxDecoration(
                        color: colors.bgSurfaceRaised,
                        borderRadius: BorderRadius.circular(8),
                      ),
                      child: Icon(
                        icon,
                        size: 16,
                        color: approval
                            ? colors.accentText
                            : colors.textPrimary,
                      ),
                    ),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            title,
                            style: colors.heading.copyWith(fontSize: 14),
                          ),
                          if (subtitle.isNotEmpty)
                            Text(subtitle, style: colors.meta),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            Padding(
              padding: framed ? EdgeInsets.all(inset) : EdgeInsets.zero,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                spacing: 8,
                children: children,
              ),
            ),
            if (framed || actions != null) ...[
              Divider(height: 1, color: colors.border),
              Padding(
                padding: EdgeInsets.symmetric(
                  horizontal: framed ? inset : 0,
                  vertical: 6,
                ),
                child: Wrap(
                  crossAxisAlignment: WrapCrossAlignment.center,
                  alignment: framed
                      ? WrapAlignment.spaceBetween
                      : WrapAlignment.end,
                  spacing: 8,
                  runSpacing: 5,
                  children: [
                    if (framed)
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 5,
                          vertical: 2,
                        ),
                        decoration: BoxDecoration(
                          border: Border.all(color: colors.border),
                          borderRadius: BorderRadius.circular(4),
                        ),
                        child: Text(
                          'A2UI · $kind',
                          style: colors.monospace.copyWith(fontSize: 10),
                        ),
                      ),
                    ?actions,
                  ],
                ),
              ),
            ],
          ],
        );
        if (!framed) return body;
        return DecoratedBox(
          decoration: BoxDecoration(
            color: colors.bgSurface,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: approval ? colors.accent : colors.border),
            boxShadow: approval
                ? [BoxShadow(color: colors.blueSoft, blurRadius: 12)]
                : null,
          ),
          child: body,
        );
      },
    );
  }
}

class _StatusLabel extends StatelessWidget {
  const _StatusLabel({required this.label, required this.color});

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) => Row(
    spacing: 7,
    children: [
      Icon(Icons.circle, size: 6, color: color),
      Flexible(
        child: Text(
          label,
          style: EntraTheme.of(context).meta.copyWith(color: color),
        ),
      ),
    ],
  );
}

Widget _table(
  BuildContext context,
  Map<String, dynamic> props,
  _RenderBudget budget,
) {
  final columns = budget
      .items(props['columns'], 8)
      .whereType<String>()
      .toList();
  if (columns.isEmpty) return Text(context.l10n(UiText.noColumns));
  final rows = budget.items(props['rows'], 30, weight: columns.length);
  return SingleChildScrollView(
    scrollDirection: Axis.horizontal,
    child: DataTable(
      headingRowHeight: 34,
      headingTextStyle: EntraTheme.of(context).meta,
      dataTextStyle: EntraTheme.of(context).body.copyWith(fontSize: 13),
      headingRowColor: WidgetStatePropertyAll(
        EntraTheme.of(context).bgSurfaceRaised,
      ),
      horizontalMargin: 12,
      columnSpacing: 20,
      dividerThickness: 1,
      dataRowMinHeight: 38,
      dataRowMaxHeight: 68,
      columns: [
        for (final column in columns)
          DataColumn(label: _tableCell(budget.display(column, max: 256))),
      ],
      rows: [
        for (final row in rows)
          if (row is List || row is Map)
            DataRow(
              cells: [
                for (final (index, column) in columns.indexed)
                  DataCell(
                    _tableCell(
                      budget.display(switch (row) {
                        Map values => values[column],
                        List values when index < values.length => values[index],
                        _ => null,
                      }, max: 256),
                    ),
                  ),
              ],
            ),
      ],
    ),
  );
}

Widget _tableCell(String value) => ConstrainedBox(
  constraints: const BoxConstraints(maxWidth: 160),
  child: Text(value, maxLines: 2, overflow: TextOverflow.ellipsis),
);

class _Chart extends StatelessWidget {
  const _Chart({required this.points, required this.line});

  final List<({String label, num value})> points;
  final bool line;

  @override
  Widget build(BuildContext context) {
    if (points.isEmpty) return Text(context.l10n(UiText.noChartData));
    return LayoutBuilder(
      builder: (context, constraints) => Semantics(
        container: true,
        label:
            '${context.l10n(line ? UiText.lineChart : UiText.barChart)} '
            '${points.map((point) => '${point.label}: ${point.value}').join(', ')}',
        child: SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: CustomPaint(
            size: Size(
              math.max(constraints.maxWidth, 80.0 * points.length),
              178,
            ),
            painter: _ChartPainter(
              points: points,
              line: line,
              colors: EntraTheme.of(context),
              direction: Directionality.of(context),
            ),
          ),
        ),
      ),
    );
  }
}

class _ChartPainter extends CustomPainter {
  const _ChartPainter({
    required this.points,
    required this.line,
    required this.colors,
    required this.direction,
  });

  final List<({String label, num value})> points;
  final bool line;
  final EntraTheme colors;
  final TextDirection direction;

  @override
  void paint(Canvas canvas, Size size) {
    const top = 21.0;
    final bottom = size.height - 52;
    final step = size.width / points.length;
    final scale = points.fold<double>(
      0,
      (max, point) => math.max(max, point.value.abs().toDouble()),
    );
    final values = [
      for (final point in points) scale == 0 ? 0.0 : point.value / scale,
    ];
    final min = values.fold<double>(0, math.min);
    final max = values.fold<double>(0, math.max);
    final range = min == max ? 1.0 : max - min;
    double y(double value) => bottom - (value - min) / range * (bottom - top);

    final grid = Paint()..color = colors.textMuted.withValues(alpha: .22);
    for (var row = 0; row <= 4; row++) {
      final position = top + (bottom - top) * row / 4;
      canvas.drawLine(Offset(0, position), Offset(size.width, position), grid);
    }
    final baseline = y(0);
    canvas.drawLine(Offset(0, baseline), Offset(size.width, baseline), grid);

    final accent = Paint()..color = colors.accent;
    final path = Path();
    for (final (index, point) in points.indexed) {
      final x = step * (index + .5);
      final position = y(values[index]);
      if (line) {
        if (index == 0) {
          path.moveTo(x, position);
        } else {
          path.lineTo(x, position);
        }
        canvas.drawCircle(Offset(x, position), 4, accent);
      } else {
        final width = math.min(step * .58, 48.0);
        canvas.drawRect(
          Rect.fromLTRB(
            x - width / 2,
            math.min(position, baseline),
            x + width / 2,
            math.max(position, baseline),
          ),
          accent,
        );
      }
      _drawText(
        canvas,
        point.value.toString(),
        x,
        point.value < 0 ? position + 5 : position - 18,
        step,
        false,
      );
      _drawText(canvas, point.label, x, bottom + 23, step, true);
    }
    if (line) {
      canvas.drawPath(
        path,
        Paint()
          ..color = colors.accent
          ..style = PaintingStyle.stroke
          ..strokeWidth = 2,
      );
    }
  }

  void _drawText(
    Canvas canvas,
    String text,
    double x,
    double y,
    double width,
    bool label,
  ) {
    final painter = TextPainter(
      text: TextSpan(
        text: text,
        style: TextStyle(
          fontFamily: 'Inter',
          fontFamilyFallback: EntraTheme.fontFallback,
          fontSize: 12,
          fontFeatures: const [FontFeature.tabularFigures()],
          fontWeight: label ? FontWeight.normal : FontWeight.w600,
          color: label ? colors.textMuted : colors.textPrimary,
        ),
      ),
      textDirection: direction,
      maxLines: label ? 2 : 1,
      ellipsis: '…',
    )..layout(maxWidth: width - 8);
    painter.paint(canvas, Offset(x - painter.width / 2, y));
    painter.dispose();
  }

  @override
  bool shouldRepaint(_ChartPainter oldDelegate) =>
      oldDelegate.points != points ||
      oldDelegate.line != line ||
      oldDelegate.colors != colors ||
      oldDelegate.direction != direction;
}

Widget _fileList(BuildContext context, Object? files, _RenderBudget budget) {
  final entries = budget.items(files, 32).whereType<Map>().toList();
  if (entries.isEmpty) {
    return Text(context.l10n(UiText.noFiles));
  }
  final theme = EntraTheme.of(context);
  return Column(
    spacing: 8,
    children: [
      for (final file in entries)
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: 8,
          children: [
            Icon(
              Icons.insert_drive_file_outlined,
              size: 17,
              color: theme.textMuted,
            ),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                spacing: 3,
                children: [
                  Text(budget.text(file['name'], context.l10n(UiText.file))),
                  if ((_filePath(budget.text(file['path'])) ??
                          _httpUrl(budget.text(file['url']))?.toString())
                      case final String path)
                    Text(path, style: theme.monospace),
                  Wrap(
                    spacing: 8,
                    children: [
                      if (_number(file['sizeBytes']) case final num bytes
                          when bytes >= 0)
                        Text(
                          _fileSize(bytes),
                          style: TextStyle(color: theme.textMuted),
                        ),
                      if (file['status'] case final String status)
                        Text(
                          context.l10n.code(budget.text(status)),
                          style: TextStyle(color: theme.textMuted),
                        ),
                    ],
                  ),
                ],
              ),
            ),
          ],
        ),
    ],
  );
}

String? _filePath(String raw) {
  final path = raw.trim();
  if (path.isEmpty) return null;
  if (_scheme.hasMatch(path) && !_drivePath.hasMatch(path)) {
    return _httpUrl(path)?.toString();
  }
  return path.startsWith('//') ? null : path;
}

String _fileSize(num bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  var size = bytes.toDouble();
  var unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    unit++;
    size /= 1024;
  }
  return '${size.toStringAsFixed(unit == 0 || size >= 10 ? 0 : 1)} ${units[unit]}';
}
