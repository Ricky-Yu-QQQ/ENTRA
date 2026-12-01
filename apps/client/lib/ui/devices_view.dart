import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/workspace_manager.dart';
import 'widgets/v3_workspace.dart';
import 'widgets/qr_matrix.dart';

class DevicesView extends StatefulWidget {
  const DevicesView({
    super.key,
    required this.controller,
    this.embedded = false,
  });

  final WorkspaceController controller;
  final bool embedded;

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
      _showInputNotice(UiText.scannerUnavailable);
    } on MissingPluginException {
      _showInputNotice(UiText.scannerUnavailable);
    } finally {
      if (mounted) setState(() => _scanning = false);
    }
  }

  Future<void> _pastePairing() async {
    try {
      final value = (await Clipboard.getData(Clipboard.kTextPlain))?.text;
      if (!mounted) return;
      if (value == null || value.trim().isEmpty) {
        _showInputNotice(UiText.copyPairingFirst);
        return;
      }
      _pairingInput.text = value;
    } on PlatformException {
      _showInputNotice(UiText.pastePairingField);
    }
  }

  void _showInputNotice(UiText message) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(context.l10n(message))));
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
    return ManagerPage(
      key: const PageStorageKey('devices-view'),
      width: 760,
      top: 24,
      children: [
        Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            ManagerHeader(
              title: context.l10n(
                widget.embedded ? UiText.devicesNodes : UiText.devices,
              ),
              subtitle: context.l10n(UiText.devicesSubtitle),
              addLabel: context.l10n(
                controller.creatingPairing
                    ? UiText.generating
                    : UiText.generatePairing,
              ),
              icon: const Icon(Icons.qr_code, size: 16),
              onAdd: !active || inputBusy
                  ? null
                  : () {
                      setState(() => _showRedeemFeedback = false);
                      unawaited(controller.createPairingSession());
                    },
              refreshLabel: context.l10n(UiText.refreshDevices),
              onRefresh: controller.loadingDevices || networkBusy
                  ? null
                  : () {
                      setState(() => _showRedeemFeedback = false);
                      unawaited(controller.refreshDevices());
                    },
            ),
            if (controller.loadingDevices) const LinearProgressIndicator(),
            if (error != null && !_showRedeemFeedback)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 8),
                child: Text(
                  context.l10n.error(error),
                  style: TextStyle(color: theme.danger),
                ),
              ),
            _DevicePanel(
              title: 'Tailscale TCP Serve',
              icon: Icons.lan_outlined,
              children: [
                _DeviceBadge(
                  text: status == null
                      ? context.l10n(UiText.statusUnavailable)
                      : active
                      ? context.l10n(UiText.tcpActive)
                      : context.l10n(UiText.tcpInactive),
                  color: active ? theme.success : theme.textMuted,
                ),
                const SizedBox(height: 12),
                _NetworkValue(
                  label: context.l10n(UiText.tailnetIp),
                  value: status?.tailnetIp,
                ),
                _NetworkValue(label: 'MagicDNS', value: status?.magicDns),
                const SizedBox(height: 10),
                Text(
                  context.l10n(UiText.tailnetForwarding),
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
              title: context.l10n(UiText.pairNewDevice),
              icon: Icons.qr_code_2,
              children: [
                Text(
                  active
                      ? context.l10n(UiText.pairingQrHint)
                      : context.l10n(UiText.pairingNeedsServe),
                  style: TextStyle(color: theme.textSecondary),
                ),
                const SizedBox(height: 10),
                OutlinedButton.icon(
                  onPressed: active || inputBusy
                      ? null
                      : () {
                          setState(() => _showRedeemFeedback = false);
                          unawaited(controller.enableTailscaleServe());
                        },
                  icon: const Icon(Icons.power_settings_new, size: 16),
                  label: Text(
                    context.l10n(
                      controller.enablingServe
                          ? UiText.enabling
                          : UiText.enableTcp,
                    ),
                  ),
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
              title: context.l10n(UiText.pairThisDevice),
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
                        label: Text(context.l10n(UiText.scanPairing)),
                      ),
                    TextButton.icon(
                      onPressed: inputBusy ? null : _pastePairing,
                      icon: const Icon(Icons.content_paste),
                      label: Text(context.l10n(UiText.pastePairing)),
                    ),
                  ],
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: _pairingInput,
                  enabled: !controller.redeemingPairing,
                  decoration: InputDecoration(
                    labelText: context.l10n(UiText.pairingInput),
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
                  decoration: InputDecoration(
                    labelText: context.l10n(UiText.tailnetEndpoint),
                    hintText: 'host.example.ts.net:3192',
                    helperText: context.l10n(UiText.tailnetEndpointHint),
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
                        ? context.l10n(UiText.pairing)
                        : context.l10n(UiText.redeemConnect),
                  ),
                ),
                if (_showRedeemFeedback && error != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 8),
                    child: Text(
                      context.l10n.error(error),
                      style: TextStyle(color: theme.danger),
                    ),
                  ),
                if (controller.tailnetLoginUrl != null)
                  TextButton(
                    onPressed: controller.redeemingPairing
                        ? null
                        : controller.openTailnetLogin,
                    child: Text(context.l10n(UiText.signInTailscale)),
                  ),
                if (controller.deviceCredentials case final credentials?) ...[
                  const SizedBox(height: 8),
                  _DeviceBadge(
                    text: context.l10n(UiText.paired),
                    color: theme.success,
                  ),
                  const SizedBox(height: 4),
                  SelectableText(
                    '${credentials.tailnetEndpoint}',
                    style: theme.monospace,
                  ),
                ],
              ],
            ),
            _DevicePanel(
              title: context.l10n(UiText.connectedDevices),
              icon: Icons.devices_outlined,
              children: [
                if (controller.devices.isEmpty)
                  Text(
                    controller.loadingDevices
                        ? context.l10n(UiText.loadingDevices)
                        : context.l10n(UiText.noPairedDevices),
                    style: TextStyle(color: theme.textMuted),
                  ),
                for (final (index, device) in controller.devices.indexed) ...[
                  if (index > 0) Divider(height: 1, color: theme.hairline),
                  _DeviceRow(
                    key: ValueKey(device.id),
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
              ],
            ),
          ],
        ),
      ],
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
    return ManagerCard(
      children: [
        Row(
          children: [
            ManagerIconWell(icon),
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
          value?.isNotEmpty == true ? value! : context.l10n(UiText.unavailable),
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
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(context.l10n(UiText.pairingCopied))));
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
            Text(context.l10n(UiText.pairingExpired))
          else ...[
            Text(
              context.l10n(UiText.pairingExpires, [minutes, seconds]),
              style: EntraTheme.of(context).monospace,
            ),
            const SizedBox(height: 10),
            QrMatrix(data: _json),
            const SizedBox(height: 8),
            TextButton.icon(
              onPressed: _copy,
              icon: const Icon(Icons.copy_outlined),
              label: Text(context.l10n(UiText.copyJson)),
            ),
          ],
        ],
      ),
    );
  }
}

class _DeviceRow extends StatelessWidget {
  const _DeviceRow({
    super.key,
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
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: Row(
        children: [
          Semantics(label: device.platform, child: ManagerIconWell(icon)),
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
                  context.l10n(UiText.lastSeen, [
                    device.lastSeenAt.isEmpty
                        ? context.l10n(UiText.unknown)
                        : managerTimestamp(context, device.lastSeenAt),
                  ]),
                  style: TextStyle(color: theme.textMuted, fontSize: 12),
                ),
              ],
            ),
          ),
          const SizedBox(width: 6),
          if (device.revoked)
            _DeviceBadge(
              text: context.l10n(UiText.revoked),
              color: theme.danger,
            )
          else
            OutlinedButton(
              onPressed: revoking ? null : onRevoke,
              child: Text(
                revoking
                    ? context.l10n(UiText.revoking)
                    : context.l10n(UiText.revoke),
              ),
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
  Widget build(BuildContext context) =>
      V3Tag(text, color: color, fill: color.withValues(alpha: .12));
}
