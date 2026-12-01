import 'package:entra_client/a2ui/a2ui_renderer.dart';
import 'package:entra_client/contracts/entra_contracts.g.dart';
import 'package:entra_client/l10n/app_strings.dart';
import 'package:entra_client/main.dart';
import 'package:entra_client/services/demo_entra_client.dart';
import 'package:entra_client/services/entra_api_client.dart';
import 'package:entra_client/services/workspace_preferences.dart';
import 'package:entra_client/state/workspace_controller.dart';
import 'package:entra_client/theme/entra_theme.dart';
import 'package:entra_client/ui/settings_view.dart';
import 'package:entra_client/ui/widgets/command_palette.dart';
import 'package:entra_client/ui/widgets/entra_brand.dart';
import 'package:entra_client/ui/widgets/message_card.dart';
import 'package:entra_client/ui/widgets/trace_waterfall.dart';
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
  testWidgets(
    'Desktop chat renders the brand, shell and empty state',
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
        const Color(0xFF181819),
      );
      expect(
        tester.widget<Container>(sidebar).decoration,
        isA<BoxDecoration>().having(
          (value) => value.color,
          'color',
          const Color(0xFF151516),
        ),
      );
      expect(tester.getSize(sidebar).width, 268);
      expect(tester.getSize(find.byKey(_rail)).width, 54);
      expect(tester.getSize(top).height, 41);
      expect(
        tester
            .getSize(find.byKey(const ValueKey('workspace-chat-header')))
            .height,
        58,
      );
      expect(_within(top, 'ENTRA'), findsOneWidget);
      expect(_within(top, '已连接 · Seq ${controller.lastSeq}'), findsOneWidget);
      final brand = find.descendant(
        of: top,
        matching: find.byType(EntraLogoMark),
      );
      expect(tester.getSize(brand), const Size.square(20));
      expect(
        find.descendant(of: brand, matching: find.byType(CustomPaint)),
        findsOneWidget,
      );
      final emptyAvatar = find.byWidgetPredicate(
        (widget) => widget is AgentAvatar && widget.size == 59,
      );
      expect(tester.getSize(emptyAvatar), const Size.square(59));
      expect(find.text('今天想做什么？'), findsOneWidget);
      expect(find.text('问我一个问题，或者交给我一件事。'), findsOneWidget);
      expect(
        find.descendant(
          of: find
              .ancestor(of: emptyAvatar, matching: find.byType(Column))
              .first,
          matching: find.byWidgetPredicate(
            (widget) => widget is ButtonStyleButton || widget is IconButton,
          ),
        ),
        findsNothing,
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
      expect(tester.getSize(find.byKey(_send)), const Size.square(31));
      final composerBox = find.byKey(const ValueKey('workspace-composer-box'));
      expect(
        tester.getRect(composerBox).right -
            tester.getRect(find.byKey(_send)).right,
        10,
      );

      expect(send.style!.backgroundColor!.resolve({}), const Color(0xFFF4A166));
      expect(send.style!.foregroundColor!.resolve({}), const Color(0xFF24170D));

      for (final tab in WorkspaceTab.values.where(
        (tab) => tab != WorkspaceTab.chat,
      )) {
        await _tap(tester, _desktopTab(tab));
        expect(controller.activeTab, tab);
        expect(sidebar, findsNothing);
        expect(find.byKey(_rail), findsOneWidget);
        expect(find.byType(ManagerPage), findsOneWidget);
        expect(find.byKey(_contextPanel), findsNothing);
        if (tab == WorkspaceTab.tasks) {
          final action = tester.widget<FilledButton>(
            find.widgetWithText(FilledButton, '新建任务'),
          );
          expect(action.onPressed, isNotNull);
          final theme = FilledButtonTheme.of(
            tester.element(find.byType(ManagerHeader)),
          );
          expect(
            theme.style!.backgroundColor!.resolve({}),
            const Color(0xFFF4A166),
          );
        }
      }
      await _tap(tester, _desktopTab(WorkspaceTab.chat));
      expect(tester.getSize(sidebar).width, 268);
      expect(
        tester.widget<TextField>(find.byKey(_composer)).controller!.text,
        'A prompt',
      );
      expect(tester.takeException(), isNull);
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
        const Color(0xFF8BB9FF),
      );
      expect(
        tester.widget<Text>(find.text('已生效 1 条')).style!.color,
        const Color(0xFFF4A166),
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
      await _tap(tester, find.text('查看记忆'));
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
      await _selectSegment(tester, '减弱动态');
      expect(controller.reducedMotion, isTrue);
      for (final label in [
        UiText.animateAvatars,
        UiText.animateTyping,
        UiText.animateTools,
      ]) {
        final toggle = find.byKey(ValueKey(label.name));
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
      expect(breathing(), findsNothing);
    },
  );

  testWidgets(
    'composer inserts a skill, keeps line breaks, and sends reviewed text',
    (tester) async {
      final client = _RecordingClient();
      await _mount(tester, client: client);
      final input = find.byKey(_composer);
      await _tap(tester, find.byTooltip('技能'));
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

      await _tap(tester, find.byTooltip('附件'));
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
    for (final tab in WorkspaceTab.values) {
      expect(tester.widget<IconButton>(_desktopTab(tab)).tooltip, tab.label);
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
      expect(find.text('What would you like to do today?'), findsOneWidget);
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
        tester.widget<SingleChildScrollView>(scroller).scrollDirection,
        Axis.horizontal,
      );
      await _selectSegment(tester, '已取消');
      expect(find.text('Archive the old preview'), findsOneWidget);
      expect(find.text('Review release checks'), findsNothing);

      await _openMobileTab(tester, WorkspaceTab.memory);
      await _selectSegment(tester, '智能体私有');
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
            if (mobile) await _tap(tester, find.byTooltip('打开导航'));
            await _tap(tester, find.byKey(_localeToggle));
            if (mobile) {
              await _tap(tester, find.byTooltip('Close navigation'));
            }
          }
          for (final tab in WorkspaceTab.values) {
            if (mobile) {
              await _openMobileTab(tester, tab, locale: locale);
            } else {
              await _tap(tester, _desktopTab(tab));
            }
            expect(controller.activeTab, tab);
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
            final page = find.byType(ManagerPage);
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

Future<void> _openMobileTab(
  WidgetTester tester,
  WorkspaceTab tab, {
  AppLocale locale = AppLocale.zh,
}) async {
  await _tap(
    tester,
    find.byTooltip(AppStrings.of(locale)(UiText.openNavigation)),
  );
  expect(
    tester.getSize(find.byKey(const ValueKey('workspace-drawer'))).width,
    285,
  );
  await _tap(tester, find.byKey(ValueKey('drawer-${tab.name}')));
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
