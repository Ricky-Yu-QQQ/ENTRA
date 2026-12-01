import 'dart:convert';

import 'workspace_preferences_native.dart'
    if (dart.library.js_interop) 'workspace_preferences_web.dart'
    as storage;

class WorkspacePreferences {
  const WorkspacePreferences();

  Future<Map<String, dynamic>> read() async {
    final value = await storage.read();
    return value == null ? const {} : jsonDecode(value) as Map<String, dynamic>;
  }

  Future<void> write(Map<String, Object> values) =>
      storage.write(jsonEncode(values));
}
