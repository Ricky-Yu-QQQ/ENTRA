import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/workspace_manager.dart';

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
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            context.l10n(UiText.dreamRunError, [
              context.l10n.error(error.toString()),
            ]),
          ),
        ),
      );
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
      return ManagerPage.builder(
        key: const PageStorageKey('dream-view'),
        itemCount: runs.length + 1,
        itemBuilder: (context, index) {
          if (index > 0) {
            final run = runs[index - 1];
            return _DreamRunCard(key: ValueKey(run.id), run: run);
          }
          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              ManagerHeader(
                title: context.l10n(UiText.dream),
                subtitle: context.l10n(UiText.dreamSubtitle),
                addLabel: context.l10n(
                  triggering ? UiText.runningDream : UiText.runDream,
                ),
                icon: triggering
                    ? SizedBox.square(
                        dimension: 16,
                        child: CircularProgressIndicator(
                          strokeWidth: 2,
                          semanticsLabel: context.l10n(UiText.dreamInProgress),
                        ),
                      )
                    : const Icon(Icons.play_arrow_rounded, size: 16),
                onAdd: triggering || agentId == null
                    ? null
                    : () => _trigger(context),
                onRefresh: loading ? null : controller.refreshDreamRuns,
                refreshLabel: context.l10n(UiText.refreshDream),
              ),
              Text(
                agentName == null
                    ? context.l10n(UiText.selectDreamAgent)
                    : context.l10n(UiText.dreamTarget, [agentName]),
                style: TextStyle(color: theme.textMuted),
              ),
              const SizedBox(height: 12),
              if (loading)
                LinearProgressIndicator(
                  semanticsLabel: context.l10n(UiText.loadingDream),
                ),
              if (error != null)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 12),
                  child: Text(
                    context.l10n(UiText.dreamLoadError, [
                      context.l10n.error(error),
                    ]),
                    style: TextStyle(color: theme.danger),
                  ),
                )
              else if (!loading && runs.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 20),
                  child: Text(
                    context.l10n(UiText.noDreamRuns),
                    style: TextStyle(color: theme.textMuted),
                  ),
                ),
            ],
          );
        },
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
    return ManagerCard(
      icon: Icons.nightlight_outlined,
      children: [
        Wrap(
          spacing: 8,
          runSpacing: 6,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Text(context.l10n.code(run.trigger), style: theme.heading),
            _DreamBadge(run.status, color: statusColor),
            if (date.isNotEmpty)
              Text(date, style: theme.meta.copyWith(color: theme.textMuted)),
          ],
        ),
        const SizedBox(height: 8),
        Wrap(
          spacing: 14,
          runSpacing: 4,
          children: [
            Text(
              context.l10n(UiText.transcripts, [run.transcriptCount]),
              style: theme.meta,
            ),
            Text(
              context.l10n(UiText.appliedCount, [run.appliedCount]),
              style: theme.meta,
            ),
            Text(
              context.l10n(UiText.rejectedCount, [run.rejectedCount]),
              style: theme.meta,
            ),
          ],
        ),
        if (run.proposals.isNotEmpty) ...[
          const SizedBox(height: 12),
          Text(context.l10n(UiText.proposedChanges), style: theme.heading),
          for (final proposal in run.proposals)
            _ProposalDiff(proposal: proposal),
        ],
      ],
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
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: theme.border)),
      ),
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
          Text(
            '${context.l10n.code(proposal.scope)} · ${context.l10n.code(proposal.type)}',
            style: theme.meta,
          ),
          if (proposal.targetMemoryId case final String id)
            Text(context.l10n(UiText.targetMemory, [id]), style: theme.meta),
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
                _explainRejection(context, reason),
                style: TextStyle(color: theme.danger),
              ),
            ),
        ],
      ),
    );
  }
}

String _explainRejection(BuildContext context, String reason) =>
    switch (reason) {
      'invalid_proposal' => context.l10n(UiText.invalidProposal),
      'unverified_evidence' => context.l10n(UiText.unverifiedEvidence),
      'temporary_request' => context.l10n(UiText.temporaryRequest),
      'unsupported_completion' => context.l10n(UiText.unsupportedCompletion),
      'private_scope_promotion' => context.l10n(UiText.privateScopePromotion),
      'scope_mismatch' => context.l10n(UiText.scopeMismatch),
      'scope_not_authorized' => context.l10n(UiText.scopeNotAuthorized),
      'source_memory_not_authorized' => context.l10n(
        UiText.sourceMemoryNotAuthorized,
      ),
      'unexpected_target' => context.l10n(UiText.unexpectedTarget),
      'target_memory_not_found' => context.l10n(UiText.targetMemoryNotFound),
      'user_edited' => context.l10n(UiText.userEdited),
      'version_conflict' => context.l10n(UiText.versionConflict),
      'shared_text_not_in_evidence' => context.l10n(
        UiText.sharedTextNotInEvidence,
      ),
      'run_failed' => context.l10n(UiText.dreamRunFailed),
      _ => reason,
    };

class _DreamBadge extends StatelessWidget {
  const _DreamBadge(this.label, {required this.color});

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) =>
      ManagerBadge(context.l10n.code(label), color: color);
}
