import 'dart:convert';

import 'package:entra_client/ui/widgets/qr_matrix.dart';
import 'package:flutter_test/flutter_test.dart';

const _formatWords = [
  0x77c4,
  0x72f3,
  0x7daa,
  0x789d,
  0x662f,
  0x6318,
  0x6c41,
  0x6976,
];

void main() {
  test('QR byte mode round-trips across sizes and interleaved blocks', () {
    final samples = [
      ('A', 1),
      ('服务 🐈 Café', 2),
      ('0123456789' * 11 + 'hello', 6),
      ('abcdefghij' * 24 + '12345', 10),
    ];
    for (final (payload, version) in samples) {
      final matrix = encodeQrMatrix(payload)!;
      expect(matrix.length, 17 + 4 * version);
      expect(_decode(matrix, version), payload);
    }
  });

  test('selects the lowest penalty mask and writes both format words', () {
    final masks = <int>{};
    for (final payload in ['A', '服務 🐈 Café', 'abcdefghij' * 24 + '12345']) {
      final matrix = encodeQrMatrix(payload)!;
      final selected = _maskFromFormat(matrix);
      final scores = [
        for (var mask = 0; mask < 8; mask++)
          _referencePenalty(encodeQrMatrix(payload, mask: mask)!),
      ];
      final best = scores.reduce((a, b) => a < b ? a : b);
      expect(selected, scores.indexOf(best), reason: 'Penalties: $scores');
      expect(matrix, encodeQrMatrix(payload, mask: selected));
      masks.add(selected);
    }
    expect(masks.any((mask) => mask != 0), isTrue);

    for (var mask = 0; mask < 8; mask++) {
      final matrix = encodeQrMatrix('服務 🐈 Café', mask: mask)!;
      expect(_maskFromFormat(matrix), mask);
      expect(_decode(matrix, 2), '服務 🐈 Café');
    }
  });
}

int _maskFromFormat(List<List<bool>> matrix) {
  final size = matrix.length;
  var first = 0;
  var second = 0;
  for (var i = 0; i < 15; i++) {
    final (x, y) = switch (i) {
      < 6 => (8, i),
      < 8 => (8, i + 1),
      8 => (7, 8),
      _ => (14 - i, 8),
    };
    if (matrix[y][x]) first |= 1 << i;
    if (i < 8 ? matrix[8][size - 1 - i] : matrix[size - 15 + i][8]) {
      second |= 1 << i;
    }
  }
  expect(first, second);
  final mask = _formatWords.indexOf(first);
  expect(mask, isNonNegative);
  return mask;
}

// Extracts the data from the emitted symbol using QR layout and block sizes
// for the test versions. Error correction is unnecessary for an intact symbol.
String _decode(List<List<bool>> matrix, int version) {
  final size = matrix.length;
  final mask = _maskFromFormat(matrix);
  final (alignment, lengths) = switch (version) {
    1 => (<int>[], [19]),
    2 => ([6, 18], [34]),
    6 => ([6, 34], [68, 68]),
    10 => ([6, 28, 50], [68, 68, 69, 69]),
    _ => throw ArgumentError.value(version),
  };
  final centers = [
    for (final x in alignment)
      for (final y in alignment)
        if (!(x == 6 && (y == 6 || y == size - 7)) &&
            !(x == size - 7 && y == 6))
          (x, y),
  ];
  bool functionModule(int x, int y) =>
      x == 6 ||
      y == 6 ||
      (x < 9 && y < 9) ||
      (x < 9 && y >= size - 8) ||
      (y < 9 && x >= size - 8) ||
      (version >= 7 &&
          ((x < 6 && y >= size - 11) || (y < 6 && x >= size - 11))) ||
      centers.any((p) => (p.$1 - x).abs() <= 2 && (p.$2 - y).abs() <= 2);

  bool dataBit(int x, int y) {
    final product = x * y;
    final remainder = [
      (x + y) % 2,
      y % 2,
      x % 3,
      (x + y) % 3,
      (y ~/ 2 + x ~/ 3) % 2,
      product % 2 + product % 3,
      (product % 2 + product % 3) % 2,
      ((x + y) % 2 + product % 3) % 2,
    ][mask];
    return matrix[y][x] != (remainder == 0);
  }

  final columns = [for (var x = size - 1; x > 0; x -= 2) x <= 6 ? x - 1 : x];
  final bits = <bool>[
    for (final (stripe, right) in columns.indexed)
      for (var row = 0; row < size; row++)
        for (final y in [stripe.isEven ? size - 1 - row : row])
          for (final x in [right, right - 1])
            if (!functionModule(x, y)) dataBit(x, y),
  ];
  int readByte(int index) => bits
      .skip(index * 8)
      .take(8)
      .fold(0, (value, bit) => (value << 1) + (bit ? 1 : 0));
  final blocks = [for (final length in lengths) List.filled(length, 0)];
  var codeword = 0;
  for (var i = 0; i < lengths.last; i++) {
    for (final block in blocks) {
      if (i < block.length) block[i] = readByte(codeword++);
    }
  }

  final data = blocks.expand((block) => block).toList();
  var offset = 0;
  int read(int count) {
    var value = 0;
    for (var i = 0; i < count; i++, offset++) {
      value = (value << 1) | ((data[offset ~/ 8] >> (7 - offset % 8)) & 1);
    }
    return value;
  }

  var mode = read(4);
  final eci = mode == 7;
  if (eci) {
    expect(read(8), 26); // UTF-8
    mode = read(4);
  }
  expect(mode, 4); // Byte mode
  final length = read(version < 10 ? 8 : 16);
  final bytes = List.generate(length, (_) => read(8));
  expect(eci, bytes.any((byte) => byte >= 128));
  return utf8.decode(bytes);
}

int _referencePenalty(List<List<bool>> matrix) {
  final size = matrix.length;
  var penalty = 0;
  var dark = 0;
  for (var y = 0; y < size; y++) {
    for (var x = 0; x < size; x++) {
      if (matrix[y][x]) dark++;
      if (x + 1 < size &&
          y + 1 < size &&
          {
                matrix[y][x],
                matrix[y + 1][x],
                matrix[y][x + 1],
                matrix[y + 1][x + 1],
              }.length ==
              1) {
        penalty += 3;
      }
    }
  }
  final border = '0' * size;
  final lines = [
    ...matrix,
    for (var x = 0; x < size; x++) [for (final row in matrix) row[x]],
  ];
  for (final line in lines) {
    final encoded = line.map((dark) => dark ? '1' : '0').join();
    for (final match in RegExp('0{5,}|1{5,}').allMatches(encoded)) {
      penalty += match.end - match.start - 2;
    }
    final padded = '$border$encoded$border';
    for (var unit = 1; 7 * unit <= size; unit++) {
      final core = '1{$unit}0{$unit}1{${3 * unit}}0{$unit}1{$unit}';
      final long = 4 * unit;
      penalty +=
          40 *
          (RegExp(
                '(?<=0{$long})(?=$core'
                '0{$unit})',
              ).allMatches(padded).length +
              RegExp(
                '(?<=0{$unit})(?=$core'
                '0{$long})',
              ).allMatches(padded).length);
    }
  }
  return penalty + (((dark / (size * size) - .5).abs() * 20).floor() * 10);
}
