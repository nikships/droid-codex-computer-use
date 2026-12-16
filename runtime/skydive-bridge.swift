// skydive-bridge: drives OpenAI Skydive's launcher through macOS Accessibility
// so non-ChatGPT agents can hand it desktop tasks. Every command prints exactly
// one JSON object on stdout. Built by scripts/install.mjs with `xcrun swiftc`.
//
// Skydive has no public automation interface. Its launcher is a SwiftUI panel
// whose submit path reads the composer's own draft state, which only real key
// events update (setting AXValue or AXSelectedText changes the text view but
// not that state). So the task text is typed as keyboard events, guarded by a
// live focus check before every character, and Return is sent only after the
// field is verified to hold exactly the task.
import AppKit
import ApplicationServices
import Foundation
import Vision

let bundleID = "com.openai.sky.dive"
let launcherTitle = "Skydive Launcher"
let backdropTitle = "Skydive composer backdrop"

// MARK: - Output

var jsonOut: [String: Any] = [:]

func emit(_ object: [String: Any], code: Int32 = 0) -> Never {
  let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
  exit(code)
}

struct BridgeError: Error {
  let code: String
  let message: String
}

func failure(_ error: BridgeError, extra: [String: Any] = [:]) -> Never {
  var out = extra
  out["ok"] = false
  out["status"] = "error"
  out["error"] = ["code": error.code, "message": error.message]
  emit(out, code: 1)
}

// MARK: - Accessibility helpers

func attr(_ e: AXUIElement, _ a: String) -> AnyObject? {
  var value: AnyObject?
  return AXUIElementCopyAttributeValue(e, a as CFString, &value) == .success ? value : nil
}

func str(_ e: AXUIElement, _ a: String) -> String {
  guard let v = attr(e, a) else { return "" }
  if let s = v as? String { return s }
  if let n = v as? NSNumber { return n.stringValue }
  return ""
}

func children(_ e: AXUIElement) -> [AXUIElement] { (attr(e, "AXChildren") as? [AXUIElement]) ?? [] }

func walk(_ e: AXUIElement, depth: Int = 0, _ visit: (AXUIElement) -> Bool) {
  guard visit(e), depth < 24 else { return }
  for child in children(e) { walk(child, depth: depth + 1, visit) }
}

@discardableResult
func setAttr(_ e: AXUIElement, _ a: String, _ v: CFTypeRef) -> Bool {
  AXUIElementSetAttributeValue(e, a as CFString, v) == .success
}

@discardableResult
func press(_ e: AXUIElement) -> Bool { AXUIElementPerformAction(e, "AXPress" as CFString) == .success }

// MARK: - Skydive app

struct Skydive {
  let pid: pid_t
  let app: AXUIElement

  init(pid: pid_t) {
    self.pid = pid
    app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 3)
  }

  var alive: Bool { kill(pid, 0) == 0 }
  var windows: [AXUIElement] { (attr(app, "AXWindows") as? [AXUIElement]) ?? [] }
  var launcher: AXUIElement? { windows.first { str($0, "AXTitle") == launcherTitle } }

  func find(in root: AXUIElement?, _ match: (AXUIElement) -> Bool) -> AXUIElement? {
    guard let root else { return nil }
    var hit: AXUIElement?
    walk(root) { e in
      if hit == nil && match(e) { hit = e }
      return hit == nil
    }
    return hit
  }

  func button(_ description: String) -> AXUIElement? {
    find(in: launcher) { str($0, "AXRole") == "AXButton" && str($0, "AXDescription") == description }
  }

  var textArea: AXUIElement? {
    find(in: launcher) { str($0, "AXRole") == "AXTextArea" && str($0, "AXDescription") == "Instructions" }
      ?? find(in: launcher) { str($0, "AXRole") == "AXTextArea" }
  }

  var working: Bool { find(in: launcher) { str($0, "AXDescription") == "Working" } != nil }

  var staticTexts: [(description: String, value: String, help: String)] {
    var out: [(String, String, String)] = []
    if let launcher {
      walk(launcher) { e in
        if str(e, "AXRole") == "AXStaticText" {
          out.append((str(e, "AXDescription"), str(e, "AXValue"), str(e, "AXHelp")))
        }
        return true
      }
    }
    return out
  }

  func menuItem(_ menu: String, _ title: String) -> AXUIElement? {
    guard let bar = attr(app, "AXMenuBar") else { return nil }
    let barElement = bar as! AXUIElement
    guard let top = children(barElement).first(where: { str($0, "AXTitle") == menu }) else { return nil }
    var hit: AXUIElement?
    walk(top) { e in
      if hit == nil && str(e, "AXRole") == "AXMenuItem" && str(e, "AXTitle") == title { hit = e }
      return hit == nil
    }
    return hit
  }

  /// Whether a Skydive session is connected, read from the Session menu without pressing anything.
  var sessionActive: Bool? {
    guard let item = menuItem("Session", "Stop Skydive") else { return nil }
    return str(item, "AXEnabled") == "1"
  }

  var draft: String { textArea.map { str($0, "AXValue") } ?? "" }
  var frontmost: Bool { str(app, "AXFrontmost") == "1" }

  var instructionsFocused: Bool {
    guard frontmost, let focused = attr(app, "AXFocusedUIElement") else { return false }
    return str(focused as! AXUIElement, "AXDescription") == "Instructions"
  }

  func replaceDraft(_ text: String) {
    guard let field = textArea else { return }
    setAttr(field, "AXFocused", kCFBooleanTrue)
    var range = CFRange(location: 0, length: (str(field, "AXValue") as NSString).length)
    if let value = AXValueCreate(.cfRange, &range) { setAttr(field, "AXSelectedTextRange", value) }
    setAttr(field, "AXSelectedText", text as CFString)
  }

  /// Makes the launcher the key window with the Instructions field focused.
  func acquireFocus(timeout: TimeInterval = 2) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
      guard let window = launcher, let field = textArea else { return false }
      setAttr(app, "AXFrontmost", kCFBooleanTrue)
      AXUIElementPerformAction(window, "AXRaise" as CFString)
      setAttr(window, "AXMain", kCFBooleanTrue)
      setAttr(field, "AXFocused", kCFBooleanTrue)
      usleep(50_000)
      if instructionsFocused { return true }
    }
    return false
  }
}

func skydiveAppURL() -> URL? {
  if let explicit = ProcessInfo.processInfo.environment["SKYDIVE_APP_PATH"], !explicit.isEmpty {
    let url = URL(fileURLWithPath: explicit)
    return FileManager.default.fileExists(atPath: url.appendingPathComponent("Contents/MacOS/Skydive").path) ? url : nil
  }
  let codexHome = ProcessInfo.processInfo.environment["CODEX_HOME"].flatMap { $0.isEmpty ? nil : $0 }
    ?? (NSHomeDirectory() as NSString).appendingPathComponent(".codex")
  let managed = URL(fileURLWithPath: codexHome).appendingPathComponent("skydive/Skydive.app")
  if FileManager.default.fileExists(atPath: managed.appendingPathComponent("Contents/MacOS/Skydive").path) {
    return managed
  }
  return NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID)
}

func runningPid() -> pid_t? {
  NSRunningApplication.runningApplications(withBundleIdentifier: bundleID)
    .first { !$0.isTerminated && kill($0.processIdentifier, 0) == 0 }?.processIdentifier
}

func defaultsValue(_ key: String) -> String? {
  CFPreferencesAppSynchronize(bundleID as CFString)
  guard let value = CFPreferencesCopyAppValue(key as CFString, bundleID as CFString) else { return nil }
  if let s = value as? String { return s }
  if let n = value as? NSNumber { return n.stringValue }
  return String(describing: value)
}

func bundleVersion(_ url: URL) -> String? {
  Bundle(url: url)?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
}

@discardableResult
func run(_ path: String, _ args: [String], timeout: TimeInterval = 30) -> Int32 {
  let process = Process()
  process.executableURL = URL(fileURLWithPath: path)
  process.arguments = args
  process.standardOutput = FileHandle.nullDevice
  process.standardError = FileHandle.nullDevice
  do { try process.run() } catch { return -1 }
  let deadline = Date().addingTimeInterval(timeout)
  while process.isRunning && Date() < deadline { usleep(20_000) }
  if process.isRunning { process.terminate(); return -1 }
  return process.terminationStatus
}

/// Opens Skydive, or sends it a reopen event, which shows the launcher like a Dock click.
func openSkydive(_ url: URL) { run("/usr/bin/open", [url.path]) }

func wait(_ timeout: TimeInterval, interval: useconds_t = 100_000, _ condition: () -> Bool) -> Bool {
  let deadline = Date().addingTimeInterval(timeout)
  repeat {
    if condition() { return true }
    usleep(interval)
  } while Date() < deadline
  return condition()
}

// MARK: - Keyboard

func postKey(_ code: CGKeyCode, unicode: [UniChar]? = nil) {
  let source = CGEventSource(stateID: .hidSystemState)
  for down in [true, false] {
    guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { continue }
    // Never inherit modifiers the user is physically holding.
    event.flags = []
    if var units = unicode { event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units) }
    event.post(tap: .cghidEventTap)
  }
}

/// Types `text` into the Instructions field. Focus is re-checked before every
/// character so a window that steals focus never receives the task text.
func guardedType(_ sky: Skydive, _ text: String) -> Bool {
  for character in text {
    if !sky.instructionsFocused && !sky.acquireFocus() { return false }
    postKey(0, unicode: Array(String(character).utf16))
    usleep(2_000)
  }
  return true
}

// MARK: - Overlay notes

struct Note: Hashable {
  let text: String
  let key: String
}

func overlayWindowIDs(pid: pid_t) -> [CGWindowID] {
  guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else { return [] }
  return list.compactMap { info in
    guard (info[kCGWindowOwnerPID as String] as? Int32) == pid else { return nil }
    let name = info[kCGWindowName as String] as? String ?? ""
    guard name != launcherTitle && name != backdropTitle else { return nil }
    return (info[kCGWindowNumber as String] as? NSNumber).map { CGWindowID($0.uint32Value) }
  }
}

/// Flattens a transparent capture onto a solid background. Skydive draws some
/// notes as dark text on a light card and others as bare white text, so each
/// capture is recognized on both a black and a white background.
func flatten(_ image: CGImage, gray: CGFloat) -> CGImage? {
  guard let context = CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8,
                                bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
  let rect = CGRect(x: 0, y: 0, width: image.width, height: image.height)
  context.setFillColor(CGColor(gray: gray, alpha: 1))
  context.fill(rect)
  context.draw(image, in: rect)
  return context.makeImage()
}

func recognize(_ image: CGImage) -> [(text: String, box: CGRect)] {
  var out: [(String, CGRect)] = []
  for gray in [CGFloat(0), CGFloat(1)] {
    guard let flat = flatten(image, gray: gray) else { continue }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    try? VNImageRequestHandler(cgImage: flat).perform([request])
    for observation in request.results ?? [] {
      guard let candidate = observation.topCandidates(1).first, candidate.confidence >= 0.3 else { continue }
      let text = candidate.string.trimmingCharacters(in: .whitespaces)
      guard !text.isEmpty else { continue }
      if !out.contains(where: { $0.0 == text && $0.1.intersects(observation.boundingBox) }) {
        out.append((text, observation.boundingBox))
      }
    }
  }
  return out
}

/// Captures each Skydive overlay window and recognizes its text. Skydive draws
/// notes and annotations into these transparent windows; they carry no
/// accessibility text.
func readNotes(pid: pid_t, saveTo: String? = nil) -> (notes: [Note], images: [String]) {
  var notes: [Note] = []
  var images: [String] = []
  let dir = FileManager.default.temporaryDirectory.appendingPathComponent("skydive-bridge-\(getpid())")
  try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  defer { if saveTo == nil { try? FileManager.default.removeItem(at: dir) } }
  for (index, id) in overlayWindowIDs(pid: pid).enumerated() {
    let file = dir.appendingPathComponent("overlay-\(id).png")
    guard run("/usr/sbin/screencapture", ["-x", "-o", "-l", String(id), file.path]) == 0,
          let image = NSImage(contentsOf: file),
          let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else { continue }
    var found = false
    for item in recognize(cg) {
      let key = "\(id):\(Int(item.box.midX * 50)):\(Int(item.box.midY * 50)):\(item.text)"
      notes.append(Note(text: item.text, key: key))
      found = true
    }
    if found, let saveTo {
      let target = "\(saveTo)-\(index).png"
      try? FileManager.default.removeItem(atPath: target)
      if (try? FileManager.default.moveItem(atPath: file.path, toPath: target)) != nil { images.append(target) }
    }
  }
  if saveTo != nil { try? FileManager.default.removeItem(at: dir) }
  return (notes, images)
}

func screenshot(to path: String) -> String? {
  guard run("/usr/sbin/screencapture", ["-x", "-t", "jpg", path]) == 0 else { return nil }
  run("/usr/bin/sips", ["-Z", "1600", path])
  return FileManager.default.fileExists(atPath: path) ? path : nil
}

// MARK: - Locking

func acquireLock(timeout: TimeInterval) -> Int32? {
  let path = (NSTemporaryDirectory() as NSString).appendingPathComponent("skydive-bridge.lock")
  let fd = open(path, O_CREAT | O_RDWR, 0o600)
  guard fd >= 0 else { return nil }
  let deadline = Date().addingTimeInterval(timeout)
  while flock(fd, LOCK_EX | LOCK_NB) != 0 {
    if Date() >= deadline { close(fd); return nil }
    usleep(100_000)
  }
  return fd
}

// MARK: - Cancellation

var cancelled = false
var signalSources: [DispatchSourceSignal] = []
func installSignalHandlers() {
  for sig in [SIGTERM, SIGINT, SIGHUP] {
    signal(sig, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: sig, queue: .global())
    source.setEventHandler { cancelled = true }
    source.resume()
    signalSources.append(source)
  }
}

// MARK: - Arguments

var arguments = Array(CommandLine.arguments.dropFirst())
let command = arguments.isEmpty ? "status" : arguments.removeFirst()
var flags: [String: String] = [:]
var index = 0
while index < arguments.count {
  let arg = arguments[index]
  guard arg.hasPrefix("--") else { failure(BridgeError(code: "invalid_arguments", message: "Unexpected argument \(arg)")) }
  let key = String(arg.dropFirst(2))
  if ["keep-mic", "no-stop-on-timeout", "end-session", "no-screenshot", "no-restore-focus"].contains(key) {
    flags[key] = "1"
  } else {
    guard index + 1 < arguments.count else { failure(BridgeError(code: "invalid_arguments", message: "Missing value for \(arg)")) }
    flags[key] = arguments[index + 1]
    index += 1
  }
  index += 1
}

func number(_ key: String, _ fallback: Double, min: Double, max: Double) -> Double {
  guard let raw = flags[key] else { return fallback }
  guard let value = Double(raw), value.isFinite, value >= min, value <= max else {
    failure(BridgeError(code: "invalid_arguments", message: "--\(key) must be a number between \(Int(min)) and \(Int(max))."))
  }
  return value
}

// MARK: - Shared preflight

func baseStatus() -> [String: Any] {
  // Screen Recording is only needed to read Skydive's on-screen notes.
  var out: [String: Any] = ["accessibilityTrusted": AXIsProcessTrusted(),
                            "screenRecordingAllowed": CGPreflightScreenCaptureAccess()]
  let url = skydiveAppURL()
  out["installed"] = url != nil
  if let url {
    out["appPath"] = url.path
    out["version"] = bundleVersion(url) ?? NSNull()
  }
  out["setupComplete"] = defaultsValue("skydive.onboardingStep") == "complete"
  out["inputMode"] = defaultsValue("skydive.launcherInput") ?? NSNull()
  return out
}

func launcherState(_ sky: Skydive) -> [String: Any] {
  var out: [String: Any] = ["pid": Int(sky.pid), "launcherVisible": sky.launcher != nil]
  guard sky.launcher != nil else { return out }
  out["working"] = sky.working
  out["sessionActive"] = sky.sessionActive ?? NSNull()
  out["draft"] = sky.draft
  out["listening"] = sky.button("Mute microphone") != nil
  out["microphoneMuted"] = sky.button("Unmute microphone") != nil
  out["voiceStarting"] = sky.button("Cancel voice connection") != nil
  out["usagePaused"] = sky.button("Continue") != nil
  var messages: [String] = []
  for text in sky.staticTexts where !text.value.isEmpty && text.value != "Control computer" {
    messages.append(text.help.isEmpty ? text.value : "\(text.value) (\(text.help))")
  }
  out["messages"] = messages
  return out
}

func requireReady() -> (URL, [String: Any]) {
  let status = baseStatus()
  guard AXIsProcessTrusted() else {
    failure(BridgeError(code: "accessibility_denied",
      message: "This process is not trusted for Accessibility. Grant Accessibility to the app that runs Droid (System Settings > Privacy & Security > Accessibility)."), extra: status)
  }
  guard let url = skydiveAppURL() else {
    failure(BridgeError(code: "not_installed",
      message: "Skydive is not installed. Update the ChatGPT desktop app and open Skydive from its sidebar once."), extra: status)
  }
  guard status["setupComplete"] as? Bool == true else {
    failure(BridgeError(code: "setup_incomplete",
      message: "Skydive setup is not complete. Open Skydive from the ChatGPT app and finish its setup (permissions and shortcut)."), extra: status)
  }
  return (url, status)
}

/// Starts Skydive if needed and makes sure its launcher panel is on screen.
func ensureLauncher(_ url: URL) throws -> Skydive {
  if runningPid() == nil {
    openSkydive(url)
    guard wait(20, { runningPid() != nil }) else {
      throw BridgeError(code: "launch_failed", message: "Skydive did not start within 20 seconds.")
    }
  }
  guard let pid = runningPid() else { throw BridgeError(code: "launch_failed", message: "Skydive is not running.") }
  let sky = Skydive(pid: pid)
  if sky.launcher == nil || sky.textArea == nil {
    openSkydive(url)
    guard wait(10, { sky.launcher != nil && sky.textArea != nil }) else {
      throw BridgeError(code: "launcher_unavailable",
        message: "Skydive's launcher did not appear. Open Skydive once from ChatGPT and try again.")
    }
  }
  return sky
}

/// Mutes a live microphone so ambient speech cannot become instructions, and
/// clears a usage-limit pause that would hold the task before it connects.
func settleInputs(_ sky: Skydive, keepMic: Bool) -> [String] {
  var actions: [String] = []
  if sky.button("Cancel voice connection") != nil {
    _ = wait(15) { sky.button("Cancel voice connection") == nil }
  }
  if !keepMic, let mute = sky.button("Mute microphone"), press(mute) {
    _ = wait(2) { sky.button("Mute microphone") == nil }
    actions.append("muted microphone")
  }
  if let resume = sky.button("Continue"), press(resume) {
    _ = wait(3) { sky.button("Continue") == nil }
    actions.append("continued past usage pause")
  }
  return actions
}

func stopSkydive(_ sky: Skydive) -> Bool {
  if let button = sky.button("Stop Skydive"), sky.working || sky.sessionActive == true { press(button) }
  else if let item = sky.menuItem("Session", "Stop Skydive"), str(item, "AXEnabled") == "1" { press(item) }
  return wait(10) { !sky.working }
}

// MARK: - Commands

switch command {
case "status":
  var out = baseStatus()
  out["ok"] = true
  if let pid = runningPid() {
    out["running"] = true
    out.merge(launcherState(Skydive(pid: pid))) { _, new in new }
  } else {
    out["running"] = false
  }
  emit(out)

case "stop":
  let status = baseStatus()
  guard AXIsProcessTrusted() else {
    failure(BridgeError(code: "accessibility_denied", message: "This process is not trusted for Accessibility."), extra: status)
  }
  guard let pid = runningPid() else { emit(["ok": true, "status": "not_running", "stopped": false]) }
  let sky = Skydive(pid: pid)
  let wasWorking = sky.working
  let idle = stopSkydive(sky)
  emit(["ok": idle, "status": idle ? "stopped" : "still_working", "wasWorking": wasWorking, "stopped": idle])

case "notes":
  guard let pid = runningPid() else { emit(["ok": true, "running": false, "notes": []]) }
  emit(["ok": true, "running": true, "notes": readNotes(pid: pid).notes.map(\.text)])

case "run":
  guard let rawTask = flags["task"] else { failure(BridgeError(code: "invalid_arguments", message: "--task is required.")) }
  // Return submits, so line breaks become spaces.
  let task = rawTask.components(separatedBy: .newlines).map { $0.trimmingCharacters(in: .whitespaces) }
    .filter { !$0.isEmpty }.joined(separator: " ")
  guard !task.isEmpty else { failure(BridgeError(code: "invalid_arguments", message: "The task is empty.")) }
  guard task.count <= 4000 else { failure(BridgeError(code: "invalid_arguments", message: "The task is longer than 4000 characters.")) }
  let timeout = number("timeout", 300, min: 5, max: 3600)
  let startTimeout = number("start-timeout", 45, min: 5, max: 600)
  let settle = number("settle", 2.5, min: 0.5, max: 30)
  let noteWait = number("note-wait", 4, min: 0, max: 30)
  let artifactBase = flags["artifacts"]
  installSignalHandlers()

  let (url, status) = requireReady()
  guard let lock = acquireLock(timeout: 5) else {
    failure(BridgeError(code: "busy", message: "Another Skydive task from this bridge is still running."), extra: status)
  }
  defer { close(lock) }

  let started = Date()
  var out: [String: Any] = ["task": task, "version": status["version"] ?? NSNull(),
                            "screenRecordingAllowed": status["screenRecordingAllowed"] ?? NSNull()]
  let sky: Skydive
  do { sky = try ensureLauncher(url) } catch let error as BridgeError { failure(error, extra: out) } catch {
    failure(BridgeError(code: "launch_failed", message: "\(error)"), extra: out)
  }
  if sky.working {
    failure(BridgeError(code: "busy", message: "Skydive is already working on a task. Wait for it or call skydive_stop."), extra: out)
  }
  let previousApp = NSWorkspace.shared.frontmostApplication
  var actions = settleInputs(sky, keepMic: flags["keep-mic"] != nil)
  let baseline = Set(readNotes(pid: sky.pid).notes.map(\.key))

  // Type the task, verify the field, then submit. Retry once if anything
  // else typed into the field or focus could not be held.
  var typed = false
  for _ in 0..<2 where !typed && !cancelled {
    sky.replaceDraft("")
    guard sky.acquireFocus(timeout: 3) else { continue }
    if guardedType(sky, task) && wait(2, interval: 50_000, { sky.draft == task }) && sky.acquireFocus() {
      postKey(36)
      typed = true
    }
  }
  if !typed {
    sky.replaceDraft("")
    if cancelled { emit(["ok": false, "status": "cancelled", "task": task]) }
    failure(BridgeError(code: "typing_failed",
      message: "Could not type the task into Skydive's launcher while it held focus. Another window may be taking focus."), extra: out)
  }
  let submitted = Date()

  // Accepted once the draft clears or the Working indicator appears. A usage
  // pause can appear between submit and connection; continue past it.
  let accepted = wait(startTimeout, interval: 100_000) {
    if let resume = sky.button("Continue"), press(resume) { actions.append("continued past usage pause") }
    return cancelled || !sky.alive || sky.working || sky.draft.isEmpty
  }
  if !sky.alive { failure(BridgeError(code: "skydive_exited", message: "Skydive quit before accepting the task."), extra: out) }
  if !accepted {
    sky.replaceDraft("")
    out["launcher"] = launcherState(sky)
    failure(BridgeError(code: "not_accepted",
      message: "Skydive did not accept the task within \(Int(startTimeout)) seconds. Check its launcher for a usage or permission notice."), extra: out)
  }
  out["acceptedMs"] = Int(Date().timeIntervalSince(submitted) * 1000)

  // Done once Working has been absent for `settle` seconds. Skydive shows
  // Working for the whole task, including review pauses.
  var messages: [String] = []
  var outcome = "completed"
  var idleSince: Date? = nil
  let deadline = submitted.addingTimeInterval(timeout)
  while true {
    if cancelled { outcome = "cancelled"; break }
    if !sky.alive { outcome = "skydive_exited"; break }
    if Date() >= deadline { outcome = "timeout"; break }
    if let resume = sky.button("Continue"), press(resume) { actions.append("continued past usage pause") }
    for text in sky.staticTexts where !text.value.isEmpty && text.value != "Control computer" && text.description != "Usage" {
      if !messages.contains(text.value) { messages.append(text.value) }
    }
    if sky.working {
      idleSince = nil
    } else {
      idleSince = idleSince ?? Date()
      if Date().timeIntervalSince(idleSince!) >= settle { break }
    }
    usleep(250_000)
  }
  out["durationMs"] = Int(Date().timeIntervalSince(submitted) * 1000)
  out["totalMs"] = Int(Date().timeIntervalSince(started) * 1000)

  if outcome == "timeout" || outcome == "cancelled" {
    if flags["no-stop-on-timeout"] == nil || outcome == "cancelled" {
      out["stopped"] = stopSkydive(sky)
    }
  } else if outcome == "completed" && flags["end-session"] != nil && sky.sessionActive == true {
    out["sessionEnded"] = stopSkydive(sky)
  }

  if sky.alive {
    // A reply note can fade in a moment after Working clears. Keep reading
    // until new notes show up and stop changing, or the note wait runs out.
    func fresh(_ notes: [Note]) -> [String] {
      var seen = Set<String>()
      return notes.filter { !baseline.contains($0.key) }.map(\.text).filter { seen.insert($0).inserted }
    }
    var read = readNotes(pid: sky.pid)
    if outcome == "completed" {
      let noteDeadline = Date().addingTimeInterval(noteWait)
      var previous = fresh(read.notes)
      while Date() < noteDeadline && !cancelled {
        usleep(500_000)
        read = readNotes(pid: sky.pid)
        let current = fresh(read.notes)
        if !current.isEmpty && current == previous { break }
        previous = current
      }
    }
    if let artifactBase { read = readNotes(pid: sky.pid, saveTo: "\(artifactBase)-overlay") }
    out["notes"] = fresh(read.notes)
    out["visibleNotes"] = read.notes.map(\.text)
    out["overlayImages"] = read.images
    out["launcher"] = launcherState(sky)
  }
  if let artifactBase, flags["no-screenshot"] == nil, let shot = screenshot(to: "\(artifactBase)-screen.jpg") {
    out["screenshot"] = shot
  }
  // Typing the task leaves Skydive's launcher frontmost. When the task did not
  // move focus elsewhere, hand it back to the app that had it (usually the
  // terminal running the agent).
  if flags["no-restore-focus"] == nil, sky.alive, sky.frontmost, let previousApp,
     previousApp.bundleIdentifier != bundleID, !previousApp.isTerminated {
    if setAttr(AXUIElementCreateApplication(previousApp.processIdentifier), "AXFrontmost", kCFBooleanTrue) {
      out["restoredFocusTo"] = previousApp.localizedName ?? previousApp.bundleIdentifier ?? NSNull()
    }
  }
  out["launcherMessages"] = messages
  out["actions"] = actions
  out["status"] = outcome
  out["ok"] = outcome == "completed"
  if outcome == "skydive_exited" { out["error"] = ["code": "skydive_exited", "message": "Skydive quit while working."] }
  if outcome == "timeout" { out["error"] = ["code": "timeout", "message": "Skydive was still working after \(Int(timeout)) seconds."] }
  emit(out, code: outcome == "completed" ? 0 : 1)

default:
  failure(BridgeError(code: "invalid_arguments", message: "Unknown command \(command). Use status, run, stop, or notes."))
}
