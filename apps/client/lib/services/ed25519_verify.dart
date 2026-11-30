import 'dart:convert';

import 'package:crypto/crypto.dart';

/// Decodes a base64url Ed25519 public key in raw or DER SPKI form.
List<int>? decodeEd25519PublicKey(String encoded) {
  const prefix = [
    0x30,
    0x2a,
    0x30,
    0x05,
    0x06,
    0x03,
    0x2b,
    0x65,
    0x70,
    0x03,
    0x21,
    0x00,
  ];
  if (encoded.length > 60) return null;
  try {
    final key = base64Url.decode(base64Url.normalize(encoded));
    if (key.length == 32) return key;
    if (key.length != prefix.length + 32) return null;
    for (var i = 0; i < prefix.length; i++) {
      if (key[i] != prefix[i]) return null;
    }
    return key.sublist(prefix.length);
  } on FormatException {
    return null;
  }
}

/// Verifies a pure Ed25519 signature per RFC 8032 sections 5.1.3 and 5.1.7.
/// All inputs are public, so scalar multiplication need not be constant time.
bool verifyEd25519({
  required List<int> publicKey,
  required List<int> message,
  required List<int> signature,
}) {
  if (publicKey.length != 32 || signature.length != 64) return false;
  final scalar = _littleEndian(signature.skip(32));
  if (scalar >= _order) return false;

  final encodedR = signature.sublist(0, 32);
  final r = _decodePoint(encodedR);
  final a = _decodePoint(publicKey);
  if (r == null ||
      a == null ||
      a.samePoint(_identity) ||
      !a.multiply(_order).samePoint(_identity)) {
    return false;
  }

  final challenge =
      _littleEndian(
        sha512.convert([...encodedR, ...publicKey, ...message]).bytes,
      ) %
      _order;
  return _base.multiply(scalar).samePoint(r.add(a.multiply(challenge)));
}

final _p = (BigInt.one << 255) - BigInt.from(19);
final _order =
    (BigInt.one << 252) +
    BigInt.parse('27742317777372353535851937790883648493');
final _d = (-BigInt.from(121665) * BigInt.from(121666).modInverse(_p)) % _p;
final _two = BigInt.from(2);
final _sqrtMinusOne = _two.modPow((_p - BigInt.one) >> 2, _p);
final _identity = _Point.affine(BigInt.zero, BigInt.one);
final _base = _decodePoint([0x58, ...List.filled(31, 0x66)])!;

BigInt _littleEndian(Iterable<int> bytes) => bytes.toList().reversed.fold(
  BigInt.zero,
  (value, byte) => (value << 8) | BigInt.from(byte),
);

_Point? _decodePoint(List<int> bytes) {
  final sign = bytes.last >> 7;
  final y = _littleEndian([...bytes.take(31), bytes.last & 0x7f]);
  if (y >= _p) return null;
  final ySquared = y * y % _p;
  final u = (ySquared - BigInt.one) % _p;
  final v = (_d * ySquared + BigInt.one) % _p;
  if (v == BigInt.zero) return null;
  final xSquared = u * v.modInverse(_p) % _p;
  var x = xSquared.modPow((_p + BigInt.from(3)) >> 3, _p);
  if (x * x % _p != xSquared) x = x * _sqrtMinusOne % _p;
  if (x * x % _p != xSquared || (x == BigInt.zero && sign != 0)) return null;
  if (x.isOdd != (sign == 1)) x = _p - x;
  return _Point.affine(x, y);
}

// Extended Edwards coordinates (X:Y:Z:T) avoid inversions during addition.
class _Point {
  const _Point(this.x, this.y, this.z, this.t);

  _Point.affine(BigInt x, BigInt y) : this(x, y, BigInt.one, x * y % _p);

  final BigInt x, y, z, t;

  _Point add(_Point other) {
    final a = (y - x) * (other.y - other.x) % _p;
    final b = (y + x) * (other.y + other.x) % _p;
    final c = _two * _d * t * other.t % _p;
    final d = _two * z * other.z % _p;
    final e = b - a, f = d - c, g = d + c, h = b + a;
    return _Point(e * f % _p, g * h % _p, f * g % _p, e * h % _p);
  }

  _Point multiply(BigInt scalar) {
    var result = _identity;
    var point = this;
    while (scalar > BigInt.zero) {
      if (scalar.isOdd) result = result.add(point);
      point = point.add(point);
      scalar >>= 1;
    }
    return result;
  }

  bool samePoint(_Point other) =>
      (x * other.z - other.x * z) % _p == BigInt.zero &&
      (y * other.z - other.y * z) % _p == BigInt.zero;
}
