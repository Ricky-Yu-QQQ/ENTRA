import 'dart:async';
import 'dart:convert';

import 'package:entra_client/a2ui/a2ui_renderer.dart';
import 'package:entra_client/contracts/entra_contracts.g.dart';
import 'package:entra_client/l10n/app_strings.dart';
import 'package:entra_client/main.dart';
import 'package:entra_client/services/demo_entra_client.dart';
import 'package:entra_client/services/entra_api_client.dart';
import 'package:entra_client/state/workspace_controller.dart';
import 'package:entra_client/theme/entra_theme.dart';
import 'package:entra_client/ui/providers_view.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

void main() {
  test('loads assistant chat history from a conversation message', () async {
    final client = HttpEntraApiClient(
      baseUrl: Uri.parse('http://127.0.0.1:3192'),
      httpClient: MockClient((request) async {
        expect(request.method, 'GET');
        expect(
          request.url.path,
          '/api/conversations/release/messages/receipt/assistant-chat',
        );
        return http.Response(
          jsonEncode({
            'participants': [
              {'id': 'sender', 'name': 'Release'},
              {'id': 'recipient', 'name': 'Review'},
            ],
            'messages': [
              {
                'id': 'receipt',
                'authorAgentId': 'sender',
                'content': 'Check the signature.',
              },
              {
                'id': 'reply',
                'authorAgentId': 'recipient',
                'content': 'Signature verified.',
              },
            ],
            'focusMessageId': 'receipt',
          }),
          200,
        );
      }),
    );
    addTearDown(client.dispose);
    final chat = await client.readAssistantChat('release', 'receipt');
    expect(chat.participants.map((participant) => participant.id), [
      'sender',
      'recipient',
    ]);
    expect(chat.messages.last.content, 'Signature verified.');
    expect(chat.focusMessageId, 'receipt');
  });

  testWidgets('Chat submits a streamed form and retains the draft on failure', (
    tester,
  ) async {
    _viewport(tester, _mobile);
    final socket = _Socket();
    final requests = <http.Request>[];
    final replies = <Completer<http.Response>>[];
    var messages = <Map<String, Object?>>[];
    final client = HttpEntraApiClient(
      baseUrl: Uri.parse('https://entra.example'),
      bearerToken: 'test-token',
      connectSocket: (_) => socket,
      httpClient: MockClient((request) async {
        if (request.url.path.endsWith('/a2ui-action')) {
          requests.add(request);
          final response = Completer<http.Response>();
          replies.add(response);
          return response.future;
        }
        final body = switch (request.url.path) {
          '/health' => {'status': 'ok'},
          '/api/providers' => {'providers': []},
          '/api/agents' => {
            'agents': [
              {'id': 'agent', 'providerId': 'simulated', 'name': 'Reviewer'},
            ],
          },
          '/api/conversations' => {
            'conversations': [
              {'id': _chatId, 'agentId': 'agent', 'title': 'Review'},
            ],
          },
          '/api/network/edge-relay' => {'enabled': false, 'status': 'disabled'},
          '/api/conversations/chat%2Freview/messages' => {'messages': messages},
          _ => {request.url.pathSegments.last: []},
        };
        return _response(body);
      }),
    );
    final controller = WorkspaceController(
      client,
      initialLocale: AppLocale.en,
      isDemo: true,
    );
    await tester.pumpWidget(EntraApp(controller: controller));
    await tester.pumpAndSettle();

    await _tap(tester, find.byKey(const ValueKey('conversation-$_chatId')));

    socket.send('run_started');
    socket.send('a2ui_surface', {'surface': _reviewForm.toJson()});
    await tester.pumpAndSettle();
    expect(find.text('Streaming'), findsOneWidget);
    expect(find.text('Review notes'), findsOneWidget);

    final save = find.widgetWithText(FilledButton, 'Save');
    final notes = _input('Notes');
    final decision = find.byType(DropdownButtonFormField<String>);
    await _tap(tester, save);
    expect(find.text('Required'), findsNWidgets(2));
    expect(requests, isEmpty);
    await tester.ensureVisible(notes);
    await tester.enterText(notes, 'One follow-up');
    await _tap(tester, decision);
    await _tap(tester, find.text('Needs follow-up').hitTestable().last);
    expect(
      tester.widget<DropdownButtonFormField<String>>(decision).onChanged,
      isNotNull,
    );

    socket.send('a2ui_surface', {'surface': _reviewForm.toJson()});
    await tester.pumpAndSettle();
    expect(find.text('Review notes'), findsOneWidget);
    expect(tester.widget<TextField>(notes).controller!.text, 'One follow-up');

    await _tap(tester, save);
    expect(requests, hasLength(1));
    final request = requests.single;
    expect(request.method, 'POST');
    expect(request.url.path, '/api/conversations/chat%2Freview/a2ui-action');
    expect(request.headers['authorization'], 'Bearer test-token');
    expect(request.headers['content-type'], contains('application/json'));
    final action = {
      'surfaceId': 'review-surface',
      'componentId': 'save',
      'actionName': 'submit_review',
      'payload': {'notes': 'One follow-up', 'decision': 'follow-up'},
      'instanceId': _runId,
      'targetRunId': _runId,
    };
    expect(jsonDecode(request.body), action);
    expect(tester.widget<FilledButton>(save).onPressed, isNull);
    expect(tester.widget<TextField>(notes).enabled, isFalse);

    messages = [
      {
        'id': 'saved-assistant',
        'conversationId': _chatId,
        'runId': _runId,
        'role': 'assistant',
        'content': '',
        'seq': 4,
        'createdAt': _time,
      },
    ];
    socket.send('run_finished');
    await tester.pumpAndSettle();
    expect(find.text('Streaming'), findsNothing);
    expect(controller.messages.single.id, 'saved-assistant');
    expect(
      controller.messages.single.a2uiSurfaces.single.surfaceId,
      'review-surface',
    );
    expect(tester.widget<FilledButton>(save).onPressed, isNull);

    replies.first.complete(_response({'message': 'Please try again.'}, 503));
    await tester.pumpAndSettle();
    expect(find.text('Please try again.'), findsOneWidget);
    expect(tester.widget<TextField>(notes).controller!.text, 'One follow-up');
    expect(tester.widget<TextField>(notes).enabled, isTrue);
    await _tap(tester, save);
    expect(jsonDecode(requests.last.body), {
      ...action,
      'messageId': 'saved-assistant',
      'targetMessageId': 'saved-assistant',
    });
    expect(find.text('Please try again.'), findsNothing);
    replies.last.complete(
      _response({'accepted': true, 'runId': 'next-run'}, 202),
    );
    await tester.pumpAndSettle();
    expect(find.text('Submitted'), findsOneWidget);
    expect(tester.widget<FilledButton>(save).onPressed, isNull);
    expect(tester.widget<TextField>(notes).enabled, isFalse);
    expect(
      tester.widget<DropdownButtonFormField<String>>(decision).onChanged,
      isNull,
    );

    await controller.selectConversation(_chatId);
    await tester.pumpAndSettle();
    expect(controller.messages.single.a2uiSurfaces.single.submitted, isTrue);
    expect(find.text('Submitted'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'Select and parent rebuild preserve input text and editing state',
    (tester) async {
      final actions = <List<Object?>>[];
      final callback = _record(actions);
      await _mountSurface(tester, _reviewForm, onAction: callback);
      final notes = _input('Notes');
      await tester.enterText(notes, 'Keep these notes');
      final input = tester.widget<TextField>(notes);
      await _tap(tester, find.byType(DropdownButtonFormField<String>));
      await _tap(tester, find.text('Needs follow-up').hitTestable().last);
      await tester.showKeyboard(notes);
      const selection = TextSelection(baseOffset: 5, extentOffset: 10);
      input.controller!.selection = selection;

      await _mountSurface(
        tester,
        _surface([
          for (final component in _reviewForm.components)
            if (component.id == 'notes')
              _component('notes', 'Input', {
                ...component.props,
                'initialValue': 'New server default',
              })
            else
              component,
        ], id: _reviewForm.surfaceId),
        onAction: callback,
      );
      final rebuilt = tester.widget<TextField>(notes);
      expect(rebuilt.controller, same(input.controller));
      expect(rebuilt.focusNode, same(input.focusNode));
      expect(rebuilt.focusNode!.hasFocus, isTrue);
      expect(rebuilt.controller!.selection, selection);
      expect(rebuilt.controller!.text, 'Keep these notes');
      await _tap(tester, find.widgetWithText(FilledButton, 'Save'));
      expect(actions.single.last, {
        'notes': 'Keep these notes',
        'decision': 'follow-up',
      });
    },
  );

  testWidgets('A fallback form submit collects initial field values', (
    tester,
  ) async {
    final actions = <List<Object?>>[];
    await _mountSurface(
      tester,
      _surface([
        _component(
          'root',
          'Form',
          {'actionName': 'save', 'submitLabel': 'Store'},
          ['nested', 'mode'],
        ),
        _component('nested', 'Card', {'title': 'Preferences'}, ['name']),
        _component('name', 'Input', {'label': 'Name', 'initialValue': 'Ada'}),
        _component('mode', 'Select', {
          'name': 'reviewMode',
          'options': ['Quick', 'Full', 'Full'],
          'initialValue': 'Quick',
        }),
      ]),
      onAction: _record(actions),
    );
    await _tap(tester, find.text('Store'));
    expect(actions, [
      [
        'surface',
        'root',
        'save',
        {'name': 'Ada', 'reviewMode': 'Quick'},
      ],
    ]);
    expect(find.text('Submitted'), findsOneWidget);
  });

  testWidgets('Demo persists a review action submitted during streaming', (
    tester,
  ) async {
    _viewport(tester, _desktop);
    final client = DemoEntraClient();
    final controller = WorkspaceController(
      client,
      initialLocale: AppLocale.en,
      isDemo: true,
    );
    await tester.pumpWidget(EntraApp(controller: controller));
    await tester.pumpAndSettle();
    expect(
      (await controller.sendPrompt('Show a form and chart')).accepted,
      isTrue,
    );
    await tester.pump();
    final surfaces = controller.streamingA2uiSurfaces;
    expect(surfaces.map((surface) => surface.title), [
      'Review notes',
      'Workspace review',
    ]);
    await controller.submitA2uiAction(
      surfaces.first.surfaceId,
      'submit',
      'submit_review',
      {'notes': 'Done'},
    );
    expect(controller.streamingA2uiSurfaces.first.submitted, isTrue);
    await tester.pump(const Duration(milliseconds: 700));
    await tester.pumpAndSettle();
    final reply = (await client.listMessages('demo-chat')).last;
    expect(reply.a2uiSurfaces.first.submitted, isTrue);
    expect(reply.a2uiSurfaces.last.submitted, isFalse);
    expect(controller.messages.last.a2uiSurfaces.first.submitted, isTrue);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Approval dispatches approve and reject from separate surfaces', (
    tester,
  ) async {
    final actions = <List<Object?>>[];
    for (final (label, action) in [
      ('Approve', 'approve'),
      ('Reject', 'reject'),
    ]) {
      await _mountSurface(
        tester,
        _surface([
          _component('root', 'Approval', {
            'summary': 'Review workspace changes',
            'riskLevel': 'medium',
            'commandOrArgs': 'git diff --stat',
            'payload': {'approvalId': 'review-1'},
          }),
        ], id: action),
        onAction: _record(actions),
      );
      expect(find.text('Review workspace changes'), findsOneWidget);
      expect(find.text('medium'), findsOneWidget);
      expect(find.text('git diff --stat'), findsOneWidget);
      await _tap(tester, find.text(label));
      expect(find.text('Submitted'), findsOneWidget);
    }
    expect(actions, [
      [
        'approve',
        'root',
        'approve',
        {'approvalId': 'review-1'},
      ],
      [
        'reject',
        'root',
        'reject',
        {'approvalId': 'review-1'},
      ],
    ]);
  });

  for (final brightness in Brightness.values) {
    for (final size in [_mobile, _desktop]) {
      testWidgets(
        'Table and charts fit ${size.width.toInt()} px in ${brightness.name}',
        (tester) async {
          await _mountSurface(
            tester,
            _surface([
              _component(
                'root',
                'Card',
                {'title': 'Workspace review'},
                ['table', 'bar', 'line'],
              ),
              _component('table', 'Table', {
                'columns': [
                  'Artifact',
                  'Current status',
                  'Assigned reviewer',
                  'Follow-up notes',
                ],
                'rows': [
                  ['Release checklist', 'Reviewed', 'Ada', 'Ready for release'],
                  {
                    'Artifact': 'Test results',
                    'Current status': 'Follow-up',
                    'Assigned reviewer': 'Sam',
                    'Follow-up notes': 'Open item',
                  },
                ],
              }),
              for (final type in ['bar', 'line'])
                _component(type, 'Chart', {
                  'chartType': type,
                  'data': [
                    {'label': 'Reviewed', 'value': 4},
                    {'label': 'Follow-up', 'value': -1},
                  ],
                }),
            ]),
            size: size,
            brightness: brightness,
          );
          expect(find.text('Workspace review'), findsOneWidget);
          expect(find.text('Release checklist'), findsOneWidget);
          expect(find.text('Test results'), findsOneWidget);
          expect(
            find.bySemanticsLabel('Bar chart. Reviewed: 4, Follow-up: -1'),
            findsOneWidget,
          );
          expect(
            find.bySemanticsLabel('Line chart. Reviewed: 4, Follow-up: -1'),
            findsOneWidget,
          );
          final tableScroller = find.ancestor(
            of: find.byType(DataTable),
            matching: find.byWidgetPredicate(
              (widget) =>
                  widget is SingleChildScrollView &&
                  widget.scrollDirection == Axis.horizontal,
            ),
          );
          expect(tableScroller, findsOneWidget);
          if (size == _mobile) {
            final scrollState = tester.state<ScrollableState>(
              find.descendant(
                of: tableScroller,
                matching: find.byType(Scrollable),
              ),
            );
            expect(scrollState.position.maxScrollExtent, greaterThan(0));
            await tester.drag(tableScroller, const Offset(-280, 0));
            await tester.pumpAndSettle();
            expect(scrollState.position.pixels, greaterThan(0));
          }
          expect(tester.takeException(), isNull);
        },
      );

      testWidgets(
        'Providers and Edge Relay fit ${size.width.toInt()} px in ${brightness.name}',
        (tester) async {
          _viewport(tester, size);
          final client = _RelayClient();
          final controller =
              WorkspaceController(
                client,
                initialLocale: AppLocale.en,
                isDemo: true,
              )..setThemeMode(
                brightness == Brightness.light
                    ? ThemeMode.light
                    : ThemeMode.dark,
              );
          await tester.pumpWidget(EntraApp(controller: controller));
          await tester.pumpAndSettle();
          expect(client.statusReads, 1);
          controller.setTab(WorkspaceTab.providers);
          await tester.pumpAndSettle();
          expect(client.statusReads, 2);
          final view = find.byType(ProvidersView);
          expect(view, findsOneWidget);
          expect(find.text('Disabled (dormant)'), findsOneWidget);
          expect(find.text('Runtime permissions'), findsOneWidget);
          expect(
            find.text(
              'Built-in runtimes use the daemon account’s CLI settings and sign-in.',
            ),
            findsOneWidget,
          );
          client.status = const EdgeRelayStatus(
            enabled: true,
            status: 'connected',
            relayUrl: 'https://edge.example',
            lastSyncAt: _time,
          );
          await _tap(tester, find.widgetWithText(FilledButton, 'Refresh'));
          expect(client.statusReads, 3);
          expect(find.text('connected'), findsOneWidget);
          expect(find.text('https://edge.example'), findsOneWidget);
          expect(find.text('Last sync · $_time'), findsOneWidget);
          expect(find.text('Disabled (dormant)'), findsNothing);

          final providerList = find.descendant(
            of: view,
            matching: find.byType(Scrollable),
          );
          for (final (name, id, status) in [
            ('Codex CLI', 'codex', 'ready'),
            ('Grok Build', 'grok', 'ready'),
            ('Generic ACP', 'acp', 'auth_required'),
            ('Simulated', 'simulated', 'ready'),
          ]) {
            await tester.scrollUntilVisible(
              find.descendant(of: view, matching: find.text(name)),
              140,
              scrollable: providerList,
            );
            final card = find.byKey(ValueKey(id));
            expect(
              find.descendant(of: card, matching: find.text(status)),
              findsOneWidget,
            );
            expect(
              find.descendant(of: card, matching: find.text('streaming')),
              findsOneWidget,
            );
            expect(
              find.descendant(of: card, matching: find.textContaining(id)),
              findsWidgets,
            );
            if (id == 'codex') {
              for (final feature in [
                'supportsResume',
                'supportsSteer',
                'supportsMcp',
                'supportsMediaInput',
                'reportsCacheMetrics',
              ]) {
                expect(
                  find.descendant(of: card, matching: find.text(feature)),
                  findsOneWidget,
                );
              }
            }
          }
          expect(tester.takeException(), isNull);
        },
      );
    }
  }

  testWidgets('Progress and file metadata render together', (tester) async {
    await _mountSurface(
      tester,
      _surface([
        _component(
          'root',
          'Card',
          {'subtitle': 'Run output'},
          ['progress', 'files'],
        ),
        _component('progress', 'Progress', {
          'label': 'Indexing',
          'percent': 65,
          'status': 'running',
        }),
        _component('files', 'FileList', {
          'files': [
            {
              'name': 'Review.md',
              'path': 'notes/Review.md',
              'sizeBytes': 1536,
              'status': 'ready',
            },
          ],
        }),
      ]),
    );
    expect(find.text('Run output'), findsOneWidget);
    expect(find.text('Indexing'), findsOneWidget);
    expect(find.text('65%'), findsOneWidget);
    expect(find.text('running'), findsOneWidget);
    expect(
      tester
          .widget<LinearProgressIndicator>(find.byType(LinearProgressIndicator))
          .value,
      .65,
    );
    expect(find.text('Review.md'), findsOneWidget);
    expect(find.text('notes/Review.md'), findsOneWidget);
    expect(find.text('1.5 KB'), findsOneWidget);
    expect(find.text('ready'), findsOneWidget);
    expect(find.byIcon(Icons.insert_drive_file_outlined), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Unknown component types render inert warnings', (tester) async {
    const blocked = ['Script', 'WebView', 'Html', 'Iframe'];
    await _mountSurface(
      tester,
      _surface([
        _component('root', 'Card', {}, ['text', ...blocked]),
        _component('text', 'Text', {
          'content': 'Allowed content',
          'variant': 'heading',
        }),
        for (final type in blocked)
          _component(
            type,
            type,
            {'content': '<script>alert(1)</script>'},
            ['hidden'],
          ),
        _component('hidden', 'Text', {'text': 'Untrusted descendant'}),
      ]),
    );
    expect(find.text('Allowed content'), findsOneWidget);
    for (final type in blocked) {
      expect(find.text('Unsupported A2UI component: $type'), findsOneWidget);
    }
    expect(find.textContaining('alert(1)'), findsNothing);
    expect(find.text('Untrusted descendant'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Cycles, repeated siblings and excessive nesting stop safely', (
    tester,
  ) async {
    await _mountSurface(
      tester,
      _surface([
        _component('root', 'Card', {}, ['loop', 'loop', 'level1', 'text']),
        _component('loop', 'Card', {}, ['root']),
        for (var index = 1; index <= 12; index++)
          _component('level$index', 'Card', {}, ['level${index + 1}']),
        _component('text', 'Text', {'text': 'Still visible'}),
      ]),
    );
    expect(find.text('Repeated A2UI component: root'), findsOneWidget);
    expect(find.text('Repeated A2UI component: loop'), findsOneWidget);
    expect(find.text('A2UI nesting limit reached'), findsOneWidget);
    expect(find.text('Still visible'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Oversized components and collections fit within render limits', (
    tester,
  ) async {
    final columns = List.generate(50, (i) => 'Column $i');
    final longCell = 'a' * 10000;
    await _mountSurface(
      tester,
      _surface([
        _component('root', 'Card', {}, [
          'table',
          'chart',
          'files',
          for (var i = 0; i < 1000; i++) 'text-$i',
        ]),
        _component('table', 'Table', {
          'columns': columns,
          'rows': [
            [longCell],
            for (var i = 1; i < 500; i++) ['Row $i'],
          ],
        }),
        _component('chart', 'Chart', {
          'data': [
            for (var i = 0; i < 500; i++) {'label': 'Point $i', 'value': i},
          ],
        }),
        _component('files', 'FileList', {
          'files': [
            for (var i = 0; i < 500; i++) {'name': 'File $i'},
          ],
        }),
        for (var i = 0; i < 1000; i++)
          _component('text-$i', 'Text', {'text': 'Component $i'}),
      ]),
    );
    expect(
      find.text('Some content was truncated to fit display limits.'),
      findsOneWidget,
    );
    final table = tester.widget<DataTable>(find.byType(DataTable));
    expect(table.columns, hasLength(8));
    expect(table.rows, hasLength(30));
    expect(find.text('${'a' * 255}…'), findsOneWidget);
    expect(find.text(longCell), findsNothing);
    expect(find.text('Row 499'), findsNothing);
    expect(
      find.bySemanticsLabel(RegExp(r'Bar chart\. .*Point 63: 63')),
      findsOneWidget,
    );
    expect(find.bySemanticsLabel(RegExp(r'Point 64: 64')), findsNothing);
    expect(find.text('File 31'), findsOneWidget);
    expect(find.text('File 32'), findsNothing);
    expect(find.text('Component 0'), findsOneWidget);
    expect(find.text('Component 125'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Markdown, files and buttons allow only HTTP(S) URLs', (
    tester,
  ) async {
    final actions = <List<Object?>>[];
    await _mountSurface(
      tester,
      _surface([
        _component('root', 'Card', {}, [
          'markdown',
          'files',
          'unsafe',
          'data',
          'safe',
        ]),
        _component('markdown', 'Markdown', {
          'text':
              '**Review** [Docs](https://example.com/docs) '
              '[Bad JS](javascript:alert(1)) ![Bad image](data:image/png;base64,AAAA) '
              '<iframe src="https://example.com"></iframe>',
        }),
        _component('files', 'FileList', {
          'files': [
            {'name': 'Safe file', 'path': 'http://example.com/report'},
            {'name': 'Unsafe file', 'path': 'JaVaScRiPt:alert(2)'},
            {'name': 'Data file', 'url': 'data:text/html;base64,AAAA'},
          ],
        }),
        _component('unsafe', 'Button', {
          'label': 'Unsafe button',
          'url': 'javascript:alert(3)',
        }),
        _component('data', 'Button', {
          'label': 'Data button',
          'payload': {'href': 'data:text/html,abc'},
        }),
        _component('safe', 'Button', {
          'label': 'Safe action',
          'actionName': 'reference',
          'payload': {'url': 'https://example.com/docs'},
        }),
      ]),
      onAction: _record(actions),
    );
    final markdown = find.textContaining('Review', findRichText: true);
    expect(markdown, findsOneWidget);
    expect(
      find.textContaining(
        'Docs (https://example.com/docs)',
        findRichText: true,
      ),
      findsOneWidget,
    );
    expect(
      find.textContaining('Bad JS Bad image', findRichText: true),
      findsOneWidget,
    );
    expect(find.textContaining('<iframe', findRichText: true), findsOneWidget);
    expect(
      find.textContaining(
        RegExp('javascript:|data:|alert\\('),
        findRichText: true,
      ),
      findsNothing,
    );
    expect(find.byType(Image), findsNothing);
    expect(find.text('http://example.com/report'), findsOneWidget);
    expect(find.text('Unsafe file'), findsOneWidget);
    expect(
      tester
          .widget<FilledButton>(
            find.widgetWithText(FilledButton, 'Unsafe button'),
          )
          .onPressed,
      isNull,
    );
    expect(
      tester
          .widget<FilledButton>(
            find.widgetWithText(FilledButton, 'Data button'),
          )
          .onPressed,
      isNull,
    );
    await _tap(tester, find.text('Safe action'));
    expect(actions, [
      [
        'surface',
        'safe',
        'reference',
        {'url': 'https://example.com/docs'},
      ],
    ]);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Providers shows the empty state and dormant relay', (
    tester,
  ) async {
    _viewport(tester, _mobile);
    final controller = WorkspaceController(
      _RelayClient(empty: true),
      initialLocale: AppLocale.en,
      isDemo: true,
    )..setTab(WorkspaceTab.providers);
    await tester.pumpWidget(EntraApp(controller: controller));
    await tester.pumpAndSettle();
    expect(find.text('No providers configured.'), findsOneWidget);
    expect(find.text('Disabled (dormant)'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Actions validate nested links and assembled form values', (
    tester,
  ) async {
    final actions = <List<Object?>>[];
    final safeNested = {
      'details': [
        {'src': 'https://example.com/assets', 'comment': 'Plain text'},
      ],
    };
    await _mountSurface(
      tester,
      _surface([
        _component('root', 'Card', {}, ['js', 'data', 'file', 'form']),
        _component('js', 'Button', {
          'label': 'Nested script',
          'payload': {
            'metadata': [
              {'redirectUrl': 'javascript:alert(1)'},
            ],
          },
        }),
        _component('data', 'Button', {
          'label': 'Nested data',
          'payload': {
            'metadata': {
              'items': [
                ['data:text/plain,example'],
              ],
            },
          },
        }),
        _component('file', 'Button', {
          'label': 'Nested file',
          'payload': {
            'metadata': [
              {'uri': 'file:///example'},
            ],
          },
        }),
        _component(
          'form',
          'Form',
          {'submitLabel': 'Send link', 'payload': safeNested},
          ['link'],
        ),
        _component('link', 'Input', {'fieldKey': 'link', 'label': 'Link'}),
      ]),
      onAction: _record(actions),
    );
    for (final label in ['Nested script', 'Nested data', 'Nested file']) {
      final button = find.widgetWithText(FilledButton, label);
      expect(tester.widget<FilledButton>(button).onPressed, isNull);
    }
    final input = _input('Link');
    final submit = find.widgetWithText(FilledButton, 'Send link');
    await tester.ensureVisible(input);
    await tester.enterText(input, ' \tJaVaScRiPt:alert(1)');
    await _tap(tester, submit);
    expect(actions, isEmpty);
    expect(find.text('This action contains an unsafe link.'), findsOneWidget);
    await tester.enterText(input, 'https://example.com/review');
    await _tap(tester, submit);
    expect(actions.single.last, {
      ...safeNested,
      'link': 'https://example.com/review',
    });
  });

  testWidgets('The same surface ID is independent across messages and runs', (
    tester,
  ) async {
    final socket = _Socket();
    final firstReply = Completer<http.Response>();
    final posted = <Map<String, dynamic>>[];
    final old = _actionSurface('First message');
    final other = _actionSurface('Second message');
    final fresh = _actionSurface('Fresh run');
    final controller = await _mountJournal(tester, socket, (request) {
      if (request.url.pathSegments.last == 'messages') {
        return _response({
          'messages': [
            _surfaceMessage('first', old, runId: 'shared-run'),
            _surfaceMessage('second', other, runId: 'shared-run'),
          ],
        });
      }
      final body = jsonDecode(request.body) as Map<String, dynamic>;
      posted.add(body);
      return body['messageId'] == 'first' ? firstReply.future : _accepted();
    });
    Finder button(String label) => find.widgetWithText(FilledButton, label);
    await _tap(tester, button('First message'));
    expect(
      tester.widget<FilledButton>(button('First message')).onPressed,
      isNull,
    );

    socket.send('run_started');
    socket.send('a2ui_surface', {'surface': fresh.toJson()});
    await tester.pumpAndSettle();
    expect(
      tester.widget<FilledButton>(button('Fresh run')).onPressed,
      isNotNull,
    );
    await _tap(tester, button('Fresh run'));
    expect(controller.streamingA2uiSurfaces.single.submitted, isTrue);
    expect(controller.messages.map((m) => m.a2uiSurfaces.single.submitted), [
      false,
      false,
    ]);

    firstReply.complete(_accepted());
    await tester.pumpAndSettle();
    expect(controller.messages.map((m) => m.a2uiSurfaces.single.submitted), [
      true,
      false,
    ]);
    expect(
      tester.widget<FilledButton>(button('Second message')).onPressed,
      isNotNull,
    );
    await _tap(tester, button('Second message'));
    expect(controller.messages.map((m) => m.a2uiSurfaces.single.submitted), [
      true,
      true,
    ]);
    expect(
      posted.map(
        (body) => (body['surfaceId'], body['instanceId'], body['messageId']),
      ),
      [
        ('reused', 'shared-run', 'first'),
        ('reused', _runId, null),
        ('reused', 'shared-run', 'second'),
      ],
    );
    expect(
      posted.map((body) => (body['targetRunId'], body['targetMessageId'])),
      [('shared-run', 'first'), (_runId, null), ('shared-run', 'second')],
    );
  });

  for (final resetFrame in [
    {'type': 'hello', 'journalGeneration': 'restored'},
    {'type': 'sync_required'},
    {'type': 'sync_required', 'journalGeneration': 'restored'},
  ]) {
    testWidgets('Journal reset clears replay state for $resetFrame', (
      tester,
    ) async {
      final socket = _Socket();
      final staleRead = Completer<http.Response>();
      final restoredRead = Completer<http.Response>();
      final pendingAction = Completer<http.Response>();
      final restored = _surfaceMessage(
        'restored',
        _actionSurface('Restored form'),
      );
      final pending = _surfaceMessage(
        'pending',
        _actionSurface('Pending form'),
      );
      final stale = _surfaceMessage('stale', _actionSurface('Removed form'));
      var holdOldRead = false;
      var holdRestoredRead = false;
      final controller = await _mountJournal(tester, socket, (request) {
        if (request.url.pathSegments.last == 'messages') {
          if (holdRestoredRead) return restoredRead.future;
          if (holdOldRead) return staleRead.future;
          return _response({
            'messages': [restored, pending, stale],
          });
        }
        final action = jsonDecode(request.body) as Map<String, dynamic>;
        return action['messageId'] == 'pending'
            ? pendingAction.future
            : _accepted();
      });
      socket.control({'type': 'hello', 'journalGeneration': 'original'});
      socket.sendEvent('run_started', sequence: 20);
      socket.send('message_delta', {'delta': 'Stale streamed content'});
      socket.send('a2ui_surface', {
        'surface': _actionSurface('Stale streamed form').toJson(),
      });
      await tester.pumpAndSettle();

      Finder button(String label) => find.widgetWithText(FilledButton, label);
      await _tap(tester, button('Restored form'));
      await _tap(tester, button('Pending form'));
      expect(find.text('Submitted'), findsOneWidget);
      expect(
        tester.widget<FilledButton>(button('Pending form')).onPressed,
        isNull,
      );
      expect(controller.streamingA2uiSurfaces, hasLength(1));
      expect(controller.lastSeq, 22);
      socket.control({'type': 'hello', 'journalGeneration': 'original'});
      await tester.pumpAndSettle();
      expect(controller.messages, hasLength(3));
      expect(controller.lastSeq, 22);

      holdOldRead = true;
      final oldRequest = controller.refresh();
      await tester.pump();
      holdRestoredRead = true;
      socket.control(resetFrame);
      await tester.pump();
      expect(controller.messages, isEmpty);
      expect(controller.streamingContent, isEmpty);
      expect(controller.streamingA2uiSurfaces, isEmpty);
      expect(controller.lastSeq, 0);

      socket.sendEvent('run_started', sequence: 1, runId: 'restored-run');
      socket.sendEvent(
        'message_delta',
        payload: {'delta': 'New journal content'},
        runId: 'restored-run',
      );
      restoredRead.complete(
        _response({
          'messages': [restored, pending],
        }),
      );
      await tester.pumpAndSettle();
      staleRead.complete(
        _response({
          'messages': [restored, pending, stale],
        }),
      );
      pendingAction.complete(_accepted());
      await oldRequest;
      await tester.pumpAndSettle();

      expect(controller.lastSeq, 2);
      expect(controller.streamingContent, 'New journal content');
      expect(
        controller.messages.map((m) => m.id),
        unorderedEquals(['restored', 'pending']),
      );
      expect(
        controller.messages.every((m) => !m.a2uiSurfaces.single.submitted),
        isTrue,
      );
      expect(find.text('Submitted'), findsNothing);
      expect(
        tester.widget<FilledButton>(button('Restored form')).onPressed,
        isNotNull,
      );
      expect(
        tester.widget<FilledButton>(button('Pending form')).onPressed,
        isNotNull,
      );
      expect(find.text('Removed form'), findsNothing);
      expect(tester.takeException(), isNull);
    });
  }

  test(
    'WebSocket resumes with the journal generation and last event ID',
    () async {
      final attempts = StreamController<Uri>();
      final channels = [_Socket(), _Socket()];
      var connections = 0;
      final client = HttpEntraApiClient(
        baseUrl: Uri.parse('https://entra.example'),
        initialReconnectDelay: Duration.zero,
        connectSocket: (uri) {
          attempts.add(uri);
          return channels[connections++];
        },
      );
      final uris = StreamIterator(attempts.stream);
      final events = StreamIterator(client.events);
      addTearDown(() async {
        await events.cancel();
        client.dispose();
        await uris.cancel();
        await attempts.close();
      });

      final first = events.moveNext();
      expect(await uris.moveNext(), isTrue);
      expect(uris.current.queryParameters, {'lastSeq': '0'});
      channels.first.control({
        'type': 'journal',
        'journalGeneration': 'original',
      });
      channels.first.sendEvent('run_started', sequence: 20);
      expect(await first, isTrue);
      final second = events.moveNext();
      unawaited(channels.first.close());
      expect(await uris.moveNext(), isTrue);
      expect(uris.current.queryParameters, {
        'lastSeq': '20',
        'journalGeneration': 'original',
        'lastEventId': 'event-20',
      });

      channels.last.control({
        'type': 'sync_required',
        'journalGeneration': 'restored',
      });
      channels.last.control({
        'type': 'journal',
        'journalGeneration': 'restored',
      });
      channels.last.send('run_started');
      expect(await second, isTrue);
      expect(events.current.seq, 1);
      expect(client.lastSeq, 1);
    },
  );

  test('HTTP decodes Edge Relay GET and A2UI POST responses', () async {
    final requests = <http.Request>[];
    final client = HttpEntraApiClient(
      baseUrl: Uri.parse('https://entra.example/base'),
      bearerToken: 'relay-token',
      httpClient: MockClient((request) async {
        requests.add(request);
        expect(request.headers['authorization'], 'Bearer relay-token');
        expect(request.url.hasQuery, isFalse);
        return switch (request.url.path) {
          '/base/api/network/edge-relay' when requests.length == 1 => _response(
            {
              'enabled': true,
              'relayUrl': 'https://edge.example',
              'lastSyncAt': _time,
              'status': 'connected',
            },
          ),
          '/base/api/network/edge-relay' => _response({
            'message': 'Not found',
          }, 404),
          '/base/api/conversations/chat%2Freview/a2ui-action' => _response(
            requests.length == 3
                ? {'accepted': true, 'runId': 'run-returned'}
                : {'accepted': false},
            202,
          ),
          _ => throw StateError('Unexpected request ${request.url}'),
        };
      }),
    );
    addTearDown(client.dispose);
    final status = await client.getEdgeRelayStatus();
    expect(
      (status.enabled, status.relayUrl, status.lastSyncAt, status.status),
      (true, 'https://edge.example', _time, 'connected'),
    );
    expect((await client.getEdgeRelayStatus()).enabled, isFalse);
    final payload = {
      'notes': '✓',
      'details': <String, Object?>{'retry': null},
    };
    Future<({bool accepted, String? runId})> submit() =>
        client.submitA2uiAction(
          _chatId,
          surfaceId: 'surface',
          componentId: 'button',
          actionName: 'save',
          payload: payload,
        );
    expect(await submit(), (accepted: true, runId: 'run-returned'));
    expect(await submit(), (accepted: false, runId: null));
    expect(requests.map((request) => request.method), [
      'GET',
      'GET',
      'POST',
      'POST',
    ]);
    expect(jsonDecode(requests.last.body), {
      'surfaceId': 'surface',
      'componentId': 'button',
      'actionName': 'save',
      'payload': payload,
    });
  });
}

const _mobile = Size(390, 844);
const _desktop = Size(1280, 800);
const _chatId = 'chat/review';
const _runId = 'review-run';
const _time = '2026-12-01T07:30:00Z';

final _reviewForm = _surface(
  [
    _component(
      'root',
      'Form',
      {'actionName': 'submit_review'},
      ['notes', 'decision', 'save'],
    ),
    _component('notes', 'Input', {
      'label': 'Notes',
      'placeholder': 'Add notes',
      'required': true,
    }),
    _component('decision', 'Select', {
      'label': 'Decision',
      'required': true,
      'options': [
        'Ready',
        {'label': 'Needs follow-up', 'value': 'follow-up'},
      ],
    }),
    _component('save', 'Button', {
      'label': 'Save',
      'actionName': 'submit_review',
    }),
  ],
  id: 'review-surface',
  title: 'Review notes',
);

A2uiActionCallback _record(List<List<Object?>> actions) =>
    (surface, component, name, payload) async =>
        actions.add([surface, component, name, payload]);

A2uiSurface _surface(
  List<A2uiComponent> components, {
  String id = 'surface',
  String? title,
}) => A2uiSurface(
  surfaceId: id,
  rootId: 'root',
  title: title,
  components: components,
);

A2uiComponent _component(
  String id,
  String type, [
  Map<String, Object?> props = const {},
  List<String>? children,
]) => A2uiComponent(id: id, type: type, props: props, children: children);

Finder _input(String label) => find.byWidgetPredicate(
  (widget) => widget is TextField && widget.decoration?.labelText == label,
);

void _viewport(WidgetTester tester, Size size) {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = size;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

Future<void> _mountSurface(
  WidgetTester tester,
  A2uiSurface surface, {
  A2uiActionCallback? onAction,
  Size size = _mobile,
  Brightness brightness = Brightness.light,
}) async {
  _viewport(tester, size);
  await tester.pumpWidget(
    MaterialApp(
      theme: EntraTheme.data(brightness),
      home: Scaffold(
        body: Padding(
          padding: const EdgeInsets.all(16),
          child: A2uiSurfaceView(surface: surface, onAction: onAction),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.ensureVisible(finder);
  await tester.pump();
  await tester.tap(finder);
  await tester.pumpAndSettle();
}

http.Response _response(Object body, [int status = 200]) =>
    http.Response.bytes(utf8.encode(jsonEncode(body)), status);

http.Response _accepted() => _response({'accepted': true}, 202);

A2uiSurface _actionSurface(String label) => _surface([
  _component('root', 'Button', {'label': label}),
], id: 'reused');

Map<String, Object?> _surfaceMessage(
  String id,
  A2uiSurface surface, {
  String? runId,
}) => {
  'id': id,
  'conversationId': _chatId,
  'role': 'assistant',
  'runId': runId,
  'content': '',
  'createdAt': _time,
  'a2uiSurfaces': [surface.toJson()],
};

Future<WorkspaceController> _mountJournal(
  WidgetTester tester,
  _Socket socket,
  FutureOr<http.Response> Function(http.Request) route,
) async {
  _viewport(tester, _desktop);
  final client = HttpEntraApiClient(
    baseUrl: Uri.parse('https://entra.example'),
    bearerToken: 'test-token',
    connectSocket: (_) => socket,
    httpClient: MockClient(
      (request) async => switch (request.url.path) {
        '/health' => _response({'status': 'ok'}),
        '/api/agents' => _response({
          'agents': [
            {'id': 'agent', 'providerId': 'simulated', 'name': 'Reviewer'},
          ],
        }),
        '/api/conversations' => _response({
          'conversations': [
            {'id': _chatId, 'agentId': 'agent', 'title': 'Review'},
          ],
        }),
        '/api/network/edge-relay' => _response({
          'enabled': false,
          'status': 'disabled',
        }),
        '/api/conversations/chat%2Freview/messages' ||
        '/api/conversations/chat%2Freview/a2ui-action' => await route(request),
        _ => _response({request.url.pathSegments.last: []}),
      },
    ),
  );
  final controller = WorkspaceController(
    client,
    initialLocale: AppLocale.en,
    isDemo: true,
  );
  await tester.pumpWidget(EntraApp(controller: controller));
  await tester.pumpAndSettle();
  return controller;
}

class _RelayClient extends DemoEntraClient {
  _RelayClient({this.empty = false});

  final bool empty;
  EdgeRelayStatus status = const EdgeRelayStatus();
  int statusReads = 0;

  @override
  Future<List<ProviderProfile>> listProviders() async =>
      empty ? [] : super.listProviders();

  @override
  Future<EdgeRelayStatus> getEdgeRelayStatus() async {
    statusReads++;
    return status;
  }
}

class _Socket implements WebSocketChannel, WebSocketSink {
  final _frames = StreamController<String>();
  int _seq = 0;

  void control(Map<String, Object?> frame) => _frames.add(jsonEncode(frame));

  void send(String type, [Map<String, Object?> payload = const {}]) =>
      sendEvent(type, payload: payload);

  void sendEvent(
    String type, {
    Map<String, Object?> payload = const {},
    int? sequence,
    String runId = _runId,
  }) {
    final seq = _seq = sequence ?? _seq + 1;
    _frames.add(
      jsonEncode({
        'event': {
          'seq': seq,
          'id': 'event-$seq',
          'conversationId': _chatId,
          'runId': runId,
          'type': type,
          'payload': payload,
          'createdAt': _time,
        },
      }),
    );
  }

  @override
  Future<void> get ready async {}

  @override
  Stream<String> get stream => _frames.stream;

  @override
  WebSocketSink get sink => this;

  @override
  Future<void> close([int? closeCode, String? closeReason]) => _frames.close();

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
