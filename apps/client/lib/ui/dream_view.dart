import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';

class DreamView extends StatelessWidget {
  const DreamView({super.key, required this.controller});

  final WorkspaceController controller;

  Future<void> _trigger(BuildContext context) async {
    try {
      await controller.triggerDream(
        conversationId: controller.activeConversationId,
      );
    } catch (error) {
      if (!context.mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text('Could not run Dream. $error')));
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: controller,
    builder: (context, _) {
      final theme = EntraTheme.of(context);
      final runs = controller.dreamRuns;
      final error = controller.dreamError;
      final loading = controller.loadingDreamRuns;
      final triggering = controller.triggeringDream;
      final agentId = controller.dreamTargetAgentId ?? controller.activeAgentId;
      final agentName =
          controller.agents
              .where((agent) => agent.id == agentId)
              .firstOrNull
              ?.name ??
          agentId;
      return Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 830),
          child: ListView.builder(
            key: const PageStorageKey('dream-view'),
            padding: const EdgeInsets.fromLTRB(16, 16, 16, 24),
            itemCount: runs.length + 1,
            itemBuilder: (context, index) {
              if (index > 0) {
                final run = runs[index - 1];
                return _DreamRunCard(key: ValueKey(run.id), run: run);
              }
              return Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          'Dream',
                          style: Theme.of(context).textTheme.headlineSmall,
                        ),
                      ),
                      IconButton(
                        onPressed: loading ? null : controller.refreshDreamRuns,
                        tooltip: 'Refresh Dream history',
                        icon: const Icon(Icons.refresh, size: 18),
                      ),
                      FilledButton.icon(
                        onPressed: triggering || agentId == null
                            ? null
                            : () => _trigger(context),
                        icon: triggering
                            ? const SizedBox.square(
                                dimension: 16,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                  semanticsLabel: 'Dream in progress',
                                ),
                              )
                            : const Icon(Icons.play_arrow_rounded, size: 18),
                        label: Text(
                          triggering ? 'Running Dream…' : 'Run Dream',
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 4),
                  Text(
                    agentName == null
                        ? 'Select an agent to run Dream.'
                        : 'Dream target · $agentName',
                    style: TextStyle(color: theme.textMuted),
                  ),
                  const SizedBox(height: 12),
                  if (loading)
                    const LinearProgressIndicator(
                      semanticsLabel: 'Loading Dream history',
                    ),
                  if (error != null)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 12),
                      child: Text(
                        'Could not load Dream history. $error',
                        style: TextStyle(color: theme.danger),
                      ),
                    )
                  else if (!loading && runs.isEmpty)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 20),
                      child: Text(
                        'No Dream runs yet.',
                        style: TextStyle(color: theme.textMuted),
                      ),
                    ),
                ],
              );
            },
          ),
        ),
      );
    },
  );
}

class _DreamRunCard extends StatelessWidget {
  const _DreamRunCard({super.key, required this.run});

  final DreamRun run;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final statusColor = switch (run.status) {
      'completed' => theme.success,
      'failed' => theme.danger,
      'running' => theme.accent,
      _ => theme.textMuted,
    };
    final started = DateTime.tryParse(run.startedAt)?.toLocal();
    final l10n = MaterialLocalizations.of(context);
    final date = started == null
        ? run.startedAt
        : '${l10n.formatShortDate(started)} · ${l10n.formatTimeOfDay(TimeOfDay.fromDateTime(started))}';
    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.all(14),
      decoration: theme.group(),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Wrap(
            spacing: 8,
            runSpacing: 6,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Text(
                run.trigger,
                style: const TextStyle(
                  fontSize: 15,
                  fontWeight: FontWeight.w700,
                ),
              ),
              _DreamBadge(run.status, color: statusColor),
              if (date.isNotEmpty)
                Text(
                  date,
                  style: theme.monospace.copyWith(color: theme.textMuted),
                ),
            ],
          ),
          const SizedBox(height: 8),
          Wrap(
            spacing: 14,
            runSpacing: 4,
            children: [
              Text(
                '${run.transcriptCount} transcripts',
                style: theme.monospace,
              ),
              Text('${run.appliedCount} applied', style: theme.monospace),
              Text('${run.rejectedCount} rejected', style: theme.monospace),
            ],
          ),
          if (run.proposals.isNotEmpty) ...[
            const SizedBox(height: 12),
            const Text(
              'Proposed changes',
              style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700),
            ),
            for (final proposal in run.proposals)
              _ProposalDiff(proposal: proposal),
          ],
        ],
      ),
    );
  }
}

class _ProposalDiff extends StatelessWidget {
  const _ProposalDiff({required this.proposal});

  final DreamProposal proposal;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final reason = proposal.rejectionReason;
    final rejected =
        !proposal.verified || (reason != null && reason.isNotEmpty);
    final actionColor = switch (proposal.action) {
      'create' => theme.success,
      'delete' => theme.danger,
      _ => theme.accent,
    };
    return Container(
      margin: const EdgeInsets.only(top: 8),
      padding: const EdgeInsets.all(10),
      decoration: theme.group(color: theme.bgSurfaceRaised),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 6,
            runSpacing: 5,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              _DreamBadge(proposal.action, color: actionColor),
              _DreamBadge(
                rejected ? 'rejected' : 'verified',
                color: rejected ? theme.danger : theme.success,
              ),
              if (proposal.applied)
                _DreamBadge('applied', color: theme.success),
            ],
          ),
          const SizedBox(height: 7),
          Text(
            proposal.title,
            style: const TextStyle(fontWeight: FontWeight.w600),
          ),
          Text('${proposal.scope} · ${proposal.type}', style: theme.monospace),
          if (proposal.targetMemoryId case final String id)
            Text('Target memory $id', style: theme.monospace),
          if (proposal.content.isNotEmpty)
            Container(
              width: double.infinity,
              margin: const EdgeInsets.only(top: 8),
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
              decoration: BoxDecoration(
                color: actionColor.withValues(alpha: .08),
                border: Border(left: BorderSide(color: actionColor, width: 2)),
              ),
              child: SelectableText(proposal.content),
            ),
          if (reason != null && reason.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 8),
              child: Text(
                _explainRejection(reason),
                style: TextStyle(color: theme.danger),
              ),
            ),
        ],
      ),
    );
  }
}

String _explainRejection(String reason) => switch (reason) {
  'invalid_proposal' =>
    'The proposal was missing required fields or contained invalid values.',
  'unverified_evidence' => 'The transcript lacks the quoted evidence.',
  'temporary_request' => 'The evidence describes a temporary request.',
  'unsupported_completion' => 'The evidence lacks confirmation of completion.',
  'private_scope_promotion' => 'Private memory stays in the agent’s scope.',
  'scope_mismatch' => 'The proposal’s scope or owner differs from the target.',
  'scope_not_authorized' => 'Dream lacks access to the proposed scope.',
  'source_memory_not_authorized' =>
    'A source memory was unavailable in the proposed scope.',
  'unexpected_target' => 'A new memory proposal included an existing target.',
  'target_memory_not_found' => 'The target memory is unavailable.',
  'user_edited' => 'User-edited memory is protected from Dream changes.',
  'version_conflict' => 'The memory changed after Dream read it.',
  'shared_text_not_in_evidence' =>
    'The proposed shared text is missing from the evidence.',
  'run_failed' => 'The Dream run failed before applying this proposal.',
  _ => reason,
};

class _DreamBadge extends StatelessWidget {
  const _DreamBadge(this.label, {required this.color});

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
      decoration: BoxDecoration(
        color: color.withValues(alpha: .14),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(label, style: theme.monospace.copyWith(fontSize: 11)),
    );
  }
}
