import 'package:flutter/material.dart';

import '../../contracts/entra_contracts.g.dart';
import '../../l10n/app_strings.dart';
import '../../theme/entra_theme.dart';
import 'content_preview.dart';

class TraceWaterfall extends StatefulWidget {
  const TraceWaterfall({super.key, required this.steps, this.metrics});

  final List<TraceStep> steps;
  final TraceMetrics? metrics;

  @override
  State<TraceWaterfall> createState() => _TraceWaterfallState();
}

class _TraceWaterfallState extends State<TraceWaterfall> {
  bool _expanded = false;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final metrics = widget.metrics;
    return DecoratedBox(
      decoration: BoxDecoration(
        border: Border.symmetric(horizontal: BorderSide(color: theme.border)),
      ),
      child: Material(
        color: Colors.transparent,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Semantics(
              expanded: _expanded,
              child: InkWell(
                borderRadius: theme.groupedRadius,
                onTap: () => setState(() => _expanded = !_expanded),
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Row(
                    children: [
                      Icon(Icons.timeline, size: 17, color: theme.textMuted),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          context.l10n(UiText.runTrace),
                          style: TextStyle(
                            fontSize: 12,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                      if (widget.steps.isNotEmpty)
                        Text(
                          context.l10n(UiText.stepCount, [widget.steps.length]),
                          style: theme.meta,
                        ),
                      const SizedBox(width: 6),
                      Icon(
                        _expanded ? Icons.expand_less : Icons.expand_more,
                        color: theme.textMuted,
                        size: 18,
                      ),
                    ],
                  ),
                ),
              ),
            ),
            if (metrics != null)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: TraceMetricsBadges(metrics: metrics),
              ),
            if (_expanded)
              DecoratedBox(
                decoration: BoxDecoration(
                  border: Border(top: BorderSide(color: theme.borderStrong)),
                ),
                child: Padding(
                  padding: const EdgeInsets.all(12),
                  child: widget.steps.isEmpty
                      ? Text(
                          context.l10n(UiText.noSteps),
                          style: TextStyle(color: theme.textMuted),
                        )
                      : _StepTimeline(steps: widget.steps, metrics: metrics),
                ),
              ),
          ],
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
