import 'package:flutter/material.dart';

import '../../contracts/entra_contracts.g.dart';
import '../../l10n/app_strings.dart';
import '../../theme/entra_theme.dart';
import 'content_preview.dart';
import 'entra_brand.dart';

class TraceWaterfall extends StatelessWidget {
  const TraceWaterfall({
    super.key,
    required this.steps,
    this.metrics,
    this.streaming = false,
    this.animateTools = false,
  });

  final List<TraceStep> steps;
  final TraceMetrics? metrics;
  final bool streaming;
  final bool animateTools;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final tools = steps.where(
      (step) => step.kind == 'tool' || step.kind == 'command',
    );
    final thoughtMs = steps
        .where((step) => step.kind == 'thinking')
        .fold<double>(0, (total, step) => total + step.durationMs);
    final seconds = thoughtMs / 1000;
    final duration = seconds >= 10 || seconds == seconds.roundToDouble()
        ? seconds.toStringAsFixed(0)
        : seconds.toStringAsFixed(1);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: 5,
      children: [
        ActivityPill(
          icon: Icons.auto_awesome_outlined,
          label: context.l10n(UiText.thinkingActivity),
          state: streaming
              ? context.l10n(UiText.running)
              : thoughtMs > 0
              ? context.l10n(UiText.thoughtSummary, [duration, steps.length])
              : context.l10n(UiText.completed),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: 6,
            children: [
              if (metrics case final value?) TraceMetricsBadges(metrics: value),
              if (steps.isEmpty)
                Text(context.l10n(UiText.noSteps))
              else
                _StepTimeline(steps: steps, metrics: metrics),
            ],
          ),
        ),
        for (final tool in tools)
          ActivityPill(
            key: ValueKey(tool.id),
            icon: Icons.build_outlined,
            label:
                '${context.l10n(UiText.tool)} · ${tool.label.isEmpty ? tool.kind : tool.label}',
            state: switch (tool.status) {
              'completed' ||
              'succeeded' ||
              'success' => context.l10n(UiText.toolSuccess),
              _ => context.l10n.code(tool.status),
            },
            color: switch (tool.status) {
              'completed' || 'succeeded' || 'success' => theme.accentText,
              'failed' => theme.danger,
              'waiting' || 'running' => theme.orangeLabel,
              _ => null,
            },
            pulsing: animateTools && streaming && tool.status == 'running',
            child: _StepTimeline(steps: [tool], metrics: null),
          ),
      ],
    );
  }
}

class ActivityPill extends StatefulWidget {
  const ActivityPill({
    super.key,
    required this.icon,
    required this.label,
    required this.state,
    required this.child,
    this.color,
    this.pulsing = false,
  });

  final IconData icon;
  final String label;
  final String state;
  final Widget child;
  final Color? color;
  final bool pulsing;

  @override
  State<ActivityPill> createState() => _ActivityPillState();
}

class _ActivityPillState extends State<ActivityPill> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final radius = BorderRadius.circular(8);
    final icon = Icon(
      widget.icon,
      size: 14,
      color: widget.color ?? theme.textMuted,
    );
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 460),
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: theme.bgSurface,
          border: Border.all(color: theme.activityBorder),
          borderRadius: radius,
        ),
        child: Material(
          color: Colors.transparent,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: [
              Semantics(
                expanded: _expanded,
                child: InkWell(
                  borderRadius: radius,
                  onTap: () => setState(() => _expanded = !_expanded),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 9,
                      vertical: 7,
                    ),
                    child: LayoutBuilder(
                      builder: (context, constraints) => Row(
                        spacing: 7,
                        children: [
                          if (widget.pulsing)
                            EntraPulse(
                              key: const ValueKey('workspace-tool-animation'),
                              fade: true,
                              child: icon,
                            )
                          else
                            icon,
                          Expanded(
                            child: Text(
                              widget.label,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: theme.body.copyWith(
                                color: theme.textSecondary,
                                fontSize: 13,
                              ),
                            ),
                          ),
                          ConstrainedBox(
                            constraints: BoxConstraints(
                              maxWidth: constraints.maxWidth * .54,
                            ),
                            child: Text(
                              widget.state,
                              textAlign: TextAlign.right,
                              style: theme.meta.copyWith(
                                fontSize: 11,
                                color: widget.color,
                              ),
                            ),
                          ),
                          Icon(
                            _expanded ? Icons.expand_more : Icons.chevron_right,
                            size: 15,
                            color: theme.textMuted,
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
              ),
              if (_expanded) ...[
                Divider(height: 1, color: theme.activityBorder),
                Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 8,
                  ),
                  child: DefaultTextStyle.merge(
                    style: theme.body.copyWith(
                      fontSize: 13,
                      color: theme.textSecondary,
                    ),
                    child: widget.child,
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class TraceMetricsBadges extends StatelessWidget {
  const TraceMetricsBadges({super.key, required this.metrics});

  final TraceMetrics metrics;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final percentage = (metrics.cacheHitRate * 100).clamp(0, 100);
    return Wrap(
      spacing: 8,
      runSpacing: 6,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        Text(
          context.l10n(UiText.firstToken, [metrics.ttftMs.round()]),
          style: theme.meta,
        ),
        Text(
          context.l10n(UiText.tokenRate, [
            metrics.outputTokensPerSec.toStringAsFixed(1),
          ]),
          style: theme.meta,
        ),
        Tooltip(
          message: context.l10n(UiText.cacheDetail, [
            metrics.cachedInputTokens,
            metrics.inputTokens,
          ]),
          child: Text(
            context.l10n(UiText.cacheHit, [percentage.toStringAsFixed(0)]),
            style: theme.meta.copyWith(color: theme.success),
          ),
        ),
      ],
    );
  }
}

class _StepTimeline extends StatelessWidget {
  const _StepTimeline({required this.steps, required this.metrics});

  final List<TraceStep> steps;
  final TraceMetrics? metrics;

  @override
  Widget build(BuildContext context) {
    final starts = [
      for (final step in steps) DateTime.tryParse(step.startedAt),
    ];
    final earliest = starts.nonNulls.fold<DateTime?>(
      null,
      (earliest, value) =>
          earliest == null || value.isBefore(earliest) ? value : earliest,
    );
    final offsets = [
      for (final start in starts)
        if (start != null && earliest != null)
          start.difference(earliest).inMicroseconds / 1000
        else
          0.0,
    ];
    var span = (metrics?.durationMs ?? 0).clamp(1.0, double.infinity);
    for (final (index, step) in steps.indexed) {
      final end = offsets[index] + step.durationMs;
      if (end > span) span = end;
    }

    return Column(
      children: [
        for (final (index, step) in steps.indexed)
          _StepRow(
            step: step,
            offset: (offsets[index] / span).clamp(0, 1),
            fraction: (step.durationMs / span).clamp(0, 1),
          ),
      ],
    );
  }
}

class _StepRow extends StatelessWidget {
  const _StepRow({
    required this.step,
    required this.offset,
    required this.fraction,
  });

  final TraceStep step;
  final double offset;
  final double fraction;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final label = step.label.isEmpty ? step.kind : step.label;
    final (icon, color) = switch (step.status) {
      'completed' => (Icons.check_circle_outline, theme.success),
      'failed' => (Icons.error_outline, theme.danger),
      'waiting' => (Icons.pause_circle_outline, theme.warning),
      'cancelled' => (Icons.cancel_outlined, theme.textMuted),
      _ => (Icons.timelapse, theme.accent),
    };
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Icon(
                icon,
                size: 15,
                color: color,
                semanticLabel: context.l10n.code(step.status),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  label,
                  style: theme.meta.copyWith(color: theme.textSecondary),
                ),
              ),
              const SizedBox(width: 8),
              Text(
                context.l10n(UiText.durationMs, [step.durationMs.round()]),
                style: theme.meta,
              ),
            ],
          ),
          if (step.detail case final String detail when detail.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(left: 23, top: 2),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    detail,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: theme.meta,
                  ),
                  Wrap(
                    spacing: 8,
                    children: [
                      TextButton(
                        onPressed: () => copyContent(context, detail),
                        child: Text(context.l10n(UiText.copy)),
                      ),
                      TextButton(
                        onPressed: () => showContentPreview(
                          context,
                          title: label,
                          content: detail,
                        ),
                        child: Text(context.l10n(UiText.expandTracePreview)),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          Padding(
            padding: const EdgeInsets.only(left: 23, top: 4),
            child: LayoutBuilder(
              builder: (context, constraints) {
                final track = constraints.maxWidth;
                final left = (offset * track).clamp(
                  0.0,
                  (track - 2).clamp(0.0, track),
                );
                final width = (fraction * track).clamp(
                  (track - left).clamp(0.0, 2.0),
                  track - left,
                );
                return Container(
                  height: 3,
                  decoration: BoxDecoration(
                    color: theme.bgControlActive,
                    borderRadius: BorderRadius.circular(2),
                  ),
                  alignment: Alignment.centerLeft,
                  child: Padding(
                    padding: EdgeInsets.only(left: left),
                    child: Container(
                      width: width,
                      decoration: BoxDecoration(
                        color: color.withValues(alpha: .72),
                        borderRadius: BorderRadius.circular(2),
                      ),
                    ),
                  ),
                );
              },
            ),
          ),
        ],
      ),
    );
  }
}
