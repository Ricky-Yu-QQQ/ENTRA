import Cocoa
import FlutterMacOS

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

    super.awakeFromNib()
  }
}
