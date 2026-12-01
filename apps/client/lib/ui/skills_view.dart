import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../services/entra_api_client.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/message_card.dart';
import 'widgets/workspace_manager.dart';

const _skillScopes = ['user.global', 'project.shared', 'agent.private'];

Future<SkillModel?> _editSkill(
  BuildContext context,
  WorkspaceController controller, [
  SkillModel? skill,
]) {
  var slug = skill?.slug ?? '';
  var name = skill?.name ?? '';
  var description = skill?.description ?? '';
  var owner = skill?.ownerId ?? '';
  var scope = skill?.scope ?? _skillScopes.first;
  var markdown = skill?.markdownContent ?? '';
  return showManagerForm(
    context,
    controller: controller,
    title: skill == null
        ? context.l10n(UiText.newSkillTitle)
        : context.l10n(UiText.editSkill),
    submitLabel: skill == null
        ? context.l10n(UiText.createSkill)
        : context.l10n(UiText.saveSkill),
    fields: (enabled) => [
      if (skill == null)
        ManagerField(
          label: context.l10n(UiText.slug),
          enabled: enabled,
          onSaved: (value) => slug = value,
        ),
      ManagerField(
        label: context.l10n(UiText.name),
        enabled: enabled,
        initialValue: skill?.name,
        onSaved: (value) => name = value,
      ),
      ManagerField(
        label: context.l10n(UiText.description),
        enabled: enabled,
        initialValue: skill?.description,
        lines: 2,
        onSaved: (value) => description = value,
      ),
      if (skill == null) ...[
        ManagerSelect(
          label: context.l10n(UiText.scope),
          enabled: enabled,
          initialValue: scope,
          choices: {
            for (final scope in _skillScopes) scope: context.l10n.code(scope),
          },
          onSaved: (value) => scope = value!,
        ),
        ManagerField(
          label: context.l10n(UiText.ownerId),
          enabled: enabled,
          hint: context.l10n(UiText.skillOwnerHint),
          onSaved: (value) => owner = value,
        ),
      ],
      ManagerField(
        label: 'SKILL.md',
        enabled: enabled,
        initialValue: skill?.markdownContent,
        lines: 4,
        hint: context.l10n(UiText.skillMarkdownHint),
        preserveWhitespace: true,
        onSaved: (value) => markdown = value,
      ),
    ],
    submit: () => controller.createSkill(
      slug: slug,
      name: name,
      description: description,
      scope: scope,
      ownerId: owner,
      markdownContent: markdown,
    ),
  );
}

class SkillsView extends StatefulWidget {
  const SkillsView({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  State<SkillsView> createState() => _SkillsViewState();
}

class _SkillsViewState extends State<SkillsView> {
  String? _scope;

  Future<void> _newSkill() async {
    final skill = await _editSkill(context, widget.controller);
    if (mounted && skill != null && _scope != null && skill.scope != _scope) {
      setState(() => _scope = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    return ListenableBuilder(
      listenable: controller,
      builder: (context, _) {
        final skills = controller.skills
            .where((skill) => _scope == null || skill.scope == _scope)
            .toList();
        return ManagerPage(
          key: const PageStorageKey('skills-view'),
          children: [
            ManagerHeader(
              title: context.l10n(UiText.skills),
              subtitle: context.l10n(UiText.skillsSubtitle),
              addLabel: context.l10n(UiText.newSkill),
              onAdd: _newSkill,
              onRefresh: controller.loadingSkills
                  ? null
                  : controller.refreshSkills,
            ),
            ManagerSegmentedControl<String?>(
              segments: {
                null: context.l10n(UiText.all),
                for (final scope in _skillScopes)
                  scope: context.l10n.code(scope),
              },
              value: _scope,
              onChanged: (scope) => setState(() => _scope = scope),
            ),
            const SizedBox(height: 12),
            ManagerLoadState(
              loading: controller.loadingSkills,
              error: controller.skillError,
              emptyMessage: skills.isEmpty
                  ? (_scope == null
                        ? context.l10n(UiText.noSkills)
                        : context.l10n(UiText.noMatchingSkills))
                  : null,
            ),
            for (final skill in skills)
              _SkillCard(
                key: ValueKey(skill.id),
                skill: skill,
                controller: controller,
              ),
          ],
        );
      },
    );
  }
}

class _SkillCard extends StatefulWidget {
  const _SkillCard({super.key, required this.skill, required this.controller});

  final SkillModel skill;
  final WorkspaceController controller;

  @override
  State<_SkillCard> createState() => _SkillCardState();
}

class _SkillCardState extends State<_SkillCard> {
  String? _selectedAgent;

  Future<void> _validate() async {
    final skill = widget.skill;
    final controller = widget.controller;
    String? prompt;
    String? keyword;
    final result = await showManagerForm(
      context,
      controller: controller,
      title: context.l10n(UiText.validateSkill, [skill.name]),
      submitLabel: context.l10n(UiText.validate),
      fields: (enabled) => [
        ManagerField(
          label: context.l10n(UiText.samplePrompt),
          enabled: enabled,
          optional: true,
          lines: 2,
          onSaved: (value) => prompt = value.isEmpty ? null : value,
        ),
        ManagerField(
          label: context.l10n(UiText.expectedKeyword),
          enabled: enabled,
          optional: true,
          onSaved: (value) => keyword = value.isEmpty ? null : value,
        ),
      ],
      submit: () => controller.validateSkill(
        skill.id,
        samplePrompt: prompt,
        expectedKeyword: keyword,
      ),
      failureMessage: (result) => result.passed
          ? null
          : context.l10n(UiText.validationFailed, [result.details]),
    );
    if (mounted && result != null) {
      showManagerMessage(
        context,
        context.l10n(UiText.validationPassed, [result.details]),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final skill = widget.skill;
    final controller = widget.controller;
    final theme = EntraTheme.of(context);
    final busy = controller.isUpdatingSkill(skill.id);
    final metrics = skill.metrics;
    final agents = controller.agents
        .where(
          (agent) =>
              !skill.installedAgentIds.contains(agent.id) &&
              switch (skill.scope) {
                'agent.private' => skill.ownerId == agent.id,
                'project.shared' => skill.ownerId == agent.projectId,
                _ => true,
              },
        )
        .toList();
    final selected = agents.any((agent) => agent.id == _selectedAgent)
        ? _selectedAgent
        : null;
    return ManagerCard(
      icon: Icons.auto_awesome_outlined,
      children: [
        Text(skill.name, style: Theme.of(context).textTheme.titleMedium),
        Wrap(
          spacing: 8,
          runSpacing: 6,
          children: [
            _ValidationBadge(skill.validationStatus),
            ManagerBadge(context.l10n.code(skill.scope)),
            Text(
              '${skill.slug} · v${skill.currentVersion}',
              style: theme.monospace,
            ),
          ],
        ),
        if (skill.description.isNotEmpty)
          Text(skill.description, style: TextStyle(color: theme.textSecondary)),
        _SkillMetricsLine(
          labels: [
            context.l10n(UiText.retrieved, [metrics.retrievedCount]),
            context.l10n(UiText.loaded, [metrics.loadedCount]),
            context.l10n(UiText.used, [metrics.usedCount]),
            context.l10n(UiText.succeeded, [metrics.succeededCount]),
            context.l10n(UiText.skillFailed, [metrics.failedCount]),
            context.l10n(UiText.modified, [metrics.userModifiedCount]),
          ],
        ),
        if (skill.installedAgentIds.isNotEmpty)
          Text(
            context.l10n(UiText.installedOn, [
              skill.installedAgentIds
                  .map((id) => managerAgentName(controller, id))
                  .join(', '),
            ]),
            style: theme.monospace,
          ),
        Wrap(
          spacing: 6,
          children: [
            OutlinedButton(
              onPressed: busy ? null : _validate,
              child: Text(context.l10n(UiText.validate)),
            ),
            OutlinedButton(
              onPressed: busy
                  ? null
                  : () => _editSkill(context, controller, skill),
              child: Text(context.l10n(UiText.editSkill)),
            ),
            OutlinedButton.icon(
              onPressed: () => showDialog<void>(
                context: context,
                builder: (context) =>
                    _VersionsDialog(skill: skill, controller: controller),
              ),
              icon: const Icon(Icons.history, size: 18),
              label: Text(context.l10n(UiText.versions)),
            ),
          ],
        ),
        if (agents.isNotEmpty)
          Row(
            spacing: 8,
            children: [
              Flexible(
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 240),
                  child: InputDecorator(
                    decoration: InputDecoration(
                      labelText: context.l10n(UiText.installToAgent),
                      contentPadding: EdgeInsets.symmetric(horizontal: 10),
                    ),
                    child: DropdownButtonHideUnderline(
                      child: DropdownButton<String>(
                        isExpanded: true,
                        dropdownColor: theme.bgSurfaceRaised,
                        borderRadius: BorderRadius.circular(8),
                        value: selected,
                        hint: Text(context.l10n(UiText.pickAgent)),
                        items: [
                          for (final agent in agents)
                            DropdownMenuItem(
                              value: agent.id,
                              child: Text(
                                agent.name,
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                        ],
                        onChanged: busy
                            ? null
                            : (id) => setState(() => _selectedAgent = id),
                      ),
                    ),
                  ),
                ),
              ),
              OutlinedButton(
                onPressed: busy || selected == null
                    ? null
                    : () => runManagerAction(
                        context,
                        () => controller.installSkill(
                          skill.id,
                          agentId: selected,
                        ),
                      ),
                child: Text(context.l10n(UiText.install)),
              ),
            ],
          ),
        if (busy) const LinearProgressIndicator(),
      ],
    );
  }
}

class _SkillMetricsLine extends StatelessWidget {
  const _SkillMetricsLine({required this.labels});

  final List<String> labels;

  @override
  Widget build(BuildContext context) {
    final style = EntraTheme.of(context).meta;
    return Wrap(
      spacing: 5,
      runSpacing: 4,
      children: [
        for (final (index, label) in labels.indexed)
          Row(
            mainAxisSize: MainAxisSize.min,
            spacing: 5,
            children: [
              if (index > 0) Text('·', style: style),
              Text(label, style: style),
            ],
          ),
      ],
    );
  }
}

class _ValidationBadge extends StatelessWidget {
  const _ValidationBadge(this.status);

  final String status;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return ManagerBadge(
      context.l10n.code(status),
      color: switch (status) {
        'verified' => theme.success,
        'candidate' => theme.warning,
        'rejected' => theme.danger,
        _ => null,
      },
    );
  }
}

class _VersionsDialog extends StatefulWidget {
  const _VersionsDialog({required this.skill, required this.controller});

  final SkillModel skill;
  final WorkspaceController controller;

  @override
  State<_VersionsDialog> createState() => _VersionsDialogState();
}

class _VersionsDialogState extends State<_VersionsDialog> {
  late Future<List<SkillVersion>> _versions = _load();

  Future<List<SkillVersion>> _load() =>
      widget.controller.loadSkillVersions(widget.skill.id);

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return AlertDialog(
      scrollable: true,
      title: Text(context.l10n(UiText.skillVersions, [widget.skill.name])),
      content: SizedBox(
        width: 520,
        child: FutureBuilder(
          future: _versions,
          builder: (context, snapshot) {
            final versions = snapshot.data ?? const [];
            final loading = snapshot.connectionState != ConnectionState.done;
            return Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                ManagerLoadState(
                  loading: loading,
                  error: snapshot.error?.toString(),
                  emptyMessage: versions.isEmpty
                      ? context.l10n(UiText.noVersions)
                      : null,
                ),
                if (snapshot.hasError && !loading)
                  TextButton(
                    onPressed: () => setState(() => _versions = _load()),
                    child: Text(context.l10n(UiText.reloadVersions)),
                  ),
                for (final version in versions)
                  ExpansionTile(
                    key: ValueKey(version.id),
                    tilePadding: EdgeInsets.zero,
                    childrenPadding: const EdgeInsets.only(bottom: 10),
                    initiallyExpanded: version == versions.first,
                    title: Text(
                      context.l10n(UiText.version, [version.version]),
                    ),
                    subtitle: Wrap(
                      spacing: 8,
                      runSpacing: 4,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: [
                        _ValidationBadge(version.validationStatus),
                        Text(
                          managerTimestamp(context, version.createdAt),
                          style: theme.monospace,
                        ),
                      ],
                    ),
                    expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      SelectionArea(
                        child: WorkspaceMarkdown(
                          content: version.markdownContent,
                        ),
                      ),
                    ],
                  ),
              ],
            );
          },
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(context.l10n(UiText.close)),
        ),
      ],
    );
  }
}
