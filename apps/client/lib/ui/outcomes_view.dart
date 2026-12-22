import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/entra_brand.dart';
import 'widgets/v3_workspace.dart';
import 'widgets/workspace_manager.dart';

const _outcomeStatuses = ['active', 'blocked', 'completed', 'paused'];

enum ScheduleSection { agenda, routines, outcomes }

class OutcomesView extends StatefulWidget {
  const OutcomesView({
    super.key,
    required this.controller,
    this.anchors = const {},
  });

  final WorkspaceController controller;
  final Map<ScheduleSection, GlobalKey> anchors;

  @override
  State<OutcomesView> createState() => _OutcomesViewState();
}

class _OutcomesViewState extends State<OutcomesView> {
  String? _status;

  Future<void> _editOutcome([OutcomeModel? outcome]) async {
    final controller = widget.controller;
    var title = outcome?.title ?? '';
    var aim = outcome?.aim ?? '';
    var status = outcome?.status ?? 'active';
    var needs = outcome?.needs ?? const <String>[];
    var results = outcome?.results ?? const <String>[];
    final saved = await showManagerForm(
      context,
      controller: controller,
      title: outcome == null
          ? context.l10n(UiText.newOutcomeTitle)
          : context.l10n(UiText.editOutcome),
      submitLabel: outcome == null
          ? context.l10n(UiText.createOutcome)
          : context.l10n(UiText.saveOutcome),
      fields: (enabled) => [
        ManagerField(
          label: context.l10n(UiText.title),
          enabled: enabled,
          initialValue: outcome?.title,
          onSaved: (value) => title = value,
        ),
        ManagerField(
          label: context.l10n(UiText.aim),
          enabled: enabled,
          initialValue: outcome?.aim,
          lines: 2,
          onSaved: (value) => aim = value,
        ),
        if (outcome != null)
          ManagerSelect(
            label: context.l10n(UiText.status),
            enabled: enabled,
            initialValue: status,
            choices: {
              for (final value in {..._outcomeStatuses, status}) value: value,
            },
            onSaved: (value) => status = value!,
          ),
        ManagerField(
          label: context.l10n(UiText.needs),
          enabled: enabled,
          initialValue: outcome?.needs.join('\n'),
          optional: true,
          lines: 2,
          hint: context.l10n(UiText.needPerLine),
          onSaved: (value) => needs = _lines(value),
        ),
        ManagerField(
          label: context.l10n(UiText.results),
          enabled: enabled,
          initialValue: outcome?.results.join('\n'),
          optional: true,
          lines: 2,
          hint: context.l10n(UiText.resultPerLine),
          onSaved: (value) => results = _lines(value),
        ),
      ],
      submit: () => outcome == null
          ? controller.createOutcome(
              title: title,
              aim: aim,
              needs: needs,
              results: results,
            )
          : controller.updateOutcome(
              outcome.id,
              title: title,
              aim: aim,
              status: status,
              needs: needs,
              results: results,
            ),
    );
    if (mounted &&
        outcome == null &&
        saved != null &&
        _status != null &&
        saved.status != _status) {
      setState(() => _status = null);
    }
  }

  Future<void> _editRoutine([RoutineModel? routine]) async {
    final controller = widget.controller;
    final agents = controller.agents;
    final outcomes = controller.outcomes;
    final active = controller.activeAgent;
    var agentId = active?.id ?? agents.firstOrNull?.id ?? '';
    String? outcomeId;
    var title = routine?.title ?? '';
    var prompt = routine?.prompt ?? '';
    var interval = routine?.intervalMinutes ?? 60;
    await showManagerForm(
      context,
      controller: controller,
      title: routine == null
          ? context.l10n(UiText.newRoutineTitle)
          : context.l10n(UiText.editRoutine),
      submitLabel: routine == null
          ? context.l10n(UiText.createRoutine)
          : context.l10n(UiText.saveRoutine),
      fields: (enabled) => [
        if (routine == null) ...[
          ManagerSelect(
            label: context.l10n(UiText.agent),
            enabled: enabled,
            choices: {for (final agent in agents) agent.id: agent.name},
            initialValue: agentId,
            onSaved: (value) => agentId = value!,
          ),
          ManagerSelect(
            label: context.l10n(UiText.outcome),
            enabled: enabled,
            optional: true,
            choices: {
              for (final outcome in outcomes) outcome.id: outcome.title,
            },
            initialValue: outcomeId,
            onSaved: (value) => outcomeId = value,
          ),
        ],
        ManagerField(
          label: context.l10n(UiText.title),
          enabled: enabled,
          initialValue: routine?.title,
          onSaved: (value) => title = value,
        ),
        ManagerField(
          label: context.l10n(UiText.prompt),
          enabled: enabled,
          initialValue: routine?.prompt,
          lines: 3,
          onSaved: (value) => prompt = value,
        ),
        ManagerField(
          label: context.l10n(UiText.interval),
          enabled: enabled,
          initialValue: interval.toString(),
          keyboardType: TextInputType.number,
          validator: (value) => (int.tryParse(value ?? '') ?? 0) < 1
              ? context.l10n(UiText.positiveMinutes)
              : null,
          onSaved: (value) => interval = int.parse(value),
        ),
      ],
      submit: () => routine == null
          ? controller.createRoutine(
              agentId: agentId,
              outcomeId: outcomeId,
              title: title,
              prompt: prompt,
              intervalMinutes: interval,
            )
          : controller.updateRoutine(
              routine.id,
              title: title,
              prompt: prompt,
              intervalMinutes: interval,
            ),
    );
  }

  static List<String> _lines(String value) => value
      .split('\n')
      .map((line) => line.trim())
      .where((line) => line.isNotEmpty)
      .toList();

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    return ListenableBuilder(
      listenable: controller,
      builder: (context, _) {
        final outcomes = controller.outcomes
            .where((outcome) => _status == null || outcome.status == _status)
            .toList();
        final routines = controller.routines;
        final theme = EntraTheme.of(context);
        final desktop = MediaQuery.sizeOf(context).width >= 840;
        final outcomesSection = Column(
          key: widget.anchors[ScheduleSection.outcomes],
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: 8,
          children: [
            Text(context.l10n(UiText.longTermGoals), style: theme.heading),
            ManagerSegmentedControl<String?>(
              segments: {
                null: context.l10n(UiText.all),
                for (final status in _outcomeStatuses)
                  status: context.l10n.code(status),
              },
              value: _status,
              onChanged: (status) => setState(() => _status = status),
            ),
            ManagerLoadState(
              loading: controller.loadingOutcomes,
              error: controller.outcomeError,
              emptyMessage: outcomes.isEmpty
                  ? context.l10n(
                      _status == null
                          ? UiText.noOutcomes
                          : UiText.noMatchingOutcomes,
                    )
                  : null,
            ),
            V3CardGrid(
              twoColumns: desktop,
              children: [
                for (final outcome in outcomes)
                  _OutcomeCard(
                    key: ValueKey(outcome.id),
                    outcome: outcome,
                    controller: controller,
                    onEdit: () => _editOutcome(outcome),
                  ),
              ],
            ),
          ],
        );
        final routinesSection = Column(
          key: widget.anchors[ScheduleSection.routines],
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: 8,
          children: [
            Text(context.l10n(UiText.recurringTasks), style: theme.heading),
            ManagerLoadState(
              loading: controller.loadingRoutines,
              error: controller.routineError,
              emptyMessage: routines.isEmpty
                  ? context.l10n(UiText.noRoutines)
                  : null,
            ),
            if (routines.isNotEmpty)
              Material(
                color: theme.bgSurface,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(14),
                  side: BorderSide(color: theme.border),
                ),
                child: Column(
                  children: [
                    for (final (index, routine) in routines.indexed) ...[
                      if (index > 0) Divider(height: 1, color: theme.hairline),
                      _RoutineRow(
                        key: ValueKey(routine.id),
                        routine: routine,
                        controller: controller,
                        onEdit: () => _editRoutine(routine),
                      ),
                    ],
                  ],
                ),
              ),
          ],
        );
        final actions = [
          IconButton(
            tooltip: context.l10n(UiText.refresh),
            onPressed: controller.loadingOutcomes || controller.loadingRoutines
                ? null
                : () async {
                    await Future.wait([
                      controller.refreshOutcomes(),
                      controller.refreshRoutines(),
                    ]);
                  },
            icon: const Icon(Icons.refresh, size: 17),
          ),
          OutlinedButton.icon(
            onPressed: controller.agents.isEmpty ? null : _editRoutine,
            icon: const Icon(Icons.add, size: 15),
            label: Text(context.l10n(UiText.addRoutineV3)),
          ),
          FilledButton.icon(
            onPressed: _editOutcome,
            icon: const Icon(Icons.add, size: 15),
            label: Text(context.l10n(UiText.addOutcomeV3)),
          ),
        ];
        return Column(
          children: [
            if (desktop)
              V3PageHeader(
                key: const ValueKey('schedule-header'),
                title: context.l10n(UiText.scheduleGoals),
                detailBadge: true,
                detail: MaterialLocalizations.of(context)
                    .formatMediumDate(controller.now().toLocal()),
                actions: actions,
              ),
            Expanded(
              child: ManagerPage(
                key: const PageStorageKey('outcomes-view'),
                width: 780,
                top: 18,
                children: [
                  Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    spacing: 16,
                    children: [
                      if (!desktop)
                        Wrap(
                          spacing: 6,
                          runSpacing: 6,
                          crossAxisAlignment: WrapCrossAlignment.center,
                          children: actions,
                        ),
                      _ScheduleOverview(
                        key: widget.anchors[ScheduleSection.agenda],
                        controller: controller,
                      ),
                      routinesSection,
                      outcomesSection,
                    ],
                  ),
                ],
              ),
            ),
          ],
        );
      },
    );
  }
}

class _ScheduleOverview extends StatelessWidget {
  const _ScheduleOverview({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final localizations = MaterialLocalizations.of(context);
    final today = DateUtils.dateOnly(controller.now().toLocal());
    final dates = <DateTime, List<({RoutineModel routine, DateTime time})>>{};
    final enabled = controller.routines.where((routine) => routine.enabled);
    for (final routine in enabled) {
      final time = DateTime.tryParse(routine.nextRunAt ?? '')?.toLocal();
      if (time != null) {
        dates.putIfAbsent(DateUtils.dateOnly(time), () => []).add((
          routine: routine,
          time: time,
        ));
      }
    }
    final days = dates.keys.toList()..sort();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (days.isEmpty)
          ManagerCard(
            detail: true,
            children: [
              Text(context.l10n(UiText.agenda), style: theme.heading),
              Text(context.l10n(UiText.agendaEmpty), style: theme.meta),
            ],
          ),
        for (final day in days)
          ManagerCard(
            detail: true,
            children: [
              Row(
                spacing: 8,
                children: [
                  Expanded(
                    child: Text(
                      DateUtils.isSameDay(day, today)
                          ? context.l10n(UiText.today)
                          : DateUtils.isSameDay(
                              day,
                              DateTime(today.year, today.month, today.day + 1),
                            )
                          ? context.l10n(UiText.tomorrowSchedule)
                          : localizations.formatFullDate(day),
                      style: theme.heading,
                    ),
                  ),
                  Text(
                    context.l10n(UiText.scheduledItems, [dates[day]!.length]),
                    style: theme.meta,
                  ),
                ],
              ),
              for (final event
                  in dates[day]!..sort((a, b) => a.time.compareTo(b.time))) ...[
                const Divider(height: 1),
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  child: Row(
                    spacing: 12,
                    children: [
                      SizedBox(
                        width: 74,
                        child: Text(
                          localizations.formatTimeOfDay(
                            TimeOfDay.fromDateTime(event.time),
                          ),
                          style: theme.meta,
                        ),
                      ),
                      Container(
                        width: 3,
                        height: 22,
                        decoration: BoxDecoration(
                          color: theme.accentOrange,
                          borderRadius: BorderRadius.circular(2),
                        ),
                      ),
                      Expanded(
                        child: Text(event.routine.title, style: theme.body),
                      ),
                      AgentAvatar(
                        agentId: event.routine.agentId,
                        size: 18,
                        showBadge: false,
                      ),
                    ],
                  ),
                ),
              ],
            ],
          ),
      ],
    );
  }
}

class _OutcomeCard extends StatelessWidget {
  const _OutcomeCard({
    super.key,
    required this.outcome,
    required this.controller,
    required this.onEdit,
  });

  final OutcomeModel outcome;
  final WorkspaceController controller;
  final VoidCallback onEdit;

  void _setStatus(BuildContext context, String status) => runManagerAction(
    context,
    () => controller.updateOutcome(outcome.id, status: status),
  );

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final busy = controller.isUpdatingOutcome(outcome.id);
    final linked = outcome.taskIds.toSet();
    final completed = controller.tasks
        .where((task) => linked.contains(task.id) && !task.reviewPending && task.status == 'COMPLETED')
        .length;
    final progress = outcome.status == 'completed'
        ? 1.0
        : linked.isEmpty
        ? 0.0
        : completed / linked.length;
    final agentIds = {
      for (final task in controller.tasks)
        if (linked.contains(task.id)) task.agentId,
      for (final routine in controller.routines)
        if (outcome.routineIds.contains(routine.id)) routine.agentId,
    };
    return ManagerCard(
      children: [
        Row(
          spacing: 8,
          children: [
            Icon(Icons.track_changes, size: 18, color: theme.orangeLabel),
            Expanded(child: Text(outcome.title, style: theme.heading)),
          ],
        ),
        Wrap(
          spacing: 7,
          runSpacing: 6,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            EntraStatusPill(switch (outcome.status) {
              'active' => AgentPresence.waiting,
              'blocked' => AgentPresence.error,
              'completed' => AgentPresence.done,
              _ => AgentPresence.idle,
            }, label: context.l10n.code(outcome.status)),
            ManagerBadge(
              context.l10n(UiText.linkedTasks, [outcome.taskIds.length]),
            ),
            ManagerBadge(
              context.l10n(UiText.linkedRoutines, [outcome.routineIds.length]),
            ),
          ],
        ),
        if (agentIds.isNotEmpty)
          Wrap(
            spacing: 8,
            runSpacing: 6,
            children: [
              for (final id in agentIds)
                Row(
                  mainAxisSize: MainAxisSize.min,
                  spacing: 5,
                  children: [
                    AgentAvatar(agentId: id, size: 16, showBadge: false),
                    Flexible(
                      child: Text(
                        managerAgentName(controller, id),
                        style: theme.meta,
                      ),
                    ),
                  ],
                ),
            ],
          ),
        Semantics(
          label: context.l10n(UiText.nextStepsCount, [
            completed,
            linked.length,
          ]),
          child: Row(
            spacing: 4,
            children: [
              for (var segment = 0; segment < 4; segment++)
                Expanded(
                  child: ClipRRect(
                    borderRadius: BorderRadius.circular(2),
                    child: LinearProgressIndicator(
                      value: (progress * 4 - segment).clamp(0, 1).toDouble(),
                      minHeight: 4,
                      color: theme.accentOrange,
                      backgroundColor: theme.bgSurfaceRaised,
                    ),
                  ),
                ),
            ],
          ),
        ),
        Text(outcome.aim, style: theme.meta),
        if (outcome.needs.isNotEmpty)
          _OutcomeItems(
            label: context.l10n(UiText.needs),
            values: outcome.needs,
          ),
        if (outcome.results.isNotEmpty)
          _OutcomeItems(
            label: context.l10n(UiText.results),
            values: outcome.results,
          ),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: [
            OutlinedButton.icon(
              onPressed: busy ? null : onEdit,
              icon: const Icon(Icons.edit_outlined, size: 15),
              label: Text(context.l10n(UiText.editOutcome)),
            ),
            if (outcome.status != 'completed')
              TextButton(
                onPressed: busy ? null : () => _setStatus(context, 'completed'),
                child: Text(context.l10n(UiText.completeGoal)),
              ),
            if (outcome.status == 'active' || outcome.status == 'paused')
              TextButton(
                onPressed: busy
                    ? null
                    : () => _setStatus(
                        context,
                        outcome.status == 'paused' ? 'active' : 'paused',
                      ),
                child: Text(
                  context.l10n(
                    outcome.status == 'paused'
                        ? UiText.resume
                        : UiText.pauseGoal,
                  ),
                ),
              ),
          ],
        ),
      ],
    );
  }
}

class _OutcomeItems extends StatelessWidget {
  const _OutcomeItems({required this.label, required this.values});

  final String label;
  final List<String> values;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    spacing: 4,
    children: [
      Text(label, style: Theme.of(context).textTheme.labelLarge),
      for (final value in values) Text('• $value'),
    ],
  );
}

class _RoutineRow extends StatelessWidget {
  const _RoutineRow({
    super.key,
    required this.routine,
    required this.controller,
    required this.onEdit,
  });

  final RoutineModel routine;
  final WorkspaceController controller;
  final VoidCallback onEdit;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final busy = controller.isUpdatingRoutine(routine.id);
    final outcome = controller.outcomes
        .where((outcome) => outcome.id == routine.outcomeId)
        .firstOrNull;
    return Padding(
      padding: const EdgeInsets.fromLTRB(14, 10, 12, 9),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        spacing: 5,
        children: [
          Row(
            spacing: 10,
            children: [
              AgentAvatar(
                agentId: routine.agentId,
                size: 28,
                status: routine.enabled
                    ? AgentPresence.idle
                    : AgentPresence.offline,
                showBadge: false,
              ),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(routine.title, style: theme.heading),
                    Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      children: [
                        ManagerBadge(
                          managerAgentName(controller, routine.agentId),
                        ),
                        ManagerBadge(
                          context.l10n(UiText.routineInterval, [
                            routine.intervalMinutes,
                          ]),
                        ),
                        if (outcome != null) ManagerBadge(outcome.title),
                      ],
                    ),
                  ],
                ),
              ),
              Tooltip(
                message: context.l10n(
                  routine.enabled
                      ? UiText.disableRoutine
                      : UiText.enableRoutine,
                ),
                child: Semantics(
                  label: context.l10n(UiText.routineSchedule, [routine.title]),
                  child: Switch(
                    value: routine.enabled,
                    activeTrackColor: theme.accent,
                    onChanged: busy
                        ? null
                        : (enabled) => runManagerAction(
                            context,
                            () => controller.toggleRoutine(
                              routine.id,
                              enabled: enabled,
                            ),
                          ),
                  ),
                ),
              ),
            ],
          ),
          Text(routine.prompt, style: theme.meta),
          Wrap(
            spacing: 10,
            runSpacing: 4,
            children: [
              for (final (label, timestamp) in [
                (UiText.nextRun, routine.nextRunAt),
                (UiText.lastRun, routine.lastRunAt),
              ])
                Text(
                  context.l10n(label, [managerTimestamp(context, timestamp)]),
                  style: theme.meta,
                ),
            ],
          ),
          Wrap(
            spacing: 6,
            children: [
              OutlinedButton.icon(
                onPressed: busy
                    ? null
                    : () => runManagerAction(context, () async {
                        final result = await controller.triggerRoutine(
                          routine.id,
                        );
                        if (context.mounted) {
                          showManagerMessage(
                            context,
                            context.l10n(UiText.taskCreated, [
                              result.task.title,
                            ]),
                          );
                        }
                      }),
                icon: const Icon(Icons.play_arrow, size: 18),
                label: Text(context.l10n(UiText.runNow)),
              ),
              OutlinedButton(
                onPressed: busy ? null : onEdit,
                child: Text(context.l10n(UiText.editRoutine)),
              ),
            ],
          ),
          if (busy) const LinearProgressIndicator(),
        ],
      ),
    );
  }
}
