import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/material.dart';

class QrMatrix extends StatefulWidget {
  const QrMatrix({super.key, required this.data});

  final String data;

  @override
  State<QrMatrix> createState() => _QrMatrixState();
}

class _QrMatrixState extends State<QrMatrix> {
  late List<List<bool>>? _matrix = encodeQrMatrix(widget.data);

  @override
  void didUpdateWidget(covariant QrMatrix oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.data != widget.data) _matrix = encodeQrMatrix(widget.data);
  }

  @override
  Widget build(BuildContext context) {
    final matrix = _matrix;
    return matrix == null
        ? const Text('This payload is too large for a QR code. Use Copy JSON.')
        : Semantics(
            image: true,
            label: 'Pairing QR code',
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 248),
              child: AspectRatio(
                aspectRatio: 1,
                child: CustomPaint(
                  painter: _QrPainter(
                    matrix,
                    MediaQuery.devicePixelRatioOf(context),
                  ),
                ),
              ),
            ),
          );
  }
}

class _QrPainter extends CustomPainter {
  const _QrPainter(this.matrix, this.devicePixelRatio);

  final List<List<bool>> matrix;
  final double devicePixelRatio;

  @override
  void paint(Canvas canvas, Size size) {
    const quiet = 4;
    final symbolSize = matrix.length + 2 * quiet;
    final side = (math.min(size.width, size.height) * devicePixelRatio).floor();
    final module = side >= symbolSize ? side ~/ symbolSize : side / symbolSize;
    final margin = ((side - module * symbolSize) / 2).floor();
    final paint = Paint()..color = Colors.white;
    canvas.drawRect(Offset.zero & size, paint);
    paint
      ..color = Colors.black
      ..isAntiAlias = false;
    double edge(int index) =>
        (margin + ((index + quiet) * module).round()) / devicePixelRatio;
    for (var y = 0; y < matrix.length; y++) {
      for (var x = 0; x < matrix.length; x++) {
        if (matrix[y][x]) {
          canvas.drawRect(
            Rect.fromLTRB(edge(x), edge(y), edge(x + 1), edge(y + 1)),
            paint,
          );
        }
      }
    }
  }

  @override
  bool shouldRepaint(_QrPainter oldDelegate) =>
      matrix != oldDelegate.matrix ||
      devicePixelRatio != oldDelegate.devicePixelRatio;
}

/// QR Model 2, byte mode, error correction level L. Returns null when the
/// UTF-8 payload exceeds the largest symbol. Version tables and layout follow
/// the QR standard as documented by https://www.nayuki.io/page/qr-code-generator-library.
List<List<bool>>? encodeQrMatrix(String input, {int? mask}) {
  assert(mask == null || (mask >= 0 && mask < 8));
  final bytes = utf8.encode(input);
  final utf8Eci = bytes.any((byte) => byte >= 128);
  for (var version = 1; version <= 40; version++) {
    final countBits = version < 10 ? 8 : 16;
    final remaining =
        _rawCodewords(version) - _eccPerBlock[version] * _blocks[version];
    final capacity = remaining * 8;
    final headerBits = 4 + countBits + (utf8Eci ? 12 : 0);
    if (headerBits + bytes.length * 8 > capacity) continue;

    final bits = <int>[];
    void append(int value, int count) {
      for (var i = count - 1; i >= 0; i--) {
        bits.add((value >> i) & 1);
      }
    }

    if (utf8Eci) {
      append(0x7, 4);
      append(26, 8);
    }
    append(0x4, 4);
    append(bytes.length, countBits);
    for (final byte in bytes) {
      append(byte, 8);
    }
    append(0, math.min(4, capacity - bits.length));
    append(0, (8 - bits.length % 8) % 8);
    final data = <int>[];
    for (var start = 0; start < bits.length; start += 8) {
      var byte = 0;
      for (var i = start; i < start + 8; i++) {
        byte = (byte << 1) | bits[i];
      }
      data.add(byte);
    }
    for (var pad = 0xec; data.length < remaining; pad ^= 0xec ^ 0x11) {
      data.add(pad);
    }
    return _QrSymbol(version).draw(_interleave(data, version), mask);
  }
  return null;
}

const _eccPerBlock = [
  0,
  7,
  10,
  15,
  20,
  26,
  18,
  20,
  24,
  30,
  18,
  20,
  24,
  26,
  30,
  22,
  24,
  28,
  30,
  28,
  28,
  28,
  28,
  30,
  30,
  26,
  28,
  30,
  30,
  30,
  30,
  30,
  30,
  30,
  30,
  30,
  30,
  30,
  30,
  30,
  30,
];
const _blocks = [
  0,
  1,
  1,
  1,
  1,
  1,
  2,
  2,
  2,
  2,
  4,
  4,
  4,
  4,
  4,
  6,
  6,
  6,
  6,
  7,
  8,
  8,
  9,
  9,
  10,
  12,
  12,
  12,
  13,
  14,
  15,
  16,
  17,
  18,
  19,
  19,
  20,
  21,
  22,
  24,
  25,
];

int _rawCodewords(int version) {
  var modules = (16 * version + 128) * version + 64;
  if (version >= 2) {
    final alignments = version ~/ 7 + 2;
    modules -= (25 * alignments - 10) * alignments - 55;
    if (version >= 7) modules -= 36;
  }
  return modules ~/ 8;
}

List<int> _interleave(List<int> data, int version) {
  final count = _blocks[version];
  final degree = _eccPerBlock[version];
  final shortLength = data.length ~/ count;
  final shortBlocks = count - data.length % count;
  final generator = List.filled(degree, 0)..[degree - 1] = 1;
  for (var root = 1, i = 0; i < degree; i++, root = _multiply(root, 2)) {
    for (var j = 0; j < degree; j++) {
      generator[j] = _multiply(generator[j], root);
      if (j + 1 < degree) generator[j] ^= generator[j + 1];
    }
  }

  final blocks = <List<int>>[];
  final correction = <List<int>>[];
  var offset = 0;
  for (var i = 0; i < count; i++) {
    final length = shortLength + (i < shortBlocks ? 0 : 1);
    final block = data.sublist(offset, offset + length);
    offset += length;
    blocks.add(block);
    final remainder = List.filled(degree, 0);
    for (final byte in block) {
      final factor = byte ^ remainder.first;
      for (var j = 0; j < degree; j++) {
        final next = j + 1 < degree ? remainder[j + 1] : 0;
        remainder[j] = next ^ _multiply(generator[j], factor);
      }
    }
    correction.add(remainder);
  }
  return [
    for (var i = 0; i <= shortLength; i++)
      for (final block in blocks)
        if (i < block.length) block[i],
    for (var i = 0; i < degree; i++)
      for (final block in correction) block[i],
  ];
}

int _multiply(int left, int right) {
  var result = 0;
  while (right != 0) {
    if (right.isOdd) result ^= left;
    right >>= 1;
    left <<= 1;
    if (left >= 256) left ^= 0x11d;
  }
  return result;
}

class _QrSymbol {
  _QrSymbol(this.version) : size = 4 * version + 17;

  final int version;
  final int size;
  late final modules = List.generate(size, (_) => List.filled(size, false));
  late final _reserved = List.generate(size, (_) => List.filled(size, false));

  void _set(int x, int y, bool dark) {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    modules[y][x] = dark;
    _reserved[y][x] = true;
  }

  void _square(int x, int y, int radius, bool Function(int) color) {
    for (var dy = -radius; dy <= radius; dy++) {
      for (var dx = -radius; dx <= radius; dx++) {
        _set(x + dx, y + dy, color(math.max(dx.abs(), dy.abs())));
      }
    }
  }

  List<List<bool>> draw(List<int> codewords, int? mask) {
    for (var i = 0; i < size; i++) {
      _set(6, i, i.isEven);
      _set(i, 6, i.isEven);
    }
    for (final (x, y) in [(3, 3), (size - 4, 3), (3, size - 4)]) {
      _square(x, y, 4, (distance) => distance != 2 && distance != 4);
    }
    if (version > 1) {
      final count = version ~/ 7 + 2;
      final step = ((version * 8 + count * 3 + 5) ~/ (count * 4 - 4)) * 2;
      final positions = [
        6,
        for (var i = count - 2; i >= 0; i--) size - 7 - i * step,
      ];
      for (var i = 0; i < count; i++) {
        for (var j = 0; j < count; j++) {
          if ((i == 0 && (j == 0 || j == count - 1)) ||
              (i == count - 1 && j == 0)) {
            continue;
          }
          _square(positions[i], positions[j], 2, (distance) => distance != 1);
        }
      }
    }
    if (version >= 7) {
      final bits = (version << 12) | _bch(version, 12, 0x1f25);
      for (var i = 0; i < 18; i++) {
        final a = size - 11 + i % 3;
        final b = i ~/ 3;
        final dark = ((bits >> i) & 1) != 0;
        _set(a, b, dark);
        _set(b, a, dark);
      }
    }

    _drawFormat(0); // Reserve both format copies before placing codewords.
    var index = 0;
    var upwards = true;
    for (var right = size - 1; right > 0; right -= 2) {
      if (right == 6) right--;
      for (var row = 0; row < size; row++) {
        final y = upwards ? size - 1 - row : row;
        for (var x = right; x > right - 2; x--) {
          if (_reserved[y][x]) continue;
          modules[y][x] =
              index < codewords.length * 8 &&
              ((codewords[index ~/ 8] >> (7 - index % 8)) & 1) != 0;
          index++;
        }
      }
      upwards = !upwards;
    }

    final selected = mask ?? _bestMask();
    _drawFormat(selected);
    _applyMask(selected);
    return modules;
  }

  void _drawFormat(int mask) {
    final data = 0x08 | mask; // Error correction level L.
    final format = ((data << 10) | _bch(data, 10, 0x537)) ^ 0x5412;
    bool formatBit(int i) => ((format >> i) & 1) != 0;
    for (var i = 0; i < 6; i++) {
      _set(8, i, formatBit(i));
    }
    _set(8, 7, formatBit(6));
    _set(8, 8, formatBit(7));
    _set(7, 8, formatBit(8));
    for (var i = 9; i < 15; i++) {
      _set(14 - i, 8, formatBit(i));
    }
    for (var i = 0; i < 8; i++) {
      _set(size - 1 - i, 8, formatBit(i));
    }
    for (var i = 8; i < 15; i++) {
      _set(8, size - 15 + i, formatBit(i));
    }
    _set(8, size - 8, true);
  }

  void _applyMask(int mask) {
    for (var y = 0; y < size; y++) {
      for (var x = 0; x < size; x++) {
        if (_reserved[y][x]) continue;
        final flip = switch (mask) {
          0 => (x + y).isEven,
          1 => y.isEven,
          2 => x % 3 == 0,
          3 => (x + y) % 3 == 0,
          4 => (y ~/ 2 + x ~/ 3).isEven,
          5 => x * y % 2 + x * y % 3 == 0,
          6 => (x * y % 2 + x * y % 3).isEven,
          _ => ((x + y) % 2 + x * y % 3).isEven,
        };
        if (flip) modules[y][x] = !modules[y][x];
      }
    }
  }

  int _bestMask() {
    var selected = 0;
    int? best;
    for (var mask = 0; mask < 8; mask++) {
      _drawFormat(mask);
      _applyMask(mask);
      final score = _penalty();
      _applyMask(mask);
      if (best == null || score < best) {
        selected = mask;
        best = score;
      }
    }
    return selected;
  }

  int _penalty() {
    var score = 0;
    var dark = 0;
    for (var y = 0; y < size; y++) {
      score += _linePenalty((x) => modules[y][x]);
      score += _linePenalty((x) => modules[x][y]);
      for (var x = 0; x < size; x++) {
        final color = modules[y][x];
        if (color) dark++;
        if (x > 0 &&
            y > 0 &&
            color == modules[y][x - 1] &&
            color == modules[y - 1][x] &&
            color == modules[y - 1][x - 1]) {
          score += 3;
        }
      }
    }
    final total = size * size;
    return score + ((dark * 20 - total * 10).abs() ~/ total) * 10;
  }

  int _linePenalty(bool Function(int) darkAt) {
    var score = 0;
    var dark = false;
    var length = 0;
    // Finder-like runs can use the light border at either edge of the symbol.
    final runs = <int>[];
    for (var i = 0; i < size; i++) {
      final color = darkAt(i);
      if (color != dark) {
        runs.add(length);
        dark = color;
        length = 0;
      }
      length++;
      if (length == 5) score += 3;
      if (length > 5) score++;
    }
    runs.add(length);
    if (dark) runs.add(0);
    runs[0] += size;
    runs[runs.length - 1] += size;
    for (var i = 1; i + 5 < runs.length; i += 2) {
      final unit = runs[i];
      if (runs[i + 1] == unit &&
          runs[i + 2] == 3 * unit &&
          runs[i + 3] == unit &&
          runs[i + 4] == unit) {
        final left = runs[i - 1], right = runs[i + 5];
        if (left >= 4 * unit && right >= unit) score += 40;
        if (right >= 4 * unit && left >= unit) score += 40;
      }
    }
    return score;
  }

  int _bch(int value, int degree, int polynomial) {
    for (var i = 0; i < degree; i++) {
      value <<= 1;
      if ((value >> degree) != 0) value ^= polynomial;
    }
    return value;
  }
}
