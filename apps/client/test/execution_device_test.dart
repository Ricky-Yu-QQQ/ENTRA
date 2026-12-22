import 'dart:convert';
import 'dart:io';

import 'package:entra_client/services/entra_api_client.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

void main() {
  test('validates v41 receipts and cancels the confirmed run', () async {
    String? id;
    final probes = <String>[];
    final client = HttpEntraApiClient(
      baseUrl: Uri.parse('http://127.0.0.1:3192'),
      bearerToken: 'fixture',
      httpClient: MockClient((req) async {
        if (req.method == 'GET') probes.add(req.url.path);
        if (req.url.path == '/api/execution/capabilities') {
          return http.Response('', 404);
        }
        if (req.url.path == '/api/runtime/capabilities') {
          return http.Response(
            '{"schemaVersion":41,"privateSubmission":true,"messageUnits":8000}',
            200,
          );
        }
        final run = jsonDecode(req.body)['runId'];
        expect(run, isNotNull);
        if (req.url.path.endsWith('/cancel')) {
          expect(run, id);
          return http.Response('{"cancelled":true}', 200);
        }
        id = run;
        return http.Response(
          jsonEncode({
            'runId': run,
            'taskId': 'f9bf3342-c816-446e-be2c-4fd1e3ed9c24',
          }),
          202,
        );
      }),
    );
    await client.prompt('one', 'hello');
    await client.cancel('one');
    expect(probes, ['/api/runtime/capabilities']);
  });

  const caps = {
    'version': 2,
    'turns': true,
    'completeResults': true,
    'messageUnits': 8000,
  };
  test(
    'negotiates device writes and cancels only the submitted request',
    () async {
      final sent = <http.Request>[];
      final client = HttpEntraApiClient(
        baseUrl: Uri.parse('http://127.0.0.1:3192'),
        bearerToken: 'fixture',
        httpClient: MockClient((req) async {
          if (req.url.path == '/api/runtime/capabilities') return http.Response('',404);
          if (req.method == 'GET') {
            expect(req.url.path, '/api/execution/capabilities');
            return http.Response(jsonEncode(caps), 200);
          }
          sent.add(req);
          final id = jsonDecode(req.body)['runId'];
          if (req.url.path.endsWith('/cancel')) {
            return http.Response('{"cancelled":true}', 200);
          }
          return http.Response(
            jsonEncode({
              'requestId': id,
              'turnId': 'f9bf3342-c816-446e-be2c-4fd1e3ed9c24',
            }),
            202,
          );
        }),
      );
      addTearDown(client.dispose);
      await client.prompt('one', 'Hello');
      await expectLater(
        client.cancel('other'),
        throwsA(isA<EntraApiException>()),
      );
      await client.cancel('one');
      expect(sent.length, 2);
      final id = jsonDecode(sent.first.body)['runId'];
      expect(id, matches(RegExp(r'^[a-f0-9-]{36}$')));
      expect(jsonDecode(sent.last.body)['runId'], id);
      for (final req in sent) {
        expect(req.headers['X-Entra-Execution'], '2');
      }
    },
  );
  test('incompatible capabilities never submit a mutation', () async {
    final methods = <String>[];
    final client = HttpEntraApiClient(
      httpClient: MockClient((req) async {
        methods.add(req.method);
        return http.Response(
          jsonEncode({...caps, 'completeResults': false}),
          200,
        );
      }),
    );
    addTearDown(client.dispose);
    await expectLater(
      client.prompt('main', 'test'),
      throwsA(isA<EntraApiException>()),
    );
    expect(methods, ['GET']);
  });
  test(
    'a mismatched receipt cannot be retried or used for cancellation',
    () async {
      var posts = 0;
      final client = HttpEntraApiClient(
        httpClient: MockClient((req) async {
          if (req.url.path == '/api/runtime/capabilities') return http.Response('',404);
          if (req.method == 'GET') return http.Response(jsonEncode(caps), 200);
          posts++;
          return http.Response(
            '{"requestId":"wrong","turnId":"f9bf3342-c816-446e-be2c-4fd1e3ed9c24"}',
            202,
          );
        }),
      );
      addTearDown(client.dispose);
      await expectLater(
        client.prompt('main', 'test'),
        throwsA(isA<EntraApiException>()),
      );
      await expectLater(
        client.cancel('main'),
        throwsA(isA<EntraApiException>()),
      );
      expect(posts, 1);
    },
  );
  test(
    'a later unconfirmed submission cannot cancel a previous request',
    () async {
      var posts = 0;
      final client = HttpEntraApiClient(
        httpClient: MockClient((req) async {
          if (req.url.path == '/api/runtime/capabilities') return http.Response('',404);
          if (req.method == 'GET') return http.Response(jsonEncode(caps), 200);
          posts++;
          final id = jsonDecode(req.body)['runId'];
          return http.Response(
            jsonEncode({
              'requestId': posts == 1 ? id : 'wrong',
              'turnId': 'f9bf3342-c816-446e-be2c-4fd1e3ed9c24',
            }),
            202,
          );
        }),
      );
      addTearDown(client.dispose);
      await client.prompt('main', 'first');
      await expectLater(
        client.prompt('main', 'second'),
        throwsA(isA<EntraApiException>()),
      );
      await expectLater(
        client.cancel('main'),
        throwsA(isA<EntraApiException>()),
      );
      expect(posts, 2);
    },
  );
  test('changing identities during negotiation prevents the write', () async {
    late HttpEntraApiClient client;
    final methods = <String>[];
    client = HttpEntraApiClient(
      httpClient: MockClient((req) async {
        methods.add(req.method);
        client.updateBaseUrlAndToken(
          Uri.parse('http://127.0.0.1:3192'),
          'next',
        );
        return http.Response(jsonEncode(caps), 200);
      }),
    );
    addTearDown(client.dispose);
    await expectLater(
      client.prompt('main', 'hello'),
      throwsA(isA<EntraApiException>()),
    );
    expect(methods, ['GET']);
  });
  final port = Platform.environment['ENTRA_FLUTTER_TEST_PORT'];
  if (port != null) {
    test(
      'round trips an isolated paired device through the candidate daemon',
      () async {
        final client = HttpEntraApiClient(
          baseUrl: Uri.parse('http://127.0.0.1:${int.parse(port)}'),
          bearerToken: Platform.environment['ENTRA_FLUTTER_TEST_TOKEN']!,
        );
        addTearDown(client.dispose);
        await client.health();
        expect((await client.listConversations()).single.id, 'main');
        if (Platform.environment['ENTRA_FLUTTER_STEP'] == 'send') {
          await client.prompt('main', 'hello');
          for (var i = 0; i < 60; i++) {
            if ((await client.listMessages('main')).length >= 2) break;
            await Future<void>.delayed(const Duration(milliseconds: 50));
          }
          expect((await client.listMessages('main')).map((m) => m.content), [
            'hello',
            'answer',
          ]);
          await client.prompt('main', 'hold');
          return;
        }
        await client.listMessages('main');
        await client.cancel('main');
        await client.revokeDevice('current');
        await expectLater(
          client.listMessages('main'),
          throwsA(isA<EntraApiException>()),
        );
      },
    );
  }
}
