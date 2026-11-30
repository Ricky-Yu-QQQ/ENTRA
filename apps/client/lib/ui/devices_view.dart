import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../contracts/entra_contracts.g.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/qr_matrix.dart';

class DevicesView extends StatefulWidget {
  const DevicesView({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  State<DevicesView> createState() => _DevicesViewState();
}

class _DevicesViewState extends State<DevicesView> {
  static const _scannerChannel = MethodChannel(
    'dev.entra.client/pairing_scanner',
  );
  final _pairingInput = TextEditingController();
  final _endpointInput = TextEditingController();
  bool _showRedeemFeedback = false;
  bool _scanning = false;

  WorkspaceController get controller => widget.controller;

  Future<void> _scanQr() async {
    setState(() => _scanning = true);
    try {
      final value = await _scannerChannel.invokeMethod<String>('scan');
      if (mounted && value != null) _pairingInput.text = value;
    } on PlatformException {
      _showInputNotice(
        'Camera scanning is unavailable. Paste the pairing JSON or code.',
      );
    } on MissingPluginException {
      _showInputNotice(
        'Camera scanning is unavailable. Paste the pairing JSON or code.',
      );
    } finally {
      if (mounted) setState(() => _scanning = false);
    }
  }

  Future<void> _pastePairing() async {
    try {
      final value = (await Clipboard.getData(Clipboard.kTextPlain))?.text;
      if (!mounted) return;
      if (value == null || value.trim().isEmpty) {
        _showInputNotice('Copy the pairing JSON or code first.');
        return;
      }
      _pairingInput.text = value;
    } on PlatformException {
      _showInputNotice('Paste the pairing JSON or code into the text field.');
    }
  }

  void _showInputNotice(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(message)));
  }

  Future<void> _redeem() async {
    setState(() => _showRedeemFeedback = true);
    final paired = await controller.redeemPairing(
      _pairingInput.text,
      endpoint: _endpointInput.text,
    );
    if (!mounted || !paired) return;
    _pairingInput.clear();
    _endpointInput.clear();
  }

  @override
  void dispose() {
    _pairingInput.dispose();
    _endpointInput.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final status = controller.tailscaleStatus;
    final active = status?.serveTcpActive == true;
    final error = controller.deviceError;
    final theme = EntraTheme.of(context);
    final port = status?.port ?? 3192;
    final networkBusy =
        controller.restoringCredentials ||
        controller.redeemingPairing ||
        controller.enablingServe;
    final inputBusy = networkBusy || _scanning || controller.creatingPairing;
    final canScan = !kIsWeb && defaultTargetPlatform == TargetPlatform.android;
    return Align(
      alignment: Alignment.topCenter,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 830),
        child: ListView(
          key: const PageStorageKey('devices-view'),
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    'Devices',
                    style: Theme.of(context).textTheme.headlineSmall,
                  ),
                ),
                IconButton(
                  onPressed: controller.loadingDevices || networkBusy
                      ? null
                      : () {
                          setState(() => _showRedeemFeedback = false);
                          unawaited(controller.refreshDevices());
                        },
                  tooltip: 'Refresh devices and network status',
                  icon: const Icon(Icons.refresh),
                ),
              ],
            ),
            if (controller.loadingDevices) const LinearProgressIndicator(),
            if (error != null && !_showRedeemFeedback)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 8),
                child: Text(error, style: TextStyle(color: theme.danger)),
              ),
            _DevicePanel(
              title: 'Tailscale TCP Serve',
              icon: Icons.lan_outlined,
              children: [
                _DeviceBadge(
                  text: status == null
                      ? 'Status unavailable'
                      : active
                      ? 'TCP active'
                      : 'TCP inactive',
                  color: active ? theme.success : theme.textMuted,
                ),
                const SizedBox(height: 12),
                _NetworkValue(label: 'Tailnet IP', value: status?.tailnetIp),
                _NetworkValue(label: 'MagicDNS', value: status?.magicDns),
                const SizedBox(height: 10),
                Text(
                  'Use TCP forwarding to reach the daemon over your Tailnet.',
                  style: TextStyle(color: theme.textSecondary),
                ),
                SelectableText(
                  status?.commandHint ??
                      'tailscale serve --tcp=$port tcp://127.0.0.1:$port',
                  style: theme.monospace,
                ),
              ],
            ),
            _DevicePanel(
              title: 'Pair New Device',
              icon: Icons.qr_code_2,
              children: [
                Text(
                  active
                      ? 'Generate a one-time QR code. It expires in 5 minutes.'
                      : 'Enable TCP Serve before generating a pairing QR.',
                  style: TextStyle(color: theme.textSecondary),
                ),
                const SizedBox(height: 10),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    FilledButton.tonalIcon(
                      onPressed: !active || inputBusy
                          ? null
                          : () {
                              setState(() => _showRedeemFeedback = false);
                              unawaited(controller.createPairingSession());
                            },
                      icon: const Icon(Icons.qr_code),
                      label: Text(
                        controller.creatingPairing
                            ? 'Generating…'
                            : 'Generate Pairing QR',
                      ),
                    ),
                    OutlinedButton.icon(
                      onPressed: active || inputBusy
                          ? null
                          : () {
                              setState(() => _showRedeemFeedback = false);
                              unawaited(controller.enableTailscaleServe());
                            },
                      icon: const Icon(Icons.power_settings_new),
                      label: Text(
                        controller.enablingServe
                            ? 'Enabling…'
                            : 'Enable TCP Serve',
                      ),
                    ),
                  ],
                ),
                if (controller.pairingSession case final payload?)
                  _PairingCode(
                    key: ObjectKey(payload),
                    payload: payload,
                    now: controller.now,
                  ),
              ],
            ),
            _DevicePanel(
              title: 'Pair This Device',
              icon: Icons.phonelink_setup,
              children: [
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    if (canScan)
                      OutlinedButton.icon(
                        onPressed: inputBusy ? null : _scanQr,
                        icon: const Icon(Icons.qr_code_scanner),
                        label: const Text('Scan Pairing QR'),
                      ),
                    TextButton.icon(
                      onPressed: inputBusy ? null : _pastePairing,
                      icon: const Icon(Icons.content_paste),
                      label: const Text('Paste JSON or Code'),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: _pairingInput,
                  enabled: !controller.redeemingPairing,
                  decoration: const InputDecoration(
                    labelText: 'Pairing JSON or pair code',
                    border: OutlineInputBorder(),
                  ),
                  minLines: 2,
                  maxLines: 4,
                  autocorrect: false,
                  enableSuggestions: false,
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: _endpointInput,
                  enabled: !controller.redeemingPairing,
                  decoration: const InputDecoration(
                    labelText: 'Tailnet endpoint (optional for a code)',
                    hintText: 'host.example.ts.net:3192',
                    helperText: 'Leave blank to use the current server.',
                    border: OutlineInputBorder(),
                  ),
                  keyboardType: TextInputType.url,
                  autocorrect: false,
                  enableSuggestions: false,
                ),
                const SizedBox(height: 10),
                FilledButton.icon(
                  onPressed: inputBusy ? null : _redeem,
                  icon: const Icon(Icons.link),
                  label: Text(
                    controller.redeemingPairing
                        ? 'Pairing…'
                        : 'Redeem and Connect',
                  ),
                ),
                if (_showRedeemFeedback && error != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Text(error, style: TextStyle(color: theme.danger)),
                  ),
                if (controller.tailnetLoginUrl != null)
                  TextButton(
                    onPressed: controller.redeemingPairing
                        ? null
                        : controller.openTailnetLogin,
                    child: const Text('Sign in to Tailscale'),
                  ),
                if (controller.deviceCredentials case final credentials?) ...[
                  const SizedBox(height: 8),
                  _DeviceBadge(text: 'Paired', color: theme.success),
                  const SizedBox(height: 4),
                  SelectableText(
                    '${credentials.tailnetEndpoint}',
                    style: theme.monospace,
                  ),
                ],
              ],
            ),
            _DevicePanel(
              title: 'Connected Devices',
              icon: Icons.devices_outlined,
              children: [
                if (controller.devices.isEmpty)
                  Text(
                    controller.loadingDevices
                        ? 'Loading devices…'
                        : 'No paired devices.',
                    style: TextStyle(color: theme.textMuted),
                  ),
                for (final device in controller.devices)
                  _DeviceRow(
                    device: device,
                    revoking: controller.isRevokingDevice(device.id),
                    onRevoke: controller.redeemingPairing
                        ? null
                        : () {
                            setState(() => _showRedeemFeedback = false);
                            unawaited(controller.revokeDevice(device.id));
                          },
                  ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _DevicePanel extends StatelessWidget {
  const _DevicePanel({
    required this.title,
    required this.icon,
    required this.children,
  });

  final String title;
  final IconData icon;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      margin: const EdgeInsets.only(top: 12),
      padding: const EdgeInsets.all(16),
      decoration: theme.group(),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(icon, size: 19, color: theme.accent),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  title,
                  style: Theme.of(context).textTheme.titleMedium,
                ),
              ),
            ],
          ),
          const SizedBox(height: 12),
          ...children,
        ],
      ),
    );
  }
}

class _NetworkValue extends StatelessWidget {
  const _NetworkValue({required this.label, required this.value});

  final String label;
  final String? value;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(bottom: 4),
    child: Wrap(
      spacing: 8,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        Text(label, style: TextStyle(color: EntraTheme.of(context).textMuted)),
        SelectableText(
          value?.isNotEmpty == true ? value! : 'Unavailable',
          style: EntraTheme.of(context).monospace,
        ),
      ],
    ),
  );
}

class _PairingCode extends StatefulWidget {
  const _PairingCode({super.key, required this.payload, required this.now});

  final PairingPayload payload;
  final DateTime Function() now;

  @override
  State<_PairingCode> createState() => _PairingCodeState();
}

class _PairingCodeState extends State<_PairingCode> {
  late final _expiry = DateTime.parse(widget.payload.expiresAt);
  late final _json = jsonEncode(widget.payload.toJson());
  Timer? _timer;
  int _seconds = 0;

  int _remaining() {
    final remaining = _expiry.difference(widget.now()).inMilliseconds;
    return remaining <= 0 ? 0 : (remaining + 999) ~/ 1000;
  }

  @override
  void initState() {
    super.initState();
    _seconds = _remaining();
    if (_seconds > 0) {
      _timer = Timer.periodic(const Duration(seconds: 1), (timer) {
        final seconds = _remaining();
        if (seconds != _seconds) setState(() => _seconds = seconds);
        if (seconds == 0) timer.cancel();
      });
    }
  }

  Future<void> _copy() async {
    if (_remaining() == 0) return;
    await Clipboard.setData(ClipboardData(text: _json));
    if (!mounted) return;
    ScaffoldMessenger.of(context)
        .showSnackBar(const SnackBar(content: Text('Pairing JSON copied')));
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final minutes = _seconds ~/ 60;
    final seconds = (_seconds % 60).toString().padLeft(2, '0');
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (_seconds == 0)
            const Text('Pairing code expired')
          else ...[
            Text(
              'Expires in $minutes:$seconds',
              style: EntraTheme.of(context).monospace,
            ),
            const SizedBox(height: 10),
            QrMatrix(data: _json),
            const SizedBox(height: 8),
            TextButton.icon(
              onPressed: _copy,
              icon: const Icon(Icons.copy_outlined),
              label: const Text('Copy JSON'),
            ),
          ],
        ],
      ),
    );
  }
}

class _DeviceRow extends StatelessWidget {
  const _DeviceRow({
    required this.device,
    required this.revoking,
    required this.onRevoke,
  });

  final DeviceModel device;
  final bool revoking;
  final VoidCallback? onRevoke;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final platform = device.platform.toLowerCase();
    final icon = switch (platform) {
      'android' => Icons.android,
      'ios' => Icons.phone_iphone,
      'web' => Icons.language,
      'macos' || 'windows' || 'linux' => Icons.computer,
      _ => Icons.devices_other,
    };
    final seen = DateTime.tryParse(device.lastSeenAt)?.toLocal();
    final formatted = seen == null ? null : MaterialLocalizations.of(context);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: Row(
        children: [
          Icon(
            icon,
            size: 21,
            color: theme.textMuted,
            semanticLabel: device.platform,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  device.name,
                  style: const TextStyle(fontWeight: FontWeight.w600),
                ),
                Text(
                  seen == null
                      ? 'Last seen ${device.lastSeenAt.isEmpty ? 'unknown' : device.lastSeenAt}'
                      : 'Last seen ${formatted!.formatShortDate(seen)} · ${formatted.formatTimeOfDay(TimeOfDay.fromDateTime(seen))}',
                  style: TextStyle(color: theme.textMuted, fontSize: 12),
                ),
              ],
            ),
          ),
          const SizedBox(width: 6),
          if (device.revoked)
            _DeviceBadge(text: 'Revoked', color: theme.danger)
          else
            TextButton(
              onPressed: revoking ? null : onRevoke,
              child: Text(revoking ? 'Revoking…' : 'Revoke'),
            ),
        ],
      ),
    );
  }
}

class _DeviceBadge extends StatelessWidget {
  const _DeviceBadge({required this.text, required this.color});

  final String text;
  final Color color;

  @override
  Widget build(BuildContext context) => DecoratedBox(
    decoration: BoxDecoration(
      color: color.withValues(alpha: .12),
      borderRadius: BorderRadius.circular(12),
    ),
    child: Padding(
      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
      child: Text(
        text,
        style: TextStyle(
          color: color,
          fontWeight: FontWeight.w600,
          fontSize: 12,
        ),
      ),
    ),
  );
}
