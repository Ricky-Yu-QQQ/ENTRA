import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/workspace_manager.dart';

const _outcomeStatuses = ['active', 'blocked', 'completed', 'paused'];

class OutcomesView extends StatefulWidget {
  const OutcomesView({super.key, required this.controller});

  final WorkspaceController controller;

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
      title: outcome == null ? 'New outcome' : 'Edit outcome',
      submitLabel: outcome == null ? 'Create outcome' : 'Save outcome',
      fields: (enabled) => [
        ManagerField(
          label: 'Title',
          enabled: enabled,
          initialValue: outcome?.title,
          onSaved: (value) => title = value,
        ),
        ManagerField(
          label: 'Aim',
          enabled: enabled,
          initialValue: outcome?.aim,
          lines: 2,
          onSaved: (value) => aim = value,
        ),
        if (outcome != null)
          ManagerSelect(
            label: 'Status',
            enabled: enabled,
            initialValue: status,
            choices: {
              for (final value in {..._outcomeStatuses, status}) value: value,
            },
            onSaved: (value) => status = value!,
          ),
        ManagerField(
          label: 'Needs',
          enabled: enabled,
          initialValue: outcome?.needs.join('\n'),
          optional: true,
          lines: 2,
          hint: 'One need per line',
          onSaved: (value) => needs = _lines(value),
        ),
        ManagerField(
          label: 'Results',
          enabled: enabled,
          initialValue: outcome?.results.join('\n'),
          optional: true,
          lines: 2,
          hint: 'One result per line',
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
      title: routine == null ? 'New routine' : 'Edit routine',
      submitLabel: routine == null ? 'Create routine' : 'Save routine',
      fields: (enabled) => [
        if (routine == null) ...[
          ManagerSelect(
            label: 'Agent',
            enabled: enabled,
            choices: {for (final agent in agents) agent.id: agent.name},
            initialValue: agentId,
            onSaved: (value) => agentId = value!,
          ),
          ManagerSelect(
            label: 'Outcome',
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
          label: 'Title',
          enabled: enabled,
          initialValue: routine?.title,
          onSaved: (value) => title = value,
        ),
        ManagerField(
          label: 'Prompt',
          enabled: enabled,
          initialValue: routine?.prompt,
          lines: 3,
          onSaved: (value) => prompt = value,
        ),
        ManagerField(
          label: 'Interval (minutes)',
          enabled: enabled,
          initialValue: interval.toString(),
          keyboardType: TextInputType.number,
          validator: (value) => (int.tryParse(value ?? '') ?? 0) < 1
              ? 'Enter a whole number of minutes greater than zero.'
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
        final outcomesSection = Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            ManagerHeader(
              title: 'Outcomes',
              addLabel: 'New Outcome',
              onAdd: _editOutcome,
              onRefresh: controller.loadingOutcomes
                  ? null
                  : controller.refreshOutcomes,
            ),
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: Wrap(
                spacing: 7,
                runSpacing: 4,
                children: [
                  for (final status in [null, ..._outcomeStatuses])
                    FilterChip(
                      label: Text(status ?? 'All'),
                      selected: status == _status,
                      onSelected: (_) => setState(() => _status = status),
                    ),
                ],
              ),
            ),
            ManagerLoadState(
              loading: controller.loadingOutcomes,
              error: controller.outcomeError,
              emptyMessage: outcomes.isEmpty
                  ? (_status == null
                        ? 'No outcomes yet.'
                        : 'No matching outcomes.')
                  : null,
            ),
            for (final outcome in outcomes)
              _OutcomeCard(
                key: ValueKey(outcome.id),
                outcome: outcome,
                onEdit: controller.isUpdatingOutcome(outcome.id)
                    ? null
                    : () => _editOutcome(outcome),
              ),
          ],
        );
        final routinesSection = Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            ManagerHeader(
              title: 'Routines',
              addLabel: 'New Routine',
              onAdd: controller.agents.isEmpty ? null : _editRoutine,
              onRefresh: controller.loadingRoutines
                  ? null
                  : controller.refreshRoutines,
            ),
            ManagerLoadState(
              loading: controller.loadingRoutines,
              error: controller.routineError,
              emptyMessage: routines.isEmpty ? 'No routines yet.' : null,
            ),
            for (final routine in routines)
              _RoutineCard(
                key: ValueKey(routine.id),
                routine: routine,
                controller: controller,
                onEdit: () => _editRoutine(routine),
              ),
          ],
        );
        return LayoutBuilder(
          builder: (context, constraints) => ManagerPage(
            key: const PageStorageKey('outcomes-view'),
            maxWidth: 1160,
            children: constraints.maxWidth >= 800
                ? [
                    Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      spacing: 16,
                      children: [
                        Expanded(child: outcomesSection),
                        Expanded(child: routinesSection),
                      ],
                    ),
                  ]
                : [
                    outcomesSection,
                    const SizedBox(height: 18),
                    routinesSection,
                  ],
          ),
        );
      },
    );
  }
}

class _OutcomeCard extends StatelessWidget {
  const _OutcomeCard({super.key, required this.outcome, required this.onEdit});

  final OutcomeModel outcome;
  final VoidCallback? onEdit;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return ManagerCard(
      children: [
        Text(outcome.title, style: Theme.of(context).textTheme.titleMedium),
        Wrap(
          spacing: 8,
          runSpacing: 6,
          children: [
            ManagerBadge(
              outcome.status,
              color: switch (outcome.status) {
                'active' => theme.accent,
                'blocked' => theme.danger,
                'completed' => theme.success,
                'paused' => theme.warning,
                _ => null,
              },
            ),
            ManagerBadge('${outcome.taskIds.length} linked tasks'),
            ManagerBadge('${outcome.routineIds.length} linked routines'),
          ],
        ),
        Text(outcome.aim, style: TextStyle(color: theme.textSecondary)),
        if (outcome.needs.isNotEmpty)
          _OutcomeItems(label: 'Needs', values: outcome.needs),
        if (outcome.results.isNotEmpty)
          _OutcomeItems(label: 'Results', values: outcome.results),
        Align(
          alignment: Alignment.centerLeft,
          child: TextButton.icon(
            onPressed: onEdit,
            icon: const Icon(Icons.edit_outlined, size: 16),
            label: const Text('Edit outcome'),
          ),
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

class _RoutineCard extends StatelessWidget {
  const _RoutineCard({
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
    return ManagerCard(
      children: [
        Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: [
            Expanded(
              child: Text(
                routine.title,
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
            Tooltip(
              message: routine.enabled ? 'Disable routine' : 'Enable routine',
              child: Semantics(
                label: 'Schedule for ${routine.title}',
                child: Switch(
                  value: routine.enabled,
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
        Text(routine.prompt, style: TextStyle(color: theme.textSecondary)),
        Wrap(
          spacing: 8,
          runSpacing: 6,
          children: [
            ManagerBadge('Every ${routine.intervalMinutes} min'),
            ManagerBadge(managerAgentName(controller, routine.agentId)),
            if (outcome != null) ManagerBadge(outcome.title),
          ],
        ),
        Text(
          'Last run · ${managerTimestamp(context, routine.lastRunAt)}',
          style: theme.monospace,
        ),
        Text(
          'Next run · ${managerTimestamp(context, routine.nextRunAt)}',
          style: theme.monospace,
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
                          'Task created · ${result.task.title}',
                        );
                      }
                    }),
              icon: const Icon(Icons.play_arrow, size: 18),
              label: const Text('Run Now'),
            ),
            TextButton(
              onPressed: busy ? null : onEdit,
              child: const Text('Edit routine'),
            ),
          ],
        ),
        if (busy) const LinearProgressIndicator(),
      ],
    );
  }
}
