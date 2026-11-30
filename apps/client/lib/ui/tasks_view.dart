import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/workspace_manager.dart';

const _taskFilters = [
  'CREATED',
  'QUEUED',
  'RUNNING',
  'WAITING_APPROVAL',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
];

class TasksView extends StatefulWidget {
  const TasksView({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  State<TasksView> createState() => _TasksViewState();
}

class _TasksViewState extends State<TasksView> {
  String? _status;

  Future<void> _newTask() async {
    final controller = widget.controller;
    final agents = controller.agents;
    final outcomes = controller.outcomes;
    var agentId = controller.activeAgent?.id ?? agents.first.id;
    String? outcomeId;
    var title = '';
    var description = '';
    var priority = 'medium';
    var autoStart = true;
    int? maxAttempts;
    final task = await showManagerForm(
      context,
      controller: controller,
      title: 'New task',
      submitLabel: 'Create task',
      fields: (enabled) => [
        ManagerSelect(
          label: 'Agent',
          enabled: enabled,
          choices: {for (final agent in agents) agent.id: agent.name},
          initialValue: agentId,
          onSaved: (value) => agentId = value!,
        ),
        ManagerField(
          label: 'Title',
          enabled: enabled,
          onSaved: (value) => title = value,
        ),
        ManagerField(
          label: 'Description',
          enabled: enabled,
          lines: 3,
          onSaved: (value) => description = value,
        ),
        ManagerSelect(
          label: 'Priority',
          enabled: enabled,
          initialValue: priority,
          choices: const {
            'low': 'Low',
            'medium': 'Medium',
            'high': 'High',
            'urgent': 'Urgent',
          },
          onSaved: (value) => priority = value!,
        ),
        ManagerSelect(
          label: 'Outcome',
          enabled: enabled,
          optional: true,
          initialValue: outcomeId,
          choices: {for (final outcome in outcomes) outcome.id: outcome.title},
          onSaved: (value) => outcomeId = value,
        ),
        ManagerField(
          label: 'Max attempts',
          enabled: enabled,
          optional: true,
          hint: 'Defaults to 3',
          keyboardType: TextInputType.number,
          validator: (value) {
            if (value == null || value.isEmpty) return null;
            final attempts = int.tryParse(value, radix: 10);
            return attempts == null ||
                    attempts < 1 ||
                    attempts > 9007199254740991
                ? 'Enter a valid positive whole number of attempts.'
                : null;
          },
          onSaved: (value) => maxAttempts = int.tryParse(value, radix: 10),
        ),
        FormField<bool>(
          initialValue: autoStart,
          onSaved: (value) => autoStart = value!,
          builder: (field) => CheckboxListTile(
            contentPadding: EdgeInsets.zero,
            title: const Text('Start immediately'),
            value: field.value,
            onChanged: enabled ? field.didChange : null,
          ),
        ),
      ],
      submit: () => controller.createTask(
        agentId: agentId,
        title: title,
        description: description,
        priority: priority,
        outcomeId: outcomeId,
        autoStart: autoStart,
        maxAttempts: maxAttempts,
      ),
    );
    if (mounted && task != null && _status != null && task.status != _status) {
      setState(() => _status = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    return ListenableBuilder(
      listenable: controller,
      builder: (context, _) {
        final tasks = controller.tasks
            .where((task) => _status == null || task.status == _status)
            .toList();
        return ManagerPage(
          key: const PageStorageKey('tasks-view'),
          children: [
            ManagerHeader(
              title: 'Tasks',
              addLabel: 'New Task',
              onAdd: controller.agents.isEmpty ? null : _newTask,
              onRefresh: controller.loadingTasks
                  ? null
                  : controller.refreshTasks,
            ),
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: Wrap(
                spacing: 7,
                runSpacing: 4,
                children: [
                  for (final status in [null, ..._taskFilters])
                    FilterChip(
                      label: Text(status ?? 'All'),
                      selected: status == _status,
                      onSelected: (_) => setState(() => _status = status),
                    ),
                ],
              ),
            ),
            ManagerLoadState(
              loading: controller.loadingTasks,
              error: controller.taskError,
              emptyMessage: tasks.isEmpty
                  ? (_status == null ? 'No tasks yet.' : 'No matching tasks.')
                  : null,
            ),
            for (final task in tasks)
              _TaskCard(
                key: ValueKey(task.id),
                task: task,
                controller: controller,
              ),
          ],
        );
      },
    );
  }
}

class _TaskCard extends StatefulWidget {
  const _TaskCard({super.key, required this.task, required this.controller});

  final TaskModel task;
  final WorkspaceController controller;

  @override
  State<_TaskCard> createState() => _TaskCardState();
}

class _TaskCardState extends State<_TaskCard> {
  bool _showEvents = false;

  @override
  Widget build(BuildContext context) {
    final task = widget.task;
    final controller = widget.controller;
    final theme = EntraTheme.of(context);
    final busy = controller.isUpdatingTask(task.id);
    final canRetry =
        const {
          'FAILED',
          'CANCELLED',
          'WAITING_EXTERNAL',
        }.contains(task.status) &&
        task.attemptCount < task.maxAttempts;
    final canResume =
        task.status.startsWith('WAITING_') ||
        (const {'QUEUED', 'RETRYING'}.contains(task.status) &&
            task.attemptCount < task.maxAttempts);
    final canCancel = !const {
      'COMPLETED',
      'FAILED',
      'CANCELLED',
    }.contains(task.status);
    final outcome = controller.outcomes
        .where((outcome) => outcome.id == task.outcomeId)
        .firstOrNull;
    return ManagerCard(
      children: [
        Text(task.title, style: Theme.of(context).textTheme.titleMedium),
        Wrap(
          spacing: 8,
          runSpacing: 6,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            TaskStatusBadge(task.status),
            ManagerBadge(
              task.priority,
              color: switch (task.priority) {
                'urgent' => theme.danger,
                'high' => theme.warning,
                _ => null,
              },
            ),
            Text(
              '${task.attemptCount}/${task.maxAttempts} attempts',
              style: theme.monospace,
            ),
          ],
        ),
        if (task.description.isNotEmpty)
          Text(task.description, style: TextStyle(color: theme.textSecondary)),
        Wrap(
          spacing: 12,
          runSpacing: 4,
          children: [
            Text(
              managerAgentName(controller, task.agentId),
              style: theme.monospace,
            ),
            if (outcome != null) Text(outcome.title, style: theme.monospace),
          ],
        ),
        if (task.errorMessage case final message?)
          Text(message, style: TextStyle(color: theme.danger)),
        Wrap(
          spacing: 6,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            TextButton.icon(
              onPressed: () {
                setState(() => _showEvents = !_showEvents);
                if (_showEvents) controller.loadTaskEvents(task.id);
              },
              icon: Icon(_showEvents ? Icons.expand_less : Icons.expand_more),
              label: const Text('Timeline'),
            ),
            if (task.status == 'CREATED')
              OutlinedButton(
                onPressed: busy
                    ? null
                    : () => runManagerAction(
                        context,
                        () => controller.startTask(task.id),
                      ),
                child: const Text('Start'),
              ),
            if (canRetry)
              OutlinedButton(
                onPressed: busy
                    ? null
                    : () => runManagerAction(
                        context,
                        () => controller.retryTask(task.id),
                      ),
                child: const Text('Retry'),
              ),
            if (canResume)
              OutlinedButton(
                onPressed: busy
                    ? null
                    : () => runManagerAction(
                        context,
                        () => controller.resumeTask(task.id),
                      ),
                child: const Text('Resume'),
              ),
            if (canCancel)
              TextButton(
                onPressed: busy
                    ? null
                    : () => runManagerAction(
                        context,
                        () => controller.cancelTask(task.id),
                      ),
                child: const Text('Cancel'),
              ),
          ],
        ),
        if (busy) const LinearProgressIndicator(),
        if (_showEvents) _TaskTimeline(id: task.id, controller: controller),
      ],
    );
  }
}

class TaskStatusBadge extends StatelessWidget {
  const TaskStatusBadge(this.status, {super.key});

  final String status;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return ManagerBadge(
      status,
      color: switch (status) {
        'RUNNING' || 'RETRYING' => theme.accent,
        'COMPLETED' => theme.success,
        'FAILED' => theme.danger,
        _ when status.startsWith('WAITING_') => theme.warning,
        _ => null,
      },
    );
  }
}

class _TaskTimeline extends StatelessWidget {
  const _TaskTimeline({required this.id, required this.controller});

  final String id;
  final WorkspaceController controller;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final events = controller.taskEvents(id);
    final error = controller.taskEventsError(id);
    return DecoratedBox(
      decoration: theme.group(color: theme.bgSurfaceRaised),
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: 8,
          children: [
            const Text(
              'Task events',
              style: TextStyle(fontWeight: FontWeight.w600),
            ),
            ManagerLoadState(
              loading: controller.loadingTaskEvents(id),
              error: error,
              emptyMessage: events.isEmpty ? 'No events yet.' : null,
            ),
            if (error != null)
              TextButton(
                onPressed: () => controller.loadTaskEvents(id),
                child: const Text('Reload events'),
              ),
            for (final event in events) _TimelineEvent(event: event),
          ],
        ),
      ),
    );
  }
}

class _TimelineEvent extends StatelessWidget {
  const _TimelineEvent({required this.event});

  final TaskEventModel event;

  @override
  Widget build(BuildContext context) {
    final payload = event.payload;
    final task = payload['task'];
    final status = task is Map ? task['status'] : payload['status'];
    final detail = payload['message'] ?? payload['error'];
    final theme = EntraTheme.of(context);
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(right: 8, top: 6),
          child: Icon(Icons.circle, size: 6, color: theme.accent),
        ),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(event.type.replaceAll('_', ' ')),
              Text(
                '#${event.seq} · ${managerTimestamp(context, event.createdAt)}',
                style: theme.monospace,
              ),
              if (status is String) Text(status, style: theme.monospace),
              if (detail is String) Text(detail),
            ],
          ),
        ),
      ],
    );
  }
}
