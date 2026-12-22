import 'dart:async';
import 'dart:convert';

import 'package:entra_client/contracts/entra_contracts.g.dart';
import 'package:entra_client/l10n/app_strings.dart';
import 'package:entra_client/main.dart';
import 'package:entra_client/services/demo_entra_client.dart';
import 'package:entra_client/services/entra_api_client.dart';
import 'package:entra_client/state/workspace_controller.dart';
import 'package:entra_client/theme/entra_theme.dart';
import 'package:entra_client/ui/outcomes_view.dart';
import 'package:entra_client/ui/skills_view.dart';
import 'package:entra_client/ui/tasks_view.dart';
import 'package:entra_client/ui/widgets/workspace_manager.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

void main() {
  testWidgets('Tasks filter and perform lifecycle actions with a timeline', (
    tester,
  ) async {
    final client = _M4Client();
    final controller = await _mount(tester, client);
    await _tap(tester, find.byTooltip('Open context'));
    final panel = find.byKey(const ValueKey('workspace-context'));
    expect(_within(panel, 'Conversation tasks'), findsOneWidget);
    expect(_within(panel, 'Review release checks'), findsOneWidget);
    await _tap(tester, _within(panel, 'View tasks'));
    expect(find.byType(TasksView), findsOneWidget);
    expect(find.byType(ManagerSegment), findsNWidgets(11));

    await _tap(tester, _filter('FAILED'));
    expect(find.text('Review release checks'), findsNothing);
    final failed = _card('demo-task-preview');
    expect(_within(failed, '2/3 attempts'), findsOneWidget);
    expect(_within(failed, 'urgent'), findsOneWidget);
    await _tap(tester, _within(failed, 'Timeline'));
    expect(_within(failed, 'task updated'), findsOneWidget);
    expect(client.eventReads, ['demo-task-preview']);
    await _tap(tester, _within(failed, 'Retry'));
    expect(find.text('No matching tasks.'), findsOneWidget);
    expect(_task(controller, 'demo-task-preview').status, 'QUEUED');

    await _tap(tester, _filter('WAITING_APPROVAL'));
    await _tap(tester, _within(_card('demo-task-publish'), 'Resume'));
    expect(_task(controller, 'demo-task-publish').status, 'RUNNING');
    await _tap(tester, _filter('RUNNING'));
    await _tap(tester, _within(_card('demo-task-publish'), 'Cancel'));
    await _tap(tester, _filter('CANCELLED'));
    await _tap(tester, _within(_card('demo-task-publish'), 'Timeline'));
    expect(find.text('Resumed'), findsOneWidget);
    expect(find.text('Cancelled'), findsOneWidget);

    await _tap(tester, _filter('QUEUED'));
    await _tap(tester, find.text('New Task'));
    await _choose(tester, 'Agent', 'Build');
    await _enter(tester, 'Title', 'Inspect mobile layout');
    await _enter(tester, 'Description', 'Check narrow and wide layouts.');
    await _choose(tester, 'Priority', 'High');
    await _choose(tester, 'Outcome', 'Ship the workspace release');
    client.failTaskCreation = true;
    await _tap(tester, _dialogText('Create task'));
    expect(
      _dialogText('Could not create the task. Task queue unavailable.'),
      findsOneWidget,
    );
    expect(
      tester.widget<TextField>(_field('Title')).controller?.text,
      'Inspect mobile layout',
    );
    expect(_dialogText('Build'), findsOneWidget);
    expect(_dialogText('High'), findsOneWidget);
    client.failTaskCreation = false;
    await _tap(tester, _dialogText('Create task'));
    expect(find.byType(AlertDialog), findsNothing);
    final created = controller.tasks.singleWhere(
      (task) => task.title == 'Inspect mobile layout',
    );
    expect(created.agentId, 'build');
    expect(created.description, 'Check narrow and wide layouts.');
    expect(created.priority, 'high');
    expect(created.outcomeId, 'demo-release');
    expect(created.status, 'QUEUED');
    final card = _card(created.id);
    expect(_within(card, '0/3 attempts'), findsOneWidget);
    await _tap(tester, _within(card, 'Timeline'));
    expect(_within(card, 'Created'), findsOneWidget);
  });

  testWidgets('Create a draft and start it through the task HTTP API', (
    tester,
  ) async {
    final draft = {
      ..._taskJson,
      'title': 'Review the workspace',
      'status': 'CREATED',
      'maxAttempts': 5,
    };
    final started = {...draft, 'status': 'RUNNING', 'attemptCount': 1};
    final responses = _workspaceResponses()
      ..[('POST', '/api/tasks')] = {'task': draft}
      ..[('POST', '/api/tasks/id%2F%231/start')] = {'task': started};
    final fixture = _HttpFixture(responses, socket: _M4Socket());
    final controller = await _mount(tester, fixture.client);
    await _openTab(tester, 'Tasks');
    await _tap(tester, _filter('CREATED'));
    await _tap(tester, find.text('New Task'));
    final startImmediately = find.byType(CheckboxListTile);
    expect(tester.widget<CheckboxListTile>(startImmediately).value, isTrue);
    await _tap(tester, _dialogText('Start immediately'));
    await _enter(tester, 'Title', 'Review the workspace');
    await _enter(tester, 'Description', 'Check the task lifecycle.');
    await _enter(tester, 'Max attempts', '0');
    await _tap(tester, _dialogText('Create task'));
    expect(
      _dialogText('Enter a valid positive whole number of attempts.'),
      findsOneWidget,
    );
    await _enter(tester, 'Max attempts', '5');
    responses[('GET', '/api/tasks')] = {
      'tasks': [draft],
    };
    await _tap(tester, _dialogText('Create task'));
    expect(find.byType(AlertDialog), findsNothing);
    final create = fixture.requests.singleWhere((r) => r.method == 'POST');
    expect(create.url.path, '/base/api/tasks');
    expect(jsonDecode(create.body), {
      'agentId': 'agent',
      'title': 'Review the workspace',
      'description': 'Check the task lifecycle.',
      'priority': 'medium',
      'autoStart': false,
      'maxAttempts': 5,
    });
    expect(_task(controller, _id).status, 'CREATED');
    expect(_within(_card(_id), '0/5 attempts'), findsOneWidget);

    responses[('GET', '/api/tasks')] = {
      'tasks': [started],
    };
    await _tap(tester, _within(_card(_id), 'Start'));
    final start = fixture.requests.where((r) => r.method == 'POST').last;
    expect(start.url.path, '/base/api/tasks/id%2F%231/start');
    expect(jsonDecode(start.body), isEmpty);
    expect(_task(controller, _id).status, 'RUNNING');
    expect(find.text('No matching tasks.'), findsOneWidget);
    await _tap(tester, _filter('RUNNING'));
    expect(_within(_card(_id), '1/5 attempts'), findsOneWidget);
    expect(_within(_card(_id), 'Start'), findsNothing);
  });

  testWidgets('Skills filter, revise, validate, install and preview versions', (
    tester,
  ) async {
    final controller = await _mount(tester, DemoEntraClient());
    await _openTab(tester, 'Skills');
    await _tap(tester, _filter('user.global'));
    await _tap(tester, _card('demo-skill-release'));
    for (final label in [
      'Retrieved 12',
      'Loaded 9',
      'Used 8',
      'Succeeded 7',
      'Failed 1',
      'Modified 1',
    ]) {
      expect(
        _within(_skillDetail('demo-skill-release'), label),
        findsOneWidget,
      );
    }
    expect(find.text('Build triage'), findsNothing);
    await _tap(tester, _filter('agent.private'));
    final triage = _card('demo-skill-build');
    expect(_within(triage, 'Build triage'), findsOneWidget);
    expect(_within(triage, 'rejected'), findsOneWidget);
    await _tap(tester, _filter('project.shared'));
    expect(_within(_card('demo-skill-notes'), 'Release notes'), findsOneWidget);
    await _tap(
      tester,
      find.descendant(
        of: find.byKey(const ValueKey('skill-scope-filter')),
        matching: _filter('All'),
      ),
    );

    await _tap(tester, find.text('New Skill'));
    await _enter(tester, 'Slug', 'review-notes');
    await _enter(tester, 'Name', 'Review notes');
    await _enter(tester, 'Description', 'Review draft changes.');
    await _choose(tester, 'Scope', 'agent.private');
    await _enter(tester, 'Owner ID', 'build');
    await _enter(
      tester,
      'SKILL.md',
      '# Review notes\n\n## Instructions\nCheck screenshots.',
    );
    await _tap(tester, _dialogText('Create skill'));
    expect(find.byType(AlertDialog), findsNothing);
    final id = controller.skills
        .singleWhere((skill) => skill.slug == 'review-notes')
        .id;
    final card = _card(id);
    final details = _skillDetail(id);
    expect(_within(card, 'candidate'), findsOneWidget);

    await _tap(tester, _within(details, 'Edit skill'));
    await _enter(
      tester,
      'SKILL.md',
      '# Review notes\n\n## Instructions\nCheck contrast.',
    );
    await _tap(tester, _dialogText('Save skill'));
    expect(_within(details, 'Modified 1'), findsOneWidget);
    await _tap(tester, _within(details, 'Validate'));
    await _enter(tester, 'Sample prompt', 'Review contrast');
    await _enter(tester, 'Expected keyword', 'screenshots');
    await _tap(tester, _dialogText('Validate'));
    expect(_within(card, 'rejected'), findsOneWidget);
    expect(_dialogText('Validate Review notes'), findsOneWidget);
    expect(
      _dialogText('Validation failed. SKILL.md did not contain “screenshots”.'),
      findsOneWidget,
    );
    expect(
      tester.widget<TextField>(_field('Sample prompt')).controller!.text,
      'Review contrast',
    );
    expect(
      tester.widget<TextField>(_field('Expected keyword')).controller!.text,
      'screenshots',
    );
    await _enter(tester, 'Expected keyword', 'contrast');
    await _tap(tester, _dialogText('Validate'));
    expect(find.byType(AlertDialog), findsNothing);
    expect(_within(card, 'verified'), findsOneWidget);
    expect(find.textContaining('Validation passed.'), findsOneWidget);

    await _tap(
      tester,
      find.descendant(
        of: details,
        matching: find.byType(DropdownButton<String>),
      ),
    );
    await _tap(tester, find.text('Build').hitTestable().last);
    await _tap(tester, _within(details, 'Install'));
    expect(_within(details, 'Installed on Build'), findsOneWidget);
    expect(_within(details, 'Loaded 1'), findsOneWidget);
    await _tap(tester, _within(details, 'Versions'));
    final secondVersion = _within(details, 'Version 2');
    final firstVersion = _within(details, 'Version 1');
    expect(secondVersion, findsOneWidget);
    expect(firstVersion, findsOneWidget);
    final history = find.byKey(PageStorageKey('skill-versions-$id'));
    Finder versionBody(String text) => find.descendant(
      of: history,
      matching: find.textContaining(text, findRichText: true),
    );
    expect(versionBody('Check contrast.'), findsOneWidget);
    await _tap(tester, firstVersion);
    expect(versionBody('Check screenshots.'), findsOneWidget);
    await _tap(tester, _within(history, 'Restore as new version'));
    await _tap(
      tester,
      find.widgetWithText(FilledButton, 'Restore as new version'),
    );
    final restored = controller.skills.singleWhere((skill) => skill.id == id);
    expect(restored.currentVersion, 3);
    expect(restored.markdownContent, contains('Check screenshots.'));
    expect(restored.installedAgentIds, contains('build'));
  });

  testWidgets('Outcomes edit and routines schedule and create durable tasks', (
    tester,
  ) async {
    final client = DemoEntraClient();
    final controller = await _mount(tester, client);
    await _openTab(tester, 'Schedule');
    await _tap(tester, find.text('New Outcome'));
    await _enter(tester, 'Title', 'Review onboarding');
    await _enter(tester, 'Aim', 'Collect product feedback.');
    await _enter(tester, 'Needs', 'Mockup\n\n Feedback');
    await _enter(tester, 'Results', 'First draft');
    await _tap(tester, _dialogText('Create outcome'));
    final id = controller.outcomes
        .singleWhere((outcome) => outcome.title == 'Review onboarding')
        .id;
    final card = _card(id);
    expect(_within(card, 'Collect product feedback.'), findsOneWidget);
    expect(_within(card, '• Feedback'), findsOneWidget);
    await _tap(tester, _within(card, 'Edit outcome'));
    await _choose(tester, 'Status', 'blocked');
    await _enter(tester, 'Aim', 'Collect accessibility feedback.');
    await _enter(tester, 'Needs', '');
    await _enter(tester, 'Results', 'Review scheduled');
    await _tap(tester, _dialogText('Save outcome'));
    expect(_within(card, 'blocked'), findsOneWidget);
    expect(_within(card, 'Collect accessibility feedback.'), findsOneWidget);
    expect(_within(card, '• Review scheduled'), findsOneWidget);
    expect(_within(card, '• Feedback'), findsNothing);
    await _tap(tester, _filter('blocked'));
    expect(_card('demo-release'), findsNothing);

    await _tap(tester, find.text('New Routine'));
    await _choose(tester, 'Outcome', 'Review onboarding');
    await _enter(tester, 'Title', 'Review checklist');
    await _enter(tester, 'Prompt', 'Summarize feedback.');
    await _enter(tester, 'Interval (minutes)', '0');
    await _tap(tester, _dialogText('Create routine'));
    expect(
      _dialogText('Enter a whole number of minutes greater than zero.'),
      findsOneWidget,
    );
    await _enter(tester, 'Interval (minutes)', '45');
    await _tap(tester, _dialogText('Create routine'));
    final routineId = controller.routines
        .singleWhere((routine) => routine.title == 'Review checklist')
        .id;
    final routineCard = _card(routineId);
    Finder toggle() =>
        find.descendant(of: routineCard, matching: find.byType(Switch));
    expect(_within(card, '1 linked routines'), findsOneWidget);
    expect(_within(routineCard, 'Every 45 min'), findsOneWidget);
    expect(tester.widget<Switch>(toggle()).value, isTrue);
    await _tap(tester, toggle());
    expect(tester.widget<Switch>(toggle()).value, isFalse);
    expect(_within(routineCard, 'Next run · —'), findsOneWidget);
    await _tap(tester, _within(routineCard, 'Edit routine'));
    await _enter(tester, 'Interval (minutes)', '30');
    await _tap(tester, _dialogText('Save routine'));
    expect(_within(routineCard, 'Every 30 min'), findsOneWidget);
    await _tap(tester, toggle());
    expect(tester.widget<Switch>(toggle()).value, isTrue);
    expect(_within(routineCard, 'Next run · —'), findsNothing);
    await _tap(tester, _within(routineCard, 'Run Now'));
    expect(_within(card, '1 linked tasks'), findsOneWidget);
    expect(_within(routineCard, 'Last run · —'), findsNothing);
    final task = (await client.listTasks()).singleWhere(
      (task) => task.title == 'Review checklist',
    );
    expect(task.outcomeId, id);
    expect(task.description, 'Summarize feedback.');
    await _openTab(tester, 'Tasks');
    expect(_within(_card(task.id), 'Review checklist'), findsOneWidget);
  });

  for (final mode in [ThemeMode.light, ThemeMode.dark]) {
    testWidgets('New routine Outcome popup is readable in ${mode.name}', (
      tester,
    ) async {
      await _mount(tester, DemoEntraClient(), theme: mode);
      await _openTab(tester, 'Schedule');
      await _tap(tester, find.text('New Routine'));
      final outcome = _select('Outcome');
      final theme = EntraTheme.of(tester.element(outcome));
      final dropdown = tester.widget<DropdownButton<String>>(
        find.descendant(
          of: outcome,
          matching: find.byType(DropdownButton<String>),
        ),
      );
      expect(dropdown.dropdownColor, theme.bgSurfaceRaised);
      expect(_dialogText('None'), findsOneWidget);
      await _tap(tester, outcome);
      final option = find
          .descendant(
            of: find.byType(DropdownMenuItem<String>),
            matching: find.text('Ship the workspace release'),
          )
          .hitTestable();
      expect(option, findsOneWidget);
      expect(tester.widget<Text>(option).style?.color, theme.textPrimary);
      await _tap(tester, option);
      expect(_dialogText('Ship the workspace release'), findsOneWidget);
    });
  }

  for (final size in [const Size(390, 844), const Size(1280, 800)]) {
    for (final mode in [ThemeMode.light, ThemeMode.dark]) {
      testWidgets(
        'Views fit at ${size.width.toInt()}x${size.height.toInt()} in ${mode.name}',
        (tester) async {
          final controller = await _mount(
            tester,
            DemoEntraClient(),
            size: size,
            theme: mode,
          );
          await _openTab(tester, 'Tasks', size: size);
          expect(find.byType(TasksView), findsOneWidget);
          expect(
            Theme.of(tester.element(find.byType(TasksView))).brightness,
            mode == ThemeMode.dark ? Brightness.dark : Brightness.light,
          );
          await _tap(tester, find.text('New Task'));
          await _tap(tester, _dialogText('Cancel'));
          await _tap(tester, _within(_card('demo-task-checks'), 'Timeline'));
          expect(tester.takeException(), isNull);

          await _openTab(tester, 'Skills', size: size);
          expect(find.byType(SkillsView), findsOneWidget);
          await _tap(
            tester,
            size.width < 840
                ? find.byTooltip('New Skill')
                : find.text('New Skill'),
          );
          await _tap(tester, _dialogText('Cancel'));
          await _tap(tester, _filter('user.global'));
          await _tap(tester, _card('demo-skill-release'));
          final detail = _skillDetail('demo-skill-release');
          await _tap(tester, _within(detail, 'Versions'));
          expect(_within(detail, 'Version 1'), findsOneWidget);
          if (size.width < 840) {
            await _tap(
              tester,
              find.descendant(of: detail, matching: find.byTooltip('Close')),
            );
          }
          expect(tester.takeException(), isNull);

          await _openTab(tester, 'Schedule', size: size);
          expect(find.byType(OutcomesView), findsOneWidget);
          await _tap(tester, find.text('New Outcome'));
          await _tap(tester, _dialogText('Cancel'));
          await _tap(tester, find.text('New Routine'));
          await _tap(tester, _dialogText('Cancel'));
          expect(tester.takeException(), isNull);
          expect(controller.activeTab, WorkspaceTab.outcomes);
        },
      );
    }
  }

  test(
    'Task list ignores stale reads and refreshes on WebSocket updates',
    () async {
      final client = _M4Client();
      final controller = WorkspaceController(
        client,
        initialLocale: AppLocale.en,
        isDemo: true,
      );
      addTearDown(controller.dispose);
      await controller.start();
      final old = Completer<List<TaskModel>>();
      final current = Completer<List<TaskModel>>();
      client.pendingTaskReads.addAll([old, current]);
      final first = controller.refreshTasks();
      final second = controller.refreshTasks();
      current.complete(await client.listTasks());
      await second;
      old.completeError(const EntraApiException('Stale request failure'));
      await first;
      expect(controller.tasks, isNotEmpty);
      expect(controller.taskError, isNull);
      expect(controller.loadingTasks, isFalse);

      final task = await client.createTask(
        agentId: 'code',
        title: 'Created by another client',
        description: 'The WebSocket event invalidates the task list.',
        autoStart: false,
        maxAttempts: 2,
      );
      await Future<void>.delayed(Duration.zero);
      expect(_task(controller, task.id).title, 'Created by another client');
      expect(_task(controller, task.id).status, 'CREATED');
      expect(_task(controller, task.id).maxAttempts, 2);
      await controller.loadTaskEvents(task.id);
      await client.startTask(task.id);
      await Future<void>.delayed(Duration.zero);
      expect(_task(controller, task.id).status, 'RUNNING');
      expect(_task(controller, task.id).attemptCount, 1);
      expect(controller.taskEvents(task.id).last.payload['message'], 'Started');
      await client.cancelTask(task.id);
      await Future<void>.delayed(Duration.zero);
      expect(_task(controller, task.id).status, 'CANCELLED');
      expect(
        controller.taskEvents(task.id).last.payload['message'],
        'Cancelled',
      );
    },
  );

  test('WebSocket resource events refresh the workspace controller', () async {
    final socket = _M4Socket();
    final responses = _workspaceResponses();
    final fixture = _HttpFixture(responses, socket: socket);
    final controller = WorkspaceController(
      fixture.client,
      initialLocale: AppLocale.en,
      isDemo: true,
    );
    addTearDown(controller.dispose);
    await controller.start();
    expect(controller.skills, isEmpty);
    expect(controller.outcomes, isEmpty);
    expect(controller.routines, isEmpty);
    expect(controller.tasks, isEmpty);

    responses[('GET', '/api/skills')] = {
      'skills': [
        {..._skillJson, 'name': 'Updated skill'},
      ],
    };
    responses[('GET', '/api/outcomes')] = {
      'outcomes': [
        {..._outcomeJson, 'title': 'Updated outcome'},
      ],
    };
    responses[('GET', '/api/routines')] = {
      'routines': [
        {..._routineJson, 'intervalMinutes': 45},
      ],
    };
    responses[('GET', '/api/tasks')] = {
      'tasks': [
        {..._taskJson, 'status': 'COMPLETED', 'reviewPending': true},
      ],
    };
    socket.send(1, 'skill_updated');
    socket.send(2, 'outcome_updated');
    socket.send(3, 'routine_updated');
    socket.send(4, 'task_updated');
    await Future<void>.delayed(Duration.zero);

    expect(controller.skills.single.name, 'Updated skill');
    expect(controller.outcomes.single.title, 'Updated outcome');
    expect(controller.routines.single.intervalMinutes, 45);
    expect(controller.routines.single.outcomeId, isNull);
    expect(controller.tasks.single.status, 'COMPLETED');
    expect(matchesTaskStatus('COMPLETED', controller.tasks.single), isFalse);
    expect(matchesTaskStatus('PAUSED', controller.tasks.single), isTrue);
    expect(controller.lastSeq, 4);
  });

  group('M4 HTTP envelopes', () {
    test(
      'Tasks use the exact filters, methods, paths, and response keys',
      () async {
        final fixture = _HttpFixture({
          ('GET', '/api/tasks'): {
            'tasks': [_taskJson],
          },
          ('POST', '/api/tasks'): {'task': _taskJson},
          ('POST', '/api/tasks/id%2F%231/retry'): {
            'task': {..._taskJson, 'status': 'QUEUED'},
          },
          ('POST', '/api/tasks/id%2F%231/cancel'): {
            'task': {..._taskJson, 'status': 'CANCELLED'},
          },
          ('POST', '/api/tasks/id%2F%231/resume'): {
            'task': {..._taskJson, 'status': 'RUNNING'},
          },
          ('GET', '/api/tasks/id%2F%231/events'): {
            'events': [
              {
                'id': 'event-1',
                'seq': 3,
                'taskId': _id,
                'type': 'task_updated',
                'payload': {'status': 'QUEUED'},
                'createdAt': _time,
              },
            ],
          },
        });
        final client = fixture.client;
        expect(
          (await client.listTasks(
            status: 'WAITING_APPROVAL',
            agentId: 'agent/北 & 1',
          )).single.id,
          _id,
        );
        expect(fixture.last.url.queryParameters, {
          'status': 'WAITING_APPROVAL',
          'agentId': 'agent/北 & 1',
        });
        await client.listTasks();
        expect(fixture.last.url.hasQuery, isFalse);
        expect(
          (await client.createTask(
            agentId: 'agent',
            title: 'Task',
            description: 'Description',
          )).id,
          _id,
        );
        expect(fixture.body, {
          'agentId': 'agent',
          'title': 'Task',
          'description': 'Description',
          'autoStart': false,
        });
        await client.createTask(
          agentId: 'agent',
          title: 'Task',
          description: 'Description',
          priority: 'urgent',
          outcomeId: 'outcome',
          conversationId: 'chat',
          autoStart: true,
          maxAttempts: 4,
        );
        expect(fixture.body, {
          'agentId': 'agent',
          'title': 'Task',
          'description': 'Description',
          'priority': 'urgent',
          'outcomeId': 'outcome',
          'conversationId': 'chat',
          'autoStart': true,
          'maxAttempts': 4,
        });
        expect((await client.retryTask(_id)).status, 'QUEUED');
        expect((await client.cancelTask(_id)).status, 'CANCELLED');
        expect((await client.resumeTask(_id)).status, 'RUNNING');
        final event = (await client.listTaskEvents(_id)).single;
        expect(event.taskId, _id);
        expect(event.seq, 3);
        expect(event.payload, {'status': 'QUEUED'});
      },
    );

    test('Skills decode metrics, validation and skill versions', () async {
      final fixture = _HttpFixture({
        ('GET', '/api/skills'): {
          'skills': [_skillJson],
        },
        ('POST', '/api/skills'): {'skill': _skillJson},
        ('POST', '/api/skills/id%2F%231/validate'): {
          'skill': {..._skillJson, 'validationStatus': 'rejected'},
          'passed': false,
          'details': 'Keyword missing',
        },
        ('POST', '/api/skills/id%2F%231/install'): {
          'skill': {
            ..._skillJson,
            'installedAgentIds': ['agent'],
          },
        },
        ('GET', '/api/skills/id%2F%231/versions'): {
          'versions': [
            {
              'id': 'v1',
              'skillId': _id,
              'version': 1,
              'markdownContent': '# Skill',
              'validationStatus': 'candidate',
              'createdAt': _time,
            },
          ],
        },
      });
      final client = fixture.client;
      final skills = await client.listSkills(
        scope: 'project.shared',
        ownerId: 'proj/北 & 1',
      );
      expect(skills.single.metrics.retrievedCount, 7);
      expect(fixture.last.url.queryParameters, {
        'scope': 'project.shared',
        'ownerId': 'proj/北 & 1',
      });
      await client.listSkills();
      expect(fixture.last.url.hasQuery, isFalse);
      expect(
        (await client.createSkill(
          slug: 'skill',
          name: 'Skill',
          description: 'Description',
          scope: 'user.global',
          ownerId: 'user',
          markdownContent: '# Skill',
          sourceTaskId: _id,
        )).slug,
        'skill',
      );
      expect(fixture.body, {
        'slug': 'skill',
        'name': 'Skill',
        'description': 'Description',
        'scope': 'user.global',
        'ownerId': 'user',
        'markdownContent': '# Skill',
        'sourceTaskId': _id,
      });
      final result = await client.validateSkill(
        _id,
        samplePrompt: 'Review this',
        expectedKeyword: 'keyword',
      );
      expect(result.passed, isFalse);
      expect(result.details, 'Keyword missing');
      expect(result.skill.validationStatus, 'rejected');
      expect(fixture.body, {
        'samplePrompt': 'Review this',
        'expectedKeyword': 'keyword',
      });
      await client.validateSkill(_id);
      expect(fixture.body, isEmpty);
      expect(
        (await client.installSkill(_id, agentId: 'agent')).installedAgentIds,
        ['agent'],
      );
      expect(fixture.body, {'agentId': 'agent'});
      final version = (await client.listSkillVersions(_id)).single;
      expect(
        (
          version.id,
          version.skillId,
          version.version,
          version.markdownContent,
          version.validationStatus,
          version.createdAt,
        ),
        ('v1', _id, 1, '# Skill', 'candidate', _time),
      );
    });

    test(
      'Outcomes and routines use exact PATCH bodies and trigger envelope',
      () async {
        final fixture = _HttpFixture({
          ('GET', '/api/outcomes'): {
            'outcomes': [_outcomeJson],
          },
          ('POST', '/api/outcomes'): {'outcome': _outcomeJson},
          ('PATCH', '/api/outcomes/id%2F%231'): {
            'outcome': {..._outcomeJson, 'status': 'paused'},
          },
          ('GET', '/api/routines'): {
            'routines': [_routineJson],
          },
          ('POST', '/api/routines'): {'routine': _routineJson},
          ('PATCH', '/api/routines/id%2F%231'): {
            'routine': {..._routineJson, 'enabled': false},
          },
          ('POST', '/api/routines/id%2F%231/trigger'): {
            'task': _taskJson,
            'routine': _routineJson,
          },
        });
        final client = fixture.client;
        expect((await client.listOutcomes()).single.id, _id);
        expect(
          (await client.createOutcome(
            ownerId: 'user',
            title: 'Outcome',
            aim: 'Aim',
            needs: ['Need'],
            results: ['Result'],
          )).id,
          _id,
        );
        expect(fixture.body, {
          'ownerId': 'user',
          'title': 'Outcome',
          'aim': 'Aim',
          'needs': ['Need'],
          'results': ['Result'],
        });
        await client.createOutcome(title: 'Outcome', aim: 'Aim');
        expect(fixture.body, {'title': 'Outcome', 'aim': 'Aim'});
        expect(
          (await client.updateOutcome(
            _id,
            title: 'Updated',
            aim: 'New aim',
            status: 'paused',
            needs: [],
            results: ['Result'],
            routineIds: ['routine'],
            taskIds: ['task'],
          )).status,
          'paused',
        );
        expect(fixture.body, {
          'title': 'Updated',
          'aim': 'New aim',
          'status': 'paused',
          'needs': [],
          'results': ['Result'],
          'routineIds': ['routine'],
          'taskIds': ['task'],
        });
        await client.updateOutcome(_id, results: []);
        expect(fixture.body, {'results': []});
        expect((await client.listRoutines()).single.intervalMinutes, 15);
        expect(
          (await client.createRoutine(
            agentId: 'agent',
            outcomeId: 'outcome',
            title: 'Routine',
            prompt: 'Prompt',
            intervalMinutes: 15,
          )).enabled,
          isTrue,
        );
        expect(fixture.body, {
          'agentId': 'agent',
          'outcomeId': 'outcome',
          'title': 'Routine',
          'prompt': 'Prompt',
          'intervalMinutes': 15,
          'enabled': true,
        });
        await client.createRoutine(
          agentId: 'agent',
          title: 'Routine',
          prompt: 'Prompt',
          intervalMinutes: 15,
          enabled: false,
        );
        expect(fixture.body, {
          'agentId': 'agent',
          'title': 'Routine',
          'prompt': 'Prompt',
          'intervalMinutes': 15,
          'enabled': false,
        });
        expect(
          (await client.updateRoutine(
            _id,
            title: 'New routine',
            prompt: 'New prompt',
            intervalMinutes: 30,
            enabled: false,
          )).enabled,
          isFalse,
        );
        expect(fixture.body, {
          'title': 'New routine',
          'prompt': 'New prompt',
          'intervalMinutes': 30,
          'enabled': false,
        });
        await client.updateRoutine(_id, enabled: true);
        expect(fixture.body, {'enabled': true});
        final result = await client.triggerRoutine(_id);
        expect(result.task.title, 'Task');
        expect(result.routine.title, 'Routine');
      },
    );
  });
}

Finder _card(String id) => find.byKey(ValueKey(id));
Finder _filter(String label) => find.descendant(
  of: find.byType(ManagerSegment),
  matching: find.text(label),
);
Finder _within(Finder parent, String text) =>
    find.descendant(of: parent, matching: find.text(text));
Finder _dialogText(String text, {bool richText = false}) => find.descendant(
  of: find.byType(AlertDialog),
  matching: richText
      ? find.textContaining(text, findRichText: true)
      : find.text(text),
);

Finder _skillDetail(String id) => find.byKey(ValueKey('skill-detail-$id'));

Finder _field(String label) => find.byWidgetPredicate(
  (widget) => widget is TextField && widget.decoration?.labelText == label,
);

Finder _select(String label) => find.byWidgetPredicate(
  (widget) =>
      widget is DropdownButtonFormField<String> &&
      widget.decoration.labelText == label,
);

Future<void> _enter(WidgetTester tester, String label, String text) async {
  final field = _field(label);
  await tester.ensureVisible(field);
  await tester.pump();
  await tester.enterText(field, text);
  await tester.pump();
}

Future<void> _choose(WidgetTester tester, String label, String option) async {
  await _tap(tester, _select(label));
  await _tap(tester, find.text(option).hitTestable().last);
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.tap(finder);
  await tester.pumpAndSettle();
}

Future<WorkspaceController> _mount(
  WidgetTester tester,
  EntraClient client, {
  Size size = const Size(1280, 800),
  ThemeMode theme = ThemeMode.dark,
}) async {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = size;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final controller = WorkspaceController(
    client,
    initialLocale: AppLocale.en,
    isDemo: true,
  )..setThemeMode(theme);
  await tester.pumpWidget(EntraApp(controller: controller));
  await tester.pumpAndSettle();
  return controller;
}

Future<void> _openTab(
  WidgetTester tester,
  String name, {
  Size size = const Size(1280, 800),
}) async {
  final tab = WorkspaceTab.values.singleWhere((tab) => tab.label == name);
  final mobile = size.width < 840;
  if (mobile) {
    const mobileList = ValueKey('workspace-mobile-list');
    for (
      var step = 0;
      step < 2 && find.byKey(mobileList).evaluate().isEmpty;
      step++
    ) {
      await _tap(
        tester,
        find.byKey(const ValueKey('workspace-mobile-page-back')),
      );
    }
    if (tab == WorkspaceTab.chat) return;
    await _tap(tester, find.byTooltip('Open navigation'));
    if (tab == WorkspaceTab.outcomes) {
      await _tap(tester, find.byKey(const ValueKey('drawer-outcomes')));
      return;
    }
    await _tap(tester, find.byKey(const ValueKey('drawer-settings')));
    if (tab == WorkspaceTab.settings) return;
    final section = tab == WorkspaceTab.providers ? 'runners' : tab.name;
    await _tap(tester, find.byKey(ValueKey('settings-link-$section')));
    return;
  } else if (tab == WorkspaceTab.skills || tab == WorkspaceTab.dream) {
    await _tap(tester, find.byKey(const ValueKey('rail-memory')));
  } else if (tab == WorkspaceTab.providers) {
    await _tap(tester, find.byKey(const ValueKey('rail-devices')));
  }
  await _tap(tester, find.byKey(ValueKey('rail-${tab.name}')).hitTestable());
}

TaskModel _task(WorkspaceController controller, String id) =>
    controller.tasks.singleWhere((task) => task.id == id);

class _M4Client extends DemoEntraClient {
  bool failTaskCreation = false;
  final eventReads = <String>[];
  final pendingTaskReads = <Completer<List<TaskModel>>>[];

  @override
  Future<List<TaskModel>> listTasks({String? status, String? agentId}) =>
      pendingTaskReads.isEmpty
      ? super.listTasks(status: status, agentId: agentId)
      : pendingTaskReads.removeAt(0).future;

  @override
  Future<TaskModel> createTask({
    required String agentId,
    required String title,
    required String description,
    String? priority,
    String? outcomeId,
    String? conversationId,
    bool autoStart = false,
    int? maxAttempts,
  }) async {
    if (failTaskCreation) {
      throw const EntraApiException('Task queue unavailable.', statusCode: 503);
    }
    return super.createTask(
      agentId: agentId,
      title: title,
      description: description,
      priority: priority,
      outcomeId: outcomeId,
      conversationId: conversationId,
      autoStart: autoStart,
      maxAttempts: maxAttempts,
    );
  }

  @override
  Future<List<TaskEventModel>> listTaskEvents(String id) {
    eventReads.add(id);
    return super.listTaskEvents(id);
  }
}

const _id = 'id/#1';
const _time = '2026-11-28T12:00:00Z';
const _taskJson = {
  'id': _id,
  'agentId': 'agent',
  'title': 'Task',
  'description': 'Description',
  'status': 'QUEUED',
  'attemptCount': 0,
  'createdAt': _time,
  'updatedAt': _time,
};
const _skillJson = {
  'id': _id,
  'slug': 'skill',
  'name': 'Skill',
  'description': 'Description',
  'scope': 'user.global',
  'ownerId': 'user',
  'currentVersion': 1,
  'validationStatus': 'candidate',
  'markdownContent': '# Skill',
  'metrics': {'retrievedCount': 7},
  'updatedAt': _time,
};
const _outcomeJson = {
  'id': _id,
  'ownerId': 'user',
  'title': 'Outcome',
  'aim': 'Aim',
  'status': 'active',
  'updatedAt': _time,
};
const _routineJson = {
  'id': _id,
  'agentId': 'agent',
  'title': 'Routine',
  'prompt': 'Prompt',
  'intervalMinutes': 15,
  'enabled': true,
  'createdAt': _time,
};

Map<(String, String), Object> _workspaceResponses() => {
  ('GET', '/health'): <String, Object>{},
  ('GET', '/api/providers'): {'providers': []},
  ('GET', '/api/agents'): {
    'agents': [
      {'id': 'agent', 'name': 'Agent', 'providerId': 'provider'},
    ],
  },
  ('GET', '/api/conversations'): {'conversations': []},
  ('GET', '/api/memories'): {'memories': []},
  ('GET', '/api/tasks'): {'tasks': []},
  ('GET', '/api/skills'): {'skills': []},
  ('GET', '/api/outcomes'): {'outcomes': []},
  ('GET', '/api/routines'): {'routines': []},
};

class _HttpFixture {
  _HttpFixture(Map<(String, String), Object> responses, {_M4Socket? socket}) {
    client = HttpEntraApiClient(
      baseUrl: Uri.parse('https://entra.example/base'),
      bearerToken: 'm4-token',
      connectSocket: socket == null ? null : (_) => socket,
      httpClient: MockClient((request) async {
        requests.add(request);
        expect(request.headers['authorization'], 'Bearer m4-token');
        expect(request.url.path, startsWith('/base/'));
        final route = (
          request.method,
          request.url.path.substring('/base'.length),
        );
        final response = responses[route];
        if (response == null) throw StateError('Unexpected request $route');
        return http.Response.bytes(utf8.encode(jsonEncode(response)), 200);
      }),
    );
    addTearDown(client.dispose);
  }

  late final HttpEntraApiClient client;
  final requests = <http.Request>[];
  http.Request get last => requests.last;
  Object? get body => jsonDecode(last.body);
}

class _M4Socket implements WebSocketChannel {
  final _frames = StreamController<String>();

  void send(int seq, String type) => _frames.add(
    jsonEncode({
      'event': {
        'seq': seq,
        'id': 'event-$seq',
        'type': type,
        'payload': <String, Object>{},
        'createdAt': _time,
      },
    }),
  );

  @override
  Future<void> get ready async {}

  @override
  Stream<String> get stream => _frames.stream;

  @override
  WebSocketSink get sink => _M4SocketSink(_frames);

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _M4SocketSink implements WebSocketSink {
  _M4SocketSink(this._frames);

  final StreamController<String> _frames;

  @override
  Future<void> close([int? closeCode, String? closeReason]) => _frames.close();

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
