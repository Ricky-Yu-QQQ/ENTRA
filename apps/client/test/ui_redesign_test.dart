import 'package:entra_client/a2ui/a2ui_renderer.dart';
import 'package:entra_client/contracts/entra_contracts.g.dart';
import 'package:entra_client/l10n/app_strings.dart';
import 'package:entra_client/main.dart';
import 'package:entra_client/services/demo_entra_client.dart';
import 'package:entra_client/services/entra_api_client.dart';
import 'package:entra_client/services/workspace_preferences.dart';
import 'package:entra_client/state/workspace_controller.dart';
import 'package:entra_client/theme/entra_theme.dart';
import 'package:entra_client/ui/agent_profile_view.dart';
import 'package:entra_client/ui/devices_view.dart';
import 'package:entra_client/ui/providers_view.dart';
import 'package:entra_client/ui/settings_view.dart';
import 'package:entra_client/ui/usage_view.dart';
import 'package:entra_client/ui/widgets/command_palette.dart';
import 'package:entra_client/ui/widgets/entra_brand.dart';
import 'package:entra_client/ui/widgets/message_card.dart';
import 'package:entra_client/ui/widgets/trace_waterfall.dart';
import 'package:entra_client/ui/widgets/v3_side_nav.dart';
import 'package:entra_client/ui/widgets/workspace_manager.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_test/flutter_test.dart';

const _sidebar = ValueKey('workspace-sidebar');
const _topBar = ValueKey('workspace-top-bar');
const _localeToggle = ValueKey('workspace-locale-toggle');
const _composer = ValueKey('workspace-composer');
const _contextPanel = ValueKey('workspace-context');
const _errorBanner = ValueKey('workspace-error-banner');

const _rail = ValueKey('workspace-rail');
const _mobileList = ValueKey('workspace-mobile-list');
const _search = ValueKey('workspace-conversation-search');
const _send = ValueKey('workspace-send');

void main() {
  for (final (delivery, label) in const [
    (null, '任务已完成'),
    ('queued', '已收到结果'),
    ('context', '已收到结果'),
    ('reported', '已交付'),
  ]) {
    testWidgets(
      'workspace completion opens the exact reply in a long chat ($delivery)',
      (tester) async {
        final client = _LinkedWorkspaceClient();
        final main = (await client.listConversations()).first;
        final work = await client.createConversation(
          agentId: main.agentId,
          title: '安装包验收',
        );
        const result = 'Checksum signed and verified.';
        client.transcripts[main.id] = [
          MessageModel.fromJson({
            'id': 'task-result',
            'conversationId': main.id,
            'role': 'system',
            'content': result,
            'createdAt': '2026-12-01T09:01:00Z',
            'assistantInteraction': {
              'requestId': 'package-review',
              'kind': 'reply',
              'workspaceActivity': 'completed',
              if (delivery != null) 'taskId': 'package',
              'workspaceDelivery': ?delivery,
              if (delivery == 'reported') 'reportMessageId': 'report',
              'workspaceTitle': work.title,
              'peerAgentId': main.agentId,
              'peerName': '验收助手',
              'peerConversationId': work.id,
              'peerMessageId': 'review-reply-12',
            },
          }),
        ];
        client.transcripts[work.id] = [
          for (var i = 0; i < 60; i++)
            MessageModel(
              id: 'review-reply-$i',
              conversationId: work.id,
              role: 'assistant',
              content: i == 12 ? result : 'Workspace exchange $i',
              createdAt: '2026-12-01T09:00:00Z',
              artifacts: const [],
              traceSteps: const [],
              a2uiSurfaces: const [],
            ),
        ];
        final controller = await _mount(
          tester,
          size: const Size(390, 844),
          client: client,
        );
        await controller.selectConversation(main.id);
        await tester.pumpAndSettle();
        final status = find.widgetWithText(TextButton, label);
        expect(
          find.descendant(of: status, matching: find.byType(AgentAvatar)),
          findsNothing,
        );
        expect(
          find.descendant(of: status, matching: find.text('验收助手')),
          findsNothing,
        );
        expect(find.text(result), findsNothing);
        expect(tester.getCenter(status).dx, closeTo(195, 1));
        await _tap(tester, status);
        expect(controller.activeConversationId, work.id);
        expect(find.text(result).hitTestable(), findsOneWidget);
        expect(find.text('Workspace exchange 59'), findsNothing);
      },
    );
  }

  testWidgets(
    'desktop chat shares one toolbar with the workspace and preserves the draft',
    (tester) async {
      final client = _EmptyWorkspaceClient();
      await client.createAgent(name: 'Codex Engineer', providerId: 'codex');
      await client.createAgent(name: 'Grok Builder', providerId: 'grok');
      final controller = await _mount(
        tester,
        size: const Size(1440, 900),
        client: client,
      );

      final sidebar = find.byKey(_sidebar);
      final top = find.byKey(_topBar);
      final context = tester.element(sidebar);
      expect(controller.themeMode, ThemeMode.dark);
      expect(controller.locale, AppLocale.zh);
      expect(Localizations.localeOf(context), const Locale('zh', 'CN'));
      expect(
        Theme.of(context).scaffoldBackgroundColor,
        const Color(0xFF1A1A1A),
      );
      expect(
        tester.widget<Container>(sidebar).decoration,
        isA<BoxDecoration>().having(
          (value) => value.color,
          'color',
          const Color(0xFF1A1A1A),
        ),
      );
      expect(tester.getSize(sidebar).width, 280);
      expect(tester.getSize(find.byKey(_rail)).width, 52);
      expect(tester.getSize(top).height, 38);
      expect(
        tester
            .getRect(find.byKey(const ValueKey('workspace-chat-header')))
            .bottom,
        tester.getRect(top).bottom,
      );
      expect(_within(top, 'ENTRA'), findsOneWidget);
      expect(find.byTooltip('已连接 · Seq ${controller.lastSeq}'), findsOneWidget);
      final brand = find.descendant(
        of: top,
        matching: find.byType(EntraLogoMark),
      );
      expect(tester.getSize(brand), const Size.square(16));
      expect(
        find.descendant(of: brand, matching: find.byType(CustomPaint)),
        findsOneWidget,
      );
      final emptyAvatar = find.byWidgetPredicate(
        (widget) => widget is AgentAvatar && widget.size == 64,
      );
      expect(tester.getSize(emptyAvatar), const Size.square(64));
      final hour = controller.now().toLocal().hour;
      expect(
        find.text(
          hour < 12
              ? '早上好'
              : hour < 18
              ? '下午好'
              : '晚上好',
        ),
        findsOneWidget,
      );
      expect(find.text('问我一个问题，或者交给我一件事。'), findsOneWidget);
      final hero = find.ancestor(
        of: emptyAvatar,
        matching: find.byWidgetPredicate(
          (widget) =>
              widget is Column &&
              widget.children.any(
                (child) => child is AgentAvatar && child.size == 64,
              ),
        ),
      );
      expect(_within(hero, '查看任务'), findsOneWidget);
      expect(
        find.descendant(
          of: hero,
          matching: find.byWidgetPredicate(
            (widget) => widget is ButtonStyleButton || widget is IconButton,
          ),
        ),
        findsOneWidget,
      );
      expect(find.byKey(_contextPanel), findsNothing);
      await _tap(
        tester,
        find.byKey(const ValueKey('workspace-context-toggle')),
      );
      for (final label in [
        '上下文与追踪',
        '运行状态',
        '当前任务',
        '执行链路摘要',
        '生效记忆',
        '产物文件',
        '已加载技能',
      ]) {
        expect(_within(find.byKey(_contextPanel), label), findsOneWidget);
      }
      await _tap(
        tester,
        find.byKey(const ValueKey('workspace-context-toggle')),
      );

      await tester.enterText(find.byKey(_composer), 'A prompt');
      await tester.pump();
      final send = tester.widget<IconButton>(find.byKey(_send));
      expect(tester.getSize(find.byKey(_send)), const Size.square(30));
      final composerBox = find.byKey(const ValueKey('workspace-composer-box'));
      expect(
        tester.getRect(composerBox).right -
            tester.getRect(find.byKey(_send)).right,
        8,
      );
      expect(send.style!.shape!.resolve({}), isA<CircleBorder>());
      expect(send.style!.backgroundColor!.resolve({}), const Color(0xFFF0F0F0));
      expect(send.style!.foregroundColor!.resolve({}), const Color(0xFF0D0D0D));
      final tokens = EntraTheme.of(context);
      expect(tokens.bgCanvas, const Color(0xFF1A1A1A));
      expect(tokens.bgSurface, const Color(0xFF212121));
      expect(tokens.bgSurfaceRaised, const Color(0xFF242424));
      final box = tester.widget<DecoratedBox>(composerBox);
      expect((box.decoration as BoxDecoration).color, tokens.bgComposer);

      expect(find.byKey(const ValueKey('rail-channels')), findsNothing);
      for (final tab in WorkspaceTab.values.where(
        (tab) => tab != WorkspaceTab.chat && tab != WorkspaceTab.channels,
      )) {
        await _openDesktopTab(tester, tab);
        expect(controller.activeTab, tab);
        expect(sidebar, findsNothing);
        expect(find.byKey(_rail), findsOneWidget);
        expect(
          find.byType(tab == WorkspaceTab.usage ? UsageView : ManagerPage),
          findsOneWidget,
        );
        expect(find.byKey(_contextPanel), findsNothing);
        if (tab == WorkspaceTab.tasks) {
          final action = tester.widget<FilledButton>(
            find.widgetWithText(FilledButton, '新建任务'),
          );
          expect(action.onPressed, isNotNull);
          final theme = FilledButtonTheme.of(
            tester.element(find.byKey(const ValueKey('tasks-header'))),
          );
          expect(
            theme.style!.backgroundColor!.resolve({}),
            const Color(0xFFF0F0F0),
          );
        }
      }
      await _tap(tester, _desktopTab(WorkspaceTab.chat));
      expect(tester.getSize(sidebar).width, 280);
      expect(
        tester.widget<TextField>(find.byKey(_composer)).controller!.text,
        'A prompt',
      );
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'opening a long phone conversation settles on the latest message',
    (tester) async {
      await _mount(
        tester,
        size: const Size(390, 844),
        client: _HistoryClient(),
      );
      final row = find.byKey(const ValueKey('conversation-demo-chat'));
      expect(tester.getSize(row).height, 73);
      expect(
        tester.getSize(
          find.descendant(of: row, matching: find.byType(AgentAvatar)),
        ),
        const Size.square(48),
      );
      await _tap(tester, row);
      final history = find.descendant(
        of: find.byKey(const ValueKey('workspace-conversation')),
        matching: find.byType(ListView),
      );
      expect(
        tester.widget<ListView>(history).controller!.position.extentAfter,
        lessThan(1),
      );
      final box = find.byKey(const ValueKey('workspace-composer-box'));
      expect(tester.getSize(box).height, closeTo(44, .5));
      await tester.enterText(find.byKey(_composer), '第一行\n第二行');
      await tester.pumpAndSettle();
      expect(tester.getSize(box).height, greaterThan(44));
      expect(find.byTooltip('归档线程'), findsNothing);
    },
  );

  testWidgets(
    'sidebar filters agents and opens the command palette from search',
    (tester) async {
      final client = _EmptyWorkspaceClient();
      await client.createAgent(name: 'Codex Engineer', providerId: 'codex');
      await client.createAgent(name: 'Grok Builder', providerId: 'grok');
      final controller = await _mount(tester, client: client);
      await tester.enterText(find.byKey(_search), 'grok builder');
      await tester.pump();
      expect(_within(find.byKey(_sidebar), 'Grok Builder'), findsOneWidget);
      expect(_within(find.byKey(_sidebar), 'Codex Engineer'), findsNothing);
      await tester.testTextInput.receiveAction(TextInputAction.search);
      await tester.pumpAndSettle();
      final palette = find.byType(CommandPalette);
      expect(palette, findsOneWidget);
      await _tap(tester, _within(palette, 'Grok Builder'));
      expect(controller.activeAgent?.name, 'Grok Builder');
    },
  );

  testWidgets(
    'activity pills expand real steps, metrics, tool details and memory',
    (tester) async {
      final message = MessageModel.fromJson({
        'role': 'assistant',
        'content': 'All done.',
        'traceSteps': [
          {
            'id': 'think',
            'kind': 'thinking',
            'label': 'Plan the query',
            'status': 'completed',
            'durationMs': 2000,
          },
          {
            'id': 'tool',
            'kind': 'tool',
            'label': 'Read calendar',
            'status': 'completed',
            'detail': 'Calendar returned two events.',
          },
        ],
        'traceMetrics': {'ttftMs': 210, 'cacheHitRate': .75},
      });
      var openedMemory = false;
      await tester.pumpWidget(
        MaterialApp(
          locale: AppLocale.zh.locale,
          supportedLocales: AppLocale.values.map((locale) => locale.locale),
          localizationsDelegates: const [
            AppStrings.delegate,
            ...GlobalMaterialLocalizations.delegates,
          ],
          theme: EntraTheme.data(Brightness.dark),
          home: Scaffold(
            body: MessageCard(
              message: message,
              activeMemories: [
                MemoryItem.fromJson({'title': 'Focus before lunch'}),
              ],
              onOpenMemory: () => openedMemory = true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byType(ActivityPill), findsNWidgets(3));
      expect(find.text('思考了 2 秒 · 2 个步骤'), findsOneWidget);
      expect(
        tester.widget<Text>(find.text('成功')).style!.color,
        const Color(0xFF4389F5),
      );
      expect(
        tester.widget<Text>(find.text('已生效 1 条')).style!.color,
        const Color(0xFFA77BEA),
      );
      expect(find.text('Plan the query'), findsNothing);
      await _tap(tester, find.text('思考'));
      expect(find.text('Plan the query'), findsOneWidget);
      expect(find.textContaining('210'), findsOneWidget);
      await _tap(tester, find.text('思考'));
      expect(find.text('Plan the query'), findsNothing);
      await _tap(tester, find.text('工具 · Read calendar'));
      expect(find.text('Calendar returned two events.'), findsOneWidget);
      await _tap(tester, find.text('记忆'));
      expect(find.text('Focus before lunch'), findsOneWidget);
      await _tap(tester, find.text('在资料库查看'));
      expect(openedMemory, isTrue);
    },
  );

  testWidgets(
    'Settings persist motion preferences and remove avatar breathing',
    (tester) async {
      final preferences = _TestPreferences();
      final controller = await _mount(
        tester,
        client: _WorkingAgentClient(),
        preferences: preferences,
      );
      final avatar = find.descendant(
        of: find.byKey(const ValueKey('workspace-chat-header')),
        matching: find.byType(AgentAvatar),
      );
      Finder breathing() =>
          find.descendant(of: avatar, matching: find.byType(EntraPulse));
      expect(breathing(), findsOneWidget);
      await _tap(tester, _desktopTab(WorkspaceTab.settings));
      expect(find.byType(SettingsView), findsOneWidget);
      await _tap(tester, find.byKey(const ValueKey('motion-reduced')));
      expect(controller.reducedMotion, isTrue);
      for (final key in [
        UiText.animateAvatars.name,
        UiText.animateTyping.name,
        'animateTransitions',
        UiText.animateTools.name,
      ]) {
        final toggle = find.byKey(ValueKey(key));
        expect(tester.widget<SwitchListTile>(toggle).value, isTrue);
        await _tap(tester, toggle);
        expect(tester.widget<SwitchListTile>(toggle).value, isFalse);
      }
      await _tap(tester, _desktopTab(WorkspaceTab.chat));
      expect(avatar, findsOneWidget);
      expect(breathing(), findsNothing);

      await tester.pumpWidget(const SizedBox());
      await tester.pumpAndSettle();
      final restored = await _mount(
        tester,
        client: _WorkingAgentClient(),
        preferences: preferences,
      );
      expect(restored.reducedMotion, isTrue);
      expect(restored.animateAvatars, isFalse);
      expect(restored.animateTyping, isFalse);
      expect(restored.animateTools, isFalse);
      expect(restored.animateTransitions, isFalse);
      expect(breathing(), findsNothing);
    },
  );

  testWidgets(
    'composer inserts a skill, keeps line breaks, and sends reviewed text',
    (tester) async {
      final client = _RecordingClient();
      await _mount(tester, client: client);
      final input = find.byKey(_composer);
      await _tap(tester, find.byTooltip('添加附件或 Skill'));
      await _tap(tester, find.widgetWithText(PopupMenuItem<UiText>, '技能'));
      await _tap(tester, find.text('Release checklist'));
      expect(
        tester.widget<TextField>(input).controller!.text,
        '@release-checklist ',
      );

      await tester.enterText(input, '@release-checklist Please review');
      await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      await tester.pump();
      expect(
        tester.widget<TextField>(input).controller!.text,
        '@release-checklist Please review\n',
      );
      expect(client.sent, isEmpty);
      await tester.enterText(
        input,
        '@release-checklist Please review\nIgnore formatting.',
      );

      await _tap(tester, find.byTooltip('添加附件或 Skill'));
      await _tap(tester, find.widgetWithText(PopupMenuItem<UiText>, '附件'));
      await tester.enterText(
        find.widgetWithText(TextFormField, '文件名'),
        'notes.txt',
      );
      await tester.enterText(
        find.widgetWithText(TextFormField, '内容'),
        'Review the draft.',
      );
      await _tap(tester, find.widgetWithText(FilledButton, '添加文本附件'));
      expect(find.text('notes.txt'), findsOneWidget);
      expect(client.sent, isEmpty);
      await tester.tap(input);
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(client.sent, [
        '@release-checklist Please review\nIgnore formatting.\n\n[notes.txt]\nReview the draft.',
      ]);
      expect(tester.widget<TextField>(input).controller!.text, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'streaming honors individual typing and tool animation switches',
    (tester) async {
      final controller = await _mount(tester, client: _ToolActivityClient());
      final input = find.byKey(_composer);
      final typing = find.byKey(const ValueKey('workspace-typing-animation'));
      final tools = find.byKey(const ValueKey('workspace-tool-animation'));
      Future<void> startStream() async {
        await tester.enterText(input, 'Review the project');
        await tester.pump();
        await tester.tap(find.byKey(_send));
        await tester.pump();
      }

      await startStream();
      expect(controller.isStreaming, isTrue);
      expect(typing, findsOneWidget);
      expect(tools, findsOneWidget);
      controller.setAnimationPreferences(animateTyping: false);
      await tester.pump();
      expect(typing, findsNothing);
      expect(tools, findsOneWidget);
      controller.setAnimationPreferences(
        animateTools: false,
        animateTyping: true,
      );
      await tester.pump();
      expect(typing, findsOneWidget);
      expect(tools, findsNothing);
      controller.setAnimationPreferences(
        reducedMotion: true,
        animateTools: true,
      );
      await tester.pump();
      expect(typing, findsNothing);
      expect(tools, findsNothing);
      await tester.pump(const Duration(seconds: 1));
      await tester.pumpAndSettle();
      expect(
        controller.messages.where((message) => message.role == 'assistant'),
        hasLength(1),
      );
    },
  );

  testWidgets('authorization banner follows the live 中 / EN toggle', (
    tester,
  ) async {
    final controller = await _mount(tester, client: _UnauthorizedClient());
    final banner = find.byKey(_errorBanner);
    final changes = <AppLocale>[];
    controller.localeChanges.addListener(() => changes.add(controller.locale));

    expect(_within(banner, '请使用本地访问令牌或设备令牌登录'), findsOneWidget);
    expect(_within(banner, '本地访问令牌'), findsOneWidget);
    expect(_within(banner, '登录'), findsOneWidget);
    expect(_within(banner, '重试'), findsOneWidget);
    await _tap(tester, find.byKey(_localeToggle));
    expect(Localizations.localeOf(tester.element(banner)), const Locale('en'));
    expect(
      _within(banner, 'Local access or device token required'),
      findsOneWidget,
    );
    expect(_within(banner, 'Local access token'), findsOneWidget);
    expect(_within(banner, 'Sign in'), findsOneWidget);
    expect(_within(banner, 'Retry'), findsOneWidget);
    for (final (tab, tooltip) in [
      (WorkspaceTab.chat, 'Assistant'),
      (WorkspaceTab.outcomes, 'Workflows'),
      (WorkspaceTab.tasks, 'Tasks'),
      (WorkspaceTab.memory, 'Library'),
      (WorkspaceTab.usage, 'Usage'),
      (WorkspaceTab.devices, 'More'),
      (WorkspaceTab.settings, 'Settings'),
    ]) {
      expect(tester.widget<IconButton>(_desktopTab(tab)).tooltip, tooltip);
    }

    await _tap(tester, find.byKey(_localeToggle));
    expect(_within(banner, '登录'), findsOneWidget);
    expect(changes, [AppLocale.en, AppLocale.zh]);
    expect(controller.themeMode, ThemeMode.dark);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'locale changes retain the current chat draft and management filter',
    (tester) async {
      final controller = await _mount(tester, client: _EmptyWorkspaceClient());
      await tester.enterText(find.byKey(_composer), '保留这段草稿');
      await _tap(tester, find.byKey(_localeToggle));
      expect(find.text('Welcome'), findsOneWidget);
      expect(
        tester.widget<TextField>(find.byKey(_composer)).controller!.text,
        '保留这段草稿',
      );
      await _tap(tester, _desktopTab(WorkspaceTab.tasks));
      await _selectSegment(tester, 'FAILED');
      await _tap(tester, find.byKey(_localeToggle));
      expect(controller.activeTab, WorkspaceTab.tasks);
      expect(tester.widget<ManagerSegment>(_segment('失败')).selected, isTrue);
      expect(find.text('Build the release preview'), findsOneWidget);
      expect(find.text('Review release checks'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'Chinese segmented controls filter all four management views on mobile',
    (tester) async {
      final client = DemoEntraClient();
      for (final (scope, owner, title) in [
        ('user.public', 'user', 'Shared notes'),
        ('agent.private', 'code', 'Private notes'),
      ]) {
        await client.createMemory(
          scope: scope,
          ownerId: owner,
          type: 'note',
          title: title,
          content: 'An example memory.',
        );
      }
      final controller = await _mount(
        tester,
        size: const Size(390, 844),
        client: client,
      );

      await _openMobileTab(tester, WorkspaceTab.tasks);
      final segments = find.byType(ManagerSegmentedControl<String?>);
      final scroller = find.descendant(
        of: segments,
        matching: find.byType(SingleChildScrollView),
      );
      expect(
        tester.widget<SingleChildScrollView>(scroller.first).scrollDirection,
        Axis.horizontal,
      );
      await _selectSegment(tester, '已取消');
      expect(find.text('Archive the old preview'), findsOneWidget);
      expect(find.text('Review release checks'), findsNothing);

      await _openMobileTab(tester, WorkspaceTab.memory);
      await _selectSegment(tester, 'Agent 私有');
      expect(controller.memoryScope, 'agent.private');
      expect(find.text('Private notes'), findsOneWidget);
      expect(find.text('Shared notes'), findsNothing);

      await _openMobileTab(tester, WorkspaceTab.skills);
      await _selectSegment(tester, '项目共享');
      expect(find.text('Release notes'), findsOneWidget);
      expect(find.text('Release checklist'), findsNothing);

      await _openMobileTab(tester, WorkspaceTab.outcomes);
      await _selectSegment(tester, '受阻');
      expect(find.text('没有符合条件的目标。'), findsOneWidget);
      final outcome = find.byKey(const ValueKey('demo-release'));
      expect(outcome, findsNothing);
      await _selectSegment(tester, '进行中');
      expect(_within(outcome, 'Ship the workspace release'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'Chinese prompts entered in the composer produce interactive demo surfaces',
    (tester) async {
      final controller = await _mount(tester, client: _EmptyWorkspaceClient());

      Future<void> sendPrompt(String label) async {
        await tester.enterText(find.byKey(_composer), label);
        await tester.pump();
        await _tap(tester, find.byTooltip('发送消息'));
        await tester.pump(const Duration(milliseconds: 700));
        await tester.pumpAndSettle();
      }

      await sendPrompt('展示交互式审批与表单界面（A2UI）');
      expect(find.byType(A2uiSurfaceView), findsNWidgets(2));
      expect(find.text('备注'), findsOneWidget);
      await _tap(tester, find.text('批准'));
      expect(find.text('已提交'), findsOneWidget);

      controller.newConversation();
      await tester.pumpAndSettle();
      await sendPrompt('生成任务执行汇总图表');
      expect(find.byType(A2uiSurfaceView), findsOneWidget);
      expect(find.text('任务执行汇总'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('Agent avatars use distinct faces and presence rings', (
    tester,
  ) async {
    const entra = ValueKey('avatar-entra');
    const build = ValueKey('avatar-build');
    const thinking = ValueKey('avatar-thinking');
    const working = ValueKey('avatar-working');
    const offline = ValueKey('avatar-offline');
    await tester.pumpWidget(
      MaterialApp(
        theme: EntraTheme.data(Brightness.dark),
        home: const Scaffold(
          body: Row(
            children: [
              AgentAvatar(key: entra, agentId: 'entra', showBadge: false),
              AgentAvatar(key: build, agentId: 'build', showBadge: false),
              AgentAvatar(
                key: thinking,
                agentId: 'research',
                status: AgentPresence.thinking,
              ),
              AgentAvatar(
                key: working,
                agentId: 'ops',
                status: AgentPresence.working,
              ),
              AgentAvatar(
                key: offline,
                agentId: 'entra',
                status: AgentPresence.offline,
              ),
            ],
          ),
        ),
      ),
    );
    Finder paints(Key key) => find.descendant(
      of: find.byKey(key),
      matching: find.byType(CustomPaint),
    );
    String portrait(Key key) {
      final image = tester.widget<Image>(
        find.descendant(of: find.byKey(key), matching: find.byType(Image)),
      );
      return (image.image as AssetImage).assetName;
    }

    expect(portrait(entra), 'assets/avatars/felt-iris.webp');
    expect(portrait(build), 'assets/avatars/felt-ocean.webp');
    expect(portrait(offline), 'assets/avatars/felt-offline.webp');
    expect(paints(thinking), findsOneWidget);
    expect(paints(working), findsOneWidget);
    expect(
      tester
          .widget<CustomPaint>(paints(thinking).first)
          .painter!
          .shouldRepaint(
            tester.widget<CustomPaint>(paints(working).first).painter!,
          ),
      isTrue,
    );
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  for (final size in [
    const Size(1440, 900),
    const Size(1280, 800),
    const Size(390, 844),
  ]) {
    testWidgets('V3 inspectors and workspace controls fit at $size', (
      tester,
    ) async {
      final client = _V3RecordsClient();
      final memory = await client.createMemory(
        scope: 'user.public',
        ownerId: 'user',
        type: 'note',
        title: 'Release communication preference',
        content: 'Share the checklist before the release.',
      );
      final controller = await _mount(tester, size: size, client: client);
      final mobile = size.width < 840;
      Future<void> open(WorkspaceTab tab) =>
          mobile ? _openMobileTab(tester, tab) : _openDesktopTab(tester, tab);
      const chatHeader = ValueKey('workspace-chat-header');

      if (mobile) {
        await _tap(tester, find.byTooltip('打开导航'));
        expect(find.byKey(const ValueKey('drawer-outcomes')), findsOneWidget);
        expect(find.byKey(const ValueKey('drawer-routines')), findsOneWidget);
        expect(find.byKey(const ValueKey('drawer-chat')), findsNothing);
      } else {
        await _tap(tester, find.byTooltip('个人空间'));
        expect(find.text('新建智能体'), findsOneWidget);
        expect(find.textContaining('个 Agent ·'), findsWidgets);
      }
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();

      if (mobile) {
        await _tap(
          tester,
          find.byKey(const ValueKey('conversation-demo-chat')),
        );
        await _tap(tester, find.byTooltip('对话操作'));
        await _tap(tester, find.text('切换运行时'));
      } else {
        await _tap(
          tester,
          find.descendant(
            of: find.byKey(chatHeader),
            matching: find.byType(OutlinedButton),
          ),
        );
      }
      final runnerPopover = find.byType(Dialog);
      expect(_within(runnerPopover, '切换运行时'), findsOneWidget);
      expect(_within(runnerPopover, '当前'), findsOneWidget);
      await _tap(tester, _within(runnerPopover, '取消'));

      await _tap(
        tester,
        find.descendant(
          of: find.byKey(chatHeader),
          matching: find.byType(AgentAvatar),
        ),
      );
      final profile = find.byType(AgentProfileView);
      expect(profile, findsOneWidget);
      expect(
        find.descendant(of: profile, matching: find.byType(AgentAvatar)),
        findsWidgets,
      );
      expect(_within(profile, '工具与权限'), findsOneWidget);
      expect(tester.takeException(), isNull);
      controller.closeAgentProfile();
      await tester.pumpAndSettle();
      if (mobile) {
        await _tap(tester, find.byTooltip('返回对话列表'));
      }

      await open(WorkspaceTab.usage);
      final usage = find.byType(UsageView);
      expect(_within(usage, '120 Tokens'), findsOneWidget);
      if (mobile) {
        await _selectSegment(tester, '按 Agent');
      } else {
        await _tap(tester, find.byKey(const ValueKey('nav-usage-agent')));
      }
      expect(_within(usage, controller.activeAgent!.name), findsOneWidget);

      await open(WorkspaceTab.settings);
      if (mobile) {
        expect(
          find.byKey(const ValueKey('settings-link-appearance')),
          findsOneWidget,
        );
        await _tap(tester, find.byKey(const ValueKey('settings-link-motion')));
      } else {
        expect(
          tester.getSize(find.byKey(const ValueKey('settings-side-nav'))).width,
          250,
        );
      }
      expect(find.byKey(const ValueKey('motion-full')), findsOneWidget);
      expect(find.byKey(const ValueKey('motion-reduced')), findsOneWidget);
      for (final key in [
        'animateAvatars',
        'animateTyping',
        'animateTransitions',
        'animateTools',
      ]) {
        expect(
          tester.widget<SwitchListTile>(find.byKey(ValueKey(key))).value,
          isTrue,
        );
      }
      expect(find.byKey(const ValueKey('motion-preview')), findsOneWidget);
      if (mobile) {
        await _tap(tester, find.byTooltip('返回'));
        await _tap(tester, find.byKey(const ValueKey('settings-link-runners')));
      } else {
        await _tap(tester, find.byKey(const ValueKey('nav-settings-runners')));
      }
      expect(find.byType(ProvidersView), findsOneWidget);
      if (mobile) {
        await _tap(tester, find.byTooltip('返回'));
        await _tap(tester, find.byKey(const ValueKey('settings-link-devices')));
      } else {
        await _tap(tester, find.byKey(const ValueKey('nav-settings-devices')));
      }
      expect(find.byType(DevicesView), findsOneWidget);
      expect(controller.activeTab, WorkspaceTab.settings);
      expect(tester.takeException(), isNull);

      await open(WorkspaceTab.memory);
      final memoryRow = find.byKey(ValueKey(memory.id));
      expect(memoryRow, findsOneWidget);
      final memoryInspector = find.byKey(const ValueKey('memory-inspector'));
      if (mobile) {
        expect(find.byKey(const ValueKey('memory-create')), findsOneWidget);
        expect(find.text('Dream 有 1 条建议等你审阅'), findsOneWidget);
        await _tap(tester, memoryRow);
      } else {
        expect(tester.getSize(find.byType(V3SideNav)).width, 250);
        expect(tester.getSize(memoryInspector).width, 340);
      }
      expect(_within(memoryInspector, '共享范围'), findsOneWidget);
      expect(_within(memoryInspector, '来源'), findsOneWidget);
      await _tap(
        tester,
        find.descendant(of: memoryInspector, matching: find.byTooltip('关闭')),
      );
      expect(memoryInspector, findsNothing);
      expect(tester.takeException(), isNull);

      await open(WorkspaceTab.skills);
      final firstSkill = find.byKey(ValueKey(controller.skills[0].id));
      final secondSkill = find.byKey(ValueKey(controller.skills[1].id));
      expect(firstSkill, findsOneWidget);
      expect(secondSkill, findsOneWidget);
      if (mobile) {
        expect(
          tester.getTopLeft(firstSkill).dx,
          tester.getTopLeft(secondSkill).dx,
        );
      } else {
        expect(
          tester.getTopLeft(firstSkill).dy,
          tester.getTopLeft(secondSkill).dy,
        );
        expect(
          tester.getTopLeft(firstSkill).dx,
          isNot(tester.getTopLeft(secondSkill).dx),
        );
      }
      await _tap(tester, firstSkill);
      final skillInspector = find.byKey(const ValueKey('skill-inspector'));
      expect(_within(skillInspector, controller.skills[0].name), findsWidgets);
      if (mobile) {
        await _tap(
          tester,
          find.descendant(of: skillInspector, matching: find.byTooltip('关闭')),
        );
      } else {
        expect(tester.getSize(skillInspector).width, 340);
      }
      expect(tester.takeException(), isNull);

      await open(WorkspaceTab.dream);
      final run = find.byKey(const ValueKey('visual-dream-run'));
      expect(run, findsOneWidget);
      expect(_within(run, 'Remember release notes'), findsOneWidget);
      await _tap(tester, _within(run, '查看证据'));
      expect(_within(run, '“Publish release notes early.”'), findsOneWidget);

      await open(WorkspaceTab.outcomes);
      expect(find.byKey(const ValueKey('demo-release-check')), findsOneWidget);
      if (!mobile) {
        expect(tester.getSize(find.byType(V3SideNav)).width, 250);
        expect(
          tester.getSize(find.byKey(const ValueKey('schedule-header'))).height,
          56,
        );
        await _tap(tester, find.byKey(const ValueKey('nav-schedule-outcomes')));
        expect(find.text('长期目标').hitTestable(), findsWidgets);
        await _tap(
          tester,
          find.byKey(const ValueKey('nav-schedule-in-progress')),
        );
        expect(controller.activeTab, WorkspaceTab.tasks);
      } else {
        await open(WorkspaceTab.tasks);
      }
      final task = find.byKey(const ValueKey('demo-task-checks'));
      expect(task, findsOneWidget);
      await _tap(tester, _within(task, '时间线'));
      expect(_within(task, '状态已变更'), findsWidgets);
      expect(tester.takeException(), isNull);
    });
  }

  for (final size in [
    const Size(1440, 900),
    const Size(1280, 800),
    const Size(390, 844),
  ]) {
    for (final mode in [ThemeMode.dark, ThemeMode.light]) {
      testWidgets('all views fit at $size in $mode', (tester) async {
        final controller = await _mount(tester, size: size, theme: mode);
        final mobile = size.width < 840;
        expect(controller.themeMode, mode);
        final context = tester.element(
          find.byKey(mobile ? _mobileList : _topBar),
        );
        expect(
          Theme.of(context).brightness,
          mode == ThemeMode.dark ? Brightness.dark : Brightness.light,
        );

        for (final locale in AppLocale.values) {
          if (locale != controller.locale) {
            if (mobile) {
              controller.setLocale(locale);
              await tester.pumpAndSettle();
            } else {
              await _tap(tester, find.byKey(_localeToggle));
            }
          }
          for (final tab in WorkspaceTab.values.where(
            (tab) => tab != WorkspaceTab.channels,
          )) {
            if (mobile) {
              await _openMobileTab(tester, tab, locale: locale);
            } else {
              await _openDesktopTab(tester, tab);
            }
            expect(
              controller.activeTab,
              mobile &&
                      (tab == WorkspaceTab.devices ||
                          tab == WorkspaceTab.providers)
                  ? WorkspaceTab.settings
                  : tab,
            );
            expect(
              tester.takeException(),
              isNull,
              reason: '$tab at $size in $mode and $locale',
            );
            if (tab == WorkspaceTab.chat) {
              if (mobile) {
                expect(find.byKey(_mobileList), findsOneWidget);
                expect(find.byType(NavigationBar), findsNothing);
                await _tap(
                  tester,
                  find.byKey(const ValueKey('conversation-demo-chat')),
                );
                expect(find.byKey(_mobileList), findsNothing);
                expect(find.byKey(_composer), findsOneWidget);
                expect(tester.takeException(), isNull);
                await _tap(
                  tester,
                  find.byTooltip(
                    AppStrings.of(locale)(UiText.backToConversations),
                  ),
                );
                expect(find.byKey(_mobileList), findsOneWidget);
              } else {
                expect(find.byKey(_sidebar), findsOneWidget);
              }
              continue;
            }
            expect(find.byKey(_sidebar), findsNothing);
            final page = tab == WorkspaceTab.usage
                ? find.descendant(
                    of: find.byType(UsageView),
                    matching: find.byWidgetPredicate(
                      (widget) =>
                          widget is SingleChildScrollView &&
                          widget.scrollDirection == Axis.vertical,
                    ),
                  )
                : find.byType(ManagerPage);
            expect(page, findsOneWidget);
            await tester.drag(page, const Offset(0, -500));
            await tester.pumpAndSettle();
            expect(
              tester.takeException(),
              isNull,
              reason: '$tab scrolled at $size in $mode and $locale',
            );
          }
        }
      });
    }
  }

  testWidgets('A2UI chrome localizes approval and submission feedback', (
    tester,
  ) async {
    final controller = WorkspaceController(DemoEntraClient(), isDemo: true);
    addTearDown(controller.dispose);
    String? action;
    await tester.pumpWidget(
      ValueListenableBuilder<AppLocale>(
        valueListenable: controller.localeChanges,
        builder: (context, locale, child) => MaterialApp(
          supportedLocales: AppLocale.values.map((value) => value.locale),
          localizationsDelegates: const [
            AppStrings.delegate,
            ...GlobalMaterialLocalizations.delegates,
          ],
          locale: locale.locale,
          theme: EntraTheme.data(Brightness.dark),
          home: Scaffold(
            body: A2uiSurfaceView(
              surface: const A2uiSurface(
                surfaceId: 'approval',
                rootId: 'review',
                components: [
                  A2uiComponent(id: 'review', type: 'Approval', props: {}),
                ],
              ),
              onAction: (_, _, name, _) async => action = name,
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.text('需要审批'), findsOneWidget);
    expect(find.text('拒绝'), findsOneWidget);
    await _tap(tester, find.text('批准'));
    expect(action, 'approve');
    expect(find.text('已提交'), findsOneWidget);
    controller.setLocale(AppLocale.en);
    await tester.pumpAndSettle();
    expect(find.text('Submitted'), findsOneWidget);
    expect(find.text('Reject'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}

Finder _within(Finder parent, String label) =>
    find.descendant(of: parent, matching: find.text(label));

Finder _segment(String label) => find.widgetWithText(ManagerSegment, label);

Future<void> _selectSegment(WidgetTester tester, String label) async {
  final segment = _segment(label);
  await _tap(tester, segment);
  expect(tester.widget<ManagerSegment>(segment).selected, isTrue);
}

Future<void> _tap(WidgetTester tester, Finder target) async {
  await tester.ensureVisible(target);
  await tester.pump();
  await tester.tap(target);
  await tester.pumpAndSettle();
}

Finder _desktopTab(WorkspaceTab tab) =>
    find.byKey(ValueKey('rail-${tab.name}'));

Future<void> _openDesktopTab(WidgetTester tester, WorkspaceTab tab) async {
  if (tab == WorkspaceTab.dream || tab == WorkspaceTab.skills) {
    await _tap(tester, _desktopTab(WorkspaceTab.memory));
  } else if (tab == WorkspaceTab.providers) {
    await _tap(tester, _desktopTab(WorkspaceTab.devices));
  }
  await _tap(tester, _desktopTab(tab));
}

Future<void> _openMobileTab(
  WidgetTester tester,
  WorkspaceTab tab, {
  AppLocale locale = AppLocale.zh,
}) async {
  while (find.byKey(_mobileList).evaluate().isEmpty) {
    final pageBack = find.byKey(const ValueKey('workspace-mobile-page-back'));
    await _tap(
      tester,
      pageBack.evaluate().isNotEmpty
          ? pageBack
          : find.byTooltip(AppStrings.of(locale)(UiText.backToConversations)),
    );
  }
  if (tab == WorkspaceTab.chat) return;
  await _tap(
    tester,
    find.byTooltip(AppStrings.of(locale)(UiText.openNavigation)),
  );
  expect(
    tester.getSize(find.byKey(const ValueKey('workspace-drawer'))).width,
    closeTo(
      (tester.view.physicalSize.width / tester.view.devicePixelRatio * .85)
          .clamp(0, 360),
      .1,
    ),
  );
  if (tab == WorkspaceTab.outcomes) {
    await _tap(tester, find.byKey(const ValueKey('drawer-outcomes')));
    return;
  }
  await _tap(tester, find.byKey(const ValueKey('drawer-settings')));
  if (tab == WorkspaceTab.settings) return;
  final section = tab == WorkspaceTab.providers ? 'runners' : tab.name;
  await _tap(tester, find.byKey(ValueKey('settings-link-$section')));
}

Future<WorkspaceController> _mount(
  WidgetTester tester, {
  Size size = const Size(1280, 800),
  DemoEntraClient? client,
  ThemeMode theme = ThemeMode.dark,
  WorkspacePreferences? preferences,
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final controller = WorkspaceController(
    client ?? DemoEntraClient(),
    isDemo: true,
    initialThemeMode: theme,
    preferences: preferences,
  );
  await tester.pumpWidget(EntraApp(controller: controller));
  await tester.pumpAndSettle();
  return controller;
}

class _EmptyWorkspaceClient extends DemoEntraClient {
  @override
  Future<List<ConversationModel>> listConversations() async => [];
}

class _HistoryClient extends DemoEntraClient {
  @override
  Future<List<MessageModel>> listMessages(String conversationId) async => [
    for (var i = 0; i < 40; i++)
      MessageModel.fromJson({
        'id': 'reply-$i',
        'conversationId': conversationId,
        'role': i.isEven ? 'user' : 'assistant',
        'content': i < 20
            ? 'First messages'
            : List.filled(6, 'A longer reply wrapping on a phone.').join(' '),
        'createdAt': '2026-12-01T09:00:00Z',
      }),
  ];
}

class _LinkedWorkspaceClient extends DemoEntraClient {
  final transcripts = <String, List<MessageModel>>{};

  @override
  Future<List<MessageModel>> listMessages(String conversationId) async =>
      transcripts[conversationId] ?? [];
}

class _UnauthorizedClient extends DemoEntraClient {
  @override
  Future<List<AgentModel>> listAgents() async => throw const EntraApiException(
    'Local access or device token required',
    statusCode: 401,
  );
}

class _WorkingAgentClient extends DemoEntraClient {
  @override
  Future<List<AgentModel>> listAgents() async => [
    for (final agent in await super.listAgents())
      AgentModel.fromJson({...agent.toJson(), 'status': 'running'}),
  ];
}

class _TestPreferences extends WorkspacePreferences {
  Map<String, Object> values = {};

  @override
  Future<Map<String, dynamic>> read() async => values;

  @override
  Future<void> write(Map<String, Object> values) async => this.values = values;
}

class _RecordingClient extends DemoEntraClient {
  final sent = <String>[];

  @override
  Future<void> prompt(String conversationId, String content) async {
    sent.add(content);
    await super.prompt(conversationId, content);
  }
}

class _ToolActivityClient extends _EmptyWorkspaceClient {
  @override
  Stream<TaskEventModel> get events => super.events.map((event) {
    final step = event.payload['step'];
    if (event.type != 'tool_call' || step is! Map) return event;
    return TaskEventModel.fromJson({
      ...event.toJson(),
      'payload': {
        ...event.payload,
        'step': {...step, 'kind': 'tool'},
      },
    });
  });
}

class _V3RecordsClient extends DemoEntraClient {
  @override
  Future<List<MessageModel>> listMessages(String conversationId) async => [
    ...await super.listMessages(conversationId),
    if (conversationId == 'demo-chat')
      MessageModel.fromJson({
        'id': 'visual-usage',
        'conversationId': conversationId,
        'role': 'assistant',
        'content': 'The release checks passed.',
        'createdAt': DateTime.now().toUtc().toIso8601String(),
        'traceMetrics': {'inputTokens': 90, 'outputTokens': 30},
      }),
  ];

  @override
  Future<List<DreamRun>> listDreamRuns() async => const [
    DreamRun(
      id: 'visual-dream-run',
      trigger: 'schedule',
      status: 'completed',
      transcriptCount: 1,
      appliedCount: 0,
      rejectedCount: 0,
      startedAt: '2026-12-01T08:00:00Z',
      proposals: [
        DreamProposal(
          id: 'visual-dream-proposal',
          action: 'create',
          scope: 'user.public',
          ownerId: 'user',
          type: 'note',
          title: 'Remember release notes',
          content: 'Share release notes before deployment.',
          evidenceTranscriptId: 'demo-chat',
          evidenceQuote: 'Publish release notes early.',
          verified: true,
          applied: false,
        ),
      ],
    ),
  ];
}
