import 'package:flutter/material.dart';

@immutable
class EntraTheme extends ThemeExtension<EntraTheme> {
  const EntraTheme({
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
  });

  static const dark = EntraTheme(
    bgSidebar: Color(0xff141414),
    bgCanvas: Color(0xff1a1a1a),
    bgSurface: Color(0xff212121),
    bgSurfaceRaised: Color(0xff242424),
    bgControlHover: Color(0xff242424),
    bgControlActive: Color(0xff2a2a2a),
    border: Color.from(alpha: .04, red: 1, green: 1, blue: 1),
    borderStrong: Color.from(alpha: .045, red: 1, green: 1, blue: 1),
    textPrimary: Color(0xffffffff),
    textSecondary: Color(0xffdcdcdc),
    textMuted: Color(0xff979797),
  );

  static const light = EntraTheme(
    bgSidebar: Color(0xfff5f5f6),
    bgCanvas: Color(0xfff5f5f6),
    bgSurface: Color(0xffffffff),
    bgSurfaceRaised: Color(0xfffcfcfc),
    bgControlHover: Color(0xfff0f0f2),
    bgControlActive: Color(0xffe8e8eb),
    border: Color(0x12141414),
    borderStrong: Color(0x1a141414),
    textPrimary: Color(0xff141414),
    textSecondary: Color(0xff3a3a3c),
    textMuted: Color(0xff6b6b70),
  );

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

  Color get accent => const Color(0xff007cf7);
  Color get accentText => const Color(0xff0064c8);
  Color get providerCodex => const Color(0xff8e4fc0);
  Color get providerGrok => const Color(0xff16849b);
  Color get success => const Color(0xff1fa85a);
  Color get warning => const Color(0xfff08a00);
  Color get danger => const Color(0xffe8222d);
  BorderRadius get groupedRadius => const BorderRadius.all(Radius.circular(16));

  TextStyle get monospace => TextStyle(
    fontFamily: 'monospace',
    fontFamilyFallback: const ['Menlo', 'Consolas', 'DejaVu Sans Mono'],
    fontSize: 12,
    height: 1.45,
    fontFeatures: const [FontFeature.tabularFigures()],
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
    final base = ThemeData(
      brightness: brightness,
      fontFamily: 'Inter',
      colorScheme:
          ColorScheme.fromSeed(
            seedColor: tokens.accent,
            brightness: brightness,
          ).copyWith(
            primary: tokens.accent,
            onPrimary: const Color(0xffffffff),
            surface: tokens.bgSurface,
            onSurface: tokens.textPrimary,
            onSurfaceVariant: tokens.textMuted,
            outline: tokens.borderStrong,
            error: tokens.danger,
            surfaceTint: Colors.transparent,
          ),
      scaffoldBackgroundColor: tokens.bgCanvas,
      dividerColor: tokens.borderStrong,
      hoverColor: tokens.bgControlHover,
      extensions: [tokens],
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          backgroundColor: tokens.accentText,
          foregroundColor: Colors.white,
        ),
      ),
      dialogTheme: DialogThemeData(
        backgroundColor: tokens.bgSurfaceRaised,
        shape: RoundedRectangleBorder(
          borderRadius: tokens.groupedRadius,
          side: BorderSide(color: tokens.borderStrong),
        ),
      ),
      inputDecorationTheme: InputDecorationTheme(
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(10),
          borderSide: BorderSide(color: tokens.borderStrong),
        ),
        isDense: true,
      ),
    );
    return base.copyWith(
      textTheme: base.textTheme.apply(
        bodyColor: tokens.textPrimary,
        displayColor: tokens.textPrimary,
      ),
    );
  }

  @override
  EntraTheme copyWith({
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
  }) => EntraTheme(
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
  );

  @override
  EntraTheme lerp(covariant EntraTheme? other, double t) {
    if (other == null) return this;
    return EntraTheme(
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
    );
  }
}
