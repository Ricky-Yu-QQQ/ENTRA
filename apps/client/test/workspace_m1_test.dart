import 'dart:async';
import 'dart:convert';
import 'dart:ui' show PointerDeviceKind;

import 'package:entra_client/contracts/entra_contracts.g.dart';
import 'package:entra_client/l10n/app_strings.dart';
import 'package:entra_client/main.dart';
import 'package:entra_client/services/demo_entra_client.dart';
import 'package:entra_client/services/entra_api_client.dart';
import 'package:entra_client/state/workspace_controller.dart';
import 'package:entra_client/theme/entra_theme.dart';
import 'package:entra_client/ui/widgets/command_palette.dart';
import 'package:entra_client/ui/widgets/message_card.dart';
import 'package:entra_client/ui/widgets/trace_waterfall.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

const _sidebar = ValueKey('workspace-sidebar');
const _conversation = ValueKey('workspace-conversation');
const _context = ValueKey('workspace-context');
const _composer = ValueKey('workspace-composer');

Future<WorkspaceController> _pumpWorkspace(
  WidgetTester tester, {
  Size size = const Size(1440, 900),
  ThemeMode mode = ThemeMode.dark,
  EntraClient? client,
  bool openMobileChat = true,
}) async {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = size;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final controller = WorkspaceController(
    client ?? DemoEntraClient(),
    initialLocale: AppLocale.en,
    isDemo: true,
  )..setThemeMode(mode);
  await tester.pumpWidget(EntraApp(controller: controller));
  await tester.pumpAndSettle();
  if (size.width < 840 && openMobileChat) {
    await tester.tap(
      find.byKey(ValueKey('conversation-${controller.activeConversationId}')),
    );
    await tester.pumpAndSettle();
  }
  return controller;
}

EntraTheme _tokens(WidgetTester tester) =>
    EntraTheme.of(tester.element(find.byKey(_conversation)));

void main() {
  testWidgets(
    'EntraTheme installs dark and light tokens and switches in place',
    (tester) async {
      await _pumpWorkspace(tester);
      final dark = _tokens(tester);
      expect(dark.bgSidebar, const Color(0xff1a1a1a));
      expect(dark.bgCanvas, const Color(0xff1a1a1a));
      expect(dark.bgSurface, const Color(0xff212121));
      expect(dark.bgSurfaceRaised, const Color(0xff242424));
      expect(dark.bgControlActive, const Color(0xff2a2a2a));
      expect(dark.border, const Color(0xff252525));
      expect(dark.borderStrong, const Color(0xff393939));
      expect(dark.textPrimary, const Color(0xfff4f4f4));
      expect(dark.textSecondary, const Color(0xffd4d4d4));
      expect(dark.textMuted, const Color(0xff9b9b9b));
      expect(dark.groupedRadius, BorderRadius.circular(16));
      expect(dark.code.fontFamily, 'Inter');
      expect(
        Theme.of(tester.element(find.byKey(_conversation)))
            .textTheme
            .bodyMedium!
            .fontFamily,
        contains('Inter'),
      );

      await tester.tap(find.byTooltip('Toggle theme'));
      await tester.pumpAndSettle();
      final light = _tokens(tester);
      expect(light.bgCanvas, const Color(0xfffafafb));
      expect(light.bgSidebar, const Color(0xfffafafb));
      expect(light.bgSurface, const Color(0xffffffff));
      expect(light.bgSurfaceRaised, const Color(0xffefeff2));
      expect(light.bgControlHover, const Color(0xffe8e8ed));
      expect(light.bgControlActive, const Color(0xffefeff2));
      expect(light.textPrimary, const Color(0xff111114));
      expect(light.textSecondary, const Color(0xff66666e));
      expect(light.textMuted, const Color(0xff66666e));
      expect(dark.accentText, const Color(0xff4389f5));
      expect(light.accentText, const Color(0xff215ba9));
      for (final theme in [dark, light]) {
        expect(theme.accent, const Color(0xff4389f5));
        expect(
          theme.providerColor('codex-app-server'),
          const Color(0xffa77bea),
        );
        expect(theme.providerColor('grok-acp'), const Color(0xff42bd83));
      }
      expect(dark.success, const Color(0xff42bd83));
      expect(dark.warning, const Color(0xffff914d));
      expect(dark.danger, const Color(0xffe36c6c));
      expect(light.success, const Color(0xff187a41));
      expect(light.warning, const Color(0xff925500));
      expect(light.danger, const Color(0xffb82435));
      expect(
        dark.lerp(light, .5).bgCanvas,
        Color.lerp(dark.bgCanvas, light.bgCanvas, .5),
      );
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('1440×900 desktop arranges and collapses three panes', (
    tester,
  ) async {
    await _pumpWorkspace(tester);
    expect(find.byKey(_context), findsNothing);
    await tester.tap(find.byTooltip('Open context'));
    await tester.pumpAndSettle();
    final left = tester.getRect(find.byKey(_sidebar));
    final center = tester.getRect(find.byKey(_conversation));
    final right = tester.getRect(find.byKey(_context));
    expect(left.right, center.left);
    expect(center.right, lessThan(right.left));
    expect(center.top, left.top);
    expect(center.top, right.top);
    expect(find.byKey(_composer), findsOneWidget);
    await tester.tap(find.byTooltip('Collapse context'));
    await tester.pumpAndSettle();
    expect(find.byKey(_context), findsNothing);
    expect(
      tester.getSize(find.byKey(_conversation)).width,
      greaterThan(center.width),
    );

    await tester.tap(find.byKey(const ValueKey('rail-tasks')));
    await tester.pumpAndSettle();
    expect(find.byKey(_sidebar), findsNothing);
    expect(find.byKey(_conversation), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('desktop tooltip dismisses on click while still hovered', (
    tester,
  ) async {
    final controller = await _pumpWorkspace(tester);
    final button = find.byTooltip('Toggle theme');
    final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
    await mouse.addPointer(location: Offset.zero);
    addTearDown(mouse.removePointer);
    await mouse.moveTo(tester.getCenter(button));
    await tester.pumpAndSettle();
    expect(find.text('Toggle theme', findRichText: true), findsOneWidget);

    await mouse.down(tester.getCenter(button));
    await mouse.up();
    await tester.pumpAndSettle();
    expect(controller.themeMode, ThemeMode.light);
    expect(find.text('Toggle theme', findRichText: true), findsNothing);
  });

  testWidgets('filled primary buttons meet WCAG contrast in both themes', (
    tester,
  ) async {
    for (final brightness in Brightness.values) {
      await tester.pumpWidget(
        MaterialApp(
          theme: EntraTheme.data(brightness),
          home: Scaffold(
            body: FilledButton(onPressed: () {}, child: const Text('Approve')),
          ),
        ),
      );
      await tester.pumpAndSettle();
      final label = tester.element(find.text('Approve'));
      final foreground = DefaultTextStyle.of(label).style.color!;
      final background = tester
          .widget<Material>(
            find.descendant(
              of: find.byType(FilledButton),
              matching: find.byType(Material),
            ),
          )
          .color!;
      final tokens = EntraTheme.of(label);
      expect(background, tokens.primaryFill);
      expect(foreground, tokens.primaryInk);
      expect(
        background,
        brightness == Brightness.dark
            ? const Color(0xfff0f0f0)
            : const Color(0xff111114),
      );
      expect(
        foreground,
        brightness == Brightness.dark ? const Color(0xff0d0d0d) : Colors.white,
      );
      final luminances = [
        foreground.computeLuminance(),
        background.computeLuminance(),
      ]..sort();
      expect(
        (luminances.last + .05) / (luminances.first + .05),
        greaterThanOrEqualTo(4.5),
      );
    }
  });

  testWidgets('390×844 mobile uses a single pane and working drawers', (
    tester,
  ) async {
    final controller = await _pumpWorkspace(
      tester,
      size: const Size(390, 844),
      mode: ThemeMode.light,
    );
    expect(tester.getSize(find.byKey(_conversation)).width, 390);
    expect(find.byKey(_sidebar).hitTestable(), findsNothing);
    expect(find.byKey(_context).hitTestable(), findsNothing);
    expect(find.byKey(_composer).hitTestable(), findsOneWidget);

    await tester.tap(find.byTooltip('Conversation actions'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Open context'));
    await tester.pumpAndSettle();
    expect(find.text('Task & Context').hitTestable(), findsOneWidget);
    final scaffold = tester.state<ScaffoldState>(find.byType(Scaffold));
    scaffold.closeEndDrawer();
    await tester.pumpAndSettle();

    await tester.tap(find.byTooltip('Back to conversations'));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('Open navigation'));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const ValueKey('drawer-chat')).hitTestable(),
      findsNothing,
    );
    await tester.tap(find.byKey(const ValueKey('drawer-settings')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('settings-link-memory')));
    await tester.pumpAndSettle();
    expect(controller.activeTab, WorkspaceTab.memory);
    expect(find.text('No memory entries yet.'), findsOneWidget);
    expect(find.byKey(_composer), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('840 px is the desktop breakpoint', (tester) async {
    await _pumpWorkspace(tester, size: const Size(840, 740));
    expect(find.byKey(_sidebar).hitTestable(), findsOneWidget);
    expect(find.byKey(_context).hitTestable(), findsNothing);
    tester.view.physicalSize = const Size(839, 740);
    await tester.pumpAndSettle();
    expect(find.byKey(_sidebar).hitTestable(), findsNothing);
    expect(find.byKey(_context).hitTestable(), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'a prompt streams text, live trace and cache metrics, then persists',
    (tester) async {
      final controller = await _pumpWorkspace(
        tester,
        size: const Size(390, 844),
      );
      await tester.enterText(find.byKey(_composer), 'Inspect the project');
      await tester.pump();
      await tester.tap(find.byTooltip('Send message'));
      await tester.pump();
      expect(controller.isStreaming, isTrue);
      expect(find.text('Inspect the project'), findsOneWidget);
      expect(find.text('Streaming'), findsOneWidget);
      expect(find.byTooltip('Stop response'), findsOneWidget);

      await tester.pump(const Duration(milliseconds: 220));
      await tester.pump();
      expect(find.text('The demo received your message.'), findsOneWidget);
      final trace = find.byType(TraceWaterfall);
      expect(trace, findsOneWidget);
      expect(find.text('Load workspace context'), findsNothing);
      await tester.tap(
        find.descendant(of: trace, matching: find.text('Thinking')),
      );
      await tester.pump();
      expect(
        find.descendant(of: trace, matching: find.text('Cache Hit 75%')),
        findsOneWidget,
      );
      expect(find.text('TTFT 220 ms'), findsOneWidget);
      expect(find.text('48.2 tok/s'), findsOneWidget);
      expect(find.text('Load workspace context'), findsOneWidget);
      expect(find.text('214 ms'), findsOneWidget);
      expect(
        find.descendant(of: trace, matching: find.byIcon(Icons.check)),
        findsOneWidget,
      );

      await tester.pump(const Duration(milliseconds: 440));
      await tester.pumpAndSettle();
      expect(controller.isStreaming, isFalse);
      expect(find.text('Streaming'), findsNothing);
      expect(find.textContaining('copy this response'), findsOneWidget);
      expect(find.text('Load workspace context'), findsOneWidget);
      expect(
        controller.messages.where((message) => message.runId != null),
        hasLength(2),
      );
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('copy returns raw content and previews expose full code', (
    tester,
  ) async {
    final content =
        'Review the implementation.\n\n```dart\n'
        '${List.generate(24, (index) => 'print($index);').join('\n')}\n```';
    final copied = <String>[];
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') {
        copied.add((call.arguments as Map)['text'] as String);
      }
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );

    await _pumpWorkspace(
      tester,
      size: const Size(390, 844),
      client: _TestClient(content: content),
    );
    await tester.tap(find.byTooltip('Message actions'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Copy message'));
    await tester.pump();
    expect(copied, [content]);
    expect(find.text('Copied to clipboard'), findsOneWidget);

    await tester.tap(find.byTooltip('Copy dart'));
    await tester.pump();
    expect(copied.last, endsWith('print(23);'));
    expect(copied.last, isNot(contains('```')));

    await tester.tap(find.byTooltip('Message actions'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Expand preview'));
    await tester.pumpAndSettle();
    expect(find.byType(Dialog), findsOneWidget);
    expect(
      find.descendant(
        of: find.byType(Dialog),
        matching: find.byType(SelectionArea),
      ),
      findsOneWidget,
    );
    expect(find.textContaining('print(23);').hitTestable(), findsOneWidget);
    await tester.tap(find.byTooltip('Copy preview'));
    await tester.pump();
    expect(copied.last, content);
    await tester.tap(find.byTooltip('Close preview'));
    await tester.pumpAndSettle();
    expect(find.byType(Dialog), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('Markdown prose renders before and after fenced code', (
    tester,
  ) async {
    const content =
        '# Review notes\n\n'
        '- Check **contrast**\n'
        '* Keep *emphasis* and `inline code`\n\n'
        '```dart\nprint("**literal**");\n```\n\n'
        '## Summary\nAll **done**.';
    await _pumpWorkspace(tester, client: _TestClient(content: content));

    final before = tester.widget<Text>(
      find.text(
        'Review notes\n\n•  Check contrast\n•  Keep emphasis and inline code',
      ),
    );
    final spans = (before.textSpan! as TextSpan).children!.cast<TextSpan>();
    expect(
      spans
          .firstWhere((span) => span.toPlainText() == 'Review notes')
          .style!
          .fontSize,
      greaterThan(before.style!.fontSize!),
    );
    expect(
      spans
          .firstWhere((span) => span.toPlainText() == 'contrast')
          .style!
          .fontWeight,
      FontWeight.w700,
    );
    expect(
      spans
          .firstWhere((span) => span.toPlainText() == 'emphasis')
          .style!
          .fontStyle,
      FontStyle.italic,
    );
    expect(
      spans
          .firstWhere((span) => span.toPlainText() == 'inline code')
          .style!
          .fontFamily,
      'Inter',
    );
    expect(find.text('print("**literal**");'), findsOneWidget);
    expect(find.text('Summary\nAll done.'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('workspace-expand-message')));
    await tester.pumpAndSettle();
    expect(
      find.descendant(
        of: find.byType(Dialog),
        matching: find.text('Summary\nAll done.'),
      ),
      findsOneWidget,
    );
  });

  testWidgets('trace details can be copied and opened in full', (tester) async {
    final detail = List.generate(
      30,
      (index) => 'Output line $index',
    ).join('\n');
    final copied = <String>[];
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') {
        copied.add((call.arguments as Map)['text'] as String);
      }
      return null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );

    await tester.pumpWidget(
      MaterialApp(
        theme: EntraTheme.data(Brightness.dark),
        home: Scaffold(
          body: TraceWaterfall(
            steps: [
              TraceStep(
                id: 'tool',
                kind: 'tool',
                label: 'Read file',
                status: 'completed',
                startedAt: '',
                durationMs: 5,
                detail: detail,
              ),
            ],
          ),
        ),
      ),
    );
    await tester.tap(find.text('Thinking'));
    await tester.pumpAndSettle();
    expect(tester.widget<Text>(find.text(detail)).maxLines, 2);
    await tester.tap(find.text('Copy'));
    await tester.pump();
    expect(copied, [detail]);
    await tester.tap(find.text('Expand Preview'));
    await tester.pumpAndSettle();
    expect(find.text('Preview · Read file'), findsOneWidget);
    final preview = find.descendant(
      of: find.byType(SelectionArea),
      matching: find.text(detail),
    );
    expect(tester.widget<Text>(preview).maxLines, isNull);
    await tester.tap(find.byTooltip('Copy preview'));
    await tester.pump();
    expect(copied, [detail, detail]);
  });

  testWidgets(
    'a failed first prompt keeps its draft in the created conversation',
    (tester) async {
      final client = _RetryClient();
      final controller = await _pumpWorkspace(tester, client: client);
      await tester.tap(find.byTooltip('Create conversation'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('New conversation'));
      await tester.pumpAndSettle();
      expect(controller.activeConversationId, isNull);

      final composer = find.byKey(_composer);
      await tester.enterText(composer, 'Keep this draft');
      await tester.pump();
      await tester.tap(find.byTooltip('Send message'));
      await tester.pumpAndSettle();

      final conversationId = controller.activeConversationId;
      expect(conversationId, isNotNull);
      expect(find.text('The prompt could not be submitted.'), findsOneWidget);
      expect(
        tester.widget<TextField>(composer).controller!.text,
        'Keep this draft',
      );

      await tester.tap(find.byTooltip('Send message'));
      await tester.pump();
      expect(client.promptConversationIds, [conversationId, conversationId]);
      expect(controller.isStreaming, isTrue);
      expect(tester.widget<TextField>(composer).controller!.text, isEmpty);

      await tester.tap(find.byTooltip('Stop response'));
      await tester.pumpAndSettle();
      expect(controller.isStreaming, isFalse);
      expect(controller.runStatus, 'Cancelled');
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'approval cards invoke approve and reject once and resolve in chat',
    (tester) async {
      final client = _TestClient();
      final controller = await _pumpWorkspace(
        tester,
        size: const Size(390, 844),
        client: client,
      );
      for (final (id, button, decision) in [
        ('approve-id', 'Approve', true),
        ('reject-id', 'Reject', false),
      ]) {
        client.requestApproval(id);
        await tester.pumpAndSettle();
        expect(find.byType(ApprovalCard), findsOneWidget);
        expect(find.text('Create a local note'), findsOneWidget);
        await tester.tap(find.text(button));
        await tester.pumpAndSettle();
        expect(controller.pendingApprovals, isEmpty);
        expect(find.byType(ApprovalCard), findsNothing);
        expect(client.resolutions.last, (id, decision, null));
      }
      expect(client.resolutions, hasLength(2));
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('forget memory card shows the record before approval', (
    tester,
  ) async {
    final client = _TestClient();
    await _pumpWorkspace(tester, size: const Size(390, 844), client: client);
    client.requestApproval('forget-id', toolName: 'entra.forget_memory');
    await tester.pumpAndSettle();

    expect(find.text('Forget memory'), findsOneWidget);
    expect(find.text('Shift notes'), findsOneWidget);
    expect(
      find.text('The next shift handles the Friday handoff.'),
      findsOneWidget,
    );
    expect(find.text('docs/note.txt'), findsNothing);
    await tester.tap(find.text('Approve'));
    await tester.pumpAndSettle();
    expect(client.resolutions.single, ('forget-id', true, null));
    expect(find.text('Forget memory'), findsNothing);
  });

  testWidgets('parameter confirmation submits edited values and a diff opens', (
    tester,
  ) async {
    final client = _TestClient(withArtifact: true);
    await _pumpWorkspace(tester, size: const Size(390, 844), client: client);
    expect(find.byType(ArtifactDiffCard), findsOneWidget);
    await tester.tap(find.byTooltip('Expand preview'));
    await tester.pumpAndSettle();
    expect(
      find.textContaining('+Updated note', findRichText: true).hitTestable(),
      findsOneWidget,
    );
    await tester.tap(find.byTooltip('Close preview'));
    await tester.pumpAndSettle();

    client.requestApproval('params', fields: {'Path': 'note.txt'});
    await tester.pumpAndSettle();
    expect(find.byType(ParamFormCard), findsOneWidget);
    final field = find.descendant(
      of: find.byType(ParamFormCard),
      matching: find.byType(TextFormField),
    );
    await tester.enterText(field, 'revised.txt');
    await tester.tap(find.text('Confirm parameters'));
    await tester.pumpAndSettle();
    final resolution = client.resolutions.single;
    expect(resolution.$1, 'params');
    expect(resolution.$2, isTrue);
    expect(resolution.$3, {'Path': 'revised.txt'});
    expect(tester.takeException(), isNull);
  });

  testWidgets('an artifact without an inline preview loads on demand', (
    tester,
  ) async {
    final firstAttempt = Completer<String>();
    final content = Completer<String>();
    final responses = [firstAttempt.future, content.future].iterator;
    final client = _TestClient(
      withArtifact: true,
      artifactPreview: null,
      artifactContent: () {
        responses.moveNext();
        return responses.current;
      },
    );
    await _pumpWorkspace(tester, size: const Size(390, 844), client: client);
    expect(client.artifactRequests, isEmpty);
    await tester.tap(find.text('Load preview'));
    await tester.pump();
    expect(client.artifactRequests, ['diff-1']);
    expect(find.byType(LinearProgressIndicator), findsOneWidget);
    firstAttempt.completeError(const EntraApiException('Temporary failure'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Retry loading preview'));
    await tester.pump();
    expect(client.artifactRequests, ['diff-1', 'diff-1']);

    content.complete('-Original\n+Fetched preview');
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('Expand preview'));
    await tester.pumpAndSettle();
    expect(
      find.descendant(
        of: find.byType(Dialog),
        matching: find.textContaining('+Fetched preview', findRichText: true),
      ),
      findsOneWidget,
    );
    expect(client.artifactRequests, ['diff-1', 'diff-1']);
  });

  testWidgets('Cmd+K and Ctrl+K open a searchable keyboard command palette', (
    tester,
  ) async {
    final controller = await _pumpWorkspace(tester);
    Future<void> shortcut(LogicalKeyboardKey modifier) async {
      await tester.sendKeyDownEvent(modifier);
      await tester.sendKeyEvent(LogicalKeyboardKey.keyK);
      await tester.sendKeyUpEvent(modifier);
      await tester.pumpAndSettle();
    }

    await shortcut(LogicalKeyboardKey.metaLeft);
    expect(find.byType(CommandPalette), findsOneWidget);
    final query = find.byKey(const ValueKey('command-palette-query'));
    await tester.enterText(query, 'no-matching-item');
    await tester.pump();
    expect(find.text('No matching commands'), findsOneWidget);
    await tester.enterText(query, 'groK');
    await tester.pump();
    expect(
      find.descendant(
        of: find.byType(CommandPalette),
        matching: find.text('Build'),
      ),
      findsOneWidget,
    );
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await tester.pumpAndSettle();
    expect(controller.activeAgentId, 'build');
    expect(find.byType(CommandPalette), findsNothing);

    await shortcut(LogicalKeyboardKey.controlLeft);
    expect(find.byType(CommandPalette), findsOneWidget);
    await tester.enterText(query, 'open memory');
    await tester.pump();
    await tester.tap(find.text('Open Memory'));
    await tester.pumpAndSettle();
    expect(controller.activeTab, WorkspaceTab.memory);
    expect(find.byType(CommandPalette), findsNothing);
    expect(tester.takeException(), isNull);
  });

  test('live HTTP transport maps all M1 routes and encodes payloads', () async {
    final requests = <http.Request>[];
    final client = HttpEntraApiClient(
      baseUrl: Uri.parse('http://127.0.0.1:3192'),
      bearerToken: 'auth-token',
      httpClient: MockClient((request) async {
        requests.add(request);
        if (request.method == 'POST') {
          return switch (request.url.path) {
            '/api/agents' => http.Response('{"agent":{"id":"new-agent"}}', 201),
            '/api/conversations' => http.Response('{"id":"new-chat"}', 201),
            _ => http.Response('', 204),
          };
        }
        if (request.url.path.endsWith('/capabilities')) {
          return http.Response('', 404);
        }
        final body = switch (request.url.pathSegments.last) {
          'providers' => '{"providers":[{"id":"codex"}]}',
          'agents' => '{"data":{"agents":[{"id":"code"}]}}',
          'conversations' => '[{"id":"chat"}]',
          'messages' => '[{"id":"msg","content":"你好"}]',
          _ => '{"status":"ok"}',
        };
        return http.Response.bytes(utf8.encode(body), 200);
      }),
    );
    addTearDown(client.dispose);
    await client.health();
    expect((await client.listProviders()).single.id, 'codex');
    expect((await client.listAgents()).single.id, 'code');
    expect((await client.listConversations()).single.id, 'chat');
    expect(client.threadMetadata, isNull);
    expect((await client.listMessages('a/b')).single.content, '你好');
    expect(
      (await client.createAgent(name: 'Code', providerId: 'codex')).id,
      'new-agent',
    );
    expect(
      (await client.createConversation(agentId: 'code', title: 'Notes')).id,
      'new-chat',
    );
    await client.prompt('a/b', 'Hello');
    await client.cancel('a/b');
    await client.resolveApproval('a#b', approved: false);

    expect(requests.map((request) => '${request.method} ${request.url.path}'), [
      'GET /health',
      'GET /api/providers',
      'GET /api/agents',
      'GET /api/conversations',
      'GET /api/conversations/a%2Fb/messages',
      'POST /api/agents',
      'POST /api/conversations',
      'GET /api/execution/capabilities',
      'GET /api/runtime/capabilities',
      'POST /api/conversations/a%2Fb/prompt',
      'GET /api/execution/capabilities',
      'GET /api/runtime/capabilities',
      'POST /api/conversations/a%2Fb/cancel',
      'POST /api/approvals/a%23b/resolve',
    ]);
    expect(jsonDecode(requests[9].body), {'content': 'Hello'});
    expect(jsonDecode(requests.last.body), {'approved': false});
    expect(
      requests
          .where((request) => request.url.hasQuery)
          .single
          .url
          .queryParameters,
      {'threads': '1'},
    );
    expect(
      requests.map((request) => request.headers['authorization']),
      everyElement('Bearer auth-token'),
    );
  });

  test('loads collaboration metadata and sends a group reply', () async {
    final client = HttpEntraApiClient(
      baseUrl: Uri.parse('http://127.0.0.1:3192'),
      httpClient: MockClient((request) async {
        final path = request.url.path;
        if (path == '/api/conversations' && request.method == 'GET') {
          expect(request.url.queryParameters, {'threads': '1'});
          return http.Response(
            '{"conversations":[{"id":"main"}],'
            '"threads":[{"id":"main","spaceId":"space","kind":"main"}]}',
            200,
          );
        }
        if (path == '/api/conversations/main/side-threads') {
          expect(jsonDecode(request.body), {
            'title': 'Review',
            'branchMessageId': 'source',
          });
          return http.Response(
            '{"conversation":{"id":"side"},"thread":'
            '{"id":"side","spaceId":"space","kind":"side","branchMessageId":"source"}}',
            201,
          );
        }
        if (path == '/api/channels/room') {
          expect(request.url.queryParameters, {'before': '9'});
          return http.Response(
            '{"channel":{"id":"room"},"messages":'
            '[{"id":"question","seq":8}],"nextBefore":8,"pending":0,'
            '"members":[{"agentId":"lead","threadId":"member-thread"}]}',
            200,
          );
        }
        expect(path, '/api/channels/room/messages');
        expect(request.method, 'POST');
        expect(jsonDecode(request.body), {
          'content': 'Looks good',
          'replyToMessageId': 'question',
        });
        return http.Response('{}', 202);
      }),
    );
    addTearDown(client.dispose);
    expect((await client.listConversations()).single.id, 'main');
    expect(client.threadMetadata?['main']?.spaceId, 'space');
    final branch = await client.createSideThread(
      'main',
      'Review',
      branchMessageId: 'source',
    );
    expect(branch.thread.kind, 'side');
    expect(branch.thread.branchMessageId, 'source');
    final history = await client.readChannel('room', before: 9);
    expect(history.messages.single.id, 'question');
    expect(history.memberThreads, {'lead': 'member-thread'});
    expect(history.nextBefore, 8);
    await client.sendChannelMessage('room', 'Looks good', replyTo: 'question');
  });

  test(
    'artifact transport uses the token and returns raw UTF-8 content',
    () async {
      const token = 'local + / token';
      final client = HttpEntraApiClient(
        baseUrl: Uri.https('entra.example', '/', {'token': token}),
        httpClient: MockClient((request) async {
          expect(request.method, 'GET');
          expect(request.url.pathSegments, ['api', 'artifacts', 'a/b']);
          expect(request.url.hasQuery, isFalse);
          expect(request.headers['authorization'], 'Bearer $token');
          return http.Response.bytes(utf8.encode('+你好\n'), 200);
        }),
      );
      addTearDown(client.dispose);
      expect(await client.fetchArtifactContent('a/b'), '+你好\n');
    },
  );

  test(
    'message merge preserves sequence order and replaces optimistic replies',
    () async {
      MessageModel message(String id, String time, {int? seq, String? runId}) =>
          MessageModel.fromJson({
            'id': id,
            'conversationId': 'demo-chat',
            'createdAt': '2026-12-01T10:$time:00Z',
            'role': 'assistant',
            'seq': seq,
            'runId': runId,
          });

      final client = _MessageOrderClient([
        message('third', '04', seq: 3),
        message('second', '00', seq: 2),
        message('first-b', '03', seq: 1),
        message('first-a', '02', seq: 1),
        message('legacy', '01'),
      ]);
      final controller = WorkspaceController(
        client,
        initialLocale: AppLocale.en,
      );
      addTearDown(controller.dispose);
      Iterable<String> ids() =>
          controller.messages.map((message) => message.id);
      await controller.start();
      expect(ids(), ['legacy', 'first-a', 'first-b', 'second', 'third']);

      client.updates.add(
        const TaskEventModel(
          seq: 42,
          id: 'evt-42',
          conversationId: 'demo-chat',
          runId: 'run-1',
          type: 'run_finished',
          payload: {'content': 'Optimistic reply'},
          createdAt: '2026-12-01T10:03:30Z',
        ),
      );
      await Future<void>.delayed(Duration.zero);
      expect(ids(), [
        'legacy',
        'first-a',
        'first-b',
        'second',
        'stream-run-1',
        'third',
      ]);

      client.remote = [
        message('persisted', '00', seq: 4, runId: 'run-1'),
        ...client.remote,
      ];
      await controller.refresh();
      expect(ids(), [
        'legacy',
        'first-a',
        'first-b',
        'second',
        'third',
        'persisted',
      ]);

      client.remote = [
        const MessageModel(
          id: 'assistant-mail',
          conversationId: 'demo-chat',
          seq: 5,
          role: 'system',
          content: '← Verifier\nSignature accepted.',
          createdAt: '2026-12-01T10:04:00Z',
          traceSteps: [],
          artifacts: [],
          a2uiSurfaces: [],
        ),
        ...client.remote,
      ];
      client.updates.add(
        const TaskEventModel(
          seq: 43,
          id: 'evt-43',
          conversationId: 'demo-chat',
          type: 'message_added',
          payload: {
            'createdConversation': {'id': 'verifier-chat', 'title': 'Verifier'},
          },
          createdAt: '2026-12-01T10:04:00Z',
        ),
      );
      await Future<void>.delayed(Duration.zero);
      expect(ids().last, 'assistant-mail');
      expect(
        controller.conversations.map((chat) => chat.id),
        contains('verifier-chat'),
      );
    },
  );

  test(
    'WebSocket authenticates and resumes after the last valid event',
    () async {
      final attempts = StreamController<Uri>();
      final channels = [_TestSocket(), _TestSocket()];
      var connections = 0;
      final client = HttpEntraApiClient(
        baseUrl: Uri.parse('https://entra.example'),
        localAccessToken: 'socket + token',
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
        for (final socket in channels) {
          if (!socket.frames.isClosed) await socket.frames.close();
        }
      });

      final first = events.moveNext();
      expect(await uris.moveNext(), isTrue);
      expect(uris.current.scheme, 'wss');
      expect(uris.current.path, '/ws');
      expect(uris.current.queryParameters, {
        'lastSeq': '0',
        'token': 'socket + token',
      });
      channels.first.frames.add('{"type":"connected"}');
      channels.first.frames.add('{not JSON');
      channels.first.send(-1);
      channels.first.send(0);
      channels.first.send(100, overrides: {'type': 'unknown'});
      channels.first.send(101, overrides: {'seq': 101.5});
      channels.first.send(102, overrides: {'conversationId': 7});
      channels.first.send(103, overrides: {'payload': []});
      channels.first.send(4);
      expect(await first, isTrue);
      expect(events.current.seq, 4);
      expect(client.connection.value, EntraConnection.connected);

      final second = events.moveNext();
      channels.first.send(104, overrides: {'id': null});
      channels.first.send(105, overrides: {'createdAt': null});
      unawaited(channels.first.frames.close());
      expect(await uris.moveNext(), isTrue);
      expect(uris.current.queryParameters, {
        'lastSeq': '4',
        'token': 'socket + token',
      });
      channels.last.send(4);
      channels.last.send(
        5,
        overrides: {'type': 'message_added', 'runId': null},
      );
      expect(await second, isTrue);
      expect(events.current.seq, 5);
      expect(events.current.type, 'message_added');
      expect(client.connection.value, EntraConnection.connected);
    },
  );
}

class _TestClient extends DemoEntraClient {
  _TestClient({
    this.content = 'Ready',
    this.withArtifact = false,
    this.artifactPreview = '-Old note\n+Updated note',
    this.artifactContent,
  });

  final String content;
  final bool withArtifact;
  final String? artifactPreview;
  final Future<String> Function()? artifactContent;
  final artifactRequests = <String>[];
  final updates = StreamController<TaskEventModel>.broadcast();
  final resolutions = <(String, bool, Map<String, String>?)>[];
  int _seq = 0;

  @override
  Stream<TaskEventModel> get events => updates.stream;

  @override
  Future<List<MessageModel>> listMessages(String id) async => [
    MessageModel.fromJson({
      'id': 'assistant-message',
      'conversationId': id,
      'role': 'assistant',
      'content': content,
      'artifacts': [
        if (withArtifact)
          {
            'id': 'diff-1',
            'name': 'note.txt',
            'path': 'docs/note.txt',
            'kind': 'diff',
            'preview': artifactPreview,
          },
      ],
    }),
  ];

  @override
  Future<String> fetchArtifactContent(String artifactId) {
    artifactRequests.add(artifactId);
    return artifactContent?.call() ?? super.fetchArtifactContent(artifactId);
  }

  @override
  Future<({String title, String content})> fetchMemoryApprovalPreview(
    String approvalId,
  ) async => (
    title: 'Shift notes',
    content: 'The next shift handles the Friday handoff.',
  );

  void requestApproval(
    String id, {
    Map<String, String>? fields,
    String toolName = 'Write file',
  }) {
    updates.add(
      TaskEventModel(
        seq: ++_seq,
        id: 'event-$id',
        type: 'approval_requested',
        conversationId: 'demo-chat',
        payload: {
          'approval': {
            'id': id,
            'toolName': toolName,
            'summary': 'Create a local note',
            'riskLevel': 'low',
            'commandOrArgs': 'docs/note.txt',
            'status': 'pending',
          },
          'fields': ?fields,
        },
        createdAt: '',
      ),
    );
  }

  @override
  Future<void> resolveApproval(
    String approvalId, {
    required bool approved,
    Map<String, String>? parameters,
  }) async {
    resolutions.add((approvalId, approved, parameters));
  }

  @override
  void dispose() {
    unawaited(updates.close());
    super.dispose();
  }
}

class _MessageOrderClient extends _TestClient {
  _MessageOrderClient(this.remote);

  List<MessageModel> remote;

  @override
  Future<List<MessageModel>> listMessages(String id) async => remote;
}

class _RetryClient extends DemoEntraClient {
  final promptConversationIds = <String>[];

  @override
  Future<void> prompt(String conversationId, String content) async {
    promptConversationIds.add(conversationId);
    if (promptConversationIds.length == 1) {
      throw const EntraApiException('The prompt could not be submitted.');
    }
    await super.prompt(conversationId, content);
  }
}

class _TestSocket implements WebSocketChannel {
  final frames = StreamController<String>();

  void send(int seq, {Map<String, Object?> overrides = const {}}) => frames.add(
    jsonEncode({
      'event': {
        'seq': seq,
        'id': 'evt-$seq',
        'type': 'message_delta',
        'payload': {'delta': 'message $seq'},
        'createdAt': '',
        ...overrides,
      },
    }),
  );

  @override
  Future<void> get ready => Future.value();

  @override
  Stream<String> get stream => frames.stream;

  @override
  WebSocketSink get sink => _TestSocketSink();

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _TestSocketSink implements WebSocketSink {
  @override
  Future<void> close([int? closeCode, String? closeReason]) async {}

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
