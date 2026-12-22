import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'skills_view.dart';
import 'widgets/entra_brand.dart';
import 'widgets/v3_workspace.dart';
import 'widgets/workspace_manager.dart';

const _taskFilters = [
  'CREATED',
  'QUEUED',
  'RETRYING',
  'WAITING_APPROVAL',
  'WAITING_EXTERNAL',
  'FAILED',
  'CANCELLED',
];

bool matchesTaskStatus(String? filter, TaskModel task) {
  final status = task.reviewPending ? 'FOR_REVIEW' : task.status;
  return switch (filter) {
    null => true,
    'RUNNING' => const {'RUNNING', 'RETRYING'}.contains(status),
    'PAUSED' => status.startsWith('WAITING_') || status == 'FOR_REVIEW',
    _ => status == filter,
  };
}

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
      title: context.l10n(UiText.newTaskTitle),
      submitLabel: context.l10n(UiText.createTask),
      fields: (enabled) => [
        ManagerSelect(
          label: context.l10n(UiText.agent),
          enabled: enabled,
          choices: {for (final agent in agents) agent.id: agent.name},
          initialValue: agentId,
          onSaved: (value) => agentId = value!,
        ),
        ManagerField(
          label: context.l10n(UiText.title),
          enabled: enabled,
          onSaved: (value) => title = value,
        ),
        ManagerField(
          label: context.l10n(UiText.description),
          enabled: enabled,
          lines: 3,
          onSaved: (value) => description = value,
        ),
        ManagerSelect(
          label: context.l10n(UiText.priority),
          enabled: enabled,
          initialValue: priority,
          choices: {
            'low': context.l10n(UiText.low),
            'medium': context.l10n(UiText.medium),
            'high': context.l10n(UiText.high),
            'urgent': context.l10n(UiText.urgent),
          },
          onSaved: (value) => priority = value!,
        ),
        ManagerSelect(
          label: context.l10n(UiText.outcome),
          enabled: enabled,
          optional: true,
          initialValue: outcomeId,
          choices: {for (final outcome in outcomes) outcome.id: outcome.title},
          onSaved: (value) => outcomeId = value,
        ),
        ManagerField(
          label: context.l10n(UiText.maxAttempts),
          enabled: enabled,
          optional: true,
          hint: context.l10n(UiText.defaultAttempts),
          keyboardType: TextInputType.number,
          validator: (value) {
            if (value == null || value.isEmpty) return null;
            final attempts = int.tryParse(value, radix: 10);
            return attempts == null ||
                    attempts < 1 ||
                    attempts > 9007199254740991
                ? context.l10n(UiText.invalidAttempts)
                : null;
          },
          onSaved: (value) => maxAttempts = int.tryParse(value, radix: 10),
        ),
        FormField<bool>(
          initialValue: autoStart,
          onSaved: (value) => autoStart = value!,
          builder: (field) => CheckboxListTile(
            contentPadding: EdgeInsets.zero,
            title: Text(context.l10n(UiText.startImmediately)),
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
    if (mounted && task != null && !matchesTaskStatus(_status, task)) {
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
            .where((task) => matchesTaskStatus(_status, task))
            .toList();
        return LayoutBuilder(
          builder: (context, constraints) {
            final desktop = MediaQuery.sizeOf(context).width >= 840;
            final headerFilters = desktop && constraints.maxWidth >= 790;
            final primary = ManagerSegmentedControl<String?>(
              segments: {
                null: context.l10n(UiText.all),
                'RUNNING': context.l10n.code('RUNNING'),
                'COMPLETED': context.l10n.code('COMPLETED'),
                'PAUSED': context.l10n(UiText.pausedTasks),
              },
              value: _status,
              onChanged: (status) => setState(() => _status = status),
            );
            final add = FilledButton.icon(
              onPressed: controller.agents.isEmpty ? null : _newTask,
              icon: const Icon(Icons.add, size: 15),
              label: Text(context.l10n(UiText.newTask)),
            );
            final refresh = IconButton(
              tooltip: context.l10n(UiText.refresh),
              onPressed: controller.loadingTasks
                  ? null
                  : controller.refreshTasks,
              icon: const Icon(Icons.refresh, size: 17),
            );
            return Column(
              children: [
                if (desktop)
                  V3PageHeader(
                    key: const ValueKey('tasks-header'),
                    title: context.l10n(UiText.inProgressTasks),
                    actions: [if (headerFilters) primary, refresh, add],
                  ),
                Expanded(
                  child: ManagerPage(
                    key: const PageStorageKey('tasks-view'),
                    width: 780,
                    top: 14,
                    children: [
                      if (!desktop)
                        Align(
                          alignment: Alignment.centerRight,
                          child: Wrap(spacing: 6, children: [refresh, add]),
                        ),
                      if (!headerFilters) primary,
                      ManagerSegmentedControl<String?>(
                        segments: {
                          for (final status in _taskFilters)
                            status: context.l10n.code(status),
                        },
                        value: _status,
                        onChanged: (status) => setState(() => _status = status),
                      ),
                      const SizedBox(height: 12),
                      ManagerLoadState(
                        loading: controller.loadingTasks,
                        error: controller.taskError,
                        emptyMessage: tasks.isEmpty
                            ? context.l10n(
                                _status == null
                                    ? UiText.noTasks
                                    : UiText.noMatchingTasks,
                              )
                            : null,
                      ),
                      for (final task in tasks)
                        _TaskCard(
                          key: ValueKey(task.id),
                          task: task,
                          controller: controller,
                        ),
                    ],
                  ),
                ),
              ],
            );
          },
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
    final canCancel = task.reviewPending || !const {
      'COMPLETED',
      'FAILED',
      'CANCELLED',
    }.contains(task.status);
    final outcome = controller.outcomes
        .where((outcome) => outcome.id == task.outcomeId)
        .firstOrNull;
    return ManagerCard(
      children: [
        Row(
          spacing: 10,
          children: [
            AgentAvatar(agentId: task.agentId, size: 28, showBadge: false),
            Expanded(child: Text(task.title, style: theme.heading)),
          ],
        ),
        Wrap(
          spacing: 8,
          runSpacing: 6,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            TaskStatusBadge(task.reviewPending ? 'FOR_REVIEW' : task.status),
            ManagerBadge(
              context.l10n.code(task.priority),
              color: switch (task.priority) {
                'urgent' => theme.danger,
                'high' => theme.warning,
                _ => null,
              },
            ),
            Text(
              context.l10n(UiText.attempts, [
                task.attemptCount,
                task.maxAttempts,
              ]),
              style: theme.meta,
            ),
          ],
        ),
        if (task.description.isNotEmpty)
          Text(task.description, style: TextStyle(color: theme.textSecondary)),
        Wrap(
          spacing: 12,
          runSpacing: 4,
          children: [
            Text(managerAgentName(controller, task.agentId), style: theme.meta),
            if (outcome != null) Text(outcome.title, style: theme.meta),
          ],
        ),
        if (task.errorMessage case final message?)
          Text(
            context.l10n.error(message),
            style: TextStyle(color: theme.danger),
          ),
        Wrap(
          spacing: 6,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            OutlinedButton.icon(
              onPressed: () {
                setState(() => _showEvents = !_showEvents);
                if (_showEvents) controller.loadTaskEvents(task.id);
              },
              icon: Icon(_showEvents ? Icons.expand_less : Icons.expand_more),
              label: Text(context.l10n(UiText.timeline)),
            ),
            if (controller.hasCollaboration && task.conversationId != null)
              OutlinedButton(
                onPressed: () =>
                    controller.openLinkedConversation(task.conversationId!),
                child: Text(context.l10n(UiText.openTaskThread)),
              ),
            if (task.status == 'CREATED')
              OutlinedButton(
                onPressed: busy
                    ? null
                    : () => runManagerAction(
                        context,
                        () => controller.startTask(task.id),
                      ),
                child: Text(context.l10n(UiText.start)),
              ),
            if (!task.reviewPending &&
                task.status == 'COMPLETED' &&
                task.description.trim().isNotEmpty)
              OutlinedButton.icon(
                onPressed: () => showSkillDraft(
                  context,
                  controller,
                  title: task.title,
                  content: task.description,
                  sourceTask: task,
                ),
                icon: const Icon(Icons.auto_awesome_outlined, size: 15),
                label: Text(context.l10n(UiText.saveAsSkill)),
              ),
            if (canRetry)
              OutlinedButton(
                onPressed: busy
                    ? null
                    : () => runManagerAction(
                        context,
                        () => controller.retryTask(task.id),
                      ),
                child: Text(context.l10n(UiText.retry)),
              ),
            if (canResume)
              OutlinedButton(
                onPressed: busy
                    ? null
                    : () => runManagerAction(
                        context,
                        () => controller.resumeTask(task.id),
                      ),
                child: Text(context.l10n(UiText.resume)),
              ),
            if (canCancel)
              OutlinedButton(
                onPressed: busy
                    ? null
                    : () => runManagerAction(
                        context,
                        () => controller.cancelTask(task.id),
                      ),
                child: Text(context.l10n(UiText.cancel)),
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
    return EntraStatusPill(switch (status) {
      'RUNNING' || 'RETRYING' => AgentPresence.working,
      'COMPLETED' => AgentPresence.done,
      'FAILED' => AgentPresence.error,
      'FOR_REVIEW' => AgentPresence.waiting,
      _ when status.startsWith('WAITING_') => AgentPresence.waiting,
      _ => AgentPresence.idle,
    }, label: context.l10n.code(status));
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
            Text(
              context.l10n(UiText.taskEvents),
              style: TextStyle(fontWeight: FontWeight.w600),
            ),
            ManagerLoadState(
              loading: controller.loadingTaskEvents(id),
              error: error,
              emptyMessage: events.isEmpty
                  ? context.l10n(UiText.noEvents)
                  : null,
            ),
            if (error != null)
              TextButton(
                onPressed: () => controller.loadTaskEvents(id),
                child: Text(context.l10n(UiText.reloadEvents)),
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
              Text(context.l10n.code(event.type.replaceAll('_', ' '))),
              Text(
                '#${event.seq} · ${managerTimestamp(context, event.createdAt)}',
                style: theme.meta,
              ),
              if (status is String)
                Text(context.l10n.code(status), style: theme.meta),
              if (detail is String)
                Text(context.l10n.code(context.l10n.error(detail))),
            ],
          ),
        ),
      ],
    );
  }
}
