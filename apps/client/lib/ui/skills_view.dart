import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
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
    title: skill == null ? 'New skill' : 'Edit skill',
    submitLabel: skill == null ? 'Create skill' : 'Save skill',
    fields: (enabled) => [
      if (skill == null)
        ManagerField(
          label: 'Slug',
          enabled: enabled,
          onSaved: (value) => slug = value,
        ),
      ManagerField(
        label: 'Name',
        enabled: enabled,
        initialValue: skill?.name,
        onSaved: (value) => name = value,
      ),
      ManagerField(
        label: 'Description',
        enabled: enabled,
        initialValue: skill?.description,
        lines: 2,
        onSaved: (value) => description = value,
      ),
      if (skill == null) ...[
        ManagerSelect(
          label: 'Scope',
          enabled: enabled,
          initialValue: scope,
          choices: {for (final scope in _skillScopes) scope: scope},
          onSaved: (value) => scope = value!,
        ),
        ManagerField(
          label: 'Owner ID',
          enabled: enabled,
          hint: 'User, project, or agent ID',
          onSaved: (value) => owner = value,
        ),
      ],
      ManagerField(
        label: 'SKILL.md',
        enabled: enabled,
        initialValue: skill?.markdownContent,
        lines: 4,
        hint: '# Skill name\n\n## Instructions',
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
              title: 'Skills',
              addLabel: 'New Skill',
              onAdd: _newSkill,
              onRefresh: controller.loadingSkills
                  ? null
                  : controller.refreshSkills,
            ),
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: Wrap(
                spacing: 7,
                runSpacing: 4,
                children: [
                  for (final scope in [null, ..._skillScopes])
                    FilterChip(
                      label: Text(scope ?? 'All'),
                      selected: scope == _scope,
                      onSelected: (_) => setState(() => _scope = scope),
                    ),
                ],
              ),
            ),
            ManagerLoadState(
              loading: controller.loadingSkills,
              error: controller.skillError,
              emptyMessage: skills.isEmpty
                  ? (_scope == null ? 'No skills yet.' : 'No matching skills.')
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
      title: 'Validate ${skill.name}',
      submitLabel: 'Validate',
      fields: (enabled) => [
        ManagerField(
          label: 'Sample prompt',
          enabled: enabled,
          optional: true,
          lines: 2,
          onSaved: (value) => prompt = value.isEmpty ? null : value,
        ),
        ManagerField(
          label: 'Expected keyword',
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
      failureMessage: (result) =>
          result.passed ? null : 'Validation failed. ${result.details}',
    );
    if (mounted && result != null) {
      showManagerMessage(context, 'Validation passed. ${result.details}');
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
      children: [
        Text(skill.name, style: Theme.of(context).textTheme.titleMedium),
        Wrap(
          spacing: 8,
          runSpacing: 6,
          children: [
            _ValidationBadge(skill.validationStatus),
            ManagerBadge(skill.scope),
            Text(
              '${skill.slug} · v${skill.currentVersion}',
              style: theme.monospace,
            ),
          ],
        ),
        if (skill.description.isNotEmpty)
          Text(skill.description, style: TextStyle(color: theme.textSecondary)),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: [
            ManagerBadge('Retrieved ${metrics.retrievedCount}'),
            ManagerBadge('Loaded ${metrics.loadedCount}'),
            ManagerBadge('Used ${metrics.usedCount}'),
            ManagerBadge('Succeeded ${metrics.succeededCount}'),
            ManagerBadge('Failed ${metrics.failedCount}'),
            ManagerBadge('Modified ${metrics.userModifiedCount}'),
          ],
        ),
        if (skill.installedAgentIds.isNotEmpty)
          Text(
            'Installed on ${skill.installedAgentIds.map((id) => managerAgentName(controller, id)).join(', ')}',
            style: theme.monospace,
          ),
        Wrap(
          spacing: 6,
          children: [
            OutlinedButton(
              onPressed: busy ? null : _validate,
              child: const Text('Validate'),
            ),
            TextButton(
              onPressed: busy
                  ? null
                  : () => _editSkill(context, controller, skill),
              child: const Text('Edit skill'),
            ),
            TextButton.icon(
              onPressed: () => showDialog<void>(
                context: context,
                builder: (context) =>
                    _VersionsDialog(skill: skill, controller: controller),
              ),
              icon: const Icon(Icons.history, size: 18),
              label: const Text('Versions'),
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
                    decoration: const InputDecoration(
                      labelText: 'Install to agent',
                      contentPadding: EdgeInsets.symmetric(horizontal: 10),
                    ),
                    child: DropdownButtonHideUnderline(
                      child: DropdownButton<String>(
                        isExpanded: true,
                        value: selected,
                        hint: const Text('Select agent'),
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
                child: const Text('Install'),
              ),
            ],
          ),
        if (busy) const LinearProgressIndicator(),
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
      status,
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
      title: Text('${widget.skill.name} versions'),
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
                  emptyMessage: versions.isEmpty ? 'No versions yet.' : null,
                ),
                if (snapshot.hasError && !loading)
                  TextButton(
                    onPressed: () => setState(() => _versions = _load()),
                    child: const Text('Reload versions'),
                  ),
                for (final version in versions)
                  ExpansionTile(
                    key: ValueKey(version.id),
                    tilePadding: EdgeInsets.zero,
                    childrenPadding: const EdgeInsets.only(bottom: 10),
                    initiallyExpanded: version == versions.first,
                    title: Text('Version ${version.version}'),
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
          child: const Text('Close'),
        ),
      ],
    );
  }
}
