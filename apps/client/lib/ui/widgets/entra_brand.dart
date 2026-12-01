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
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: theme.bgSurfaceRaised,
        border: Border.all(color: theme.borderStrong),
        borderRadius: BorderRadius.circular(size * .28),
      ),
      child: EntraLogoMark(size: markSize ?? size * .56),
    );
  }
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
      colors: [Color(0xFF9471EC), Color(0xFFDFCFFF)],
    );
    canvas.drawPath(
      _mark,
      Paint()..shader = gradient.createShader(_mark.getBounds()),
    );
  }

  @override
  bool shouldRepaint(covariant _LogoPainter oldDelegate) => false;
}

class AssistantGlyph extends StatelessWidget {
  const AssistantGlyph({super.key});

  @override
  Widget build(BuildContext context) => CustomPaint(
    size: const Size.square(21),
    painter: _AssistantGlyphPainter(
      IconTheme.of(context).color ?? EntraTheme.of(context).textPrimary,
    ),
  );
}

class _AssistantGlyphPainter extends CustomPainter {
  const _AssistantGlyphPainter(this.color);
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.scale(size.width / 24, size.height / 24);
    final stroke = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.6
      ..strokeCap = StrokeCap.round;
    canvas.drawRRect(
      RRect.fromRectAndRadius(
        const Rect.fromLTWH(4, 7, 16, 13),
        const Radius.circular(4),
      ),
      stroke,
    );
    for (final x in [9.0, 15.0]) {
      canvas.drawLine(Offset(x, 12), Offset(x, 15), stroke);
    }
    canvas.drawLine(const Offset(12, 4), const Offset(12, 7), stroke);
    canvas.drawLine(const Offset(2, 12), const Offset(4, 12), stroke);
    canvas.drawLine(const Offset(20, 12), const Offset(22, 12), stroke);
  }

  @override
  bool shouldRepaint(covariant _AssistantGlyphPainter oldDelegate) =>
      oldDelegate.color != color;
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

enum _AvatarTone {
  iris(Color(0xFF8E62E4)),
  lilac(Color(0xFFAE78C7)),
  ocean(Color(0xFF5389CA)),
  jade(Color(0xFF499E88)),
  ochre(Color(0xFFC7924E)),
  lagoon(Color(0xFF5A9FAE));

  const _AvatarTone(this.color);

  final Color color;

  static _AvatarTone resolve(String id, String? provider) {
    final key = id.toLowerCase();
    if (key.contains('writer')) return ochre;
    if (key.contains('scout')) return lagoon;
    if (key.contains('ops') || key.contains('server') || key.contains('grok')) {
      return jade;
    }
    if (key.contains('build') || key.contains('codex')) return ocean;
    if (key.contains('research') ||
        key.contains('antigravity') ||
        key.contains('acp')) {
      return lilac;
    }
    if (key.isEmpty ||
        key.contains('laoda') ||
        key.contains('entra') ||
        key.contains('claude')) {
      return iris;
    }
    return switch (provider?.toLowerCase()) {
      'codex-app-server' || 'codex' => ocean,
      'grok-acp' || 'grok' => jade,
      'acp-generic' || 'antigravity' => lilac,
      'claude' || 'claude code' => iris,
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
    final tone = _AvatarTone.resolve(agentId, provider);
    final face = CustomPaint(
      size: Size.square(size),
      painter: _AvatarPainter(tone, offline),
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
  const _AvatarPainter(this.tone, this.offline);

  final _AvatarTone tone;
  final bool offline;
  static final _grain = () {
    final random = math.Random(24);
    return List.generate(
      220,
      (_) => Offset(random.nextDouble() * 100, random.nextDouble() * 100),
    );
  }();

  @override
  void paint(Canvas canvas, Size size) {
    canvas.scale(size.width / 100, size.height / 100);
    const orb = Rect.fromLTWH(3, 3, 94, 94);
    final base = offline ? const Color(0xFF858389) : tone.color;
    canvas.drawOval(
      orb,
      Paint()
        ..shader = RadialGradient(
          center: const Alignment(-.5, -.65),
          radius: 1.5,
          colors: [
            Color.lerp(base, Colors.white, .40)!,
            base,
            Color.lerp(base, Colors.black, .32)!,
          ],
          stops: const [0, .48, 1],
        ).createShader(orb),
    );
    canvas.save();
    canvas.clipPath(Path()..addOval(orb));
    final grain = Paint();
    for (final (i, point) in _grain.indexed) {
      grain.color = i.isEven
          ? const Color(0x17FFFFFF)
          : const Color(0x13000000);
      canvas.drawCircle(point, i.isEven ? .8 : 1.2, grain);
    }
    canvas.restore();
    final eye = Paint()..color = const Color(0xFFF8F3FF);
    for (final x in [36.0, 56.0]) {
      canvas.drawRRect(
        RRect.fromRectAndRadius(
          Rect.fromLTWH(x, 40, 8, 19),
          const Radius.circular(4),
        ),
        eye,
      );
    }
  }

  @override
  bool shouldRepaint(covariant _AvatarPainter oldDelegate) =>
      oldDelegate.tone != tone || oldDelegate.offline != offline;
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
