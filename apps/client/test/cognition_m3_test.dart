import 'dart:async';
import 'dart:convert';

import 'package:entra_client/contracts/entra_contracts.g.dart';
import 'package:entra_client/l10n/app_strings.dart';
import 'package:entra_client/main.dart';
import 'package:entra_client/services/demo_entra_client.dart';
import 'package:entra_client/services/entra_api_client.dart';
import 'package:entra_client/state/workspace_controller.dart';
import 'package:entra_client/ui/dream_view.dart';
import 'package:entra_client/ui/memory_view.dart';
import 'package:entra_client/ui/widgets/workspace_manager.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _time = '2026-11-14T12:00:00Z';

void main() {
  testWidgets('scope chips and full-text search forward combined filters', (
    tester,
  ) async {
    final client = _CognitionClient();
    await client.createMemory(
      scope: 'user.public',
      ownerId: 'user',
      type: 'profile',
      title: 'Coffee preference',
      content: 'Black coffee',
    );
    await client.createMemory(
      scope: 'project.shared',
      ownerId: 'project-1',
      type: 'note',
      title: 'SQLite setup',
      content: 'Use WAL for concurrent readers.',
    );
    await client.createMemory(
      scope: 'agent.private',
      ownerId: 'code',
      type: 'log',
      title: 'Agent checklist',
      content: 'Review the SQLite setup.',
    );
    await _mount(tester, client);
    await _openTab(tester, 'Memory');

    expect(find.text('Coffee preference'), findsOneWidget);
    expect(find.text('SQLite setup'), findsOneWidget);
    expect(find.text('Agent checklist'), findsOneWidget);

    Future<void> choose(String scope) async {
      await _tap(tester, find.widgetWithText(ManagerSegment, scope));
      expect(
        tester
            .widget<ManagerSegment>(find.widgetWithText(ManagerSegment, scope))
            .selected,
        isTrue,
      );
    }

    await choose('user.public');
    expect(client.memoryReads.last, (scope: 'user.public', query: null));
    expect(find.text('Coffee preference'), findsOneWidget);
    expect(find.text('SQLite setup'), findsNothing);
    await choose('agent.private');
    expect(client.memoryReads.last, (scope: 'agent.private', query: null));
    expect(find.text('Agent checklist'), findsOneWidget);
    expect(find.text('Coffee preference'), findsNothing);
    await choose('project.shared');
    expect(client.memoryReads.last, (scope: 'project.shared', query: null));
    expect(find.text('SQLite setup'), findsOneWidget);
    expect(find.text('Agent checklist'), findsNothing);

    final reads = client.memoryReads.length;
    await tester.enterText(_field('Search memories'), 'sqlite');
    await tester.pump(const Duration(milliseconds: 100));
    await tester.enterText(_field('Search memories'), '  sqlite: WAL  ');
    await tester.pump(const Duration(milliseconds: 300));
    await tester.pumpAndSettle();
    expect(client.memoryReads.skip(reads), [
      (scope: 'project.shared', query: 'sqlite: WAL'),
    ]);
    expect(find.text('SQLite setup'), findsOneWidget);
    expect(find.text('Agent checklist'), findsNothing);

    await choose('All');
    expect(client.memoryReads.last, (scope: null, query: 'sqlite: WAL'));
    expect(find.text('SQLite setup'), findsOneWidget);
    await _tap(tester, find.byTooltip('Clear memory search'));
    expect(client.memoryReads.last, (scope: null, query: null));
    expect(find.text('Coffee preference'), findsOneWidget);
    expect(find.text('Agent checklist'), findsOneWidget);
  });

  testWidgets('evidence expands and Chat summarizes applicable memories', (
    tester,
  ) async {
    final client = _CognitionClient(
      seedMemories: [
        _memory(
          'memory-source',
          title: 'Lint before review',
          scope: 'agent.private',
          ownerId: 'code',
          editedBy: 'dream',
          sources: const [
            MemorySource(
              id: 'source-1',
              memoryId: 'memory-source',
              transcriptId: 'transcript-42',
              quote: 'Run the lint checks before review.',
              recordedAt: _time,
            ),
          ],
        ),
        _memory(
          'other-agent',
          title: 'Build-only memory',
          scope: 'agent.private',
          ownerId: 'build',
          editedBy: 'agent',
        ),
      ],
    );
    await _mount(tester, client);
    await _tap(tester, find.byTooltip('Open context'));
    final panel = find.byKey(const ValueKey('workspace-context'));
    expect(
      find.descendant(of: panel, matching: find.text('Active Memory')),
      findsOneWidget,
    );
    expect(
      find.descendant(of: panel, matching: find.text('Lint before review')),
      findsOneWidget,
    );
    expect(find.text('Build-only memory'), findsNothing);

    await _openTab(tester, 'Memory');
    final inspector = find.byKey(const ValueKey('memory-inspector'));
    expect(
      find.descendant(of: inspector, matching: find.text('dream')),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: find.byKey(const ValueKey('other-agent')),
        matching: find.text('agent'),
      ),
      findsOneWidget,
    );
    expect(find.text('transcript-42'), findsNothing);
    await _tap(tester, find.text('Evidence (1)'));
    expect(find.text('transcript-42'), findsOneWidget);
    expect(find.text('“Run the lint checks before review.”'), findsOneWidget);
    await _tap(tester, find.text('Evidence (1)'));
    expect(find.text('transcript-42'), findsNothing);
  });

  testWidgets(
    'Active Memory uses the conversation project even when it is null',
    (tester) async {
      final client = _CognitionClient(
        agents: [
          AgentModel.fromJson({
            'id': 'code',
            'name': 'Code',
            'providerId': 'codex',
            'projectId': 'project-1',
            'memoryScopes': ['project.shared', 'agent.private'],
          }),
        ],
        seedMemories: [
          _memory(
            'agent-note',
            title: 'Agent note',
            scope: 'agent.private',
            ownerId: 'code',
          ),
          _memory(
            'project-note',
            title: 'Project note',
            scope: 'project.shared',
            ownerId: 'project-1',
          ),
          _memory(
            'other-project-note',
            title: 'Other project note',
            scope: 'project.shared',
            ownerId: 'project-2',
          ),
        ],
      );
      await _mount(tester, client);
      final controller = tester
          .widget<EntraApp>(find.byType(EntraApp))
          .controller;
      await _tap(tester, find.byTooltip('Open context'));
      final panel = find.byKey(const ValueKey('workspace-context'));
      Finder inPanel(String title) =>
          find.descendant(of: panel, matching: find.text(title));

      expect(controller.activeConversation?.id, 'demo-chat');
      expect(controller.activeConversation?.projectId, isNull);
      expect(inPanel('Agent note'), findsOneWidget);
      expect(inPanel('Project note'), findsNothing);

      controller.newConversation();
      await tester.pumpAndSettle();
      expect(inPanel('Project note'), findsOneWidget);
      expect(inPanel('Other project note'), findsNothing);
    },
  );

  testWidgets('create, edit, and delete carry the displayed memory version', (
    tester,
  ) async {
    final client = _CognitionClient();
    await _mount(tester, client);
    await _openTab(tester, 'Memory');
    await _tap(tester, find.text('New memory'));
    expect(
      tester.widget<TextField>(_field('Owner ID')).controller!.text,
      'user',
    );
    await tester.enterText(_field('Title'), 'Release checklist');
    await tester.enterText(_field('Content'), 'Verify the target branch.');
    await _tap(tester, find.text('Save'));

    final created = (await client.listMemories()).single;
    expect(created.scope, 'user.public');
    expect(created.ownerId, 'user');
    expect(created.type, 'note');
    expect(created.content, 'Verify the target branch.');
    expect(find.text('Release checklist'), findsOneWidget);
    expect(find.text('user · protected'), findsOneWidget);
    expect(find.text('v1'), findsOneWidget);

    await _tap(tester, _memoryAction('Edit memory'));
    expect(find.text('user.public · user · v1'), findsOneWidget);
    await tester.enterText(_field('Title'), 'Updated release checklist');
    await tester.enterText(_field('Content'), 'Run the smoke tests.');
    await _tap(tester, find.text('Save'));
    expect(client.memoryWrites, [('PATCH', created.id, 1)]);
    expect(find.text('v2'), findsOneWidget);
    expect(_memoryContent('Run the smoke tests.'), findsOneWidget);

    await _tap(tester, _memoryAction('Delete memory'));
    expect(
      find.text('Delete “Updated release checklist” (v2)?'),
      findsOneWidget,
    );
    await _tap(tester, find.text('Cancel'));
    expect(client.memoryWrites, hasLength(1));
    await _tap(tester, _memoryAction('Delete memory'));
    await _tap(tester, find.text('Delete'));
    expect(client.memoryWrites.last, ('DELETE', created.id, 2));
    expect(await client.listMemories(), isEmpty);
    expect(find.text('No memory entries yet.'), findsOneWidget);
  });

  testWidgets(
    'edit 409 preserves the draft and retries with the latest version',
    (tester) async {
      final client = _CognitionClient();
      final created = await client.createMemory(
        scope: 'user.public',
        ownerId: 'user',
        type: 'note',
        title: 'Initial title',
        content: 'Initial content',
      );
      await _mount(tester, client);
      await _openTab(tester, 'Memory');
      await tester.enterText(_field('Search memories'), 'Initial');
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pumpAndSettle();

      await _tap(tester, _memoryAction('Edit memory'));
      await tester.enterText(_field('Title'), 'Draft title');
      await tester.enterText(_field('Content'), 'Unsaved edit');
      await client.updateMemory(
        created.id,
        expectedVersion: 1,
        title: 'Remote title',
        content: 'Remote content',
      );
      final reads = client.memoryReads.length;
      await _tap(tester, find.text('Save'));
      expect(client.memoryWrites.last, ('PATCH', created.id, 1));
      expect(client.memoryReads.skip(reads), [
        (scope: null, query: 'Initial'),
        (scope: 'user.public', query: null),
      ]);
      expect(find.textContaining('Memory version conflict'), findsOneWidget);
      expect(find.text('Server version v2'), findsOneWidget);
      expect(find.text('Remote title'), findsOneWidget);
      expect(find.text('Remote content'), findsOneWidget);
      expect(
        tester.widget<TextField>(_field('Title')).controller!.text,
        'Draft title',
      );
      expect(
        tester.widget<TextField>(_field('Content')).controller!.text,
        'Unsaved edit',
      );
      expect(
        tester
            .widget<FilledButton>(find.widgetWithText(FilledButton, 'Save'))
            .onPressed,
        isNotNull,
      );
      await _tap(tester, find.text('Save'));
      expect(client.memoryWrites.last, ('PATCH', created.id, 2));
      expect(find.byType(AlertDialog), findsNothing);
      await _tap(tester, find.byTooltip('Clear memory search'));
      expect(find.text('Draft title'), findsOneWidget);
      expect(_memoryContent('Unsaved edit'), findsOneWidget);
      expect(find.text('v3'), findsOneWidget);
    },
  );

  testWidgets('delete 409 refreshes the version for review', (tester) async {
    final client = _CognitionClient();
    final created = await client.createMemory(
      scope: 'user.public',
      ownerId: 'user',
      type: 'note',
      title: 'Initial title',
      content: 'Initial content',
    );
    await _mount(tester, client);
    await _openTab(tester, 'Memory');
    await _tap(tester, _memoryAction('Delete memory'));
    await client.updateMemory(
      created.id,
      expectedVersion: 1,
      title: 'Remote v2',
    );
    await _tap(tester, find.text('Delete'));
    expect(client.memoryWrites.last, ('DELETE', created.id, 1));
    expect(find.textContaining('Memory version conflict'), findsOneWidget);
    expect(find.byType(AlertDialog), findsOneWidget);
    await _tap(tester, find.text('Close'));
    await _tap(tester, _memoryAction('Delete memory'));
    expect(find.text('Delete “Remote v2” (v2)?'), findsOneWidget);
    await _tap(tester, find.text('Delete'));
    expect(client.memoryWrites.last, ('DELETE', created.id, 2));
    expect(find.text('No memory entries yet.'), findsOneWidget);
  });

  for (final deleting in [false, true]) {
    final action = deleting ? 'Delete' : 'Edit';
    testWidgets('$action 404 refreshes the list and explains the deletion', (
      tester,
    ) async {
      final client = _CognitionClient();
      final created = await client.createMemory(
        scope: 'user.public',
        ownerId: 'user',
        type: 'note',
        title: 'Remotely deleted note',
        content: 'Original content',
      );
      await _mount(tester, client);
      await _openTab(tester, 'Memory');
      await _tap(tester, find.widgetWithText(ManagerSegment, 'user.public'));
      await _tap(tester, _memoryAction('$action memory'));
      await client.deleteMemory(created.id, expectedVersion: 1);
      final reads = client.memoryReads.length;

      final submit = deleting ? 'Delete' : 'Save';
      await _tap(tester, find.text(submit));
      expect(client.memoryWrites.last, (
        deleting ? 'DELETE' : 'PATCH',
        created.id,
        1,
      ));
      expect(client.memoryReads.skip(reads), [
        (scope: 'user.public', query: null),
      ]);
      expect(
        find.text('This memory was already deleted elsewhere.'),
        findsOneWidget,
      );
      expect(
        tester
            .widget<FilledButton>(find.widgetWithText(FilledButton, submit))
            .onPressed,
        isNull,
      );
      await _tap(tester, find.text('Close'));
      expect(find.text('Remotely deleted note'), findsNothing);
      expect(find.text('No matching memories.'), findsOneWidget);
    });
  }

  testWidgets('Dream history shows triggers, counts, and proposal results', (
    tester,
  ) async {
    final client = _CognitionClient(
      seedRuns: [
        _run(
          'scheduled',
          trigger: 'schedule',
          proposals: const [
            DreamProposal(
              id: 'accepted',
              action: 'create',
              scope: 'project.shared',
              ownerId: 'project-1',
              type: 'note',
              title: 'Use CI labels',
              content: 'Apply the smoke-test label to release changes.',
              evidenceTranscriptId: 'transcript-1',
              evidenceQuote: 'Apply the smoke-test label.',
              verified: true,
              applied: true,
            ),
            DreamProposal(
              id: 'rejected',
              action: 'update',
              targetMemoryId: 'memory-2',
              scope: 'user.public',
              ownerId: 'user',
              type: 'profile',
              title: 'Rewrite preferences',
              content: 'Use a new default.',
              evidenceTranscriptId: 'transcript-2',
              evidenceQuote: '',
              verified: true,
              rejectionReason: 'user_edited',
              applied: false,
            ),
          ],
        ),
        _run('event-run', trigger: 'event', status: 'failed'),
      ],
    );
    await _mount(tester, client);
    await _openTab(tester, 'Dream');
    expect(find.byType(DreamView), findsOneWidget);
    for (final label in [
      'schedule',
      'completed',
      'event',
      'failed',
      '3 transcripts',
      '1 applied',
      '1 rejected',
      'create',
      'update',
      'verified',
      'rejected',
      'Target memory memory-2',
      'Apply the smoke-test label to release changes.',
      'User-edited memory is protected from Dream changes.',
    ]) {
      expect(find.text(label), findsWidgets, reason: label);
    }
  });

  testWidgets(
    'mobile navigation opens both views and Run Dream tracks progress',
    (tester) async {
      final client = _CognitionClient()..pendingTrigger = Completer<DreamRun>();
      await _mount(tester, client, size: const Size(390, 844));

      await _tap(tester, find.byTooltip('Open navigation'));
      await _tap(tester, find.byKey(const ValueKey('drawer-settings')));
      await _tap(tester, find.byKey(const ValueKey('settings-link-memory')));
      expect(find.byType(MemoryView), findsOneWidget);
      await _tap(tester, find.byTooltip('Back to settings'));
      await _tap(tester, find.byKey(const ValueKey('settings-link-dream')));
      expect(find.text('No Dream runs yet.'), findsOneWidget);
      expect(find.text('Dream target · Code'), findsOneWidget);
      await tester.tap(find.text('Run Dream'));
      await tester.pump();
      expect(client.dreamTriggers, [
        (conversationId: 'demo-chat', agentId: 'code'),
      ]);
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      expect(
        tester
            .widget<FilledButton>(
              find.ancestor(
                of: find.text('Running Dream…'),
                matching: find.byWidgetPredicate(
                  (widget) => widget is FilledButton,
                ),
              ),
            )
            .onPressed,
        isNull,
      );

      client.pendingHistory = Completer<List<DreamRun>>();
      await tester.tap(find.byTooltip('Refresh Dream history'));
      await tester.pump();
      client.pendingTrigger!.complete(_run('manual-run', trigger: 'manual'));
      await tester.pump();
      expect(find.text('completed'), findsOneWidget);
      client.pendingHistory!.complete([
        _run('manual-run', trigger: 'manual', status: 'running'),
      ]);
      await tester.pumpAndSettle();
      expect(find.byType(CircularProgressIndicator), findsNothing);
      expect(find.text('manual'), findsOneWidget);
      expect(find.text('completed'), findsOneWidget);
      expect(find.text('running'), findsNothing);
      expect(find.text('Run Dream'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('Dream targets the selected agent without a conversation', (
    tester,
  ) async {
    final client = _CognitionClient();
    await _mount(tester, client);
    final controller = tester
        .widget<EntraApp>(find.byType(EntraApp))
        .controller;
    controller.selectAgent('build');
    await _openTab(tester, 'Dream');
    expect(find.text('Dream target · Build'), findsOneWidget);
    await _tap(tester, find.text('Run Dream'));
    expect(client.dreamTriggers, [(conversationId: null, agentId: 'build')]);
    expect(find.text('0 transcripts'), findsOneWidget);
  });

  test(
    'M3 HTTP calls use exact envelopes, query keys, methods, and auth',
    () async {
      final requests = <http.Request>[];
      final memory = _memory('memory/#1', title: 'HTTP memory');
      final edited = {...memory.toJson(), 'content': 'Updated', 'version': 2};
      final run = _run('run-1', trigger: 'manual');
      final client = HttpEntraApiClient(
        baseUrl: Uri.parse('https://entra.example'),
        bearerToken: 'm3-token',
        httpClient: MockClient((request) async {
          requests.add(request);
          return switch ((request.method, request.url.path)) {
            ('GET', '/api/memories') => _response({
              'memories': [memory.toJson()],
            }),
            ('POST', '/api/memories') => _response({
              'memory': memory.toJson(),
            }, 201),
            ('PATCH', '/api/memories/memory%2F%231') =>
              jsonDecode(request.body)['expectedVersion'] == 1
                  ? _response({'memory': edited})
                  : _response({'error': 'Stale version'}, 409),
            ('DELETE', '/api/memories/memory%2F%231') => http.Response('', 204),
            ('GET', '/api/dream/runs') => _response({
              'runs': [run.toJson()],
            }),
            ('POST', '/api/dream/trigger') => _response({'run': run.toJson()}),
            _ => throw StateError(
              'Unexpected request ${request.method} ${request.url}',
            ),
          };
        }),
      );
      addTearDown(client.dispose);
      expect(
        (await client.listMemories(
          scope: 'user.public',
          ownerId: 'user/a',
          query: 'WAL & 日志',
        )).single.id,
        memory.id,
      );
      expect(requests.last.url.queryParameters, {
        'scope': 'user.public',
        'ownerId': 'user/a',
        'q': 'WAL & 日志',
      });
      await client.listMemories();
      expect(requests.last.url.hasQuery, isFalse);

      const create = {
        'scope': 'user.public',
        'ownerId': 'user',
        'type': 'note',
        'title': 'HTTP memory',
        'content': 'Original',
      };
      expect(
        (await client.createMemory(
          scope: 'user.public',
          ownerId: 'user',
          type: 'note',
          title: 'HTTP memory',
          content: 'Original',
        )).version,
        1,
      );
      expect(jsonDecode(requests.last.body), create);
      expect(
        (await client.updateMemory(
          memory.id,
          expectedVersion: 1,
          content: 'Updated',
        )).version,
        2,
      );
      expect(jsonDecode(requests.last.body), {
        'expectedVersion': 1,
        'content': 'Updated',
      });
      await expectLater(
        client.updateMemory(memory.id, expectedVersion: 99, title: 'Stale'),
        throwsA(
          isA<EntraApiException>()
              .having((error) => error.statusCode, 'statusCode', 409)
              .having((error) => error.message, 'message', 'Stale version'),
        ),
      );
      await client.deleteMemory(memory.id, expectedVersion: 2);
      expect(requests.last.url.queryParameters, {'expectedVersion': '2'});
      expect(requests.last.body, isEmpty);

      expect((await client.listDreamRuns()).single.id, run.id);
      expect(
        (await client.triggerDream(
          conversationId: 'chat/1',
          agentId: 'code',
        )).id,
        run.id,
      );
      expect(jsonDecode(requests.last.body), {
        'conversationId': 'chat/1',
        'agentId': 'code',
      });
      await client.triggerDream(agentId: 'build');
      expect(jsonDecode(requests.last.body), {'agentId': 'build'});
      await client.triggerDream();
      expect(jsonDecode(requests.last.body), isEmpty);
      expect(
        requests.map((request) => request.headers['authorization']),
        everyElement('Bearer m3-token'),
      );
    },
  );

  testWidgets('Dream HTTP requests allow model calls beyond 12 seconds', (
    tester,
  ) async {
    final run = _run('slow-dream', trigger: 'manual');
    final client = HttpEntraApiClient(
      httpClient: MockClient((_) async {
        await Future<void>.delayed(const Duration(seconds: 13));
        return _response({'run': run.toJson()});
      }),
    );
    addTearDown(client.dispose);

    final request = client.triggerDream(agentId: 'code');
    final result = expectLater(
      request,
      completion(isA<DreamRun>().having((run) => run.id, 'id', run.id)),
    );
    await tester.pump(const Duration(seconds: 13));
    await result;
  });

  testWidgets('unauthorized error bar signs in with a local access token', (
    tester,
  ) async {
    final client = _CognitionClient(requireAuth: true);
    await _mount(tester, client, size: const Size(390, 844));

    expect(find.text('Local access or device token required'), findsOneWidget);
    final tokenField = find.byWidgetPredicate(
      (widget) =>
          widget is TextField &&
          widget.decoration?.hintText == 'Local access token',
    );
    expect(tokenField, findsOneWidget);
    expect(tester.takeException(), isNull);

    await tester.enterText(tokenField, 'secret-local-token');
    await _tap(tester, find.widgetWithText(FilledButton, 'Sign in'));

    expect(client.updatedToken, 'secret-local-token');
    expect(find.text('Local access or device token required'), findsNothing);
    expect(tester.takeException(), isNull);
  });
}

Future<void> _mount(
  WidgetTester tester,
  _CognitionClient client, {
  Size size = const Size(1440, 900),
}) async {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = size;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(
    EntraApp(
      controller: WorkspaceController(
        client,
        initialLocale: AppLocale.en,
        isDemo: true,
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Finder _memoryContent(String text) => find.descendant(
  of: find.byKey(const ValueKey('memory-inspector')),
  matching: find.text(text),
);

Finder _memoryAction(String label) => find.descendant(
  of: find.byKey(const ValueKey('memory-inspector')),
  matching: find.widgetWithText(OutlinedButton, label),
);

Future<void> _openTab(WidgetTester tester, String label) async {
  final tab = WorkspaceTab.values.singleWhere((tab) => tab.label == label);
  final prefix = tester.view.physicalSize.width < 840 ? 'drawer' : 'rail';
  if (prefix == 'rail' &&
      (tab == WorkspaceTab.dream || tab == WorkspaceTab.skills)) {
    await _tap(tester, find.byKey(const ValueKey('rail-memory')));
  }
  await _tap(tester, find.byKey(ValueKey('$prefix-${tab.name}')).hitTestable());
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.tap(finder);
  await tester.pumpAndSettle();
}

Finder _field(String label) => find.byWidgetPredicate(
  (widget) => widget is TextField && widget.decoration?.labelText == label,
);

MemoryItem _memory(
  String id, {
  required String title,
  String scope = 'user.public',
  String ownerId = 'user',
  String editedBy = 'user',
  List<MemorySource> sources = const [],
}) => MemoryItem(
  id: id,
  scope: scope,
  ownerId: ownerId,
  type: 'note',
  title: title,
  content: 'Original',
  version: 1,
  editedBy: editedBy,
  confidence: 1,
  sources: sources,
  createdAt: _time,
  updatedAt: _time,
);

DreamRun _run(
  String id, {
  required String trigger,
  String status = 'completed',
  List<DreamProposal> proposals = const [],
}) => DreamRun(
  id: id,
  trigger: trigger,
  status: status,
  transcriptCount: 3,
  proposals: proposals,
  appliedCount: proposals.where((proposal) => proposal.applied).length,
  rejectedCount: proposals
      .where((proposal) => proposal.rejectionReason != null)
      .length,
  startedAt: _time,
  finishedAt: _time,
);

http.Response _response(Object json, [int status = 200]) =>
    http.Response.bytes(utf8.encode(jsonEncode(json)), status);

class _CognitionClient extends DemoEntraClient {
  _CognitionClient({
    this.agents,
    this.seedMemories = const [],
    this.seedRuns = const [],
    this.requireAuth = false,
  });

  final List<AgentModel>? agents;
  final List<MemoryItem> seedMemories;
  final List<DreamRun> seedRuns;
  bool requireAuth;
  String? updatedToken;
  final memoryReads = <({String? scope, String? query})>[];
  final memoryWrites = <(String, String, int)>[];
  final dreamTriggers = <({String? conversationId, String? agentId})>[];
  Completer<DreamRun>? pendingTrigger;
  Completer<List<DreamRun>>? pendingHistory;

  @override
  void updateBaseUrlAndToken(Uri baseUrl, String token, {int? tlsProxyPort}) {
    updatedToken = token;
    if (token == 'secret-local-token') requireAuth = false;
    super.updateBaseUrlAndToken(baseUrl, token, tlsProxyPort: tlsProxyPort);
  }

  @override
  Future<List<AgentModel>> listAgents() async {
    if (requireAuth) {
      throw const EntraApiException(
        'Local access or device token required',
        statusCode: 401,
      );
    }
    return agents ?? await super.listAgents();
  }

  @override
  Future<List<MemoryItem>> listMemories({
    String? scope,
    String? ownerId,
    String? query,
  }) async {
    memoryReads.add((scope: scope, query: query));
    return [
      ...await super.listMemories(scope: scope, ownerId: ownerId, query: query),
      for (final memory in seedMemories)
        if (query == null &&
            (scope == null || memory.scope == scope) &&
            (ownerId == null || memory.ownerId == ownerId))
          memory,
    ];
  }

  @override
  Future<MemoryItem> updateMemory(
    String id, {
    required int expectedVersion,
    String? title,
    String? content,
    String? type,
  }) {
    memoryWrites.add(('PATCH', id, expectedVersion));
    return super.updateMemory(
      id,
      expectedVersion: expectedVersion,
      title: title,
      content: content,
      type: type,
    );
  }

  @override
  Future<void> deleteMemory(String id, {required int expectedVersion}) {
    memoryWrites.add(('DELETE', id, expectedVersion));
    return super.deleteMemory(id, expectedVersion: expectedVersion);
  }

  @override
  Future<List<DreamRun>> listDreamRuns() async {
    if (pendingHistory case final history?) return history.future;
    return [...await super.listDreamRuns(), ...seedRuns];
  }

  @override
  Future<DreamRun> triggerDream({String? conversationId, String? agentId}) {
    dreamTriggers.add((conversationId: conversationId, agentId: agentId));
    return pendingTrigger?.future ??
        super.triggerDream(conversationId: conversationId, agentId: agentId);
  }
}
