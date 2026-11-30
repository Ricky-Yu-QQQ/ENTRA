class CredentialStorage {
  CredentialStorage(String? directory);

  Future<String?> read() async => null;

  Future<void> write(String? contents) async {}
}
