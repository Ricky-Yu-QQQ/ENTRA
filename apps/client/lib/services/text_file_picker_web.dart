import 'dart:async';
import 'dart:js_interop';
import 'dart:typed_data';

@JS('document.createElement')
external _FileInput _createElement(JSString name);

extension type _FileInput._(JSObject _) implements JSObject {
  external set type(String value);
  external set accept(String value);
  external _Files? get files;
  external void click();
  external void addEventListener(String type, JSFunction listener);
}

extension type _Files._(JSObject _) implements JSObject {
  external _BrowserFile? item(int index);
}

extension type _BrowserFile._(JSObject _) implements JSObject {
  external String get name;
  external int get size;
  external JSPromise<JSArrayBuffer> arrayBuffer();
}

bool get canPickFile => true;

Future<({String name, Uint8List bytes})?> pickFile() {
  final result = Completer<({String name, Uint8List bytes})?>();
  final input = _createElement('input'.toJS)
    ..type = 'file'
    ..accept = 'text/*,.md,.json,.csv,.log,.yaml,.yml';
  input.addEventListener(
    'change',
    ((JSAny? _) {
      final file = input.files?.item(0);
      if (file == null) {
        result.complete();
      } else if (file.size > 64 * 1024) {
        result.completeError(const FormatException('Attachment is too large'));
      } else {
        result.complete(
          file.arrayBuffer().toDart.then(
            (buffer) => (name: file.name, bytes: buffer.toDart.asUint8List()),
          ),
        );
      }
    }).toJS,
  );
  input.addEventListener(
    'cancel',
    ((JSAny? _) {
      if (!result.isCompleted) result.complete();
    }).toJS,
  );
  input.click();
  return result.future;
}
