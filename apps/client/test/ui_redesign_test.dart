import 'package:entra_client/a2ui/a2ui_renderer.dart';
import 'package:entra_client/contracts/entra_contracts.g.dart';
import 'package:entra_client/l10n/app_strings.dart';
import 'package:entra_client/main.dart';
import 'package:entra_client/services/demo_entra_client.dart';
import 'package:entra_client/services/entra_api_client.dart';
import 'package:entra_client/state/workspace_controller.dart';
import 'package:entra_client/theme/entra_theme.dart';
import 'package:entra_client/ui/widgets/workspace_manager.dart';
import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:flutter_test/flutter_test.dart';

const _sidebar = ValueKey('workspace-sidebar');
const _topBar = ValueKey('workspace-top-bar');
const _localeToggle = ValueKey('workspace-locale-toggle');
const _composer = ValueKey('workspace-composer');
const _contextPanel = ValueKey('workspace-context');
const _errorBanner = ValueKey('workspace-error-banner');

const _nav = {
  WorkspaceTab.chat: '对话',
  WorkspaceTab.tasks: '任务',
  WorkspaceTab.memory: '记忆',
  WorkspaceTab.dream: '梦境',
  WorkspaceTab.skills: '技能',
  WorkspaceTab.outcomes: '目标',
  WorkspaceTab.devices: '设备',
  WorkspaceTab.providers: '模型源',
};

void main() {
  testWidgets(
    'startup uses the obsidian workspace and Chinese starter prompts',
    (tester) async {
      final client = _EmptyWorkspaceClient();
      await client.createAgent(name: 'Codex Engineer', providerId: 'codex');
      await client.createAgent(name: 'Grok Builder', providerId: 'grok');
      final controller = await _mount(tester, client: client);

      expect(controller.themeMode, ThemeMode.dark);
      expect(controller.locale, AppLocale.zh);
      final sidebar = find.byKey(_sidebar);
      final top = find.byKey(_topBar);
      final context = tester.element(sidebar);
      expect(Localizations.localeOf(context), const Locale('zh', 'CN'));
      expect(Theme.of(context).brightness, Brightness.dark);
      expect(
        Theme.of(context).scaffoldBackgroundColor,
        const Color(0xFF0A0A0D),
      );
      expect(tester.widget<ColoredBox>(sidebar).color, const Color(0xFF070709));
      expect(tester.getSize(sidebar).width, 256);
      expect(tester.getSize(top).height, 48);
      for (final label in _nav.values) {
        expect(_within(sidebar, label), findsOneWidget);
      }
      for (final name in ['Codex Engineer', 'Grok Builder']) {
        final title = tester.widget<Text>(_within(sidebar, name));
        expect(title.maxLines, isNull);
        expect(title.overflow, isNot(TextOverflow.ellipsis));
      }
      expect(_within(top, '搜索工作区…'), findsOneWidget);
      expect(_within(top, '已连接 · ${controller.lastSeq}'), findsOneWidget);
      final panel = find.byKey(_contextPanel);
      for (final label in [
        '上下文与追踪',
        '运行状态',
        '当前任务',
        '执行链路摘要',
        '生效记忆',
        '产物文件',
        '已加载技能',
      ]) {
        expect(_within(panel, label), findsOneWidget);
      }
      expect(find.text('欢迎使用 ENTRA 工作台'), findsOneWidget);
      expect(find.text('选择或向当前智能体下达任务，查看实时执行链路、记忆与动态界面。'), findsOneWidget);
      for (final prompt in [
        '检查当前工作区代码改动',
        '展示交互式审批与表单界面（A2UI）',
        '生成任务执行汇总图表',
      ]) {
        await _tap(tester, find.widgetWithText(OutlinedButton, prompt));
        final input = tester.widget<TextField>(find.byKey(_composer));
        expect(input.controller!.text, prompt);
        expect(input.focusNode!.hasFocus, isTrue);
        expect(controller.activeConversationId, isNull);
      }
      expect(tester.takeException(), isNull);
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
      expect(_within(find.byKey(_sidebar), tab.label), findsOneWidget);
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
      expect(find.text('Start a conversation'), findsOneWidget);
      expect(
        tester.widget<TextField>(find.byKey(_composer)).controller!.text,
        '保留这段草稿',
      );
      await _tap(tester, _within(find.byKey(_sidebar), 'Tasks'));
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
    'Chinese A2UI starter prompts produce interactive demo surfaces',
    (tester) async {
      final controller = await _mount(tester, client: _EmptyWorkspaceClient());

      Future<void> sendStarter(String label) async {
        await _tap(tester, find.widgetWithText(OutlinedButton, label));
        await _tap(tester, find.byTooltip('发送消息'));
        await tester.pump(const Duration(milliseconds: 700));
        await tester.pumpAndSettle();
      }

      await sendStarter('展示交互式审批与表单界面（A2UI）');
      expect(find.byType(A2uiSurfaceView), findsNWidgets(2));
      expect(find.text('备注'), findsOneWidget);
      await _tap(tester, find.text('批准'));
      expect(find.text('已提交'), findsOneWidget);

      controller.newConversation();
      await tester.pumpAndSettle();
      await sendStarter('生成任务执行汇总图表');
      expect(find.byType(A2uiSurfaceView), findsOneWidget);
      expect(find.text('任务执行汇总'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );

  for (final size in [const Size(1280, 800), const Size(390, 844)]) {
    for (final mode in [ThemeMode.dark, ThemeMode.light]) {
      testWidgets('all views fit at $size in $mode', (tester) async {
        final controller = await _mount(tester, size: size);
        final mobile = size.width == 390;
        if (mode == ThemeMode.light) {
          await _tap(tester, find.byTooltip('切换深色或浅色外观'));
        }
        expect(controller.themeMode, mode);
        final context = tester.element(find.byKey(_topBar));
        expect(
          Theme.of(context).brightness,
          mode == ThemeMode.dark ? Brightness.dark : Brightness.light,
        );

        for (final locale in AppLocale.values) {
          if (locale != controller.locale) {
            await _tap(tester, find.byKey(_localeToggle));
          }
          for (final tab in WorkspaceTab.values) {
            if (mobile) {
              await _openMobileTab(tester, tab, locale: locale);
            } else {
              await _tap(
                tester,
                _within(find.byKey(_sidebar), _navLabel(tab, locale)),
              );
            }
            expect(controller.activeTab, tab);
            expect(
              tester.takeException(),
              isNull,
              reason: '$tab at $size in $mode and $locale',
            );
            if (tab == WorkspaceTab.chat) continue;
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

String _navLabel(WorkspaceTab tab, AppLocale locale) =>
    locale == AppLocale.zh ? _nav[tab]! : tab.label;

Future<void> _openMobileTab(
  WidgetTester tester,
  WorkspaceTab tab, {
  AppLocale locale = AppLocale.zh,
}) async {
  final tooltip = locale == AppLocale.zh ? '打开导航' : 'Open navigation';
  await _tap(tester, find.byTooltip(tooltip));
  await _tap(tester, _within(find.byKey(_sidebar), _navLabel(tab, locale)));
}

Future<WorkspaceController> _mount(
  WidgetTester tester, {
  Size size = const Size(1280, 800),
  DemoEntraClient? client,
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final controller = WorkspaceController(
    client ?? DemoEntraClient(),
    isDemo: true,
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
