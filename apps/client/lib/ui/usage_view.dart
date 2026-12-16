import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/entra_brand.dart';
import 'widgets/v3_side_nav.dart';
import 'widgets/workspace_manager.dart';

enum _UsageSection { overview, agent, runner }

enum _UsagePeriod { week, month, quarter }

class ObservedUsage {
  ObservedUsage();

  int input = 0;
  int cached = 0;
  int output = 0;
  double durationMs = 0;

  int get tokens => input + output;
  bool cacheKnown = true;
  double? get cacheShare => !cacheKnown || input == 0 ? null : cached / input;

  void add(TraceMetrics metrics) {
    if (metrics.cacheHitUnavailable == true ||
        metrics.cachedInputTokens > metrics.inputTokens) {
      cacheKnown = false;
    }
    input += math.max(0, metrics.inputTokens);
    cached += math.max(0, metrics.cachedInputTokens);
    output += math.max(0, metrics.outputTokens);
    if (metrics.durationMs.isFinite && metrics.durationMs > 0) {
      durationMs += metrics.durationMs;
    }
  }

  static DateTime monthStart(DateTime now) => DateTime(now.year, now.month);

  static ObservedUsage since(WorkspaceController controller, DateTime start) {
    final usage = ObservedUsage();
    for (final message in controller.observedMessages) {
      final date = DateTime.tryParse(message.createdAt)?.toLocal();
      final metrics = message.traceMetrics;
      if (metrics != null && date != null && !date.isBefore(start)) {
        usage.add(metrics);
      }
    }
    return usage;
  }
}

class UsageView extends StatefulWidget {
  const UsageView({super.key, required this.controller, required this.desktop});

  final WorkspaceController controller;
  final bool desktop;

  @override
  State<UsageView> createState() => _UsageViewState();
}

class _UsageViewState extends State<UsageView> {
  _UsageSection _section = _UsageSection.overview;
  _UsagePeriod _period = _UsagePeriod.month;

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    final theme = EntraTheme.of(context);
    final today = DateUtils.dateOnly(controller.now().toLocal());
    final start = switch (_period) {
      _UsagePeriod.week => DateUtils.addDaysToDate(today, 1 - today.weekday),
      _UsagePeriod.month => ObservedUsage.monthStart(today),
      _UsagePeriod.quarter => DateTime(today.year, today.month - 2),
    };
    final days = List.generate(
      14,
      (i) => DateUtils.addDaysToDate(today, i - 13),
    );
    final totals = ObservedUsage();
    final byDay = <DateTime, int>{};
    final byAgent = <String?, ObservedUsage>{};
    final byRunner = <String?, ObservedUsage>{};
    final conversations = {
      for (final row in controller.conversations) row.id: row,
    };
    final agents = {for (final row in controller.agents) row.id: row};
    final providers = {for (final row in controller.providers) row.id: row};
    for (final message in controller.observedMessages) {
      final date = DateTime.tryParse(message.createdAt)?.toLocal();
      final metrics = message.traceMetrics;
      if (date == null || metrics == null) continue;
      final day = DateUtils.dateOnly(date);
      if (day.isAfter(today)) continue;
      final tokens =
          math.max<int>(0, metrics.inputTokens) +
          math.max<int>(0, metrics.outputTokens);
      byDay.update(day, (value) => value + tokens, ifAbsent: () => tokens);
      if (day.isBefore(start)) continue;
      final agentId = conversations[message.conversationId]?.agentId;
      totals.add(metrics);
      byAgent.putIfAbsent(agentId, ObservedUsage.new).add(metrics);
      byRunner
          .putIfAbsent(agents[agentId]?.providerId, ObservedUsage.new)
          .add(metrics);
    }
    final sections = {
      _UsageSection.overview: (UiText.overview, Icons.bar_chart_rounded),
      _UsageSection.agent: (UiText.byAgent, Icons.people_outline),
      _UsageSection.runner: (UiText.byRunner, Icons.memory_outlined),
    };
    final periods = {
      _UsagePeriod.week: context.l10n(UiText.thisWeek),
      _UsagePeriod.month: context.l10n(UiText.thisMonth),
      _UsagePeriod.quarter: context.l10n(UiText.lastThreeMonths),
    };
    final mobileSections = {
      for (final entry in sections.entries)
        entry.key: context.l10n(entry.value.$1),
    };
    final showRunners = _section == _UsageSection.runner;
    final breakdown = (showRunners ? byRunner : byAgent).entries.toList()
      ..sort((a, b) => b.value.tokens.compareTo(a.value.tokens));
    final taskCount = controller.tasks.where((task) {
      final time = DateTime.tryParse(task.updatedAt)?.toLocal();
      return time != null &&
          !time.isBefore(start) &&
          !DateUtils.dateOnly(time).isAfter(today);
    }).length;

    final main = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (widget.desktop)
          Container(
            height: 56,
            decoration: BoxDecoration(
              border: Border(bottom: BorderSide(color: theme.border)),
            ),
            padding: const EdgeInsets.symmetric(horizontal: 20),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    context.l10n(sections[_section]!.$1),
                    style: theme.heading,
                  ),
                ),
                ManagerSegmentedControl(
                  value: _period,
                  segments: periods,
                  onChanged: (value) => setState(() => _period = value),
                ),
              ],
            ),
          ),
        Expanded(
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(18, 24, 18, 32),
            child: Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 800),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  spacing: 16,
                  children: [
                    if (!widget.desktop) ...[
                      ManagerSegmentedControl(
                        value: _section,
                        segments: mobileSections,
                        onChanged: (value) => setState(() => _section = value),
                      ),
                      ManagerSegmentedControl(
                        value: _period,
                        segments: periods,
                        onChanged: (value) => setState(() => _period = value),
                      ),
                    ],
                    Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      spacing: 7,
                      children: [
                        Text(
                          context.l10n(UiText.observedUsage),
                          style: theme.meta,
                        ),
                        Text(
                          '${totals.tokens} ${context.l10n(UiText.usageTokens)}',
                          style: theme.pageTitle,
                        ),
                        Wrap(
                          spacing: 14,
                          runSpacing: 5,
                          children: [
                            for (final (label, value) in [
                              (UiText.usageInput, '${totals.input}'),
                              (UiText.usageOutput, '${totals.output}'),
                              (UiText.usageCached, '${totals.cached}'),
                              (
                                UiText.usageDuration,
                                '${(totals.durationMs / 1000).toStringAsFixed(1)} s',
                              ),
                            ])
                              Text(
                                '${context.l10n(label)}  $value',
                                style: theme.code,
                              ),
                          ],
                        ),
                        if (totals.cacheShare != null)
                          LinearProgressIndicator(
                            value: totals.cacheShare,
                            minHeight: 6,
                            borderRadius: BorderRadius.circular(3),
                            semanticsLabel: context.l10n(UiText.usageCached),
                          ),
                        Text(
                          context.l10n(UiText.usageActivity, [
                            taskCount,
                            agents.length,
                            providers.length,
                          ]),
                          style: theme.meta,
                        ),
                      ],
                    ),
                    if (controller.refreshing && totals.tokens == 0)
                      const LinearProgressIndicator()
                    else if (totals.tokens == 0)
                      Text(context.l10n(UiText.usageEmpty), style: theme.meta),
                    if (_section == _UsageSection.overview)
                      _UsageChart(
                        days: days,
                        values: [for (final day in days) byDay[day] ?? 0],
                      ),
                    if (breakdown.isNotEmpty) ...[
                      Text(
                        context.l10n(
                          showRunners ? UiText.byRunner : UiText.byAgent,
                        ),
                        style: theme.heading,
                      ),
                      Container(
                        decoration: theme.group(),
                        padding: const EdgeInsets.symmetric(horizontal: 12),
                        child: Table(
                          columnWidths: const {
                            0: FlexColumnWidth(2),
                            1: FlexColumnWidth(1.45),
                            2: FlexColumnWidth(1.1),
                            3: FlexColumnWidth(1.2),
                          },
                          defaultVerticalAlignment:
                              TableCellVerticalAlignment.middle,
                          border: TableBorder(
                            horizontalInside: BorderSide(color: theme.hairline),
                          ),
                          children: [
                            TableRow(
                              children: [
                                for (final title in [
                                  showRunners ? UiText.runner : UiText.agent,
                                  showRunners
                                      ? UiText.usageCached
                                      : UiText.runner,
                                  UiText.usageTokens,
                                  UiText.usageShare,
                                ])
                                  Padding(
                                    padding: const EdgeInsets.symmetric(
                                      vertical: 9,
                                    ),
                                    child: Text(
                                      context.l10n(title),
                                      style: theme.meta,
                                      maxLines: 2,
                                    ),
                                  ),
                              ],
                            ),
                            for (final entry in breakdown)
                              _usageRow(
                                context,
                                entry.key,
                                entry.value,
                                totals.tokens,
                                agents,
                                providers,
                                showRunners,
                              ),
                          ],
                        ),
                      ),
                    ],
                  ],
                ),
              ),
            ),
          ),
        ),
      ],
    );

    if (!widget.desktop) return main;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        V3SideNav(
          title: context.l10n(UiText.usage),
          groups: [
            V3SideNavGroup(
              items: [
                for (final entry in sections.entries)
                  V3SideNavItem(
                    id: 'usage-${entry.key.name}',
                    label: context.l10n(entry.value.$1),
                    icon: entry.value.$2,
                    active: _section == entry.key,
                    onTap: () => setState(() => _section = entry.key),
                  ),
              ],
            ),
          ],
        ),
        Expanded(child: main),
      ],
    );
  }

  TableRow _usageRow(
    BuildContext context,
    String? id,
    ObservedUsage usage,
    int total,
    Map<String, AgentModel> agents,
    Map<String, ProviderProfile> providers,
    bool byRunner,
  ) {
    final theme = EntraTheme.of(context);
    final agent = byRunner ? null : agents[id];
    final provider = providers[byRunner ? id : agent?.providerId];
    final share = total == 0 ? 0.0 : usage.tokens / total;
    final glyph = ProviderGlyph(provider?.kind, size: 13);
    return TableRow(
      children: [
        Padding(
          padding: const EdgeInsets.symmetric(vertical: 9),
          child: Row(
            spacing: 5,
            children: [
              if (byRunner)
                glyph
              else
                AgentAvatar(
                  agentId: agent?.id ?? '',
                  provider: provider?.kind,
                  size: 22,
                  showBadge: false,
                ),
              Expanded(
                child: Text(
                  (byRunner ? provider?.name : agent?.name) ?? id ?? '—',
                  style: theme.body,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
        ),
        if (byRunner)
          Text(
            '${usage.cached}',
            style: theme.code,
            overflow: TextOverflow.ellipsis,
          )
        else
          Row(
            spacing: 4,
            children: [
              glyph,
              Expanded(
                child: Text(
                  provider?.name ?? '—',
                  style: theme.meta,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
        Text(
          '${usage.tokens}',
          style: theme.code,
          overflow: TextOverflow.ellipsis,
        ),
        Row(
          spacing: 5,
          children: [
            Expanded(
              child: LinearProgressIndicator(
                value: share,
                minHeight: 6,
                borderRadius: BorderRadius.circular(3),
                color: theme.textSecondary,
                semanticsLabel: context.l10n(UiText.usageShare),
              ),
            ),
            Text(
              '${(share * 100).round()}%',
              style: theme.code.copyWith(fontSize: 10),
            ),
          ],
        ),
      ],
    );
  }
}

class _UsageChart extends StatelessWidget {
  const _UsageChart({required this.days, required this.values});

  final List<DateTime> days;
  final List<int> values;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final material = MaterialLocalizations.of(context);
    final max = values.fold(1, math.max);
    return Container(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 9),
      decoration: theme.group(),
      child: Column(
        spacing: 10,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  context.l10n(UiText.last14Days),
                  style: theme.heading.copyWith(fontSize: 13.5),
                ),
              ),
              Icon(Icons.square_rounded, color: theme.accent, size: 8),
              const SizedBox(width: 5),
              Text(context.l10n(UiText.today), style: theme.meta),
            ],
          ),
          SizedBox(
            height: 120,
            child: CustomPaint(
              painter: _ChartGrid(theme.border),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: [
                  for (final (index, value) in values.indexed)
                    Expanded(
                      child: Tooltip(
                        message:
                            '${material.formatShortDate(days[index])} · $value ${context.l10n(UiText.usageTokens)}',
                        child: Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 2),
                          child: Align(
                            alignment: Alignment.bottomCenter,
                            child: FractionallySizedBox(
                              widthFactor: .9,
                              heightFactor: value == 0 ? .02 : value / max,
                              child: DecoratedBox(
                                decoration: BoxDecoration(
                                  color: index == values.length - 1
                                      ? theme.accent
                                      : theme.isDark
                                      ? const Color(0xFF3A3A3F)
                                      : theme.borderStrong,
                                  borderRadius: const BorderRadius.vertical(
                                    top: Radius.circular(4),
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              for (final index in [0, 4, 8, 13])
                Text(
                  '${days[index].month}/${days[index].day}',
                  style: theme.code.copyWith(fontSize: 10),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

class _ChartGrid extends CustomPainter {
  const _ChartGrid(this.color);

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = color
      ..strokeWidth = 1;
    for (final factor in [.02, .5, .99]) {
      final y = size.height * factor;
      for (var x = 0.0; x < size.width; x += 8) {
        canvas.drawLine(
          Offset(x, y),
          Offset(math.min(x + 4, size.width), y),
          paint,
        );
      }
    }
  }

  @override
  bool shouldRepaint(covariant _ChartGrid oldDelegate) =>
      color != oldDelegate.color;
}
