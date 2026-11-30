import 'package:flutter/material.dart';

import '../../contracts/entra_contracts.g.dart';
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
      decoration: theme.group(color: theme.bgSurfaceRaised),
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
                  padding: const EdgeInsets.fromLTRB(12, 9, 12, 9),
                  child: Row(
                    children: [
                      Icon(Icons.timeline, size: 17, color: theme.textMuted),
                      const SizedBox(width: 8),
                      const Expanded(
                        child: Text(
                          'Run trace',
                          style: TextStyle(
                            fontSize: 12,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                      if (widget.steps.isNotEmpty)
                        Text(
                          '${widget.steps.length} steps',
                          style: theme.monospace,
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
                padding: const EdgeInsets.fromLTRB(12, 0, 12, 10),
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
                          'No steps reported.',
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
        Text('TTFT ${metrics.ttftMs.round()} ms', style: theme.monospace),
        Text(
          '${metrics.outputTokensPerSec.toStringAsFixed(1)} tok/s',
          style: theme.monospace,
        ),
        Tooltip(
          message:
              '${metrics.cachedInputTokens} of ${metrics.inputTokens} input tokens cached',
          child: DecoratedBox(
            decoration: BoxDecoration(
              color: theme.success.withValues(alpha: .13),
              borderRadius: BorderRadius.circular(6),
            ),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
              child: Text(
                'Cache Hit ${percentage.toStringAsFixed(0)}%',
                style: theme.monospace.copyWith(
                  fontSize: 11,
                  fontWeight: FontWeight.w600,
                  color: Theme.of(context).brightness == Brightness.light
                      ? const Color(0xff187a41)
                      : theme.success,
                ),
              ),
            ),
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
              Icon(icon, size: 15, color: color, semanticLabel: step.status),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  label,
                  style: TextStyle(fontSize: 12, color: theme.textSecondary),
                ),
              ),
              const SizedBox(width: 8),
              Text('${step.durationMs.round()} ms', style: theme.monospace),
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
                    style: TextStyle(fontSize: 11, color: theme.textMuted),
                  ),
                  Wrap(
                    spacing: 8,
                    children: [
                      TextButton(
                        onPressed: () => copyContent(context, detail),
                        child: const Text('Copy'),
                      ),
                      TextButton(
                        onPressed: () => showContentPreview(
                          context,
                          title: label,
                          content: detail,
                        ),
                        child: const Text('Expand Preview'),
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
