import 'package:flutter/material.dart';

@immutable
class EntraTheme extends ThemeExtension<EntraTheme> {
  const EntraTheme({
    required this.bgTopBar,
    required this.bgRail,
    required this.bgUserBubble,
    required this.userBubbleBorder,
    required this.accentBlueBorder,
    required this.bgComposer,
    required this.composerBorder,
    required this.bgModal,
    required this.bgDrawer,
    required this.bgDetail,
    required this.bgIconWell,
    required this.topBarBorder,
    required this.railBorder,
    required this.searchBorder,
    required this.activityBorder,
    required this.dayBorder,
    required this.accentOrangeSoft,
    required this.bgSidebar,
    required this.bgCanvas,
    required this.bgSurface,
    required this.bgSurfaceRaised,
    required this.bgControlHover,
    required this.bgControlActive,
    required this.border,
    required this.borderStrong,
    required this.textPrimary,
    required this.textSecondary,
    required this.textMuted,
    required this.accentText,
  });

  static const dark = EntraTheme(
    bgTopBar: Color(0xFF131314),
    bgRail: Color(0xFF111112),
    bgUserBubble: Color(0xFF2C2A29),
    userBubbleBorder: Color(0xFF393431),
    accentBlueBorder: Color(0xFF455676),
    bgComposer: Color(0xFF222224),
    composerBorder: Color(0xFF38383C),
    bgModal: Color(0xFF232325),
    bgDrawer: Color(0xFF1B1B1D),
    bgDetail: Color(0xFF1E1E20),
    bgIconWell: Color(0xFF36291F),
    topBarBorder: Color(0xFF272729),
    railBorder: Color(0xFF262628),
    searchBorder: Color(0xFF29292B),
    activityBorder: Color(0xFF2D2D30),
    dayBorder: Color(0xFF2C2C2E),
    accentOrangeSoft: Color(0xFF36271F),
    bgSidebar: Color(0xFF151516),
    bgCanvas: Color(0xFF181819),
    bgSurface: Color(0xFF202022),
    bgSurfaceRaised: Color(0xFF29292C),
    bgControlHover: Color(0xFF262628),
    bgControlActive: Color(0xFF29292B),
    border: Color(0xFF2A2A2C),
    borderStrong: Color(0xFF343438),
    textPrimary: Color(0xFFEEEDEF),
    textSecondary: Color(0xFFC4C2CA),
    textMuted: Color(0xFFA1A0A8),
    accentText: Color(0xFF8BB9FF),
  );

  static const light = EntraTheme(
    bgTopBar: Color(0xFFF0F0F2),
    bgRail: Color(0xFFECECEF),
    bgUserBubble: Color(0xFFF6EBE2),
    userBubbleBorder: Color(0xFFE5D5C9),
    accentBlueBorder: Color(0xFFA7BFE6),
    bgComposer: Color(0xFFFFFFFF),
    composerBorder: Color(0xFFD5D5DC),
    bgModal: Color(0xFFFFFFFF),
    bgDrawer: Color(0xFFF7F7F9),
    bgDetail: Color(0xFFF6F6F8),
    bgIconWell: Color(0xFFF7E9DD),
    topBarBorder: Color(0xFFDDDDE2),
    railBorder: Color(0xFFDDDDE2),
    searchBorder: Color(0xFFD8D8DE),
    activityBorder: Color(0xFFDDDDE4),
    dayBorder: Color(0xFFDDDDE4),
    accentOrangeSoft: Color(0xFFF7E6D9),
    bgSidebar: Color(0xFFF4F4F6),
    bgCanvas: Color(0xFFFAFAFB),
    bgSurface: Color(0xFFFFFFFF),
    bgSurfaceRaised: Color(0xFFFFFFFF),
    bgControlHover: Color(0xFFEEEEF1),
    bgControlActive: Color(0xFFE5E5EA),
    border: Color(0x14111114),
    borderStrong: Color(0x27111114),
    textPrimary: Color(0xFF111114),
    textSecondary: Color(0xFF404047),
    textMuted: Color(0xFF63636D),
    accentText: Color(0xFF0284C7),
  );

  static const fontFallback = [
    'PingFang SC',
    'Hiragino Sans GB',
    'Noto Sans SC',
    'Microsoft YaHei',
    'sans-serif',
  ];

  final Color bgTopBar;
  final Color bgRail;
  final Color bgUserBubble;
  final Color userBubbleBorder;
  final Color accentBlueBorder;
  final Color bgComposer;
  final Color composerBorder;
  final Color bgModal;
  final Color bgDrawer;
  final Color bgDetail;
  final Color bgIconWell;
  final Color topBarBorder;
  final Color railBorder;
  final Color searchBorder;
  final Color activityBorder;
  final Color dayBorder;
  final Color accentOrangeSoft;
  final Color bgSidebar;
  final Color bgCanvas;
  final Color bgSurface;
  final Color bgSurfaceRaised;
  final Color bgControlHover;
  final Color bgControlActive;
  final Color border;
  final Color borderStrong;
  final Color textPrimary;
  final Color textSecondary;
  final Color textMuted;
  final Color accentText;

  Color get accent => const Color(0xFF4389F5);
  Color get accentOrange => const Color(0xFFF4A166);
  Color get accentOrangeHover => const Color(0xFFFFB682);
  Color get accentOrangeText => const Color(0xFF24170D);
  Color get providerCodex => const Color(0xFFA77BEA);
  Color get providerGrok => const Color(0xFF4EAA96);
  bool get isDark =>
      ThemeData.estimateBrightnessForColor(bgCanvas) == Brightness.dark;
  Color get sidebarSelection => bgControlActive;
  Color get primaryFill => accentOrange;
  Color get primaryInk => accentOrangeText;
  Color get orangeLabel => isDark ? accentOrange : const Color(0xFF914415);
  Color get success =>
      isDark ? const Color(0xFF42BD83) : const Color(0xFF187A41);
  Color get warning => isDark ? accentOrange : const Color(0xFF925500);
  Color get danger =>
      isDark ? const Color(0xFFE36C6C) : const Color(0xFFB82435);
  Color get actionBorder => isDark ? const Color(0xFF444148) : borderStrong;

  BorderRadius get groupedRadius => BorderRadius.circular(12);

  TextStyle get pageTitle => TextStyle(
    fontFamily: 'Inter',
    fontFamilyFallback: fontFallback,
    color: textPrimary,
    fontSize: 24,
    height: 1.25,
    fontWeight: FontWeight.w700,
    letterSpacing: -.4,
  );
  TextStyle get heading => TextStyle(
    fontFamily: 'Inter',
    fontFamilyFallback: fontFallback,
    color: textPrimary,
    fontSize: 15,
    height: 1.4,
    fontWeight: FontWeight.w600,
  );
  TextStyle get body => TextStyle(
    fontFamily: 'Inter',
    fontFamilyFallback: fontFallback,
    color: textPrimary,
    fontSize: 13.5,
    height: 1.55,
  );
  TextStyle get meta => TextStyle(
    fontFamily: 'Inter',
    fontFamilyFallback: fontFallback,
    color: textMuted,
    fontSize: 12,
    height: 1.45,
    fontFeatures: const [FontFeature.tabularFigures()],
  );
  TextStyle get monospace => meta.copyWith(
    fontFamily: 'monospace',
    fontFamilyFallback: const ['Menlo', 'Consolas', ...fontFallback],
    color: textSecondary,
  );

  static EntraTheme of(BuildContext context) =>
      Theme.of(context).extension<EntraTheme>()!;

  Color providerColor(String? kind) => switch (kind) {
    'codex-app-server' => providerCodex,
    'grok-acp' => providerGrok,
    _ => textMuted,
  };

  BoxDecoration group({Color? color}) => BoxDecoration(
    color: color ?? bgSurface,
    border: Border.all(color: borderStrong),
    borderRadius: groupedRadius,
  );

  static ThemeData data(Brightness brightness) {
    final tokens = brightness == Brightness.dark ? dark : light;
    final radius = BorderRadius.circular(8);
    final shape = RoundedRectangleBorder(borderRadius: radius);
    final popover = shape.copyWith(
      side: BorderSide(color: tokens.borderStrong),
    );
    OutlineInputBorder fieldBorder(Color color, [double width = 1]) =>
        OutlineInputBorder(
          borderRadius: radius,
          borderSide: BorderSide(color: color, width: width),
        );
    final overlay = WidgetStateProperty.resolveWith<Color?>((states) {
      if (states.contains(WidgetState.focused)) {
        return tokens.accent.withValues(alpha: .16);
      }
      if (states.contains(WidgetState.pressed)) return tokens.bgControlActive;
      if (states.contains(WidgetState.hovered)) return tokens.bgControlHover;
      return Colors.transparent;
    });
    final flat = ButtonStyle(
      shape: WidgetStatePropertyAll(shape),
      minimumSize: const WidgetStatePropertyAll(Size(0, 34)),
      padding: const WidgetStatePropertyAll(
        EdgeInsets.symmetric(horizontal: 12, vertical: 6),
      ),
      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
      elevation: const WidgetStatePropertyAll(0),
      shadowColor: const WidgetStatePropertyAll(Colors.transparent),
      textStyle: WidgetStatePropertyAll(
        tokens.body.copyWith(fontWeight: FontWeight.w600),
      ),
      overlayColor: overlay,
    );
    final base = ThemeData(
      brightness: brightness,
      fontFamily: 'Inter',
      fontFamilyFallback: fontFallback,
      colorScheme: ColorScheme(
        brightness: brightness,
        primary: tokens.accentText,
        onPrimary: tokens.primaryInk,
        primaryContainer: tokens.bgControlActive,
        onPrimaryContainer: tokens.textPrimary,
        secondary: tokens.textSecondary,
        onSecondary: tokens.bgCanvas,
        secondaryContainer: tokens.bgControlActive,
        onSecondaryContainer: tokens.textPrimary,
        tertiary: tokens.textSecondary,
        onTertiary: tokens.bgCanvas,
        error: tokens.danger,
        onError: tokens.bgCanvas,
        surface: tokens.bgSurface,
        onSurface: tokens.textPrimary,
        onSurfaceVariant: tokens.textSecondary,
        surfaceContainer: tokens.bgSurface,
        surfaceContainerHigh: tokens.bgSurfaceRaised,
        surfaceContainerHighest: tokens.bgControlActive,
        outline: tokens.borderStrong,
        outlineVariant: tokens.border,
        surfaceTint: Colors.transparent,
      ),
      scaffoldBackgroundColor: tokens.bgCanvas,
      dividerColor: tokens.border,
      dividerTheme: DividerThemeData(color: tokens.border, thickness: 1),
      hoverColor: tokens.bgControlHover,
      splashFactory: NoSplash.splashFactory,
      iconTheme: IconThemeData(color: tokens.textSecondary, size: 18),
      iconButtonTheme: IconButtonThemeData(
        style: IconButton.styleFrom(
          foregroundColor: tokens.textSecondary,
          minimumSize: const Size.square(34),
          padding: const EdgeInsets.all(7),
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          shape: shape,
        ).copyWith(overlayColor: overlay),
      ),
      extensions: [tokens],
      filledButtonTheme: FilledButtonThemeData(
        style: flat.copyWith(
          backgroundColor: WidgetStateProperty.resolveWith(
            (states) => states.contains(WidgetState.disabled)
                ? tokens.bgControlActive
                : states.contains(WidgetState.hovered)
                ? tokens.accentOrangeHover
                : tokens.primaryFill,
          ),
          foregroundColor: WidgetStateProperty.resolveWith(
            (states) => states.contains(WidgetState.disabled)
                ? tokens.textMuted
                : tokens.primaryInk,
          ),
          overlayColor: WidgetStateProperty.resolveWith((states) {
            if (states.contains(WidgetState.focused)) {
              return tokens.accent.withValues(alpha: .24);
            }
            return states.contains(WidgetState.pressed)
                ? tokens.primaryInk.withValues(alpha: .10)
                : Colors.transparent;
          }),
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: flat.copyWith(
          foregroundColor: WidgetStateProperty.resolveWith(
            (states) => states.contains(WidgetState.disabled)
                ? tokens.textMuted
                : tokens.textPrimary,
          ),
          side: WidgetStateProperty.resolveWith(
            (states) => BorderSide(
              color: states.contains(WidgetState.focused)
                  ? tokens.accent
                  : tokens.actionBorder,
            ),
          ),
        ),
      ),
      textButtonTheme: TextButtonThemeData(
        style: flat.copyWith(
          foregroundColor: WidgetStateProperty.resolveWith(
            (states) => states.contains(WidgetState.disabled)
                ? tokens.textMuted
                : tokens.textSecondary,
          ),
        ),
      ),
      checkboxTheme: CheckboxThemeData(
        fillColor: WidgetStateProperty.resolveWith(
          (states) => states.contains(WidgetState.selected)
              ? tokens.primaryFill
              : Colors.transparent,
        ),
        checkColor: WidgetStatePropertyAll(tokens.primaryInk),
        side: BorderSide(color: tokens.borderStrong),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(4)),
      ),
      switchTheme: SwitchThemeData(
        thumbColor: WidgetStateProperty.resolveWith(
          (states) => states.contains(WidgetState.selected)
              ? tokens.primaryInk
              : tokens.textMuted,
        ),
        trackColor: WidgetStateProperty.resolveWith(
          (states) => states.contains(WidgetState.selected)
              ? tokens.primaryFill
              : tokens.bgControlActive,
        ),
        trackOutlineColor: WidgetStatePropertyAll(tokens.borderStrong),
      ),
      dialogTheme: DialogThemeData(
        backgroundColor: tokens.bgModal,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        titleTextStyle: tokens.heading,
        contentTextStyle: tokens.body,
        shape: RoundedRectangleBorder(
          borderRadius: tokens.groupedRadius,
          side: BorderSide(color: tokens.borderStrong),
        ),
      ),
      popupMenuTheme: PopupMenuThemeData(
        color: tokens.bgSurfaceRaised,
        surfaceTintColor: Colors.transparent,
        shape: popover,
        textStyle: tokens.body,
        elevation: 0,
      ),
      dropdownMenuTheme: DropdownMenuThemeData(
        textStyle: tokens.body,
        menuStyle: MenuStyle(
          backgroundColor: WidgetStatePropertyAll(tokens.bgSurfaceRaised),
          surfaceTintColor: const WidgetStatePropertyAll(Colors.transparent),
          shape: WidgetStatePropertyAll(popover),
          elevation: const WidgetStatePropertyAll(0),
        ),
      ),
      tooltipTheme: TooltipThemeData(
        decoration: tokens.group(color: tokens.bgSurfaceRaised),
        textStyle: tokens.meta.copyWith(color: tokens.textPrimary),
      ),
      progressIndicatorTheme: ProgressIndicatorThemeData(
        color: tokens.accent,
        linearTrackColor: tokens.bgControlActive,
        linearMinHeight: 3,
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: tokens.bgSurface,
        border: fieldBorder(tokens.borderStrong),
        enabledBorder: fieldBorder(tokens.borderStrong),
        disabledBorder: fieldBorder(tokens.border),
        focusedBorder: fieldBorder(tokens.accent, 1.5),
        errorBorder: fieldBorder(tokens.danger),
        focusedErrorBorder: fieldBorder(tokens.danger, 1.5),
        hintStyle: tokens.body.copyWith(color: tokens.textMuted),
        labelStyle: tokens.body.copyWith(color: tokens.textSecondary),
        helperStyle: tokens.meta,
        isDense: true,
      ),
    );
    final text = base.textTheme;
    return base.copyWith(
      textTheme: text.copyWith(
        headlineSmall: text.headlineSmall?.merge(tokens.pageTitle),
        titleLarge: text.titleLarge?.merge(tokens.pageTitle),
        titleMedium: text.titleMedium?.merge(tokens.heading),
        titleSmall: text.titleSmall?.merge(tokens.heading),
        bodyLarge: text.bodyLarge?.merge(tokens.body),
        bodyMedium: text.bodyMedium?.merge(tokens.body),
        bodySmall: text.bodySmall?.merge(tokens.meta),
        labelLarge: text.labelLarge?.merge(tokens.body),
        labelMedium: text.labelMedium?.merge(tokens.meta),
        labelSmall: text.labelSmall?.merge(tokens.meta),
      ),
    );
  }

  @override
  EntraTheme copyWith({
    Color? bgTopBar,
    Color? bgRail,
    Color? bgUserBubble,
    Color? userBubbleBorder,
    Color? accentBlueBorder,
    Color? bgComposer,
    Color? composerBorder,
    Color? bgModal,
    Color? bgDrawer,
    Color? bgDetail,
    Color? bgIconWell,
    Color? topBarBorder,
    Color? railBorder,
    Color? searchBorder,
    Color? activityBorder,
    Color? dayBorder,
    Color? accentOrangeSoft,
    Color? bgSidebar,
    Color? bgCanvas,
    Color? bgSurface,
    Color? bgSurfaceRaised,
    Color? bgControlHover,
    Color? bgControlActive,
    Color? border,
    Color? borderStrong,
    Color? textPrimary,
    Color? textSecondary,
    Color? textMuted,
    Color? accentText,
  }) => EntraTheme(
    bgTopBar: bgTopBar ?? this.bgTopBar,
    bgRail: bgRail ?? this.bgRail,
    bgUserBubble: bgUserBubble ?? this.bgUserBubble,
    userBubbleBorder: userBubbleBorder ?? this.userBubbleBorder,
    accentBlueBorder: accentBlueBorder ?? this.accentBlueBorder,
    bgComposer: bgComposer ?? this.bgComposer,
    composerBorder: composerBorder ?? this.composerBorder,
    bgModal: bgModal ?? this.bgModal,
    bgDrawer: bgDrawer ?? this.bgDrawer,
    bgDetail: bgDetail ?? this.bgDetail,
    bgIconWell: bgIconWell ?? this.bgIconWell,
    topBarBorder: topBarBorder ?? this.topBarBorder,
    railBorder: railBorder ?? this.railBorder,
    searchBorder: searchBorder ?? this.searchBorder,
    activityBorder: activityBorder ?? this.activityBorder,
    dayBorder: dayBorder ?? this.dayBorder,
    accentOrangeSoft: accentOrangeSoft ?? this.accentOrangeSoft,
    bgSidebar: bgSidebar ?? this.bgSidebar,
    bgCanvas: bgCanvas ?? this.bgCanvas,
    bgSurface: bgSurface ?? this.bgSurface,
    bgSurfaceRaised: bgSurfaceRaised ?? this.bgSurfaceRaised,
    bgControlHover: bgControlHover ?? this.bgControlHover,
    bgControlActive: bgControlActive ?? this.bgControlActive,
    border: border ?? this.border,
    borderStrong: borderStrong ?? this.borderStrong,
    textPrimary: textPrimary ?? this.textPrimary,
    textSecondary: textSecondary ?? this.textSecondary,
    textMuted: textMuted ?? this.textMuted,
    accentText: accentText ?? this.accentText,
  );

  @override
  EntraTheme lerp(covariant EntraTheme? other, double t) {
    if (other == null) return this;
    return EntraTheme(
      bgTopBar: Color.lerp(bgTopBar, other.bgTopBar, t)!,
      bgRail: Color.lerp(bgRail, other.bgRail, t)!,
      bgUserBubble: Color.lerp(bgUserBubble, other.bgUserBubble, t)!,
      userBubbleBorder: Color.lerp(
        userBubbleBorder,
        other.userBubbleBorder,
        t,
      )!,
      accentBlueBorder: Color.lerp(
        accentBlueBorder,
        other.accentBlueBorder,
        t,
      )!,
      bgComposer: Color.lerp(bgComposer, other.bgComposer, t)!,
      composerBorder: Color.lerp(composerBorder, other.composerBorder, t)!,
      bgModal: Color.lerp(bgModal, other.bgModal, t)!,
      bgDrawer: Color.lerp(bgDrawer, other.bgDrawer, t)!,
      bgDetail: Color.lerp(bgDetail, other.bgDetail, t)!,
      bgIconWell: Color.lerp(bgIconWell, other.bgIconWell, t)!,
      topBarBorder: Color.lerp(topBarBorder, other.topBarBorder, t)!,
      railBorder: Color.lerp(railBorder, other.railBorder, t)!,
      searchBorder: Color.lerp(searchBorder, other.searchBorder, t)!,
      activityBorder: Color.lerp(activityBorder, other.activityBorder, t)!,
      dayBorder: Color.lerp(dayBorder, other.dayBorder, t)!,
      accentOrangeSoft: Color.lerp(
        accentOrangeSoft,
        other.accentOrangeSoft,
        t,
      )!,
      bgSidebar: Color.lerp(bgSidebar, other.bgSidebar, t)!,
      bgCanvas: Color.lerp(bgCanvas, other.bgCanvas, t)!,
      bgSurface: Color.lerp(bgSurface, other.bgSurface, t)!,
      bgSurfaceRaised: Color.lerp(bgSurfaceRaised, other.bgSurfaceRaised, t)!,
      bgControlHover: Color.lerp(bgControlHover, other.bgControlHover, t)!,
      bgControlActive: Color.lerp(bgControlActive, other.bgControlActive, t)!,
      border: Color.lerp(border, other.border, t)!,
      borderStrong: Color.lerp(borderStrong, other.borderStrong, t)!,
      textPrimary: Color.lerp(textPrimary, other.textPrimary, t)!,
      textSecondary: Color.lerp(textSecondary, other.textSecondary, t)!,
      textMuted: Color.lerp(textMuted, other.textMuted, t)!,
      accentText: Color.lerp(accentText, other.accentText, t)!,
    );
  }
}
