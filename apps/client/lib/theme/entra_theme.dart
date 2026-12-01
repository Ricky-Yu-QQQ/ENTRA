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
    bgTopBar: Color(0xFF0D0D0D),
    bgRail: Color(0xFF0D0D0D),
    bgUserBubble: Color(0xFF7949D8),
    userBubbleBorder: Color(0xFF7949D8),
    accentBlueBorder: Color(0xFF3995EF),
    bgComposer: Color(0xFF212121),
    composerBorder: Color(0xFF303030),
    bgModal: Color(0xFF242424),
    bgDrawer: Color(0xFF1A1A1A),
    bgDetail: Color(0xFF1A1A1A),
    bgIconWell: Color(0xFF242424),
    topBarBorder: Color(0xFF242424),
    railBorder: Color(0xFF242424),
    searchBorder: Color(0xFF292929),
    activityBorder: Color(0xFF333333),
    dayBorder: Color(0xFF333333),
    accentOrangeSoft: Color(0x1FFF914D),
    bgSidebar: Color(0xFF1A1A1A),
    bgCanvas: Color(0xFF1A1A1A),
    bgSurface: Color(0xFF212121),
    bgSurfaceRaised: Color(0xFF242424),
    bgControlHover: Color(0xFF262626),
    bgControlActive: Color(0xFF2A2A2A),
    border: Color(0xFF252525),
    borderStrong: Color(0xFF393939),
    textPrimary: Color(0xFFF4F4F4),
    textSecondary: Color(0xFFD4D4D4),
    textMuted: Color(0xFF9B9B9B),
    accentText: Color(0xFF4389F5),
  );

  static const light = EntraTheme(
    bgTopBar: Color(0xFFFAFAFB),
    bgRail: Color(0xFFFAFAFB),
    bgUserBubble: Color(0xFFEFEFF2),
    userBubbleBorder: Color(0xFFDCDCE2),
    accentBlueBorder: Color(0xFF215BA9),
    bgComposer: Color(0xFFEFEFF2),
    composerBorder: Color(0xFFDCDCE2),
    bgModal: Color(0xFFEFEFF2),
    bgDrawer: Color(0xFFFFFFFF),
    bgDetail: Color(0xFFFFFFFF),
    bgIconWell: Color(0xFFEFEFF2),
    topBarBorder: Color(0xFFDCDCE2),
    railBorder: Color(0xFFDCDCE2),
    searchBorder: Color(0xFFDCDCE2),
    activityBorder: Color(0xFFDCDCE2),
    dayBorder: Color(0xFFDCDCE2),
    accentOrangeSoft: Color(0x1FFF914D),
    bgSidebar: Color(0xFFFAFAFB),
    bgCanvas: Color(0xFFFAFAFB),
    bgSurface: Color(0xFFFFFFFF),
    bgSurfaceRaised: Color(0xFFEFEFF2),
    bgControlHover: Color(0xFFE8E8ED),
    bgControlActive: Color(0xFFEFEFF2),
    border: Color(0xFFDCDCE2),
    borderStrong: Color(0xFFDCDCE2),
    textPrimary: Color(0xFF111114),
    textSecondary: Color(0xFF66666E),
    textMuted: Color(0xFF66666E),
    accentText: Color(0xFF215BA9),
  );

  static const railWidth = 52.0;
  static const chatSidebarWidth = 280.0;
  static const toolbarHeight = 38.0;

  static const fontFallback = [
    'Noto Sans SC Local',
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
  Color get accentOrange => const Color(0xFFFF914D);
  Color get accentOrangeHover => const Color(0xFFFFB682);
  Color get accentOrangeText => const Color(0xFF111112);
  Color get hairline => isDark ? const Color(0x0FF4F4F5) : border;
  Color get orangeSoft => accentOrangeSoft;
  Color get blueSoft => const Color(0x244389F5);
  Color get greenSoft => const Color(0x2142BD83);
  Color get purple => const Color(0xFFA77BEA);
  Color get purpleSoft => const Color(0x24A77BEA);
  Color get redSoft => const Color(0x21E36C6C);
  Color get providerCodex => const Color(0xFFA77BEA);
  Color get providerGrok => const Color(0xFF42BD83);
  bool get isDark =>
      ThemeData.estimateBrightnessForColor(bgCanvas) == Brightness.dark;
  Color get sidebarSelection => isDark ? bgSurface : bgControlActive;
  Color get actionFill => isDark ? const Color(0xFFF0F0F0) : textPrimary;
  Color get actionInk => isDark ? bgRail : Colors.white;
  Color get primaryFill => actionFill;
  Color get primaryInk => actionInk;
  Color get orangeLabel => isDark ? accentOrange : const Color(0xFF914415);
  Color get success =>
      isDark ? const Color(0xFF42BD83) : const Color(0xFF187A41);
  Color get warning => isDark ? accentOrange : const Color(0xFF925500);
  Color get danger =>
      isDark ? const Color(0xFFE36C6C) : const Color(0xFFB82435);
  Color get actionBorder => borderStrong;

  BorderRadius get groupedRadius => BorderRadius.circular(16);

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
    fontWeight: FontWeight.w400,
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
        onPrimary: brightness == Brightness.dark
            ? tokens.bgCanvas
            : Colors.white,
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
                ? Color.alphaBlend(
                    tokens.primaryInk.withValues(alpha: .08),
                    tokens.primaryFill,
                  )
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
        fillColor: WidgetStateProperty.resolveWith((states) {
          if (states.contains(WidgetState.disabled)) {
            return tokens.bgSurfaceRaised;
          }
          return states.contains(WidgetState.selected)
              ? tokens.accent
              : tokens.border;
        }),
        checkColor: const WidgetStatePropertyAll(Colors.white),
        side: BorderSide(color: tokens.borderStrong),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(4)),
      ),
      switchTheme: SwitchThemeData(
        thumbColor: WidgetStateProperty.resolveWith(
          (states) => states.contains(WidgetState.selected)
              ? Colors.white
              : tokens.textSecondary,
        ),
        trackColor: WidgetStateProperty.resolveWith(
          (states) => states.contains(WidgetState.selected)
              ? tokens.accent
              : tokens.border,
        ),
        trackOutlineColor: const WidgetStatePropertyAll(Colors.transparent),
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
        fillColor: tokens.bgSurfaceRaised,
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
