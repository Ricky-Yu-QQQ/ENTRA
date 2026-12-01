import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../../l10n/app_strings.dart';
import '../../theme/entra_theme.dart';

class EntraLogoMark extends StatelessWidget {
  const EntraLogoMark({super.key, this.size = 20});

  final double size;

  @override
  Widget build(BuildContext context) =>
      CustomPaint(size: Size.square(size), painter: const _LogoPainter());
}

class EntraAppIconWell extends StatelessWidget {
  const EntraAppIconWell({super.key, required this.size, this.markSize});

  final double size;
  final double? markSize;

  @override
  Widget build(BuildContext context) => Container(
    width: size,
    height: size,
    alignment: Alignment.center,
    decoration: BoxDecoration(
      gradient: const LinearGradient(
        begin: Alignment.topCenter,
        end: Alignment.bottomCenter,
        colors: [Color(0xFF1D1D1F), Color(0xFF111112)],
      ),
      border: Border.all(color: const Color(0xFF343438)),
      borderRadius: BorderRadius.circular(size * .28),
    ),
    child: EntraLogoMark(size: markSize ?? size * .56),
  );
}

class _LogoPainter extends CustomPainter {
  const _LogoPainter();

  static final _mark = Path()
    ..fillType = PathFillType.evenOdd
    ..moveTo(32, 3.5)
    ..cubicTo(33.6, 3.5, 35.1, 4.1, 36.3, 5.3)
    ..lineTo(58.7, 27.7)
    ..arcToPoint(const Offset(58.7, 36.3), radius: const Radius.circular(6))
    ..lineTo(36.3, 58.7)
    ..arcToPoint(const Offset(27.7, 58.7), radius: const Radius.circular(6))
    ..lineTo(5.3, 36.3)
    ..arcToPoint(const Offset(5.3, 27.7), radius: const Radius.circular(6))
    ..lineTo(27.7, 5.3)
    ..cubicTo(28.9, 4.1, 30.4, 3.5, 32, 3.5)
    ..close()
    ..moveTo(32, 14.5)
    ..lineTo(18.2, 28.3)
    ..arcToPoint(
      const Offset(18.2, 32),
      radius: const Radius.circular(2.6),
      clockwise: false,
    )
    ..lineTo(30.2, 44)
    ..arcToPoint(
      const Offset(33.8, 44),
      radius: const Radius.circular(2.6),
      clockwise: false,
    )
    ..lineTo(45.8, 32)
    ..arcToPoint(
      const Offset(45.8, 28.3),
      radius: const Radius.circular(2.6),
      clockwise: false,
    )
    ..close();

  @override
  void paint(Canvas canvas, Size size) {
    canvas.scale(size.width / 64, size.height / 64);
    const gradient = LinearGradient(
      begin: Alignment.bottomCenter,
      end: Alignment.topCenter,
      colors: [Color(0xFF4389F5), Color(0xFFFF914D)],
    );
    canvas.drawPath(
      _mark,
      Paint()..shader = gradient.createShader(_mark.getBounds()),
    );
  }

  @override
  bool shouldRepaint(covariant _LogoPainter oldDelegate) => false;
}

enum AgentPresence {
  idle,
  online,
  thinking,
  working,
  waiting,
  offline,
  done,
  error,
}

enum _AvatarShape {
  circle(Color(0xFFFF914D)),
  hex(Color(0xFFA77BEA)),
  squircle(Color(0xFF4389F5)),
  diamond(Color(0xFF42BD83)),
  pill(Color(0xFFF4F4F5)),
  tri(Color(0xFF4389F5));

  const _AvatarShape(this.color);

  final Color color;

  static _AvatarShape resolve(String id, String? provider) {
    final key = id.toLowerCase();
    if (key.contains('writer')) return pill;
    if (key.contains('scout')) return tri;
    if (key.contains('ops') || key.contains('server') || key.contains('grok')) {
      return diamond;
    }
    if (key.contains('build') || key.contains('codex')) return squircle;
    if (key.contains('research') ||
        key.contains('antigravity') ||
        key.contains('acp')) {
      return hex;
    }
    if (key.isEmpty ||
        key.contains('laoda') ||
        key.contains('entra') ||
        key.contains('claude')) {
      return circle;
    }
    return switch (provider?.toLowerCase()) {
      'codex-app-server' || 'codex' => squircle,
      'grok-acp' || 'grok' => diamond,
      'acp-generic' || 'antigravity' => hex,
      'claude' || 'claude code' => circle,
      _ =>
        values[key.codeUnits.fold(
          0,
          (hash, unit) => (hash * 31 + unit) % values.length,
        )],
    };
  }
}

class AgentAvatar extends StatelessWidget {
  const AgentAvatar({
    super.key,
    required this.agentId,
    this.provider,
    this.size = 36,
    this.status,
    this.animateAvatars = true,
    this.reducedMotion = false,
    this.showBadge = true,
    this.badgeBgColor,
  });

  final String agentId;
  final String? provider;
  final double size;
  final AgentPresence? status;
  final bool animateAvatars;
  final bool reducedMotion;
  final bool showBadge;
  final Color? badgeBgColor;

  bool get breathing =>
      animateAvatars &&
      !reducedMotion &&
      (status == AgentPresence.thinking || status == AgentPresence.working);

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final offline = status == AgentPresence.offline;
    final shape = _AvatarShape.resolve(agentId, provider);
    final face = CustomPaint(
      size: Size.square(size),
      painter: _AvatarPainter(shape, offline),
    );
    final badgeSize = math.max(10.0, (size * .34).roundToDouble());
    final badgeBackground = badgeBgColor ?? theme.bgCanvas;
    final ringColor = switch (status) {
      AgentPresence.thinking => theme.purple,
      AgentPresence.working => theme.accentOrange,
      _ => null,
    };
    final (badgeColor, badgeIcon, badgeInk) = switch (status) {
      AgentPresence.online => (theme.success, null, null),
      AgentPresence.working => (
        theme.accentOrange,
        Icons.bolt_rounded,
        theme.accentOrangeText,
      ),
      AgentPresence.thinking => (
        theme.purple,
        Icons.more_horiz_rounded,
        theme.accentOrangeText,
      ),
      AgentPresence.waiting => (
        theme.accent,
        Icons.priority_high_rounded,
        Colors.white,
      ),
      AgentPresence.offline => (
        badgeBackground,
        Icons.circle_outlined,
        const Color(0xFF6E6E74),
      ),
      _ => (null, null, null),
    };
    return Opacity(
      opacity: offline ? .85 : 1,
      child: SizedBox.square(
        dimension: size,
        child: Stack(
          clipBehavior: Clip.none,
          children: [
            if (ringColor != null)
              Positioned.fill(
                left: -4,
                top: -4,
                right: -4,
                bottom: -4,
                child: CustomPaint(
                  painter: _AvatarRing(
                    ringColor,
                    status == AgentPresence.thinking,
                  ),
                ),
              ),
            if (breathing && !MediaQuery.disableAnimationsOf(context))
              EntraPulse(child: face)
            else
              face,
            if (showBadge && badgeColor != null)
              Positioned(
                bottom: -badgeSize * .12,
                right: -badgeSize * .12,
                child: Container(
                  width: badgeSize,
                  height: badgeSize,
                  decoration: BoxDecoration(
                    color: badgeColor,
                    shape: BoxShape.circle,
                    boxShadow: [
                      BoxShadow(
                        color: badgeBackground,
                        spreadRadius: math.max(2, size * .06),
                      ),
                    ],
                  ),
                  child: badgeIcon == null
                      ? null
                      : Icon(badgeIcon, size: badgeSize * .78, color: badgeInk),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class _AvatarRing extends CustomPainter {
  const _AvatarRing(this.color, this.dashed);

  final Color color;
  final bool dashed;

  @override
  void paint(Canvas canvas, Size size) {
    final center = size.center(Offset.zero);
    final radius = size.shortestSide * .47;
    final bounds = Rect.fromCircle(center: center, radius: radius);
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = dashed ? 2 : 2.2
      ..strokeCap = StrokeCap.round;
    if (dashed) {
      final count = (2 * math.pi * 47 / 15).round();
      for (var i = 0; i < count; i++) {
        canvas.drawArc(bounds, i * 2 * math.pi / count, 6 / 47, false, paint);
      }
    } else {
      canvas.drawCircle(
        center,
        radius,
        paint..color = color.withValues(alpha: .22),
      );
      canvas.drawArc(
        bounds,
        -math.pi / 2,
        math.pi / 2,
        false,
        paint..color = color,
      );
    }
  }

  @override
  bool shouldRepaint(covariant _AvatarRing oldDelegate) =>
      oldDelegate.color != color || oldDelegate.dashed != dashed;
}

class _AvatarPainter extends CustomPainter {
  const _AvatarPainter(this.shape, this.offline);

  final _AvatarShape shape;
  final bool offline;

  static final _shapes = <_AvatarShape, Path>{
    _AvatarShape.circle: Path()
      ..addOval(Rect.fromCircle(center: const Offset(50, 52), radius: 42)),
    _AvatarShape.hex: Path()
      ..moveTo(50, 8)
      ..cubicTo(52, 8, 53.9, 8.5, 55.6, 9.5)
      ..lineTo(84.6, 26.2)
      ..arcToPoint(const Offset(90.1, 35.7), radius: const Radius.circular(11))
      ..lineTo(90.1, 69.3)
      ..arcToPoint(const Offset(84.6, 78.8), radius: const Radius.circular(11))
      ..lineTo(55.6, 95.5)
      ..arcToPoint(const Offset(44.4, 95.5), radius: const Radius.circular(11))
      ..lineTo(15.4, 78.8)
      ..arcToPoint(const Offset(9.9, 69.3), radius: const Radius.circular(11))
      ..lineTo(9.9, 35.7)
      ..arcToPoint(const Offset(15.4, 26.2), radius: const Radius.circular(11))
      ..lineTo(44.4, 9.5)
      ..cubicTo(46.1, 8.5, 48, 8, 50, 8)
      ..close(),
    _AvatarShape.squircle: Path()
      ..moveTo(50, 10)
      ..cubicTo(80, 10, 88, 18, 88, 50)
      ..cubicTo(88, 82, 80, 90, 50, 90)
      ..cubicTo(20, 90, 12, 82, 12, 50)
      ..cubicTo(12, 18, 20, 10, 50, 10)
      ..close(),
    _AvatarShape.diamond: Path()
      ..moveTo(43.5, 9.5)
      ..arcToPoint(const Offset(56.5, 9.5), radius: const Radius.circular(9.2))
      ..lineTo(90.5, 43.5)
      ..arcToPoint(const Offset(90.5, 56.5), radius: const Radius.circular(9.2))
      ..lineTo(56.5, 90.5)
      ..arcToPoint(const Offset(43.5, 90.5), radius: const Radius.circular(9.2))
      ..lineTo(9.5, 56.5)
      ..arcToPoint(const Offset(9.5, 43.5), radius: const Radius.circular(9.2))
      ..close(),
    _AvatarShape.pill: Path()
      ..addRRect(
        RRect.fromRectAndRadius(
          const Rect.fromLTWH(20, 6, 60, 88),
          const Radius.circular(30),
        ),
      ),
    _AvatarShape.tri: Path()
      ..moveTo(41.8, 14.6)
      ..arcToPoint(const Offset(58.2, 14.6), radius: const Radius.circular(9.5))
      ..lineTo(91.2, 71.8)
      ..arcToPoint(const Offset(83, 86), radius: const Radius.circular(9.5))
      ..lineTo(17, 86)
      ..arcToPoint(const Offset(8.8, 71.8), radius: const Radius.circular(9.5))
      ..close(),
  };

  @override
  void paint(Canvas canvas, Size size) {
    canvas.scale(size.width / 100, size.height / 100);
    final path = _shapes[shape]!;
    canvas.drawPath(
      path,
      Paint()..color = offline ? const Color(0xFF6E6E74) : shape.color,
    );
    const gloss = LinearGradient(
      begin: Alignment.topCenter,
      end: Alignment.bottomCenter,
      colors: [Color(0x47FFFFFF), Color(0x00FFFFFF)],
      stops: [0, .55],
    );
    canvas.drawPath(
      path,
      Paint()..shader = gloss.createShader(path.getBounds()),
    );

    final ink = offline ? const Color(0xFF2A2A2D) : const Color(0xFF111112);
    final stroke = Paint()
      ..color = ink
      ..style = PaintingStyle.stroke
      ..strokeWidth = 5
      ..strokeCap = StrokeCap.round;
    void dot(double x, double y, double radius, [Color? color]) =>
        canvas.drawCircle(Offset(x, y), radius, Paint()..color = color ?? ink);
    void pill(double x, double y, double w, double h) => canvas.drawRRect(
      RRect.fromRectAndRadius(
        Rect.fromLTWH(x, y, w, h),
        Radius.circular(h / 2),
      ),
      Paint()..color = ink,
    );
    void line(double x, double y, double endX, double endY) =>
        canvas.drawLine(Offset(x, y), Offset(endX, endY), stroke);
    void curve(
      double x,
      double y,
      double a,
      double b,
      double c,
      double d,
      double endX,
      double endY,
    ) => canvas.drawPath(
      Path()
        ..moveTo(x, y)
        ..cubicTo(a, b, c, d, endX, endY),
      stroke,
    );

    switch (shape) {
      case _AvatarShape.circle:
        pill(31, 41, 9, 14);
        pill(60, 41, 9, 14);
        curve(40, 66, 46, 71, 54, 71, 60, 66);
        stroke.strokeWidth = 4.5;
        line(29, 34.5, 40, 33.3);
        line(71, 34.5, 60, 33.3);
      case _AvatarShape.hex:
        canvas.drawCircle(const Offset(38, 48), 13, stroke);
        dot(40, 48, 5);
        dot(66, 48, 5);
        line(44, 70, 58, 70);
      case _AvatarShape.squircle:
        pill(24, 37, 52, 22);
        final eye = offline ? const Color(0xFF929298) : const Color(0xFF8FB8FF);
        dot(38, 48, 4.5, eye);
        dot(62, 48, 4.5, eye);
        line(44, 72, 56, 72);
      case _AvatarShape.diamond:
        curve(31, 50, 34, 53, 40, 53, 43, 50);
        curve(57, 50, 60, 53, 66, 53, 69, 50);
        dot(50, 66, 4);
      case _AvatarShape.pill:
        dot(40, 44, 5);
        dot(60, 44, 5);
        stroke.strokeWidth = 4.5;
        curve(43, 60, 47, 63, 53, 63, 57, 60);
        if (!offline) {
          dot(33, 57, 3.5, const Color(0x8CFF914D));
          dot(67, 57, 3.5, const Color(0x8CFF914D));
        }
      case _AvatarShape.tri:
        pill(34, 52, 32, 7);
        dot(50, 55.5, 5.5, offline ? const Color(0xFF929298) : Colors.white);
        dot(50, 55.5, 2.6);
        stroke.strokeWidth = 4.5;
        line(42, 72, 58, 72);
    }
  }

  @override
  bool shouldRepaint(covariant _AvatarPainter oldDelegate) =>
      oldDelegate.shape != shape || oldDelegate.offline != offline;
}

class ProviderGlyph extends StatelessWidget {
  const ProviderGlyph(this.providerKindOrName, {super.key, this.size = 14});

  final String? providerKindOrName;
  final double size;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final value = providerKindOrName?.toLowerCase() ?? '';
    final (letter, color) = switch (value) {
      _ when value.contains('claude') => ('C', theme.accentOrange),
      _ when value.contains('codex') => ('X', theme.textPrimary),
      _ when value.contains('grok') => ('G', theme.success),
      'simulated' => ('S', theme.textSecondary),
      'acp' || 'acp-generic' => ('A', theme.purple),
      _ when value.contains('antigravity') => ('A', theme.purple),
      _ => ('?', theme.textSecondary),
    };
    return Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: color.withValues(alpha: .133),
        border: Border.all(color: color.withValues(alpha: .267)),
        borderRadius: BorderRadius.circular(size * .3),
      ),
      child: Text(
        letter,
        style: theme.monospace.copyWith(
          color: color,
          fontSize: size * .62,
          fontWeight: FontWeight.w700,
          height: 1,
        ),
      ),
    );
  }
}

class EntraStatusBadge extends StatelessWidget {
  const EntraStatusBadge(
    this.status, {
    super.key,
    this.label,
    this.animate = false,
  });

  final AgentPresence status;
  final String? label;
  final bool animate;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final (text, color, icon) = switch (status) {
      AgentPresence.idle => (UiText.agentIdle, theme.textSecondary, null),
      AgentPresence.online => (UiText.agentOnline, theme.success, null),
      AgentPresence.offline => (UiText.offline, theme.textSecondary, null),
      AgentPresence.thinking => (
        UiText.thinking,
        theme.purple,
        Icons.auto_awesome_outlined,
      ),
      AgentPresence.working => (UiText.working, theme.orangeLabel, null),
      AgentPresence.waiting => (
        UiText.waitingForYou,
        theme.accentText,
        Icons.back_hand_outlined,
      ),
      AgentPresence.done => (UiText.completed, theme.success, Icons.check),
      AgentPresence.error => (UiText.failed, theme.danger, Icons.error_outline),
    };
    final animated = animate && !MediaQuery.disableAnimationsOf(context);
    final Widget glyph = switch (status) {
      AgentPresence.working => TweenAnimationBuilder<double>(
        tween: Tween(begin: 0, end: animated ? 2 : 0),
        duration: animated ? const Duration(milliseconds: 1600) : Duration.zero,
        builder: (context, turns, child) =>
            Transform.rotate(angle: turns * 2 * math.pi, child: child),
        child: SizedBox.square(
          dimension: 11,
          child: CircularProgressIndicator(
            value: .27,
            color: color,
            backgroundColor: theme.orangeSoft,
            strokeWidth: 1.5,
          ),
        ),
      ),
      _ when icon != null => Icon(icon, color: color, size: 12),
      _ => Container(
        width: 7,
        height: 7,
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          color: status == AgentPresence.offline ? null : color,
          border: status == AgentPresence.offline
              ? Border.all(color: color, width: 1.5)
              : null,
        ),
      ),
    };
    return Row(
      mainAxisSize: MainAxisSize.min,
      spacing: 4,
      children: [
        glyph,
        Flexible(
          child: Text(
            label ?? context.l10n(text),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: theme.meta.copyWith(
              color: color,
              fontSize: 11.5,
              fontWeight: FontWeight.w500,
            ),
          ),
        ),
      ],
    );
  }
}

class EntraStatusPill extends StatelessWidget {
  const EntraStatusPill(
    this.status, {
    super.key,
    this.label,
    this.animate = false,
  });

  final AgentPresence status;
  final String? label;
  final bool animate;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final color = switch (status) {
      AgentPresence.online || AgentPresence.done => theme.greenSoft,
      AgentPresence.working => theme.orangeSoft,
      AgentPresence.thinking => theme.purpleSoft,
      AgentPresence.waiting => theme.blueSoft,
      AgentPresence.error => theme.redSoft,
      _ => theme.bgSurfaceRaised,
    };
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: color,
        borderRadius: BorderRadius.circular(11),
      ),
      child: EntraStatusBadge(status, label: label, animate: animate),
    );
  }
}

class EntraPulse extends StatefulWidget {
  const EntraPulse({super.key, required this.child, this.fade = false});

  final Widget child;
  final bool fade;

  @override
  State<EntraPulse> createState() => _EntraPulseState();
}

class _EntraPulseState extends State<EntraPulse>
    with SingleTickerProviderStateMixin {
  late final _animation = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1350),
  )..repeat(reverse: true, count: 2);

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: _animation,
    child: widget.child,
    builder: (context, child) {
      final breath = Curves.easeInOut.transform(_animation.value);
      return widget.fade
          ? Opacity(opacity: 1 - .55 * breath, child: child)
          : Transform.scale(scale: 1 - .05 * breath, child: child);
    },
  );

  @override
  void dispose() {
    _animation.dispose();
    super.dispose();
  }
}
