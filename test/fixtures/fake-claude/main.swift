// A stand-in for the Claude desktop app, built and run only on a throwaway CI machine (test/claude-quit-app.test.js).
// Asked to quit, it stays open and asks back, the way Claude does while sessions run.
//   Claude sheet|dialog|field|stubborn   what the question looks like; "stubborn" ignores its answer
import Cocoa

final class App: NSObject, NSApplicationDelegate {
  let mode = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "sheet"
  let window = NSWindow(
    contentRect: NSRect(x: 200, y: 200, width: 480, height: 320), styleMask: [.titled, .closable], backing: .buffered,
    defer: false)
  var asking = false

  func applicationDidFinishLaunching(_ notification: Notification) {
    window.title = "Claude"
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    print("up")
    fflush(stdout)
  }

  func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
    if !asking {
      asking = true
      DispatchQueue.main.async { self.ask() }
    }
    return .terminateCancel
  }

  func ask() {
    let alert = NSAlert()
    alert.messageText = "Claude is still working"
    alert.informativeText = "Quitting now stops the running sessions."
    alert.addButton(withTitle: "Quit anyway")
    alert.addButton(withTitle: "Wait for Claude")
    alert.addButton(withTitle: "Cancel")
    if mode == "field" { alert.accessoryView = NSTextField(frame: NSRect(x: 0, y: 0, width: 200, height: 24)) }
    let answered: (NSApplication.ModalResponse) -> Void = { response in
      print("answer \(response.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue)")
      fflush(stdout)
      self.asking = false
      if response == .alertFirstButtonReturn && self.mode != "stubborn" { exit(0) }
    }
    if mode == "dialog" {
      answered(alert.runModal())
    } else {
      alert.beginSheetModal(for: window, completionHandler: answered)
    }
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = App()
app.delegate = delegate
app.run()
