import 'dart:io';

import 'package:http/io_client.dart';
import 'package:web_socket_channel/io.dart';

class TailnetTlsTransport {
  TailnetTlsTransport(int port) : _inner = HttpClient() {
    // Dial the Go listener while keeping the Tailnet hostname for TLS and SNI.
    _inner.findProxy = (_) => 'DIRECT';
    _inner.connectionFactory = (_, _, _) =>
        Socket.startConnect('127.0.0.1', port);
  }

  final HttpClient _inner;
  late final client = IOClient(_inner);

  IOWebSocketChannel connect(Uri uri) =>
      IOWebSocketChannel.connect(uri, customClient: _inner);
}
