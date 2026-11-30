import 'package:http/http.dart' as http;
import 'package:web_socket_channel/web_socket_channel.dart';

class TailnetTlsTransport {
  TailnetTlsTransport(int port) {
    throw UnsupportedError('A native Tailnet proxy is unavailable.');
  }

  http.Client get client => throw UnsupportedError('No native HTTP client.');

  WebSocketChannel connect(Uri uri) =>
      throw UnsupportedError('No native WebSocket client.');
}
