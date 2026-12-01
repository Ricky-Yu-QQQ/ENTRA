import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/entra_brand.dart';
import 'widgets/v3_workspace.dart';
import 'widgets/workspace_manager.dart';

bool _pendingProposal(DreamProposal proposal) =>
    proposal.verified &&
    !proposal.applied &&
    (proposal.rejectionReason?.isEmpty ?? true);

int pendingDreamProposals(Iterable<DreamRun> runs) =>
    runs.expand((run) => run.proposals).where(_pendingProposal).length;

class DreamView extends StatefulWidget {
  const DreamView({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  State<DreamView> createState() => _DreamViewState();
}

class _DreamViewState extends State<DreamView> {
  WorkspaceController get controller => widget.controller;
  String? _selectedAgentId;

  Future<void> _trigger(BuildContext context, String agentId) async {
    try {
      await controller.triggerDream(
        conversationId: controller.activeConversation?.agentId == agentId
            ? controller.activeConversationId
            : null,
        agentId: agentId,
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
      final agentId =
          controller.dreamTargetAgentId ??
          controller.agents
              .where((agent) => agent.id == _selectedAgentId)
              .firstOrNull
              ?.id ??
          controller.activeAgentId;
      final agentName =
          controller.agents
              .where((agent) => agent.id == agentId)
              .firstOrNull
              ?.name ??
          agentId;
      return ManagerPage.builder(
        key: const PageStorageKey('dream-view'),
        width: 780,
        top: 28,
        itemCount: runs.length + 1,
        itemBuilder: (context, index) {
          if (index > 0) {
            final run = runs[index - 1];
            return _DreamRunCard(key: ValueKey(run.id), run: run);
          }
          final trigger = FilledButton.icon(
            onPressed: triggering || agentId == null
                ? null
                : () => _trigger(context, agentId),
            icon: triggering
                ? SizedBox.square(
                    dimension: 15,
                    child: CircularProgressIndicator(
                      strokeWidth: 2,
                      semanticsLabel: context.l10n(UiText.dreamInProgress),
                    ),
                  )
                : const Icon(Icons.play_arrow_rounded, size: 16),
            label: Text(
              context.l10n(triggering ? UiText.runningDream : UiText.runDream),
            ),
          );
          final refresh = IconButton(
            tooltip: context.l10n(UiText.refreshDream),
            onPressed: loading ? null : controller.refreshDreamRuns,
            icon: const Icon(Icons.refresh, size: 17),
          );
          final target = PopupMenuButton<String>(
            enabled: !triggering && controller.agents.isNotEmpty,
            tooltip: context.l10n(UiText.selectDreamAgent),
            initialValue: agentId,
            onSelected: (id) => setState(() => _selectedAgentId = id),
            itemBuilder: (context) => [
              for (final agent in controller.agents)
                PopupMenuItem(value: agent.id, child: Text(agent.name)),
            ],
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                spacing: 5,
                children: [
                  if (agentId != null)
                    AgentAvatar(agentId: agentId, size: 18, showBadge: false),
                  Flexible(
                    child: Text(
                      agentName == null
                          ? context.l10n(UiText.selectDreamAgent)
                          : context.l10n(UiText.dreamTarget, [agentName]),
                      style: theme.meta,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  const Icon(Icons.expand_more, size: 16),
                ],
              ),
            ),
          );
          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              LayoutBuilder(
                builder: (context, constraints) {
                  final wide = constraints.maxWidth >= 540;
                  return Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    spacing: 8,
                    children: [
                      Row(
                        spacing: 12,
                        children: [
                          Container(
                            width: 40,
                            height: 40,
                            decoration: BoxDecoration(
                              color: theme.purpleSoft,
                              borderRadius: BorderRadius.circular(12),
                            ),
                            child: Icon(
                              Icons.nightlight_outlined,
                              color: theme.purple,
                              size: 20,
                            ),
                          ),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  context.l10n(UiText.dream),
                                  style: theme.pageTitle,
                                ),
                                Text(
                                  context.l10n(UiText.dreamReviewSubtitle),
                                  style: theme.meta,
                                ),
                              ],
                            ),
                          ),
                          if (wide) ...[trigger, refresh],
                        ],
                      ),
                      Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        children: [
                          target,
                          if (!wide) ...[trigger, refresh],
                        ],
                      ),
                    ],
                  );
                },
              ),
              const SizedBox(height: 14),
              if (runs.firstOrNull case final latest?)
                ManagerCard(
                  children: [
                    Text(
                      [
                        managerTimestamp(
                          context,
                          latest.finishedAt ?? latest.startedAt,
                        ),
                        context.l10n(UiText.transcripts, [
                          latest.transcriptCount,
                        ]),
                        context.l10n(UiText.appliedCount, [
                          latest.appliedCount,
                        ]),
                        context.l10n(UiText.rejectedCount, [
                          latest.rejectedCount,
                        ]),
                      ].join(' · '),
                      style: theme.body,
                    ),
                    if (pendingDreamProposals(runs) case final pending
                        when pending > 0)
                      Text(
                        context.l10n(UiText.memoryReview, [pending]),
                        style: theme.body.copyWith(color: theme.accentText),
                      ),
                  ],
                ),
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
            _ProposalDiff(key: ValueKey(proposal.id), proposal: proposal),
        ],
      ],
    );
  }
}

class _ProposalDiff extends StatelessWidget {
  const _ProposalDiff({super.key, required this.proposal});

  final DreamProposal proposal;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final reason = proposal.rejectionReason;
    final rejected =
        !proposal.verified || (reason != null && reason.isNotEmpty);
    final actionColor = switch (proposal.action) {
      'create' => theme.success,
      'delete' => theme.textSecondary,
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
              _DreamBadge(
                proposal.action,
                color: actionColor,
                label: switch (proposal.action) {
                  'update' => context.l10n(UiText.dreamModify),
                  'delete' => context.l10n(UiText.dreamForget),
                  _ => null,
                },
              ),
              V3Tag(context.l10n.code(proposal.scope)),
              if (_pendingProposal(proposal))
                V3Tag(
                  context.l10n(UiText.dreamProposalPending),
                  color: theme.accentText,
                  fill: theme.blueSoft,
                ),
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
          Text(context.l10n.code(proposal.type), style: theme.meta),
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
          if (proposal.evidenceQuote.isNotEmpty ||
              proposal.evidenceTranscriptId.isNotEmpty)
            ExpansionTile(
              key: PageStorageKey('dream-evidence-${proposal.id}'),
              tilePadding: EdgeInsets.zero,
              dense: true,
              shape: const Border(),
              collapsedShape: const Border(),
              title: Text(
                context.l10n(UiText.dreamEvidence),
                style: theme.meta,
              ),
              expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Container(
                  padding: const EdgeInsets.all(9),
                  decoration: BoxDecoration(
                    color: theme.bgSurfaceRaised,
                    border: Border(
                      left: BorderSide(color: actionColor, width: 2),
                    ),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    spacing: 4,
                    children: [
                      if (proposal.evidenceQuote.isNotEmpty)
                        Text('“${proposal.evidenceQuote}”'),
                      if (proposal.evidenceTranscriptId.isNotEmpty)
                        Text(
                          proposal.evidenceTranscriptId,
                          style: theme.monospace,
                        ),
                    ],
                  ),
                ),
              ],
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
  const _DreamBadge(this.code, {required this.color, this.label});

  final String code;
  final Color color;
  final String? label;

  @override
  Widget build(BuildContext context) => V3Tag(
    label ?? context.l10n.code(code),
    color: color,
    fill: color.withValues(alpha: .12),
  );
}
