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
          color: theme.orangeLabel,
          state: thoughtMs > 0
              ? context.l10n(UiText.thoughtSteps, [duration, steps.length])
              : streaming
              ? context.l10n(UiText.running)
              : steps.isNotEmpty
              ? context.l10n(UiText.traceStepsCompact, [steps.length])
              : context.l10n(UiText.completed),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: 6,
            children: [
              if (metrics case final value?) TraceMetricsBadges(metrics: value),
              if (steps.isEmpty)
                Text(context.l10n(UiText.noSteps))
              else
                _StepTimeline(steps: steps),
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
            child: _StepTimeline(steps: [tool]),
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
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Semantics(
          expanded: _expanded,
          child: Material(
            color: _expanded ? theme.bgSurface : Colors.transparent,
            borderRadius: radius,
            child: InkWell(
              borderRadius: radius,
              onTap: () => setState(() => _expanded = !_expanded),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 5),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  spacing: 5,
                  children: [
                    if (widget.pulsing &&
                        !MediaQuery.disableAnimationsOf(context))
                      EntraPulse(
                        key: const ValueKey('workspace-tool-animation'),
                        fade: true,
                        child: icon,
                      )
                    else
                      icon,
                    Flexible(
                      child: Text(
                        widget.label,
                        style: theme.meta.copyWith(fontSize: 12.5),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                    if (widget.state.isNotEmpty)
                      Flexible(
                        child: Text(
                          widget.state,
                          style: theme.meta.copyWith(
                            fontSize: 11.5,
                            color: widget.color,
                          ),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                    Icon(
                      _expanded ? Icons.expand_more : Icons.chevron_right,
                      size: 14,
                      color: theme.textSecondary,
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
        if (_expanded)
          Padding(
            padding: const EdgeInsets.fromLTRB(6, 5, 0, 6),
            child: DefaultTextStyle.merge(
              style: theme.body,
              child: widget.child,
            ),
          ),
      ],
    );
  }
}

class TraceMetricsBadges extends StatelessWidget {
  const TraceMetricsBadges({super.key, required this.metrics});

  final TraceMetrics metrics;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final percentage = metrics.cacheHitUnavailable == true ||
            metrics.inputTokens == 0 ||
            metrics.cachedInputTokens > metrics.inputTokens
        ? null
        : metrics.cachedInputTokens * 100 / metrics.inputTokens;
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
            percentage == null
                ? '—'
                : context.l10n(UiText.cacheHit, [
                    percentage.toStringAsFixed(1).replaceFirst(RegExp(r'\.0$'), ''),
                  ]),
            style: theme.meta.copyWith(color: theme.success),
          ),
        ),
      ],
    );
  }
}

class _StepTimeline extends StatelessWidget {
  const _StepTimeline({required this.steps});

  final List<TraceStep> steps;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Padding(
      padding: const EdgeInsets.only(left: 10),
      child: DecoratedBox(
        decoration: BoxDecoration(
          border: Border(left: BorderSide(color: theme.border)),
        ),
        child: Column(
          spacing: 8,
          children: [for (final step in steps) _StepRow(step: step)],
        ),
      ),
    );
  }
}

class _StepRow extends StatelessWidget {
  const _StepRow({required this.step});

  final TraceStep step;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final label = step.label.isEmpty ? step.kind : step.label;
    final icon = switch (step.kind) {
      'thinking' => Icons.auto_awesome_outlined,
      'command' => Icons.terminal,
      'tool' => Icons.build_outlined,
      'delegation' => Icons.call_split,
      _ => Icons.flag_outlined,
    };
    final presence = switch (step.status) {
      'completed' || 'succeeded' || 'success' => AgentPresence.done,
      'failed' => AgentPresence.error,
      'waiting' => AgentPresence.waiting,
      'cancelled' => AgentPresence.offline,
      _ => AgentPresence.working,
    };
    return Padding(
      padding: const EdgeInsets.only(left: 4),
      child: Row(
        spacing: 8,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Transform.translate(
            offset: const Offset(-15, 0),
            child: Container(
              width: 22,
              height: 22,
              decoration: BoxDecoration(
                color: theme.bgCanvas,
                borderRadius: BorderRadius.circular(6),
                border: Border.all(color: theme.border),
              ),
              child: Icon(icon, size: 13, color: theme.textSecondary),
            ),
          ),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  spacing: 6,
                  children: [
                    Expanded(
                      child: Text(
                        label,
                        style: theme.heading.copyWith(fontSize: 13),
                      ),
                    ),
                    Column(
                      crossAxisAlignment: CrossAxisAlignment.end,
                      children: [
                        EntraStatusBadge(
                          presence,
                          label: presence == AgentPresence.offline
                              ? context.l10n.code(step.status)
                              : null,
                        ),
                        if (step.durationMs > 0)
                          Text(
                            context.l10n(UiText.durationMs, [
                              step.durationMs.round(),
                            ]),
                            style: theme.code.copyWith(fontSize: 10),
                          ),
                      ],
                    ),
                  ],
                ),
                if (step.detail case final String detail when detail.isNotEmpty)
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        detail,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: theme.meta.copyWith(fontSize: 12.5),
                      ),
                      Wrap(
                        spacing: 6,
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
                            child: Text(
                              context.l10n(UiText.expandTracePreview),
                            ),
                          ),
                        ],
                      ),
                    ],
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
