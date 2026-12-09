import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../../theme/entra_theme.dart';

const chatGutter = 12.0;
const chatAvatarSize = 22.0;
const chatAvatarGap = 8.0;
const chatMenuDuration = Duration(milliseconds: 150);
const workspacePanelDuration = Duration(milliseconds: 180);
const workspacePanelCurve = Cubic(.2, .8, .2, 1);

double chatBubbleWidth(double rowWidth) =>
    math.max(0, math.min(560, math.min(rowWidth * .8, rowWidth - 82)));

TextStyle chatTextStyle(EntraTheme theme) =>
    theme.body.copyWith(fontSize: 13, height: 22 / 13);

class FocusedChatList extends StatelessWidget {
  const FocusedChatList({
    super.key,
    this.controller,
    this.padding = EdgeInsets.zero,
    required this.start,
    required this.count,
    required this.entry,
  });

  final ScrollController? controller;
  final EdgeInsets padding;
  final int start;
  final int count;
  final Widget Function(int) entry;

  @override
  Widget build(BuildContext context) {
    const focus = ValueKey('chat-focus');
    return CustomScrollView(
      controller: controller,
      center: focus,
      anchor: start == 0 ? 0 : .22,
      slivers: [
        if (start > 0)
          SliverPadding(
            padding: padding,
            sliver: SliverList.builder(
              itemCount: start,
              itemBuilder: (_, i) => entry(start - i - 1),
            ),
          ),
        SliverPadding(
          key: focus,
          padding: padding,
          sliver: SliverList.builder(
            itemCount: count - start,
            itemBuilder: (_, i) => entry(start + i),
          ),
        ),
      ],
    );
  }
}

class ChatBubble extends StatelessWidget {
  const ChatBubble({
    super.key,
    required this.maxWidth,
    required this.color,
    required this.child,
    this.continues = false,
    this.followed = false,
  });

  final double maxWidth;
  final Color color;
  final Widget child;
  final bool continues;
  final bool followed;

  @override
  Widget build(BuildContext context) => Container(
    constraints: BoxConstraints(maxWidth: maxWidth),
    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
    decoration: BoxDecoration(
      color: color,
      borderRadius: BorderRadiusDirectional.only(
        topStart: Radius.circular(continues ? 6 : 18),
        bottomStart: Radius.circular(followed ? 6 : 18),
        topEnd: const Radius.circular(18),
        bottomEnd: const Radius.circular(18),
      ),
    ),
    child: child,
  );
}

class ChatComposerSurface extends StatelessWidget {
  const ChatComposerSurface({
    super.key,
    required this.child,
    this.focused = false,
  });

  final Widget child;
  final bool focused;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return CustomPaint(
      painter: _ComposerOutline(
        theme.bgComposer,
        focused ? theme.accent : theme.composerBorder,
      ),
      child: child,
    );
  }
}

class _ComposerOutline extends CustomPainter {
  const _ComposerOutline(this.fill, this.line);

  final Color fill;
  final Color line;

  @override
  void paint(Canvas canvas, Size size) {
    // Use the laid-out height so soft wraps and reply previews count as expanded.
    final radius = Radius.circular(size.height > 44.5 ? 18 : 22);
    final rect = RRect.fromRectAndRadius(Offset.zero & size, radius);
    canvas.drawRRect(rect, Paint()..color = fill);
    canvas.drawRRect(
      rect.deflate(.5),
      Paint()
        ..color = line
        ..style = PaintingStyle.stroke,
    );
  }

  @override
  bool shouldRepaint(_ComposerOutline oldDelegate) =>
      fill != oldDelegate.fill || line != oldDelegate.line;
}
