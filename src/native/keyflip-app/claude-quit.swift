// Closing the Claude desktop app, for `keyflip` (src/platform.js quitClaude). FAB-4823.
//
// macOS gives the right to look at and press another app's buttons (Accessibility) to a program. This app holds it, so
// that node, and with it every node script on the machine, does not. What it can be asked for is therefore narrow:
//   --claude-quit   --pid N...                                         ask these Claude processes to quit
//   --claude-look   --pid N... [--limit-ms N]                          list the dialogs on the screen, press nothing
//   --claude-press  --pid N --window I --kind sheet|dialog --button T  press one button of Claude's quit confirmation
//   --claude-access [--ask]                                            is the permission there; --ask shows macOS's own question
// A press is checked again here, whatever the caller says: the process is Claude by its bundle id, the window is a dialog
// or a sheet without a text field, and the button's whole title is on one of the two lists below.
//
// The answer is one JSON object on stdout. Start it with `open`: macOS then counts this app, not the caller, as the one
// that needs the permission. `open` does not pass an exit code on, so `code` in the answer says it too.
import ApplicationServices
import Cocoa

let claudeBundleID = "com.anthropic.claudefordesktop"

// The same lists as QUIT_BUTTON_TITLES and CANCEL_BUTTON_TITLES in src/platform.js; a test compares them.
let quitButtonTitles: [String] = [
  "Quit",
  "Quit Anyway",
  "Quit Claude",
  "Çık",
  "Yine de Çık",
  "Claude’dan Çık",
  "Claude'dan Çık",
  "Kapat",
  "Yine de Kapat",
  "Beenden",
  "Trotzdem beenden",
  "Quitter",
  "Quitter quand même",
  "Salir",
  "Salir de todos modos",
  "Esci",
  "Esci comunque",
  "Sair",
  "Sair mesmo assim",
  "Afsluiten",
  "Toch afsluiten",
  "Выйти",
  "Всё равно выйти",
  "終了",
  "強制終了",
  "종료",
  "退出",
  "仍然退出",
  "結束",
  "仍要結束",
]
let cancelButtonTitles: [String] = [
  "Cancel",
  "İptal",
  "Vazgeç",
  "Abbrechen",
  "Annuler",
  "Cancelar",
  "Annulla",
  "Annuleer",
  "Отмена",
  "キャンセル",
  "취소",
  "取消",
]

// Exit codes of the --claude-… calls, next to ExitCode's 0, 1 and 2.
let claudeExitCodes: [String: Int32] = [
  "asked": 0,
  "dialog": 0,
  "pressed": 0,
  "trusted": 0,
  "press-failed": 1,
  "unreadable": 1,
  "refused": 2,
  "needs-accessibility": 5,
  "no-dialog": 6,
  "foreign-dialog": 7,
  "not-running": 8,
]

enum ClaudeCall {
  case quit([pid_t])
  case look([pid_t], limitMs: Int)
  case press(pid: pid_t, window: Int, kind: String, button: String)
  case access(ask: Bool)
}

func isClaudeCall(_ arg: String) -> Bool {
  return arg.hasPrefix("--claude-")
}

func normTitle(_ raw: String) -> String {
  return raw.trimmingCharacters(in: .whitespacesAndNewlines)
    .replacingOccurrences(of: "\u{0130}", with: "i")
    .replacingOccurrences(of: "\u{0307}", with: "")
    .lowercased()
}

func isPressableTitle(_ title: String) -> Bool {
  let wanted = normTitle(title)
  return (quitButtonTitles + cancelButtonTitles).contains { normTitle($0) == wanted }
}

func parseClaudeCall(_ args: [String]) -> Result<ClaudeCall, ArgError> {
  guard let name = args.first else { return .failure(ArgError(message: "no call given")) }
  var pids: [pid_t] = []
  var limitMs = 4000
  var window: Int?
  var kind: String?
  var button: String?
  var ask = false
  let allowed: [String: Set<String>] = [
    "--claude-quit": ["--pid"],
    "--claude-look": ["--pid", "--limit-ms"],
    "--claude-press": ["--pid", "--window", "--kind", "--button"],
    "--claude-access": ["--ask"],
  ]
  guard let flags = allowed[name] else { return .failure(ArgError(message: "unknown call: \(name)")) }
  var i = 1
  while i < args.count {
    let flag = args[i]
    guard flags.contains(flag) else { return .failure(ArgError(message: "unexpected argument: \(flag)")) }
    if flag == "--ask" {
      ask = true
      i += 1
      continue
    }
    guard i + 1 < args.count else { return .failure(ArgError(message: "\(flag) requires a value")) }
    let value = args[i + 1]
    i += 2
    switch flag {
    case "--pid":
      guard let n = Int32(value), n > 1 else { return .failure(ArgError(message: "invalid --pid")) }
      pids.append(n)
    case "--limit-ms":
      guard let n = Int(value), n >= 100, n <= 60000 else { return .failure(ArgError(message: "invalid --limit-ms")) }
      limitMs = n
    case "--window":
      guard let n = Int(value), n >= 1, n <= 1000 else { return .failure(ArgError(message: "invalid --window")) }
      window = n
    case "--kind":
      guard value == "sheet" || value == "dialog" else { return .failure(ArgError(message: "invalid --kind")) }
      kind = value
    default:
      guard !value.isEmpty, value.count <= 100 else { return .failure(ArgError(message: "invalid --button")) }
      button = value
    }
  }
  switch name {
  case "--claude-access":
    return .success(.access(ask: ask))
  case "--claude-press":
    guard pids.count == 1, let w = window, let k = kind, let b = button else {
      return .failure(ArgError(message: "--claude-press needs one --pid, --window, --kind and --button"))
    }
    return .success(.press(pid: pids[0], window: w, kind: k, button: b))
  default:
    if pids.isEmpty { return .failure(ArgError(message: "\(name) needs --pid")) }
    return .success(name == "--claude-quit" ? .quit(pids) : .look(pids, limitMs: limitMs))
  }
}

func answer(_ code: String, _ fields: [String: Any] = [:]) -> Never {
  var report = fields
  report["code"] = code
  if let data = try? JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]) {
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
  }
  exit(claudeExitCodes[code] ?? ExitCode.error.rawValue)
}

// ---- reading the screen through the Accessibility API ----------------------------------------------------------------

func axCopy(_ element: AXUIElement, _ name: String) -> (value: CFTypeRef?, error: AXError) {
  var value: CFTypeRef?
  let error = AXUIElementCopyAttributeValue(element, name as CFString, &value)
  return (value, error)
}

func axString(_ element: AXUIElement, _ name: String) -> String {
  return (axCopy(element, name).value as? String) ?? ""
}

func axChildren(_ element: AXUIElement) -> [AXUIElement] {
  return (axCopy(element, kAXChildrenAttribute).value as? [AXUIElement]) ?? []
}

struct DialogContent {
  var buttons: [(title: String, element: AXUIElement)] = []
  var textFields = 0
  var seen = 0
}

// The buttons with a title and the fields somebody could type into, also inside groups. A sheet on this dialog is a dialog
// of its own, and what a web page inside a window shows is no native confirmation.
func collect(_ element: AXUIElement, _ into: inout DialogContent, depth: Int = 0) {
  for child in axChildren(element) {
    into.seen += 1
    if into.seen > 400 { return }
    let role = axString(child, kAXRoleAttribute)
    switch role {
    case kAXButtonRole:
      let title = axString(child, kAXTitleAttribute)
      if !title.isEmpty { into.buttons.append((title, child)) }
    case kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole:
      var settable: DarwinBoolean = false
      let known = AXUIElementIsAttributeSettable(child, kAXValueAttribute as CFString, &settable) == .success
      if role != kAXTextAreaRole || !known || settable.boolValue { into.textFields += 1 }
    case kAXSheetRole, "AXWebArea":
      continue
    default:
      if depth < 4 { collect(child, &into, depth: depth + 1) }
    }
  }
}

struct Dialog {
  let window: Int
  let kind: String
  let element: AXUIElement
}

// The dialogs and sheets of one process, with the number of the window they are or hang on.
func dialogs(of pid: pid_t) -> (list: [Dialog], error: AXError) {
  let windows = axCopy(AXUIElementCreateApplication(pid), kAXWindowsAttribute)
  guard let list = windows.value as? [AXUIElement] else { return ([], windows.error) }
  var out: [Dialog] = []
  for (i, window) in list.enumerated() {
    let subrole = axString(window, kAXSubroleAttribute)
    if subrole == kAXDialogSubrole || subrole == kAXSystemDialogSubrole {
      out.append(Dialog(window: i + 1, kind: "dialog", element: window))
    }
    if let sheet = axChildren(window).first(where: { axString($0, kAXRoleAttribute) == kAXSheetRole }) {
      out.append(Dialog(window: i + 1, kind: "sheet", element: sheet))
    }
  }
  return (out, .success)
}

func claudeApps(_ pids: [pid_t]) -> [NSRunningApplication] {
  return pids.compactMap { NSRunningApplication(processIdentifier: $0) }.filter { $0.bundleIdentifier == claudeBundleID }
}

func oneLine(_ raw: String, _ limit: Int = 100) -> String {
  return scrubText(raw, limit: limit).trimmingCharacters(in: .whitespaces)
}

func look(_ pids: [pid_t], limitMs: Int) -> Never {
  let deadline = Date().addingTimeInterval(Double(limitMs) / 1000)
  let own = claudeApps(pids)
  if own.isEmpty { answer("not-running") }
  var rows: [[String: Any]] = []
  var unreadable = false
  for app in own {
    let found = dialogs(of: app.processIdentifier)
    if found.error == .apiDisabled { answer("needs-accessibility") }
    if found.error != .success && found.error != .noValue { unreadable = true }
    for dialog in found.list {
      var content = DialogContent()
      collect(dialog.element, &content)
      rows.append([
        "own": true, "process": oneLine(app.localizedName ?? "Claude"), "pid": Int(app.processIdentifier),
        "window": dialog.window, "kind": dialog.kind, "textFields": content.textFields,
        "buttons": content.buttons.map { oneLine($0.title) },
      ])
    }
  }
  // Another app's dialog is only named: it is not pressed, and what it says is nobody's business here.
  let ownPids = Set(own.map { $0.processIdentifier } + [getpid()])
  let others = NSWorkspace.shared.runningApplications.filter {
    $0.activationPolicy != .prohibited && !ownPids.contains($0.processIdentifier)
  }
  for app in others.sorted(by: { $0.isActive && !$1.isActive }) {
    if Date() > deadline { break }
    for dialog in dialogs(of: app.processIdentifier).list {
      rows.append([
        "own": false, "process": oneLine(app.localizedName ?? app.bundleIdentifier ?? ""),
        "pid": Int(app.processIdentifier), "window": dialog.window, "kind": dialog.kind,
      ])
    }
  }
  let ownRows = rows.contains { ($0["own"] as? Bool) == true }
  if unreadable && !ownRows { answer("unreadable", ["dialogs": rows]) }
  answer(ownRows ? "dialog" : rows.isEmpty ? "no-dialog" : "foreign-dialog", ["dialogs": rows])
}

func isGone(_ pid: pid_t) -> Bool {
  return kill(pid, 0) != 0 && errno == ESRCH
}

func press(pid: pid_t, window: Int, kind: String, button: String) -> Never {
  var fields: [String: Any] = ["pid": Int(pid), "window": window, "kind": kind, "button": oneLine(button)]
  guard isPressableTitle(button) else { answer("refused", fields) }
  guard !claudeApps([pid]).isEmpty else { answer(isGone(pid) ? "not-running" : "refused", fields) }
  let found = dialogs(of: pid)
  if found.error == .apiDisabled { answer("needs-accessibility", fields) }
  guard let dialog = found.list.first(where: { $0.window == window && $0.kind == kind }) else {
    answer("no-dialog", fields)
  }
  var content = DialogContent()
  collect(dialog.element, &content)
  guard content.textFields == 0 else { answer("refused", fields) }
  guard let target = content.buttons.first(where: { normTitle($0.title) == normTitle(button) }) else {
    answer("no-dialog", fields)
  }
  let error = AXUIElementPerformAction(target.element, kAXPressAction as CFString)
  if error == .apiDisabled { answer("needs-accessibility", fields) }
  let until = Date().addingTimeInterval(1)
  while !isGone(pid) && Date() < until { usleep(50_000) }
  let closed = isGone(pid)
  fields["axError"] = Int(error.rawValue)
  fields["closed"] = closed
  // An app that goes away while it is being pressed does not answer the press.
  answer(error == .success || closed ? "pressed" : "press-failed", fields)
}

// Runs once the app is up (NSRunningApplication needs that) and ends it.
func runClaudeCall(_ call: ClaudeCall) -> Never {
  AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1)
  switch call {
  case .access(let ask):
    let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: ask] as CFDictionary
    answer(AXIsProcessTrustedWithOptions(options) ? "trusted" : "needs-accessibility")
  case .quit(let pids):
    // An Apple event of its own kind: macOS asks for no Automation permission, and nobody waits for Claude's reply.
    let asked = claudeApps(pids).filter { $0.terminate() }.map { Int($0.processIdentifier) }
    answer(asked.isEmpty ? "not-running" : "asked", ["pids": asked])
  case .look(let pids, let limitMs):
    if !AXIsProcessTrusted() { answer("needs-accessibility") }
    look(pids, limitMs: limitMs)
  case .press(let pid, let window, let kind, let button):
    if !AXIsProcessTrusted() { answer("needs-accessibility") }
    press(pid: pid, window: window, kind: kind, button: button)
  }
}
