import Cocoa
import FlutterMacOS
import UniformTypeIdentifiers

class MainFlutterWindow: NSWindow {
  override func awakeFromNib() {
    let flutterViewController = FlutterViewController()
    let windowFrame = self.frame
    self.contentViewController = flutterViewController
    self.setFrame(windowFrame, display: true)

    RegisterGeneratedPlugins(registry: flutterViewController)
    let credentials = FlutterMethodChannel(
      name: "dev.entra.client/credentials",
      binaryMessenger: flutterViewController.engine.binaryMessenger
    )
    credentials.setMethodCallHandler { call, result in
      do {
        let directory = try FileManager.default.url(
          for: .applicationSupportDirectory, in: .userDomainMask,
          appropriateFor: nil, create: true
        ).appendingPathComponent("dev.entra.entra_client", isDirectory: true)
        switch call.method {
        case "directory":
          result(directory.path)
        case "protect":
          guard let path = call.arguments as? String,
                path.hasPrefix(directory.path + "/.credentials-") else {
            result(FlutterError(code: "credentials", message: "Could not protect device credentials.", details: nil))
            return
          }
          try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
          result(nil)
        default:
          result(FlutterMethodNotImplemented)
        }
      } catch {
        result(FlutterError(code: "credentials", message: "Could not locate device credentials.", details: nil))
      }
    }

    let workspace = FlutterMethodChannel(
      name: "dev.entra.client/workspace",
      binaryMessenger: flutterViewController.engine.binaryMessenger
    )
    workspace.setMethodCallHandler { [weak self] call, result in
      let key = "entra-workspace-preferences"
      switch call.method {
      case "readPreferences":
        result(UserDefaults.standard.string(forKey: key))
      case "writePreferences":
        guard let value = call.arguments as? String else {
          result(FlutterError(code: "preferences", message: "Missing preferences.", details: nil))
          return
        }
        UserDefaults.standard.set(value, forKey: key)
        result(nil)
      case "pickTextFile":
        guard let window = self else { result(nil); return }
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.plainText, .text, .json]
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        panel.beginSheetModal(for: window) { response in
          guard response == .OK, let url = panel.url else { result(nil); return }
          do {
            let handle = try FileHandle(forReadingFrom: url)
            defer { try? handle.close() }
            let data = try handle.read(upToCount: 64 * 1024 + 1) ?? Data()
            guard data.count <= 64 * 1024 else {
              result(FlutterError(code: "attachment", message: "Attachment is too large.", details: nil))
              return
            }
            result(["name": url.lastPathComponent, "bytes": FlutterStandardTypedData(bytes: data)])
          } catch {
            result(FlutterError(code: "attachment", message: "Could not read text attachment.", details: nil))
          }
        }
      default:
        result(FlutterMethodNotImplemented)
      }
    }

    super.awakeFromNib()
  }
}
