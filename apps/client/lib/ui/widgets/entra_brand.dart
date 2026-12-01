import 'package:flutter/material.dart';

import '../../theme/entra_theme.dart';

class EntraLogoMark extends StatelessWidget {
  const EntraLogoMark({super.key, this.size = 20});

  final double size;

  @override
  Widget build(BuildContext context) =>
      CustomPaint(size: Size.square(size), painter: const _LogoPainter());
}

class _LogoPainter extends CustomPainter {
  const _LogoPainter();

  @override
  void paint(Canvas canvas, Size size) {
    canvas.scale(size.width / 24, size.height / 24);
    const gradient = LinearGradient(
      begin: Alignment.topLeft,
      end: Alignment.bottomRight,
      colors: [Color(0xFF4389F5), Color(0xFFFF914D)],
    );
    final spark = Path()
      ..moveTo(12, 1)
      ..lineTo(15.4, 8.6)
      ..lineTo(23, 12)
      ..lineTo(15.4, 15.4)
      ..lineTo(12, 23)
      ..lineTo(8.6, 15.4)
      ..lineTo(1, 12)
      ..lineTo(8.6, 8.6)
      ..close();
    canvas.drawPath(
      spark,
      Paint()
        ..shader = gradient.createShader(const Rect.fromLTWH(1, 1, 22, 22)),
    );
    final facet = Path()
      ..moveTo(12, 1)
      ..lineTo(15.4, 8.6)
      ..lineTo(12, 12)
      ..lineTo(8.6, 8.6)
      ..close();
    canvas.drawPath(facet, Paint()..color = const Color(0x36FFFFFF));
  }

  @override
  bool shouldRepaint(covariant _LogoPainter oldDelegate) => false;
}

enum AgentPresence { idle, thinking, working, waiting, offline }

class AgentAvatar extends StatelessWidget {
  const AgentAvatar({
    super.key,
    required this.agentId,
    this.provider,
    this.size = 36,
    this.status,
    this.animateAvatars = true,
    this.reducedMotion = false,
  });

  final String agentId;
  final String? provider;
  final double size;
  final AgentPresence? status;
  final bool animateAvatars;
  final bool reducedMotion;

  bool get breathing =>
      animateAvatars &&
      !reducedMotion &&
      status != null &&
      status != AgentPresence.offline;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    const palettes = [
      (Color(0xFFF8C198), Color(0xFFDC8048), Color(0xFF291C16)),
      (Color(0xFFA8E2D5), Color(0xFF4EAA96), Color(0xFF152B29)),
      (Color(0xFFC6B7ED), Color(0xFF8274B0), Color(0xFF28223A)),
      (Color(0xFF93C5FD), Color(0xFF4389F5), Color(0xFF15294C)),
    ];
    final palette = switch (provider) {
      'grok-acp' => 1,
      'codex-app-server' => 2,
      'acp-generic' => 3,
      _ when agentId.isEmpty || agentId == 'entra' => 0,
      _ when agentId.contains('codex') => 0,
      _ when agentId.contains('grok') => 1,
      _ => agentId.codeUnits.fold(0, (hash, unit) => (hash * 31 + unit) % 4),
    };
    final (start, end, ink) = palettes[palette];
    final face = Container(
      width: size,
      height: size,
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(
          size >= 50
              ? 19
              : size >= 34
              ? 12
              : 9,
        ),
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [start, end],
        ),
        border: Border.all(color: const Color(0x29FFFFFF)),
      ),
      child: CustomPaint(painter: _VisorPainter(ink, status)),
    );
    final dot = switch (status) {
      AgentPresence.idle => theme.accent,
      AgentPresence.thinking || AgentPresence.working => theme.accentOrange,
      AgentPresence.waiting => theme.warning,
      AgentPresence.offline => theme.textMuted,
      null => null,
    };
    return SizedBox.square(
      dimension: size,
      child: Stack(
        clipBehavior: Clip.none,
        children: [
          if (breathing && !MediaQuery.disableAnimationsOf(context))
            EntraPulse(child: face)
          else
            face,
          if (dot != null)
            Positioned(
              bottom: -1,
              right: -1,
              child: Container(
                width: 9,
                height: 9,
                decoration: BoxDecoration(
                  color: dot,
                  shape: BoxShape.circle,
                  border: Border.all(color: theme.bgCanvas, width: 1.3),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _VisorPainter extends CustomPainter {
  const _VisorPainter(this.ink, this.status);

  final Color ink;
  final AgentPresence? status;

  @override
  void paint(Canvas canvas, Size size) {
    final center = size.center(Offset.zero);
    final scale = size.width / 34;
    final visor = Rect.fromCenter(
      center: center,
      width: 19 * scale,
      height: 12 * scale,
    );
    final paint = Paint()..color = ink;
    canvas.drawRRect(
      RRect.fromRectAndRadius(visor, Radius.circular(5 * scale)),
      paint
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.25 * scale,
    );
    final eyeHeight = switch (status) {
      AgentPresence.thinking => 3.2,
      AgentPresence.waiting || AgentPresence.offline => 1.5,
      _ => 4.0,
    };
    for (final offset in [-3.0, 3.0]) {
      canvas.drawRRect(
        RRect.fromRectAndRadius(
          Rect.fromCenter(
            center: center.translate(offset * scale, 0),
            width: 2 * scale,
            height: eyeHeight * scale,
          ),
          Radius.circular(scale),
        ),
        paint..style = PaintingStyle.fill,
      );
    }
  }

  @override
  bool shouldRepaint(covariant _VisorPainter oldDelegate) =>
      oldDelegate.ink != ink || oldDelegate.status != status;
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
          ? Opacity(opacity: .45 + .55 * breath, child: child)
          : Transform.scale(scale: .95 + .05 * breath, child: child);
    },
  );

  @override
  void dispose() {
    _animation.dispose();
    super.dispose();
  }
}
