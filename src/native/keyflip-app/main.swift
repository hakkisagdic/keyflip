import Cocoa
import Foundation
import UserNotifications

enum ExitCode: Int32 {
  case ok = 0
  case error = 1
  case invalidArgs = 2
  case notAllowed = 4
}

let titleMaxChars = 200
let bodyMaxChars = 600
let openURLMaxLen = 2048
let groupMaxLen = 128

func writeStderr(_ message: String) {
  if let data = (message + "\n").data(using: .utf8) {
    FileHandle.standardError.write(data)
  }
}

func terminateWith(_ code: ExitCode, _ message: String? = nil) -> Never {
  if let msg = message, !msg.isEmpty {
    writeStderr(msg)
  }
  exit(code.rawValue)
}

func validateOpenURL(_ raw: String) -> URL? {
  if raw.isEmpty || raw.count > openURLMaxLen {
    return nil
  }
  for scalar in raw.unicodeScalars {
    if scalar.value <= 0x20 || scalar.value == 0x7F || scalar.value == 0x5C {
      return nil
    }
  }
  let lowerPrefix = raw.prefix(8).lowercased()
  guard lowerPrefix.hasPrefix("http://") || lowerPrefix.hasPrefix("https://") else {
    return nil
  }
  guard let components = URLComponents(string: raw) else {
    return nil
  }
  guard let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
    return nil
  }
  guard components.user == nil && components.password == nil else {
    return nil
  }
  guard let host = components.host, !host.isEmpty else {
    return nil
  }
  if host == "." || host == ".." || host.hasPrefix(".") || host.hasSuffix(".") || host.contains("..") {
    return nil
  }
  if let port = components.port, port < 1 || port > 65535 {
    return nil
  }
  return components.url
}

func validateGroup(_ raw: String) -> String? {
  if raw.isEmpty || raw.count > groupMaxLen {
    return nil
  }
  var isFirst = true
  for scalar in raw.unicodeScalars {
    let v = scalar.value
    let isAlnum = (v >= 0x30 && v <= 0x39) || (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A)
    if isFirst {
      if !isAlnum { return nil }
      isFirst = false
    } else {
      let isExtra = v == 0x2E || v == 0x5F || v == 0x3A || v == 0x2F || v == 0x2D
      if !isAlnum && !isExtra { return nil }
    }
  }
  return raw
}

func scrubText(_ raw: String, limit: Int) -> String {
  var scalars: [UnicodeScalar] = []
  scalars.reserveCapacity(min(raw.unicodeScalars.count, limit * 2))
  for scalar in raw.unicodeScalars {
    if scalar.value < 0x20 || scalar.value == 0x7F {
      scalars.append(" ")
    } else {
      scalars.append(scalar)
    }
  }
  let cleaned = String(String.UnicodeScalarView(scalars))
  if cleaned.count <= limit {
    return cleaned
  }
  return String(cleaned.prefix(limit))
}

struct SendRequest {
  let title: String
  let body: String
  let openURL: URL?
  let group: String?
}

enum LaunchMode {
  case clickHandler
  case claude(ClaudeCall)
  case send(SendRequest)
}

struct ArgError: Error {
  let message: String
}

func isProcessSerialArg(_ arg: String) -> Bool {
  guard arg.hasPrefix("-psn_") else { return false }
  let suffix = arg.dropFirst(5)
  if suffix.isEmpty { return false }
  let parts = suffix.split(separator: "_", omittingEmptySubsequences: false)
  if parts.isEmpty || parts.count > 2 { return false }
  return parts.allSatisfy { part in
    !part.isEmpty && part.unicodeScalars.allSatisfy { $0.value >= 0x30 && $0.value <= 0x39 }
  }
}

func parseArgs(_ rawArgs: [String]) -> Result<LaunchMode, ArgError> {
  var filtered = Array(rawArgs.dropFirst())
  while let first = filtered.first, isProcessSerialArg(first) {
    filtered.removeFirst()
  }
  guard let firstArg = filtered.first else {
    return .success(.clickHandler)
  }
  if isClaudeCall(firstArg) {
    return parseClaudeCall(filtered).map { LaunchMode.claude($0) }
  }

  var title: String?
  var body: String?
  var openRaw: String?
  var groupRaw: String?

  var i = 0
  while i < filtered.count {
    let arg = filtered[i]
    let flag: String
    let value: String
    if let eqIdx = arg.firstIndex(of: "="), arg.hasPrefix("--") {
      flag = String(arg[..<eqIdx])
      value = String(arg[arg.index(after: eqIdx)...])
    } else if arg == "--title" || arg == "--body" || arg == "--open" || arg == "--group" {
      if i + 1 >= filtered.count {
        return .failure(ArgError(message: "\(arg) requires a value"))
      }
      flag = arg
      value = filtered[i + 1]
      i += 1
    } else {
      return .failure(ArgError(message: "unexpected argument: \(arg)"))
    }

    switch flag {
    case "--title":
      if title != nil { return .failure(ArgError(message: "duplicate --title")) }
      title = value
    case "--body":
      if body != nil { return .failure(ArgError(message: "duplicate --body")) }
      body = value
    case "--open":
      if openRaw != nil { return .failure(ArgError(message: "duplicate --open")) }
      openRaw = value
    case "--group":
      if groupRaw != nil { return .failure(ArgError(message: "duplicate --group")) }
      groupRaw = value
    default:
      return .failure(ArgError(message: "unknown flag: \(flag)"))
    }
    i += 1
  }

  guard let rawTitle = title else {
    return .failure(ArgError(message: "--title is required"))
  }
  let cleanTitle = scrubText(rawTitle, limit: titleMaxChars)
  if cleanTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
    return .failure(ArgError(message: "--title must not be empty"))
  }

  guard let rawBody = body else {
    return .failure(ArgError(message: "--body is required"))
  }
  let cleanBody = scrubText(rawBody, limit: bodyMaxChars)
  if cleanBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
    return .failure(ArgError(message: "--body must not be empty"))
  }

  var openURL: URL?
  if let openStr = openRaw {
    guard let parsed = validateOpenURL(openStr) else {
      return .failure(ArgError(message: "invalid --open URL"))
    }
    openURL = parsed
  }

  var group: String?
  if let grpStr = groupRaw {
    guard let validated = validateGroup(grpStr) else {
      return .failure(ArgError(message: "invalid --group value"))
    }
    group = validated
  }

  return .success(.send(SendRequest(title: cleanTitle, body: cleanBody, openURL: openURL, group: group)))
}

// What a send posts, and the delivered banners it takes away first: the one of the same group.
func buildRequest(_ req: SendRequest) -> (request: UNNotificationRequest, replaces: [String]) {
  let content = UNMutableNotificationContent()
  content.title = req.title
  content.body = req.body
  content.sound = .default

  if let openURL = req.openURL {
    content.userInfo = ["open": openURL.absoluteString]
  }

  var replaces: [String] = []
  let identifier: String
  if let group = req.group {
    content.threadIdentifier = group
    identifier = "group:\(group)"
    replaces = [identifier]
  } else {
    identifier = UUID().uuidString
  }
  return (UNNotificationRequest(identifier: identifier, content: content, trigger: nil), replaces)
}

// The address a click on a banner opens, checked again: nil opens nothing.
func clickURL(_ userInfo: [AnyHashable: Any]) -> URL? {
  guard let raw = userInfo["open"] as? String else { return nil }
  return validateOpenURL(raw)
}

// `--self-test` before the usual arguments prints what they would post as JSON. No banner, no permission prompt.
func runSelfTest(_ rawArgs: [String]) -> Never {
  var args = rawArgs
  args.remove(at: 1)
  switch parseArgs(args) {
  case .failure(let err):
    terminateWith(.invalidArgs, err.message)
  case .success(.clickHandler), .success(.claude):
    terminateWith(.invalidArgs, "--self-test needs --title and --body")
  case .success(.send(let req)):
    let built = buildRequest(req)
    let content = built.request.content
    let clickOpens: String = clickURL(content.userInfo)?.absoluteString ?? ""
    let report: [String: Any] = [
      "identifier": built.request.identifier,
      "replaces": built.replaces,
      "thread": content.threadIdentifier,
      "title": content.title,
      "body": content.body,
      "clickOpens": clickOpens,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]) else {
      terminateWith(.error, "self-test report failed")
    }
    FileHandle.standardOutput.write(data)
    terminateWith(.ok)
  }
}

final class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate, @unchecked Sendable {
  private let mode: LaunchMode
  private var idleTimer: Timer?

  init(mode: LaunchMode) {
    self.mode = mode
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    guard Bundle.main.bundleIdentifier != nil else {
      terminateWith(.error, "Keyflip.app bundle identifier missing")
    }
    if case .claude(let call) = mode {
      runClaudeCall(call)
    }
    let center = UNUserNotificationCenter.current()
    center.delegate = self

    switch mode {
    case .claude:
      break
    case .clickHandler:
      idleTimer = Timer.scheduledTimer(withTimeInterval: 10.0, repeats: false) { _ in
        NSApp.terminate(nil)
      }
    case .send(let req):
      deliver(req, center: center)
    }
  }

  private func deliver(_ req: SendRequest, center: UNUserNotificationCenter) {
    center.getNotificationSettings { [weak self] settings in
      guard let self = self else { return }
      switch settings.authorizationStatus {
      case .denied:
        terminateWith(.notAllowed, "notification permission denied")
      case .authorized, .provisional:
        self.postNotification(req, center: center)
      case .notDetermined:
        center.requestAuthorization(options: [.alert, .sound]) { granted, error in
          if !granted || error != nil {
            terminateWith(.notAllowed, "notification permission not granted")
          }
          self.postNotification(req, center: center)
        }
      @unknown default:
        terminateWith(.notAllowed, "notification permission unavailable")
      }
    }
  }

  private func postNotification(_ req: SendRequest, center: UNUserNotificationCenter) {
    let built = buildRequest(req)
    if !built.replaces.isEmpty {
      center.removeDeliveredNotifications(withIdentifiers: built.replaces)
    }
    center.add(built.request) { error in
      if let nsErr = error as NSError? {
        if nsErr.domain == UNErrorDomain && nsErr.code == UNError.Code.notificationsNotAllowed.rawValue {
          terminateWith(.notAllowed, "notifications not allowed")
        }
        terminateWith(.error, "failed to schedule notification: \(nsErr.localizedDescription)")
      }
      terminateWith(.ok)
    }
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .list, .sound])
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    if let url = clickURL(response.notification.request.content.userInfo) {
      DispatchQueue.main.async {
        NSWorkspace.shared.open(url)
      }
    }
    completionHandler()
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
      NSApp.terminate(nil)
    }
  }
}

if CommandLine.arguments.count > 1 && CommandLine.arguments[1] == "--self-test" {
  runSelfTest(CommandLine.arguments)
}

switch parseArgs(CommandLine.arguments) {
case .failure(let err):
  terminateWith(.invalidArgs, err.message)
case .success(let mode):
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)
  let delegate = AppDelegate(mode: mode)
  app.delegate = delegate
  app.run()
}
