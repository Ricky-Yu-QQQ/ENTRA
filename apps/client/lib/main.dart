import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_localizations/flutter_localizations.dart';

import 'l10n/app_strings.dart';
import 'services/demo_entra_client.dart';
import 'services/entra_api_client.dart';
import 'services/workspace_preferences.dart';
import 'state/workspace_controller.dart';
import 'theme/entra_theme.dart';
import 'ui/workspace_shell.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  LicenseRegistry.addLicense(() async* {
    final license = await rootBundle.loadString('assets/fonts/OFL.txt');
    yield LicenseEntryWithLineBreaks(['Inter'], license);
    final cjkLicense = await rootBundle.loadString(
      'assets/fonts/NotoSansSC-OFL.txt',
    );
    yield LicenseEntryWithLineBreaks(['Noto Sans SC'], cjkLicense);
  });
  const demo = bool.fromEnvironment('ENTRA_DEMO');
  runApp(
    EntraApp(
      controller: WorkspaceController(
        demo ? DemoEntraClient() : HttpEntraApiClient(),
        isDemo: demo,
        preferences: const WorkspacePreferences(),
      ),
    ),
  );
}

class EntraApp extends StatefulWidget {
  const EntraApp({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  State<EntraApp> createState() => _EntraAppState();
}

class _EntraAppState extends State<EntraApp> {
  static final _lightTheme = EntraTheme.data(Brightness.light);
  static final _darkTheme = EntraTheme.data(Brightness.dark);

  @override
  void initState() {
    super.initState();
    unawaited(widget.controller.start());
  }

  @override
  void didUpdateWidget(covariant EntraApp oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.dispose();
      unawaited(widget.controller.start());
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: Listenable.merge([
      widget.controller.themeChanges,
      widget.controller.localeChanges,
    ]),
    child: WorkspaceShell(controller: widget.controller),
    builder: (context, child) => MaterialApp(
      title: 'ENTRA',
      debugShowCheckedModeBanner: false,
      theme: _lightTheme,
      darkTheme: _darkTheme,
      themeMode: widget.controller.themeMode,
      locale: widget.controller.locale.locale,
      supportedLocales: AppLocale.values.map((value) => value.locale),
      localizationsDelegates: const [
        AppStrings.delegate,
        ...GlobalMaterialLocalizations.delegates,
      ],
      home: child,
    ),
  );

  @override
  void dispose() {
    widget.controller.dispose();
    super.dispose();
  }
}
