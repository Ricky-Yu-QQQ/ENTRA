import 'package:flutter/material.dart';

import '../contracts/entra_contracts.g.dart';
import '../l10n/app_strings.dart';
import '../services/entra_api_client.dart';
import '../state/workspace_controller.dart';
import '../theme/entra_theme.dart';
import 'widgets/entra_brand.dart';
import 'widgets/message_card.dart';
import 'widgets/v3_workspace.dart';
import 'widgets/workspace_manager.dart';

const _skillScopes = ['user.global', 'project.shared', 'agent.private'];

Future<SkillModel?> _editSkill(
  BuildContext context,
  WorkspaceController controller, {
  SkillModel? skill,
  String? draftTitle,
  String? draftContent,
  TaskModel? sourceTask,
}) {
  var name = skill?.name ?? draftTitle ?? '';
  var slug =
      skill?.slug ??
      (draftTitle == null ? '' : _draftSlug(name, controller.skills));
  var description =
      skill?.description ??
      (sourceTask?.description.isNotEmpty == true
          ? sourceTask!.description
          : null) ??
      draftTitle ??
      '';
  var owner = skill?.ownerId ?? (draftTitle == null ? '' : 'user');
  var scope = skill?.scope ?? _skillScopes.first;
  var markdown = skill?.markdownContent ?? draftContent ?? '';
  return showManagerForm(
    context,
    controller: controller,
    asSheet: draftTitle != null && MediaQuery.sizeOf(context).width < 840,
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
          initialValue: slug,
          onSaved: (value) => slug = value,
        ),
      ManagerField(
        label: context.l10n(UiText.name),
        enabled: enabled,
        initialValue: name,
        onSaved: (value) => name = value,
      ),
      ManagerField(
        label: context.l10n(UiText.description),
        enabled: enabled,
        initialValue: description,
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
          initialValue: owner,
          onSaved: (value) => owner = value,
        ),
      ],
      ManagerField(
        label: 'SKILL.md',
        enabled: enabled,
        initialValue: markdown,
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
      sourceTaskId: sourceTask?.id,
    ),
  );
}

String _draftSlug(String title, List<SkillModel> skills) {
  final normalized = title
      .toLowerCase()
      .replaceAll(RegExp(r'[^a-z0-9]+'), '-')
      .replaceAll(RegExp(r'^-+|-+$'), '');
  final base = normalized.isEmpty
      ? 'skill'
      : normalized.characters
            .take(48)
            .toString()
            .replaceAll(RegExp(r'-+$'), '');
  final existing = skills
      .where((skill) => skill.scope == 'user.global')
      .map((skill) => skill.slug)
      .toSet();
  var slug = base;
  for (var suffix = 2; existing.contains(slug); suffix++) {
    slug = '$base-$suffix';
  }
  return slug;
}

Future<SkillModel?> showSkillDraft(
  BuildContext context,
  WorkspaceController controller, {
  required String title,
  required String content,
  TaskModel? sourceTask,
}) => _editSkill(
  context,
  controller,
  draftTitle: title,
  draftContent: '# $title\n\n## Instructions\n\n$content',
  sourceTask: sourceTask,
);

class SkillsView extends StatefulWidget {
  const SkillsView({super.key, required this.controller});

  final WorkspaceController controller;

  @override
  State<SkillsView> createState() => _SkillsViewState();
}

class _SkillsViewState extends State<SkillsView> {
  String? _scope;
  String? _selectedId;
  bool _inspectorClosed = false;
  _SkillFilter _filter = _SkillFilter.all;

  Future<void> _newSkill() async {
    final skill = await _editSkill(context, widget.controller);
    if (!mounted || skill == null) return;
    setState(() {
      if (_scope != skill.scope) _scope = null;
      _filter = _SkillFilter.all;
      _selectedId = skill.id;
      _inspectorClosed = false;
    });
  }

  void _select(SkillModel skill, bool split) {
    if (split) {
      setState(() {
        _selectedId = skill.id;
        _inspectorClosed = false;
      });
      return;
    }
    final controller = widget.controller;
    final generation = controller.workspaceGeneration;
    showV3Inspector(
      context,
      (context) => ListenableBuilder(
        listenable: controller,
        builder: (context, _) {
          final current = controller.skills
              .where((item) => item.id == skill.id)
              .firstOrNull;
          if (current == null || controller.workspaceGeneration != generation) {
            return Center(child: Text(context.l10n(UiText.noMatchingSkills)));
          }
          return _SkillDetails(
            key: ValueKey('skill-detail-${current.id}'),
            skill: current,
            controller: controller,
            onClose: () => Navigator.of(context).pop(),
          );
        },
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    return ListenableBuilder(
      listenable: controller,
      builder: (context, _) => LayoutBuilder(
        builder: (context, constraints) {
          final desktop = MediaQuery.sizeOf(context).width >= 840;
          final split =
              desktop && constraints.maxWidth >= V3Inspector.minimumSplitWidth;
          final all = controller.skills;
          final skills = all
              .where(
                (skill) =>
                    (_scope == null || skill.scope == _scope) &&
                    switch (_filter) {
                      _SkillFilter.all => true,
                      _SkillFilter.enabled =>
                        skill.installedAgentIds.isNotEmpty,
                      _SkillFilter.pending =>
                        skill.validationStatus == 'candidate',
                    },
              )
              .toList();
          final selected = split && !_inspectorClosed
              ? skills.where((skill) => skill.id == _selectedId).firstOrNull ??
                    skills.firstOrNull
              : null;
          final listWidth =
              constraints.maxWidth - (selected == null ? 0 : V3Inspector.width);
          final filters = ManagerSegmentedControl<_SkillFilter>(
            pill: !desktop,
            segments: {
              _SkillFilter.all: context.l10n(UiText.all),
              _SkillFilter.enabled: context.l10n(UiText.enabledSkills),
              _SkillFilter.pending: context.l10n(UiText.pendingSkills),
            },
            value: _filter,
            onChanged: (filter) => setState(() => _filter = filter),
          );
          final refresh = IconButton(
            tooltip: context.l10n(UiText.refresh),
            onPressed: controller.loadingSkills
                ? null
                : controller.refreshSkills,
            icon: const Icon(Icons.refresh, size: 17),
          );
          final add = desktop
              ? OutlinedButton.icon(
                  onPressed: _newSkill,
                  icon: const Icon(Icons.add, size: 15),
                  label: Text(context.l10n(UiText.createSkillAction)),
                )
              : IconButton(
                  tooltip: context.l10n(UiText.newSkill),
                  onPressed: _newSkill,
                  icon: const Icon(Icons.add),
                );
          final headerFilters = desktop && listWidth >= 680;
          return Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (desktop)
                      V3PageHeader(
                        title: context.l10n(UiText.skills),
                        detail: context.l10n(UiText.skillCount, [
                          all.length,
                          all
                              .where(
                                (skill) => skill.installedAgentIds.isNotEmpty,
                              )
                              .length,
                        ]),
                        actions: [if (headerFilters) filters, refresh, add],
                      ),
                    Expanded(
                      child: ManagerPage(
                        key: const PageStorageKey('skills-view'),
                        width: double.infinity,
                        top: 12,
                        children: [
                          if (!headerFilters)
                            Row(
                              children: [
                                Expanded(child: filters),
                                if (!desktop) ...[refresh, add],
                              ],
                            ),
                          ManagerSegmentedControl<String?>(
                            key: const ValueKey('skill-scope-filter'),
                            segments: {
                              null: context.l10n(UiText.all),
                              for (final scope in _skillScopes)
                                scope: context.l10n.code(scope),
                            },
                            value: _scope,
                            onChanged: (scope) =>
                                setState(() => _scope = scope),
                          ),
                          const SizedBox(height: 12),
                          ManagerLoadState(
                            loading: controller.loadingSkills,
                            error: controller.skillError,
                            emptyMessage: skills.isEmpty
                                ? context.l10n(
                                    _scope == null &&
                                            _filter == _SkillFilter.all
                                        ? UiText.noSkills
                                        : UiText.noMatchingSkills,
                                  )
                                : null,
                          ),
                          V3CardGrid(
                            twoColumns: desktop,
                            minimumCardWidth: 208,
                            children: [
                              for (final skill in skills)
                                _SkillCard(
                                  key: ValueKey(skill.id),
                                  skill: skill,
                                  controller: controller,
                                  selected: selected?.id == skill.id,
                                  onTap: () => _select(skill, split),
                                ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
              if (selected != null)
                _SkillDetails(
                  key: ValueKey('skill-detail-${selected.id}'),
                  skill: selected,
                  controller: controller,
                  side: true,
                  onClose: () => setState(() => _inspectorClosed = true),
                ),
            ],
          );
        },
      ),
    );
  }
}

enum _SkillFilter { all, enabled, pending }

bool _agentCanInstall(SkillModel skill, AgentModel agent) =>
    switch (skill.scope) {
      'agent.private' => skill.ownerId == agent.id,
      'project.shared' => skill.ownerId == agent.projectId,
      _ => true,
    };

class _SkillCard extends StatelessWidget {
  const _SkillCard({
    super.key,
    required this.skill,
    required this.controller,
    required this.selected,
    required this.onTap,
  });

  final SkillModel skill;
  final WorkspaceController controller;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    final radius = BorderRadius.circular(14);
    final active = controller.activeAgent;
    final desktop = MediaQuery.sizeOf(context).width >= 840;
    final installed =
        active != null && skill.installedAgentIds.contains(active.id);
    return Semantics(
      selected: selected,
      button: true,
      child: Material(
        color: theme.bgSurface,
        shape: RoundedRectangleBorder(
          borderRadius: radius,
          side: BorderSide(
            color: selected && theme.isDark
                ? const Color(0xFF4A4A50)
                : selected
                ? theme.borderStrong
                : theme.border,
          ),
        ),
        child: InkWell(
          borderRadius: radius,
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              spacing: 10,
              children: [
                Row(
                  spacing: 9,
                  children: [
                    Container(
                      width: 34,
                      height: 34,
                      decoration: BoxDecoration(
                        color: theme.bgSurfaceRaised,
                        border: Border.all(color: theme.border),
                        borderRadius: BorderRadius.circular(10),
                      ),
                      child: const Icon(Icons.auto_awesome_outlined, size: 17),
                    ),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            skill.name,
                            style: theme.heading,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                          ),
                          Text(
                            'v${skill.currentVersion} · ${context.l10n.code(skill.scope)}',
                            style: theme.monospace,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                if (skill.description.isNotEmpty)
                  Text(
                    skill.description,
                    style: theme.meta,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                  ),
                Wrap(
                  spacing: 5,
                  runSpacing: 5,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    for (final id in skill.installedAgentIds.take(4))
                      Tooltip(
                        message: managerAgentName(controller, id),
                        child: AgentAvatar(
                          agentId: id,
                          size: 20,
                          showBadge: false,
                        ),
                      ),
                    if (skill.installedAgentIds.length > 4)
                      Text(
                        '+${skill.installedAgentIds.length - 4}',
                        style: theme.meta,
                      ),
                    _ValidationBadge(skill.validationStatus),
                    if (skill.installedAgentIds.isNotEmpty)
                      V3Tag(
                        context.l10n(UiText.enabledSkills),
                        color: theme.accentText,
                        fill: theme.blueSoft,
                      ),
                    if (desktop &&
                        active != null &&
                        _agentCanInstall(skill, active))
                      Tooltip(
                        message: context.l10n(
                          installed
                              ? UiText.installedOn
                              : UiText.installForAgent,
                          [active.name],
                        ),
                        child: Switch(
                          value: installed,
                          materialTapTargetSize:
                              MaterialTapTargetSize.shrinkWrap,
                          trackColor: WidgetStateProperty.resolveWith(
                            (states) => states.contains(WidgetState.selected)
                                ? theme.accent
                                : null,
                          ),
                          onChanged:
                              installed || controller.isUpdatingSkill(skill.id)
                              ? null
                              : (_) => runManagerAction(
                                  context,
                                  () => controller.installSkill(
                                    skill.id,
                                    agentId: active.id,
                                  ),
                                ),
                        ),
                      ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _SkillDetails extends StatefulWidget {
  const _SkillDetails({
    super.key,
    required this.skill,
    required this.controller,
    required this.onClose,
    this.side = false,
  });

  final SkillModel skill;
  final WorkspaceController controller;
  final VoidCallback onClose;
  final bool side;

  @override
  State<_SkillDetails> createState() => _SkillDetailsState();
}

class _SkillDetailsState extends State<_SkillDetails> {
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
              _agentCanInstall(skill, agent),
        )
        .toList();
    final selected = agents.any((agent) => agent.id == _selectedAgent)
        ? _selectedAgent
        : null;
    return V3Inspector(
      key: const ValueKey('skill-inspector'),
      title: skill.name,
      detail: 'v${skill.currentVersion}',
      onClose: widget.onClose,
      side: widget.side,
      children: [
        Wrap(
          spacing: 6,
          runSpacing: 5,
          children: [
            _ValidationBadge(skill.validationStatus),
            V3Tag(context.l10n.code(skill.scope)),
            Text(skill.slug, style: theme.monospace),
          ],
        ),
        if (skill.description.isNotEmpty)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 10),
            child: Text(skill.description, style: theme.body),
          ),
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
        const SizedBox(height: 14),
        Text(context.l10n(UiText.agentInstructions), style: theme.meta),
        const SizedBox(height: 6),
        ManagerCard(
          detail: true,
          children: [
            SelectionArea(
              child: WorkspaceMarkdown(content: skill.markdownContent),
            ),
          ],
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
                  : () => _editSkill(context, controller, skill: skill),
              child: Text(context.l10n(UiText.editSkill)),
            ),
          ],
        ),
        if (skill.installedAgentIds.isNotEmpty) ...[
          const SizedBox(height: 12),
          Text(
            context.l10n(UiText.installedOn, [
              skill.installedAgentIds
                  .map((id) => managerAgentName(controller, id))
                  .join(', '),
            ]),
            style: theme.meta,
          ),
          const SizedBox(height: 6),
          for (final id in skill.installedAgentIds)
            ListTile(
              dense: true,
              contentPadding: EdgeInsets.zero,
              leading: AgentAvatar(agentId: id, size: 22, showBadge: false),
              title: Text(managerAgentName(controller, id)),
              trailing: Icon(Icons.check, size: 16, color: theme.success),
            ),
        ],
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
        const SizedBox(height: 10),
        ExpansionTile(
          key: PageStorageKey('skill-versions-${skill.id}'),
          tilePadding: EdgeInsets.zero,
          title: Text(context.l10n(UiText.versions), style: theme.meta),
          shape: const Border(),
          collapsedShape: const Border(),
          expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            _SkillVersionHistory(
              key: ValueKey((
                skill.id,
                skill.currentVersion,
                skill.validationStatus,
              )),
              skill: skill,
              controller: controller,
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
    return V3Tag(
      context.l10n.code(status),
      icon: status == 'verified' ? Icons.check : null,
      fill: switch (status) {
        'verified' => theme.greenSoft,
        'candidate' => theme.blueSoft,
        'rejected' => theme.redSoft,
        _ => null,
      },
      color: switch (status) {
        'verified' => theme.success,
        'candidate' => theme.accentText,
        'rejected' => theme.danger,
        _ => null,
      },
    );
  }
}

class _SkillVersionHistory extends StatefulWidget {
  const _SkillVersionHistory({
    super.key,
    required this.skill,
    required this.controller,
  });

  final SkillModel skill;
  final WorkspaceController controller;

  @override
  State<_SkillVersionHistory> createState() => _SkillVersionHistoryState();
}

class _SkillVersionHistoryState extends State<_SkillVersionHistory> {
  late Future<List<SkillVersion>> _versions = _load();

  Future<List<SkillVersion>> _load() =>
      widget.controller.loadSkillVersions(widget.skill.id);

  Future<void> _restore(SkillVersion version) async {
    final skill = widget.skill;
    final controller = widget.controller;
    final generation = controller.workspaceGeneration;
    await showManagerForm(
      context,
      controller: controller,
      title: context.l10n(UiText.restoreSkillVersion),
      submitLabel: context.l10n(UiText.restoreSkillVersion),
      fields: (_) => [
        Text(context.l10n(UiText.restoreSkillConfirm, [version.version])),
      ],
      submit: () {
        final current = controller.skills
            .where((item) => item.id == skill.id)
            .firstOrNull;
        if (controller.workspaceGeneration != generation ||
            current == null ||
            current.currentVersion != skill.currentVersion) {
          throw EntraApiException(context.l10n(UiText.skillVersionChanged));
        }
        return controller.createSkill(
          slug: current.slug,
          name: current.name,
          description: current.description,
          scope: current.scope,
          ownerId: current.ownerId,
          markdownContent: version.markdownContent,
          sourceTaskId: current.sourceTaskId,
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = EntraTheme.of(context);
    return FutureBuilder(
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
                key: PageStorageKey(version.id),
                tilePadding: EdgeInsets.zero,
                childrenPadding: const EdgeInsets.only(bottom: 10),
                initiallyExpanded: version == versions.first,
                title: Text(context.l10n(UiText.version, [version.version])),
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
                    child: WorkspaceMarkdown(content: version.markdownContent),
                  ),
                  if (version.version < widget.skill.currentVersion)
                    Align(
                      alignment: Alignment.centerLeft,
                      child: OutlinedButton.icon(
                        onPressed: () => _restore(version),
                        icon: const Icon(Icons.undo, size: 15),
                        label: Text(context.l10n(UiText.restoreSkillVersion)),
                      ),
                    ),
                ],
              ),
          ],
        );
      },
    );
  }
}
