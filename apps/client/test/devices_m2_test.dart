import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:entra_client/contracts/entra_contracts.g.dart';
import 'package:entra_client/l10n/app_strings.dart';
import 'package:entra_client/main.dart';
import 'package:entra_client/services/device_credentials_store.dart';
import 'package:entra_client/services/ed25519_verify.dart';
import 'package:entra_client/services/entra_api_client.dart';
import 'package:entra_client/services/tailnet_service.dart';
import 'package:entra_client/state/workspace_controller.dart';
import 'package:entra_client/ui/devices_view.dart';
import 'package:entra_client/ui/widgets/qr_matrix.dart';
import 'package:flutter/material.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

const _channel = MethodChannel('dev.entra.client/tailnet');
const _scanner = MethodChannel('dev.entra.client/pairing_scanner');
final _start = Uri.parse('http://127.0.0.1:3192');
final _endpoint = Uri.parse('http://entra.example.ts.net:3192');
const _pairingInput = 'Pairing JSON or pair code';
const _endpointInput = 'Tailnet endpoint (optional for a code)';
const _nonce = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const _serverKey =
    'MCowBQYDK2VwAyEAiojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w';
const _otherKey = 'MCowBQYDK2VwAyEAgTl3Dqh9F19Wo1Rmw0x-zMuNipG07jeiXfYPW4_Js5Q';
// Node Ed25519 signatures over "entra-pair-v1:" followed by the fixed nonce.
const _proof =
    'Ro9of_PkgSDQqHcFJSfxeQJe35J5H5LEK6I5t6-kbUzT8GqOKXTbp21y1vQdWPzbnjABTIS0FiypWWjnLNEeAQ';
const _forgedProof =
    'keryNop0s4dxc-hNugny4RkJFlxXg4S1K3pQraoIY_rSHfjFwF0kZijK7mDDEsfhESPua4ywLbYIaXAnytljAA';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('creates a five-minute QR, copies its JSON, and expires it', (
    tester,
  ) async {
    final fixture = _Fixture(serveActive: true);
    await fixture.mount(tester);
    String? copied;
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (call) async {
        if (call.method == 'Clipboard.setData') {
          copied = (call.arguments as Map)['text'] as String;
        }
        return null;
      },
    );
    addTearDown(
      () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        null,
      ),
    );

    await tester.tap(find.text('Generate Pairing QR'));
    await tester.pumpAndSettle();
    final session = fixture.requests.singleWhere(
      (request) => request.url.path == '/api/pairing/sessions',
    );
    expect(session.method, 'POST');
    expect(session.headers['authorization'], 'Bearer local-token');
    expect(find.text('Expires in 5:00'), findsOneWidget);
    final qrFinder = find.byType(QrMatrix);
    final qr = tester.widget<QrMatrix>(qrFinder);
    expect(jsonDecode(qr.data), fixture.payload.toJson());
    expect(
      find.descendant(of: qrFinder, matching: find.byType(CustomPaint)),
      findsOneWidget,
    );
    expect(tester.getSize(qrFinder).aspectRatio, 1);

    final copy = find.text('Copy JSON');
    await tester.ensureVisible(copy);
    await tester.tap(copy);
    await tester.pumpAndSettle();
    expect(copied, qr.data);
    expect(find.text('Pairing JSON copied'), findsOneWidget);

    fixture.now = fixture.now.add(const Duration(seconds: 1));
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('Expires in 4:59'), findsOneWidget);

    fixture.now = fixture.now.add(const Duration(minutes: 4, seconds: 59));
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('Pairing code expired'), findsOneWidget);
    expect(qrFinder, findsNothing);
    expect(copy, findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets(
    'Android redeems QR through tsnet and switches HTTP and WebSocket',
    (tester) async {
      final methods = _mockAndroid(
        (call) async => switch (call.method) {
          'open' => '{"state":"Running"}',
          'startProxy' => 41392,
          'close' => null,
          _ => throw StateError('Unexpected Tailnet method ${call.method}'),
        },
      );
      final fixture = _Fixture();
      await fixture.mount(tester);
      fixture.sockets.single.$2.send(91);
      await tester.pumpAndSettle();
      expect(find.byTooltip('Connected · Seq 91'), findsOneWidget);

      final payloadJson = jsonEncode(fixture.payload.toJson());
      final messenger = tester.binding.defaultBinaryMessenger;
      messenger.setMockMethodCallHandler(_scanner, (call) async {
        expect(call.method, 'scan');
        return payloadJson;
      });
      addTearDown(() => messenger.setMockMethodCallHandler(_scanner, null));
      await _tap(tester, 'Scan Pairing QR');
      expect(
        tester
            .widget<TextField>(find.widgetWithText(TextField, _pairingInput))
            .controller
            ?.text,
        payloadJson,
      );
      expect(fixture.redeemRequests, isEmpty);
      await _tap(tester, 'Redeem and Connect');

      expect(methods.map((call) => call.method), ['open', 'startProxy']);
      expect(methods.last.arguments, {'host': _endpoint.host, 'port': 3192});
      final request = fixture.redeemRequests.single;
      expect(request.method, 'POST');
      expect(request.url.origin, 'http://127.0.0.1:41392');
      expect(request.headers['authorization'], isNull);
      expect(jsonDecode(request.body), {
        'pairCode': fixture.payload.pairCode,
        'name': 'Android device',
        'platform': 'android',
      });
      final stored = fixture.store.read()!;
      expect(stored.deviceToken, 'paired-token');
      expect(stored.tailnetEndpoint, _endpoint);
      expect(stored.baseUrl, Uri.parse('http://127.0.0.1:41392'));
      expect(stored.serverPubKey, fixture.payload.serverPubKey);
      final identity = fixture.identityRequests.single;
      expect(identity.method, 'GET');
      expect(identity.url.origin, request.url.origin);
      expect(identity.url.queryParameters, {'nonce': _nonce});
      expect(identity.headers['authorization'], isNull);
      expect(identity.body, isEmpty);
      expect(identity.followRedirects, isFalse);
      expect(request.followRedirects, isFalse);
      expect(
        fixture.requests.indexOf(identity),
        lessThan(fixture.requests.indexOf(request)),
      );
      final (ws, _) = fixture.sockets.last;
      expect(ws.host, '127.0.0.1');
      expect(ws.port, 41392);
      expect(ws.queryParameters, {'lastSeq': '0', 'token': 'paired-token'});
      expect(fixture.client.baseUrl.port, 41392);
      final authenticated = fixture.requests.where(
        (r) => r.url.port == 41392 && !r.url.path.startsWith('/api/pairing/'),
      );
      expect(authenticated, isNotEmpty);
      expect(
        authenticated.map((r) => r.headers['authorization']),
        everyElement('Bearer paired-token'),
      );
      expect(find.text('Paired'), findsOneWidget);
      expect(find.byTooltip('Connected · Seq 0'), findsOneWidget);
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pumpAndSettle();
      expect(methods.last.method, 'close');
    },
  );

  testWidgets('plain code uses the explicit endpoint on desktop', (
    tester,
  ) async {
    final fixture = _Fixture();
    await fixture.mount(tester);
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      return call.method == 'Clipboard.getData' ? {'text': 'ENTRA-123'} : null;
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );
    await _tap(tester, 'Paste JSON or Code');
    await _enter(tester, _endpointInput, _endpoint.host);
    await _tap(tester, 'Redeem and Connect');

    final request = fixture.redeemRequests.single;
    expect(request.url.origin, _endpoint.origin);
    expect(jsonDecode(request.body)['pairCode'], 'ENTRA-123');
    expect(fixture.client.baseUrl, _endpoint);
    expect(fixture.identityRequests, isEmpty);
    expect(fixture.store.read()?.serverPubKey, _serverKey);
  }, variant: const TargetPlatformVariant({TargetPlatform.linux}));

  testWidgets(
    'expired QR and a mismatched server proof never send the pair code',
    (tester) async {
      final fixture = _Fixture();
      await fixture.mount(tester);
      fixture.now = fixture.now.add(const Duration(minutes: 6));
      await _enter(
        tester,
        _pairingInput,
        jsonEncode({
          ...fixture.payload.toJson(),
          'expiresAt': fixture.now
              .subtract(const Duration(minutes: 1))
              .toIso8601String(),
        }),
      );
      await _tap(tester, 'Redeem and Connect');
      expect(
        find.textContaining('This pairing code has expired.'),
        findsOneWidget,
      );
      expect(fixture.redeemRequests, isEmpty);
      expect(fixture.identityRequests, isEmpty);

      await _enter(
        tester,
        _pairingInput,
        jsonEncode({...fixture.payload.toJson(), 'serverPubKey': _otherKey}),
      );
      await _tap(tester, 'Redeem and Connect');
      expect(
        find.text('The server could not prove it matches the pairing QR key.'),
        findsOneWidget,
      );
      expect(fixture.identityRequests, hasLength(1));
      expect(fixture.redeemRequests, isEmpty);
      expect(fixture.store.read(), isNull);
      expect(fixture.client.baseUrl, _start);
      expect(fixture.sockets, hasLength(1));
    },
    variant: const TargetPlatformVariant({TargetPlatform.linux}),
  );

  test('missing and forged proofs abort before posting a code', () async {
    final fixture = _Fixture(identitySignature: _forgedProof);
    addTearDown(fixture.client.dispose);
    Future<PairingRedemption> redeem() => fixture.client.redeemPairing(
      pairCode: 'secret-code',
      name: 'Test',
      platform: 'linux',
      baseUrl: _endpoint,
      serverPubKey: _serverKey,
    );

    await expectLater(redeem(), throwsA(isA<EntraApiException>()));
    fixture.identitySignature = _proof;
    fixture.reportedIdentityKey = _otherKey;
    await expectLater(redeem(), throwsA(isA<EntraApiException>()));
    fixture.reportedIdentityKey = _serverKey;
    fixture.identitySignature = null;
    await expectLater(redeem(), throwsA(isA<EntraApiException>()));
    fixture.hasIdentityEndpoint = false;
    await expectLater(redeem(), throwsA(isA<EntraApiException>()));
    expect(fixture.identityRequests, hasLength(4));
    expect(fixture.redeemRequests, isEmpty);
  });

  test('Ed25519 verifies an RFC 8032 vector and rejects altered inputs', () {
    List<int> hex(String value) => [
      for (var i = 0; i < value.length; i += 2)
        int.parse(value.substring(i, i + 2), radix: 16),
    ];
    final key = hex(
      'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
    );
    final signature = hex(
      'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155'
      '5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
    );
    expect(
      verifyEd25519(publicKey: key, message: [], signature: signature),
      isTrue,
    );
    expect(
      verifyEd25519(publicKey: key, message: [1], signature: signature),
      isFalse,
    );
    signature[63] |= 0x80;
    expect(
      verifyEd25519(publicKey: key, message: [], signature: signature),
      isFalse,
    );
  });

  test(
    'startup restores private credentials and clears them after a 401',
    () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.linux;
      addTearDown(() => debugDefaultTargetPlatformOverride = null);
      final directory = await Directory.systemTemp.createTemp(
        'entra-credentials-',
      );
      addTearDown(() => directory.delete(recursive: true));
      final saved = DeviceCredentials(
        deviceToken: 'paired-token',
        baseUrl: Uri.parse('http://127.0.0.1:43210'),
        tailnetEndpoint: _endpoint,
        serverPubKey: _serverKey,
        deviceId: 'paired',
      );
      await DeviceCredentialsStore(directory: directory.path).write(saved);
      final file = File('${directory.path}/device-credentials.json');
      expect((await file.stat()).mode & 0x1ff, 0x180);

      final fixture = _Fixture(
        store: DeviceCredentialsStore(directory: directory.path),
      );
      final controller = WorkspaceController(
        fixture.client,
        initialLocale: AppLocale.en,
        credentialsStore: fixture.store,
      );
      await controller.start();
      expect(controller.deviceCredentials?.toJson(), saved.toJson());
      expect(fixture.sockets.first.$1.host, _endpoint.host);
      expect(
        fixture.requests
            .where((r) => r.url.path == '/api/providers')
            .map((r) => (r.url.origin, r.headers['authorization'])),
        [(_endpoint.origin, 'Bearer paired-token')],
      );
      controller.dispose();

      final revoked = _Fixture(
        store: DeviceCredentialsStore(directory: directory.path),
      )..rejectPairedToken = true;
      final restarted = WorkspaceController(
        revoked.client,
        initialLocale: AppLocale.en,
        credentialsStore: revoked.store,
      );
      addTearDown(restarted.dispose);
      await restarted.start();
      expect(restarted.activeTab, WorkspaceTab.devices);
      expect(restarted.deviceCredentials, isNull);
      expect(restarted.deviceError, contains('revoked'));
      expect(revoked.client.baseUrl, _start);
      expect(await file.exists(), isFalse);
      expect(
        await DeviceCredentialsStore(directory: directory.path).restore(),
        isNull,
      );
    },
    skip: !(Platform.isMacOS || Platform.isLinux),
  );

  testWidgets('lists device platforms and last-seen times and revokes by ID', (
    tester,
  ) async {
    final fixture = _Fixture();
    await fixture.mount(tester);
    final device = find.text('Pixel 9');
    await tester.ensureVisible(device);
    expect(device, findsOneWidget);
    expect(find.byIcon(Icons.android), findsOneWidget);
    expect(find.textContaining('Last seen'), findsNWidgets(2));
    expect(find.text('Revoked'), findsOneWidget);

    await _tap(tester, 'Revoke');
    final request = fixture.requests.singleWhere((r) => r.method == 'DELETE');
    expect(request.url.pathSegments, ['api', 'devices', 'pixel/9']);
    expect(request.headers['authorization'], 'Bearer local-token');
    expect(find.text('Revoked'), findsNWidgets(2));
    expect(find.text('Revoke'), findsNothing);
  });

  testWidgets('reads Tailnet addresses and enables TCP Serve with one click', (
    tester,
  ) async {
    final fixture = _Fixture();
    await fixture.mount(tester);
    expect(find.text('100.64.11.12'), findsOneWidget);
    expect(find.text('entra.example.ts.net'), findsOneWidget);
    expect(find.text('TCP inactive'), findsOneWidget);
    final generate = find.ancestor(
      of: find.text('Generate Pairing QR'),
      matching: find.byWidgetPredicate((widget) => widget is FilledButton),
    );
    expect(tester.widget<FilledButton>(generate).onPressed, isNull);
    expect(
      find.text('tailscale serve --tcp=3193 tcp://127.0.0.1:3193'),
      findsOneWidget,
    );

    await _tap(tester, 'Enable TCP Serve');
    expect(find.text('TCP active'), findsOneWidget);
    expect(tester.widget<FilledButton>(generate).onPressed, isNotNull);
    final request = fixture.requests.singleWhere(
      (r) => r.url.path == '/api/network/tailscale/serve',
    );
    expect(request.method, 'POST');
    expect(request.headers['authorization'], 'Bearer local-token');
    expect(
      tester
          .widget<OutlinedButton>(
            find.ancestor(
              of: find.text('Enable TCP Serve'),
              matching: find.byWidgetPredicate(
                (widget) => widget is OutlinedButton,
              ),
            ),
          )
          .onPressed,
      isNull,
    );
  });

  testWidgets(
    '390×844 quick navigation, pairing, and reconnect have zero overflow',
    (tester) async {
      final fixture = _Fixture(serveActive: true);
      await fixture.mount(tester, size: const Size(390, 844), devices: false);
      Future<void> openFromSettings(String section) async {
        if (find.byTooltip('Open navigation').evaluate().isNotEmpty) {
          await tester.tap(find.byTooltip('Open navigation'));
          await tester.pumpAndSettle();
          expect(find.byKey(const ValueKey('drawer-chat')), findsNothing);
          await tester.tap(find.byKey(const ValueKey('drawer-settings')));
          await tester.pumpAndSettle();
        } else {
          final backToSettings = find.byTooltip('Back to settings');
          await tester.tap(
            backToSettings.evaluate().isNotEmpty
                ? backToSettings
                : find.byTooltip('Back'),
          );
          await tester.pumpAndSettle();
        }
        final link = find.byKey(ValueKey('settings-link-$section'));
        await tester.ensureVisible(link);
        await tester.tap(link);
        await tester.pumpAndSettle();
      }

      expect(
        find.byKey(const ValueKey('workspace-mobile-list')),
        findsOneWidget,
      );
      await openFromSettings('tasks');
      expect(find.text('No tasks yet.'), findsOneWidget);
      await openFromSettings('devices');
      expect(find.byType(DevicesView), findsOneWidget);
      expect(tester.getSize(find.byType(DevicesView)).width, 390);
      expect(
        find.byKey(const ValueKey('workspace-sidebar')).hitTestable(),
        findsNothing,
      );
      await _tap(tester, 'Generate Pairing QR');
      await tester.ensureVisible(find.byType(QrMatrix));
      await tester.pumpAndSettle();
      expect(tester.getSize(find.byType(QrMatrix)).width, lessThan(390));

      await _enter(tester, _pairingInput, 'ENTRA-123');
      await _tap(tester, 'Redeem and Connect');
      expect(find.text('Paired'), findsOneWidget);
      final socket = fixture.sockets.last.$2;
      socket.send(8);
      await tester.pumpAndSettle();
      expect(find.text('Connected · Seq 8'), findsOneWidget);
      unawaited(socket.frames.close());
      await tester.idle();
      await tester.pump();
      expect(find.text('Reconnecting · Seq 8'), findsOneWidget);
      await tester.pump(const Duration(milliseconds: 500));
      await tester.pumpAndSettle();
      expect(fixture.sockets.last.$1.queryParameters['lastSeq'], '8');
      final conversationsBeforeSync = fixture.requests
          .where((request) => request.url.path == '/api/conversations')
          .length;
      final reconnected = fixture.sockets.last.$2;
      reconnected.frames.add('{"type":"sync_required"}');
      await tester.pumpAndSettle();
      expect(find.text('Connected · Seq 0'), findsOneWidget);
      expect(
        fixture.requests.where((r) => r.url.path == '/api/conversations'),
        hasLength(conversationsBeforeSync + 1),
      );
      reconnected.send(2);
      await tester.pumpAndSettle();
      expect(find.text('Connected · Seq 2'), findsOneWidget);

      await openFromSettings('memory');
      expect(find.text('No memory entries yet.'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
    variant: const TargetPlatformVariant({TargetPlatform.linux}),
  );

  test(
    'Android exposes the login URL and keeps TLS on the Tailnet hostname',
    () async {
      var signedIn = false;
      final methods = _mockAndroid(
        (call) async => switch (call.method) {
          'open' || 'status' => signedIn ? '{"state":"Running"}' : '{"state":"NeedsLogin","loginUrl":"https://login.tailscale.com/a/123"}',
          'startProxy' =>
            signedIn ? 44123 : throw PlatformException(code: 'tailnet'),
          'openLogin' => signedIn = true,
          'probe' => '{"ok":true,"status":200}',
          'stopProxy' || 'logout' || 'close' => null,
          _ => throw StateError(call.method),
        },
      );
      final service = TailnetService();
      final endpoint = Uri.https(_endpoint.host, '/api-prefix');
      final login = Uri.parse('https://login.tailscale.com/a/123');
      await expectLater(
        service.route(endpoint),
        throwsA(
          isA<TailnetLoginRequired>().having(
            (error) => error.url,
            'url',
            login,
          ),
        ),
      );
      await service.openLogin(login);
      expect(await service.route(endpoint), (
        baseUrl: endpoint,
        tlsProxyPort: 44123,
      ));
      expect(await service.probe(endpoint), {'ok': true, 'status': 200});
      await service.stopProxy();
      await service.logout();
      await service.close();
      expect(methods.map((method) => method.method), [
        'open',
        'startProxy',
        'status',
        'openLogin',
        'open',
        'startProxy',
        'probe',
        'stopProxy',
        'logout',
        'close',
      ]);
      expect(methods[3].arguments, {'url': '$login'});
      expect(methods[6].arguments, {'host': _endpoint.host, 'port': 443});
      expect(await service.route(_start), (
        baseUrl: _start,
        tlsProxyPort: null,
      ));
      expect(methods.last.method, 'close');
    },
  );

  test(
    'QR encoder preserves finder patterns and fills a multi-block symbol',
    () {
      final short = encodeQrMatrix('A')!;
      expect(short, hasLength(21));
      expect(short.first.take(8), [
        true,
        true,
        true,
        true,
        true,
        true,
        true,
        false,
      ]);
      expect(short[1].take(8), [
        true,
        false,
        false,
        false,
        false,
        false,
        true,
        false,
      ]);
      final payload = jsonEncode(_Fixture().payload.toJson());
      final code = encodeQrMatrix(payload)!;
      expect(code.length, greaterThanOrEqualTo(45));
      expect(code, encodeQrMatrix(payload));
      expect(encodeQrMatrix('a' * 3000), isNull);
    },
  );
}

List<MethodCall> _mockAndroid(Future<dynamic> Function(MethodCall) handler) {
  final methods = <MethodCall>[];
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  messenger.setMockMethodCallHandler(_channel, (call) {
    methods.add(call);
    return handler(call);
  });
  addTearDown(() {
    messenger.setMockMethodCallHandler(_channel, null);
  });
  return methods;
}

Future<void> _tap(WidgetTester tester, String label) async {
  final button = find.text(label);
  await tester.ensureVisible(button);
  await tester.pump();
  await tester.tap(button);
  await tester.pumpAndSettle();
}

Future<void> _enter(WidgetTester tester, String label, String value) async {
  final field = find.widgetWithText(TextField, label);
  await tester.ensureVisible(field);
  await tester.enterText(field, value);
  await tester.pumpAndSettle();
}

class _Fixture {
  _Fixture({
    this._serveActive = false,
    this.identitySignature = _proof,
    DeviceCredentialsStore? store,
  }) : store = store ?? DeviceCredentialsStore.inMemory();

  DateTime now = DateTime.utc(2026, 12, 1);
  final DeviceCredentialsStore store;
  final requests = <http.Request>[];
  final sockets = <(Uri, _Socket)>[];
  bool _serveActive;
  bool _revoked = false;
  bool rejectPairedToken = false;
  bool hasIdentityEndpoint = true;
  String? identitySignature;
  String reportedIdentityKey = _serverKey;

  PairingPayload get payload => PairingPayload(
    tailnetEndpoint: '$_endpoint',
    pairCode: 'ENTRA-123',
    serverPubKey: _serverKey,
    expiresAt: now.add(const Duration(minutes: 5)).toIso8601String(),
    tailscaleAuthKey: 'example-auth-key',
  );

  Iterable<http.Request> get redeemRequests =>
      requests.where((r) => r.url.path == '/api/pairing/redeem');

  Iterable<http.Request> get identityRequests =>
      requests.where((r) => r.url.path == '/api/pairing/identity');

  late final client = HttpEntraApiClient(
    baseUrl: _start,
    bearerToken: 'local-token',
    pairingRandom: _FixedRandom(),
    httpClient: MockClient((request) async {
      requests.add(request);
      final path = request.url.path;
      if (rejectPairedToken &&
          path.startsWith('/api/') &&
          request.headers['authorization'] == 'Bearer paired-token') {
        return http.Response('{"error":"Token rejected"}', 401);
      }
      if (path == '/api/pairing/identity' && !hasIdentityEndpoint) {
        return http.Response('', 404);
      }
      if (request.method == 'DELETE' && path.startsWith('/api/devices/')) {
        _revoked = true;
        return http.Response('', 204);
      }
      if (path == '/api/network/tailscale/serve') {
        _serveActive = true;
        return http.Response('', 204);
      }
      final body = switch (path) {
        '/health' => {'ok': true},
        '/api/providers' || '/api/agents' || '/api/conversations' => [],
        '/api/memories' => {'memories': []},
        '/api/tasks' => {'tasks': []},
        '/api/skills' => {'skills': []},
        '/api/outcomes' => {'outcomes': []},
        '/api/routines' => {'routines': []},
        '/api/pairing/sessions' => {
          'sessionId': 'session-1',
          'pairing': payload.toJson(),
        },
        '/api/pairing/identity' => {
          'serverPubKey': reportedIdentityKey,
          'nonce': request.url.queryParameters['nonce'],
          'signature': ?identitySignature,
        },
        '/api/pairing/redeem' => {
          'device': _device('paired', 'Paired device', 'android', false),
          'deviceToken': 'paired-token',
          'serverPubKey': _serverKey,
        },
        '/api/network/tailscale' => {
          'tailnetIp': '100.64.11.12',
          'magicDns': 'entra.example.ts.net',
          'serveTcpActive': _serveActive,
          'port': 3193,
          'commandHint': 'tailscale serve --tcp=3193 tcp://127.0.0.1:3193',
        },
        '/api/devices' => {
          'devices': [
            _device('pixel/9', 'Pixel 9', 'android', _revoked),
            _device('old-mac', 'Old Mac', 'macos', true),
          ],
        },
        _ => throw StateError('Unexpected ${request.method} $path'),
      };
      return http.Response(jsonEncode(body), 200);
    }),
    connectSocket: (uri) {
      final socket = _Socket();
      sockets.add((uri, socket));
      return socket;
    },
  );

  Map<String, dynamic> _device(
    String id,
    String name,
    String platform,
    bool revoked,
  ) => {
    'id': id,
    'name': name,
    'platform': platform,
    'revoked': revoked,
    'lastSeenAt': '2026-12-01T00:02:00Z',
    'createdAt': '2026-12-01T00:00:00Z',
  };

  Future<void> mount(
    WidgetTester tester, {
    Size size = const Size(1440, 1040),
    bool devices = true,
  }) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = size;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final controller = WorkspaceController(
      client,
      initialLocale: AppLocale.en,
      credentialsStore: store,
      now: () => now,
    );
    if (devices) controller.setTab(WorkspaceTab.devices);
    await tester.pumpWidget(EntraApp(controller: controller));
    await tester.pumpAndSettle();
  }
}

class _FixedRandom implements Random {
  int _next = 0;

  @override
  int nextInt(int max) => _next++ % 32;

  @override
  bool nextBool() => throw UnsupportedError('Unused in pairing');

  @override
  double nextDouble() => throw UnsupportedError('Unused in pairing');
}

class _Socket implements WebSocketChannel {
  final frames = StreamController<String>();

  void send(int seq) => frames.add(
    jsonEncode({
      'id': 'event-$seq',
      'type': 'task_updated',
      'seq': seq,
      'payload': {},
      'createdAt': '2026-12-01T00:00:00Z',
    }),
  );

  @override
  Stream<String> get stream => frames.stream;

  @override
  Future<void> get ready async {}

  @override
  WebSocketSink get sink => _Sink(frames);

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _Sink implements WebSocketSink {
  _Sink(this.frames);

  final StreamController<String> frames;

  @override
  Future<void> close([int? closeCode, String? closeReason]) async {
    if (!frames.isClosed) await frames.close();
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}
