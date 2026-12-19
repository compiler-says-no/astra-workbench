import Foundation
import AppKit
import ApplicationServices

// 输出当前前台应用的辅助功能控件树（JSON），供 Skydive 模式做精确定位。
// 用法：astra-ax [最多元素数]

let rawArgs = Array(CommandLine.arguments.dropFirst())
func argValue(_ name: String) -> String? {
    if let i = rawArgs.firstIndex(of: name), i + 1 < rawArgs.count { return rawArgs[i + 1] }
    return nil
}
let actionMode: String = {
    if rawArgs.contains("--list-apps") { return "list-apps" }
    if rawArgs.contains("--status") { return "status" }
    if rawArgs.contains("--activate") { return "activate" }
    if rawArgs.contains("--key") { return "key" }
    if rawArgs.contains("--scroll") { return "scroll" }
    if rawArgs.contains("--bg-click") { return "bg-click" }
    if rawArgs.contains("--bg-drag") { return "bg-drag" }
    if rawArgs.contains("--windows") { return "windows" }
    if rawArgs.contains("--press") { return "press" }
    if rawArgs.contains("--focus") { return "focus" }
    if rawArgs.contains("--set-value") { return "set-value" }
    if rawArgs.contains("--geometry") { return "geometry" }
    return "dump"
}()
let maxNodes: Int = {
    if let first = rawArgs.first, !first.hasPrefix("--"), let n = Int(first) { return max(20, min(600, n)) }
    return 160
}()

func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
    var v: AnyObject?
    let err = AXUIElementCopyAttributeValue(el, name as CFString, &v)
    return err == .success ? v : nil
}

func asString(_ v: AnyObject?) -> String {
    if v == nil { return "" }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    if let a = v as? NSAttributedString { return a.string }
    return ""
}

func frameOf(_ el: AXUIElement) -> (Double, Double, Double, Double)? {
    guard let pv = attr(el, kAXPositionAttribute), let sv = attr(el, kAXSizeAttribute) else { return nil }
    if CFGetTypeID(pv) != AXValueGetTypeID() || CFGetTypeID(sv) != AXValueGetTypeID() { return nil }
    var p = CGPoint.zero
    var s = CGSize.zero
    AXValueGetValue(pv as! AXValue, .cgPoint, &p)
    AXValueGetValue(sv as! AXValue, .cgSize, &s)
    return (Double(p.x), Double(p.y), Double(s.width), Double(s.height))
}

let interestingRoles: Set<String> = [
    "AXButton", "AXTextField", "AXTextArea", "AXSearchField", "AXLink", "AXCheckBox", "AXRadioButton",
    "AXPopUpButton", "AXComboBox", "AXMenuItem", "AXMenuButton", "AXTab", "AXSlider", "AXIncrementor",
    "AXToggle", "AXToolbar", "AXStaticText", "AXCell", "AXRow", "AXOutline", "AXList", "AXTable",
]

let interactiveRoles: Set<String> = [
    "AXButton", "AXTextField", "AXTextArea", "AXSearchField", "AXLink", "AXCheckBox", "AXRadioButton",
    "AXPopUpButton", "AXComboBox", "AXMenuItem", "AXMenuButton", "AXTab", "AXSlider", "AXIncrementor", "AXToggle",
]

func shortRole(_ r: String) -> String {
    return r.hasPrefix("AX") ? String(r.dropFirst(2)) : r
}

var interactiveElements: [[String: Any]] = []
var staticElements: [[String: Any]] = []
var elements: [[String: Any]] = []
var visited = 0
var staticCount = 0
var seenElementKeys = Set<String>()

func walk(_ el: AXUIElement, depth: Int) {
    if depth > 22 || visited >= 3500 || staticCount >= 45 { return }
    visited += 1
    let role = asString(attr(el, kAXRoleAttribute))
    if role == "AXMenuBar" || role == "AXMenuBarItem" { return }
    let subrole = asString(attr(el, kAXSubroleAttribute))
    let title = asString(attr(el, kAXTitleAttribute)).trimmingCharacters(in: .whitespacesAndNewlines)
    let desc = asString(attr(el, kAXDescriptionAttribute)).trimmingCharacters(in: .whitespacesAndNewlines)
    let value = asString(attr(el, kAXValueAttribute)).trimmingCharacters(in: .whitespacesAndNewlines)
    let ident = asString(attr(el, kAXIdentifierAttribute)).trimmingCharacters(in: .whitespacesAndNewlines)
    let placeholder = asString(attr(el, "AXPlaceholderValue")).trimmingCharacters(in: .whitespacesAndNewlines)

    let roleOk = interestingRoles.contains(role)
    let isStatic = role == "AXStaticText" || role == "AXCell" || role == "AXRow" || role == "AXOutline" || role == "AXList" || role == "AXTable"
    let hasText = !(title.isEmpty && desc.isEmpty && value.isEmpty && placeholder.isEmpty)
    if roleOk && hasText {
        if !(isStatic && staticCount >= 35) {
            if let f = frameOf(el) {
                if f.2 >= 4 && f.3 >= 4 && f.2 < 6000 && f.3 < 6000 {
                    let x = Int(f.0.rounded()), y = Int(f.1.rounded()), w = Int(f.2.rounded()), h = Int(f.3.rounded())
                    let key = "\(role)|\(title.prefix(60))|\(desc.prefix(50))|\(value.prefix(50))|\(x)|\(y)|\(w)|\(h)"
                    if !seenElementKeys.contains(key) {
                        seenElementKeys.insert(key)
                        var item: [String: Any] = [
                            "role": shortRole(role),
                            "title": String(title.prefix(70)),
                            "x": x, "y": y, "w": w, "h": h,
                            "interactive": interactiveRoles.contains(role),
                        ]
                        if !value.isEmpty && value != title { item["value"] = String(value.prefix(120)) }
                        if !desc.isEmpty && desc != title { item["desc"] = String(desc.prefix(70)) }
                        if !ident.isEmpty { item["id"] = String(ident.prefix(40)) }
                        if !subrole.isEmpty { item["subrole"] = shortRole(subrole) }
                        if !placeholder.isEmpty { item["placeholder"] = String(placeholder.prefix(70)) }
                        if let en = attr(el, kAXEnabledAttribute) as? NSNumber { item["enabled"] = en.boolValue }
                        if let fo = attr(el, kAXFocusedAttribute) as? NSNumber { item["focused"] = fo.boolValue }
                        if interactiveRoles.contains(role) {
                            var settable: DarwinBoolean = false
                            AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable)
                            let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"]
                            if textRoles.contains(role) || settable.boolValue { item["editable"] = true }
                        }
                        if isStatic { staticElements.append(item); staticCount += 1 }
                        else { interactiveElements.append(item) }
                    }
                }
            }
        }
    }

    if let children = attr(el, kAXChildrenAttribute) as? [AXUIElement] {
        for c in children {
            walk(c, depth: depth + 1)
            if visited >= 3500 { return }
        }
    }
}

func combinedElements() -> [[String: Any]] {
    let interactive = Array(interactiveElements.prefix(maxNodes))
    let remain = max(0, maxNodes - interactive.count)
    return interactive + Array(staticElements.prefix(remain))
}

var appName = ""
var bundleId = ""
var pid: pid_t = 0
if let front = NSWorkspace.shared.frontmostApplication {
    appName = front.localizedName ?? ""
    bundleId = front.bundleIdentifier ?? ""
    pid = front.processIdentifier
}

// 指定目标应用（不切换前台）：--pid 123 或 --app "Calculator"
if let pidArg = argValue("--pid"), let want = Int(pidArg), want > 0, let a = NSRunningApplication(processIdentifier: pid_t(want)) {
    pid = a.processIdentifier
    appName = a.localizedName ?? appName
    bundleId = a.bundleIdentifier ?? bundleId
} else if let appArg = argValue("--app"), !appArg.isEmpty {
    let q = appArg.lowercased()
    let all = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular && $0.processIdentifier > 0 }
    if let hit = all.first(where: { ($0.localizedName ?? "").lowercased() == q || ($0.bundleIdentifier ?? "").lowercased() == q })
        ?? all.first(where: { ($0.localizedName ?? "").lowercased().contains(q) || ($0.bundleIdentifier ?? "").lowercased().contains(q) }) {
        pid = hit.processIdentifier
        appName = hit.localizedName ?? ""
        bundleId = hit.bundleIdentifier ?? ""
    } else {
        emit(["ok": false, "error": "app-not-running", "app": appArg, "apps": all.compactMap { $0.localizedName }.sorted()])
        exit(0)
    }
}

if pid == 0 {
    let sysWide = AXUIElementCreateSystemWide()
    if let focused = attr(sysWide, kAXFocusedApplicationAttribute) {
        // 兜底：取当前聚焦应用
        let el = focused as! AXUIElement
        var p: pid_t = 0
        if AXUIElementGetPid(el, &p) == .success && p > 0 {
            pid = p
            if let a = NSRunningApplication(processIdentifier: p) {
                appName = a.localizedName ?? appName
                bundleId = a.bundleIdentifier ?? bundleId
            }
        }
    }
}

func cgWindowFor(_ targetPid: pid_t) -> (Int, [String: Int])? {
    let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else { return nil }
    var bestId = 0
    var bestArea = 0.0
    var bestBounds: [String: Int]? = nil
    for w in list {
        guard let owner = w[kCGWindowOwnerPID as String] as? Int, owner == Int(targetPid) else { continue }
        let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 0 { continue }
        guard let b = w[kCGWindowBounds as String] as? [String: Any],
              let x = (b["X"] as? NSNumber)?.doubleValue,
              let y = (b["Y"] as? NSNumber)?.doubleValue,
              let ww = (b["Width"] as? NSNumber)?.doubleValue,
              let hh = (b["Height"] as? NSNumber)?.doubleValue, ww >= 80, hh >= 80 else { continue }
        let area = ww * hh
        if area > bestArea {
            bestArea = area
            bestId = (w[kCGWindowNumber as String] as? Int) ?? 0
            bestBounds = ["x": Int(x.rounded()), "y": Int(y.rounded()), "w": Int(ww.rounded()), "h": Int(hh.rounded())]
        }
    }
    if bestId > 0, let bb = bestBounds { return (bestId, bb) }
    return nil
}

func allWindowsFor(_ targetPid: pid_t) -> [[String: Any]] {
    let opts: CGWindowListOption = [.optionAll, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else { return [] }
    var out: [[String: Any]] = []
    for w in list {
        guard let owner = w[kCGWindowOwnerPID as String] as? Int, owner == Int(targetPid) else { continue }
        let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 0 { continue }
        guard let b = w[kCGWindowBounds as String] as? [String: Any],
              let x = (b["X"] as? NSNumber)?.doubleValue,
              let y = (b["Y"] as? NSNumber)?.doubleValue,
              let ww = (b["Width"] as? NSNumber)?.doubleValue,
              let hh = (b["Height"] as? NSNumber)?.doubleValue, ww >= 80, hh >= 80 else { continue }
        let wid = (w[kCGWindowNumber as String] as? Int) ?? 0
        if wid <= 0 { continue }
        let onscreen = (w[kCGWindowIsOnscreen as String] as? NSNumber)?.boolValue ?? false
        let title = (w[kCGWindowName as String] as? String) ?? ""
        let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
        if alpha <= 0.01 { continue }
        out.append([
            "id": wid, "title": title,
            "x": Int(x.rounded()), "y": Int(y.rounded()), "w": Int(ww.rounded()), "h": Int(hh.rounded()),
            "onscreen": onscreen, "area": ww * hh,
        ])
    }
    return out.sorted {
        let a1 = ($0["onscreen"] as? Bool) ?? false
        let a2 = ($1["onscreen"] as? Bool) ?? false
        if a1 != a2 { return a1 }
        return (($0["area"] as? Double) ?? 0) > (($1["area"] as? Double) ?? 0)
    }
}

func selectWindow(_ targetPid: pid_t, _ selector: String?) -> ([[String: Any]], [String: Any]?) {
    let wins = allWindowsFor(targetPid)
    guard let sel = selector, !sel.isEmpty, sel.lowercased() != "auto" else {
        if let first = wins.first { return (wins, first) }
        return (wins, nil)
    }
    if let id = Int(sel), let hit = wins.first(where: { ($0["id"] as? Int) == id }) {
        return (wins, hit)
    }
    if let idx = Int(sel), idx >= 0, idx < wins.count {
        return (wins, wins[idx])
    }
    let q = sel.lowercased()
    if let hit = wins.first(where: { String($0["title"] as? String ?? "").lowercased().contains(q) }) {
        return (wins, hit)
    }
    return (wins, nil)
}

func screenList() -> [[String: Int]] {
    return NSScreen.screens.map { sc in
        ["x": Int(sc.frame.origin.x.rounded()), "y": Int(sc.frame.origin.y.rounded()), "w": Int(sc.frame.size.width.rounded()), "h": Int(sc.frame.size.height.rounded()), "scale": Int((sc.backingScaleFactor * 100).rounded())]
    }
}

func runningAppList() -> [[String: Any]] {
    return NSWorkspace.shared.runningApplications
        .filter { $0.activationPolicy == .regular && $0.processIdentifier > 0 }
        .compactMap { a -> [String: Any]? in
            var item: [String: Any] = [
                "name": a.localizedName ?? "",
                "bundleId": a.bundleIdentifier ?? "",
                "pid": Int(a.processIdentifier),
                "active": a.isActive,
            ]
            if let (wid, b) = cgWindowFor(a.processIdentifier) {
                item["windowId"] = wid
                item["window"] = b
            }
            return item
        }
        .sorted { ($0["name"] as? String ?? "") < ($1["name"] as? String ?? "") }
}

var screenPts: [String: Int] = [:]
if let primary = NSScreen.screens.first {
    screenPts = ["w": Int(primary.frame.width.rounded()), "h": Int(primary.frame.height.rounded())]
}

if actionMode == "status" {
    emit([
        "ok": true,
        "platform": "macos",
        "trusted": AXIsProcessTrusted(),
        "screenRecording": CGPreflightScreenCaptureAccess(),
        "screen": screenPts,
        "screens": screenList(),
        "frontApp": appName,
        "frontPid": Int(pid),
    ])
    exit(0)
}

if actionMode == "list-apps" {
    emit(["ok": true, "apps": runningAppList()])
    exit(0)
}

/* -------------------- 静默操作：不移动真实指针的 AX 动作 -------------------- */

func axActions(_ el: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(el, &names) == .success else { return [] }
    return (names as? [String]) ?? []
}

func collectContaining(_ el: AXUIElement, _ p: CGPoint, _ depth: Int, _ out: inout [(AXUIElement, String, String, Double, Bool)]) {
    if depth > 26 || out.count > 4000 { return }
    let role = asString(attr(el, kAXRoleAttribute))
    if role == "AXMenuBar" || role == "AXMenuBarItem" { return }
    if let f = frameOf(el), f.2 >= 2, f.3 >= 2 {
        if p.x >= f.0, p.x <= f.0 + f.2, p.y >= f.1, p.y <= f.1 + f.3 {
            let title = asString(attr(el, kAXTitleAttribute))
            let pressable = axActions(el).contains(kAXPressAction as String)
            out.append((el, role, title, f.2 * f.3, pressable))
        }
    }
    if let children = attr(el, kAXChildrenAttribute) as? [AXUIElement] {
        for c in children { collectContaining(c, p, depth + 1, &out) }
    }
}

func emit(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []), let json = String(data: data, encoding: .utf8) {
        print(json)
    } else {
        print("{\"ok\":false}")
    }
}

func pointArg() -> CGPoint? {
    guard let xs = argValue("--press") ?? argValue("--focus") else { return nil }
    // 坐标格式：--press "x,y"，统一用逗号
    let parts = xs.split(separator: ",")
    if parts.count == 2, let px = Double(parts[0]), let py = Double(parts[1]) { return CGPoint(x: px, y: py) }
    return nil
}

if actionMode == "windows" {
    if pid == 0 { emit(["ok": false, "error": "no-target-app"]); exit(0) }
    emit(["ok": true, "app": appName, "pid": Int(pid), "windows": allWindowsFor(pid), "screens": screenList()])
    exit(0)
}

if actionMode == "bg-click" || actionMode == "bg-drag" {
    if pid == 0 { emit(["ok": false, "error": "no-target-app"]); exit(0) }
    if actionMode == "bg-click" {
        let xs = argValue("--bg-click") ?? ""
        let parts = xs.split(separator: ",")
        if parts.count != 2 || Double(parts[0]) == nil || Double(parts[1]) == nil { emit(["ok": false, "error": "bad-point"]); exit(0) }
        let p = CGPoint(x: Double(parts[0])!, y: Double(parts[1])!)
        let buttonName = (argValue("--button") ?? "left").lowercased()
        let count = max(1, min(3, Int(argValue("--count") ?? "1") ?? 1))
        let mouseButton: CGMouseButton = buttonName == "right" ? .right : (buttonName == "middle" ? .center : .left)
        let downType: CGEventType = buttonName == "right" ? .rightMouseDown : (buttonName == "middle" ? .otherMouseDown : .leftMouseDown)
        let upType: CGEventType = buttonName == "right" ? .rightMouseUp : (buttonName == "middle" ? .otherMouseUp : .leftMouseUp)
        for idx in 1...count {
            if let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: p, mouseButton: mouseButton) {
                down.setIntegerValueField(.mouseEventClickState, value: Int64(idx))
                down.setIntegerValueField(.mouseEventButtonNumber, value: Int64(mouseButton.rawValue))
                down.postToPid(pid)
            }
            usleep(25000)
            if let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: p, mouseButton: mouseButton) {
                up.setIntegerValueField(.mouseEventClickState, value: Int64(idx))
                up.setIntegerValueField(.mouseEventButtonNumber, value: Int64(mouseButton.rawValue))
                up.postToPid(pid)
            }
            usleep(45000)
        }
        emit(["ok": true, "method": "bg-click", "button": buttonName, "count": count, "pid": Int(pid)])
        exit(0)
    }
    let xs = argValue("--bg-drag") ?? ""
    let parts = xs.split(separator: ",")
    if parts.count != 4 || parts.map({ Double($0) }).contains(where: { $0 == nil }) { emit(["ok": false, "error": "bad-drag-points"]); exit(0) }
    let vals = parts.map { Double($0)! }
    let from = CGPoint(x: vals[0], y: vals[1])
    let to = CGPoint(x: vals[2], y: vals[3])
    if let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: from, mouseButton: .left) { down.postToPid(pid) }
    usleep(40000)
    let steps = 14
    for i in 1...steps {
        let t = Double(i) / Double(steps)
        let p = CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t)
        if let drag = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left) { drag.postToPid(pid) }
        usleep(16000)
    }
    if let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: to, mouseButton: .left) { up.postToPid(pid) }
    emit(["ok": true, "method": "bg-drag", "pid": Int(pid)])
    exit(0)
}

if actionMode == "press" || actionMode == "focus" {
    if pid == 0 { emit(["ok": false, "error": "no-frontmost-app"]); exit(0) }
    let appEl = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appEl, 2.0)
    guard let p = pointArg() else { emit(["ok": false, "error": "bad-point"]); exit(0) }
    var found: [(AXUIElement, String, String, Double, Bool)] = []
    collectContaining(appEl, p, 0, &found)
    // 优先：可 AXPress 的最小元素；其次：可聚焦的最小元素
    let pressable = found.filter { $0.4 }.sorted { $0.3 < $1.3 }
    let anyEl = found.sorted { $0.3 < $1.3 }
    let target = pressable.first ?? anyEl.first
    if let t = target {
        let (el, role, title, _, canPress) = t
        if actionMode == "press" && canPress {
            let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
            if err == .success {
                emit(["ok": true, "method": "press", "role": shortRole(role), "title": String(title.prefix(60))])
                exit(0)
            }
        }
        // 聚焦（输入框 / 无法 press 的元素）
        let setFocus = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        if setFocus == .success {
            emit(["ok": true, "method": "focus", "role": shortRole(role), "title": String(title.prefix(60))])
            exit(0)
        }
        emit(["ok": false, "error": "ax-action-failed", "role": shortRole(role), "title": String(title.prefix(60))])
        exit(0)
    }
    emit(["ok": false, "error": "no-element-at-point"])
    exit(0)
}

func collectEditableAt(_ el: AXUIElement, _ p: CGPoint, _ depth: Int, _ out: inout [(AXUIElement, String, Double)]) {
    if depth > 26 || out.count > 2000 { return }
    let role = asString(attr(el, kAXRoleAttribute))
    if let f = frameOf(el), f.2 >= 4, f.3 >= 4, p.x >= f.0, p.x <= f.0 + f.2, p.y >= f.1, p.y <= f.1 + f.3 {
        let editableRoles: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXIncrementor"]
        if editableRoles.contains(role) {
            var settable: DarwinBoolean = false
            AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable)
            if settable.boolValue { out.append((el, role, f.2 * f.3)) }
        }
    }
    if let children = attr(el, kAXChildrenAttribute) as? [AXUIElement] {
        for c in children { collectEditableAt(c, p, depth + 1, &out) }
    }
}

if actionMode == "set-value" {
    if pid == 0 { emit(["ok": false, "error": "no-target-app"]); exit(0) }
    let appEl = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appEl, 2.0)
    let text = argValue("--set-value") ?? ""
    if let at = argValue("--at") {
        let parts = at.split(separator: ",")
        if parts.count == 2, let px = Double(parts[0]), let py = Double(parts[1]) {
            var found: [(AXUIElement, String, Double)] = []
            collectEditableAt(appEl, CGPoint(x: px, y: py), 0, &found)
            if let hit = found.sorted(by: { $0.2 < $1.2 }).first {
                let (el, role, _) = hit
                let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, text as CFTypeRef)
                emit(["ok": err == .success, "method": "set-value-at", "role": shortRole(role), "error": err == .success ? "" : "set-value-failed"])
                exit(0)
            }
            emit(["ok": false, "error": "no-editable-at-point"])
            exit(0)
        }
    }
    if let focused = attr(appEl, kAXFocusedUIElementAttribute) {
        let el = focused as! AXUIElement
        let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, text as CFTypeRef)
        let role = asString(attr(el, kAXRoleAttribute))
        emit(["ok": err == .success, "method": "set-value", "role": shortRole(role), "error": err == .success ? "" : "set-value-failed"])
        exit(0)
    }
    emit(["ok": false, "error": "no-focused-element"])
    exit(0)
}

if actionMode == "activate" {
    if pid == 0 { emit(["ok": false, "error": "no-target-app"]); exit(0) }
    if let a = NSRunningApplication(processIdentifier: pid) {
        let ok = a.activate(options: [.activateAllWindows])
        emit(["ok": ok, "method": "activate", "app": appName, "pid": Int(pid), "error": ok ? "" : "activate-failed"])
    } else {
        emit(["ok": false, "error": "app-not-found"])
    }
    exit(0)
}

func keyCodeFor(_ raw: String) -> CGKeyCode? {
    let map: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
        "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39,
        "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
        "backspace": 51, "delete": 117, "forwarddelete": 117, "escape": 53, "esc": 53,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100,
        "f9": 101, "f10": 109, "f11": 103, "f12": 111,
        "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
        "left": 123, "right": 124, "down": 125, "up": 126,
    ]
    return map[raw.lowercased()]
}

if actionMode == "key" {
    if pid == 0 { emit(["ok": false, "error": "no-target-app"]); exit(0) }
    let spec = argValue("--key") ?? ""
    let parts = spec.split(separator: "+").map { String($0).trimmingCharacters(in: .whitespaces).lowercased() }
    guard let keyName = parts.last, let code = keyCodeFor(keyName) else {
        emit(["ok": false, "error": "unknown-key", "key": spec])
        exit(0)
    }
    var flags: CGEventFlags = []
    for m in parts.dropLast() {
        if m == "cmd" || m == "command" || m == "meta" { flags.insert(.maskCommand) }
        else if m == "ctrl" || m == "control" { flags.insert(.maskControl) }
        else if m == "shift" { flags.insert(.maskShift) }
        else if m == "alt" || m == "opt" || m == "option" { flags.insert(.maskAlternate) }
    }
    if let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
       let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) {
        down.flags = flags
        up.flags = flags
        down.postToPid(pid)
        usleep(15000)
        up.postToPid(pid)
        emit(["ok": true, "method": "post-key", "key": spec, "pid": Int(pid)])
        exit(0)
    }
    emit(["ok": false, "error": "key-event-create-failed"])
    exit(0)
}

if actionMode == "scroll" {
    if pid == 0 { emit(["ok": false, "error": "no-target-app"]); exit(0) }
    let dir = (argValue("--scroll") ?? "down").lowercased()
    let amount = max(1, min(50, Int(argValue("--amount") ?? "3") ?? 3))
    let step = 4
    var dy = 0
    var dx = 0
    if dir == "up" { dy = step * amount }
    else if dir == "down" { dy = -step * amount }
    else if dir == "left" { dx = step * amount }
    else if dir == "right" { dx = -step * amount }
    for _ in 0..<amount {
        if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 1, wheel1: Int32(dy / amount), wheel2: Int32(dx / amount), wheel3: 0) {
            ev.postToPid(pid)
        }
        usleep(25000)
    }
    emit(["ok": true, "method": "post-scroll", "direction": dir, "amount": amount, "pid": Int(pid)])
    exit(0)
}

if actionMode == "geometry" {
    var sc: [String: Int] = [:]
    if let primary = NSScreen.screens.first { sc = ["w": Int(primary.frame.width.rounded()), "h": Int(primary.frame.height.rounded())] }
    var win: [String: Int]? = nil
    var windowId = 0
    let frontPid = Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0)
    var winsList: [[String: Any]] = []
    if pid > 0 {
        let (wl, selected) = selectWindow(pid, argValue("--window"))
        winsList = wl
        if let sel = selected {
            windowId = (sel["id"] as? Int) ?? 0
            win = ["x": sel["x"] as? Int ?? 0, "y": sel["y"] as? Int ?? 0, "w": sel["w"] as? Int ?? 0, "h": sel["h"] as? Int ?? 0]
        }
        if win == nil {
            let appEl = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(appEl, 1.5)
            if let w = attr(appEl, kAXFocusedWindowAttribute), let f = frameOf(w as! AXUIElement) {
                win = ["x": Int(f.0.rounded()), "y": Int(f.1.rounded()), "w": Int(f.2.rounded()), "h": Int(f.3.rounded())]
            }
        }
        if win == nil, let (wid, b) = cgWindowFor(pid) { win = b; windowId = wid }
        if windowId == 0, let (wid, _) = cgWindowFor(pid) { windowId = wid }
    }
    var isSelf = false
    if let sp = argValue("--self-pid"), let want = Int(sp) { isSelf = frontPid == want }
    emit(["app": appName, "bundleId": bundleId, "pid": Int(pid), "frontPid": frontPid, "active": frontPid == Int(pid), "self": isSelf, "trusted": AXIsProcessTrusted(), "screen": sc, "screens": screenList(), "window": win as Any, "windowId": windowId, "windows": winsList])
    exit(0)
}

let windowSelector = argValue("--window")
var winsList: [[String: Any]] = []
var selectedWin: [String: Any]? = nil
if pid > 0 {
    let pair = selectWindow(pid, windowSelector)
    winsList = pair.0
    selectedWin = pair.1
    if let sel = windowSelector, !sel.isEmpty, sel.lowercased() != "auto", selectedWin == nil {
        emit(["ok": false, "error": "window-not-found", "app": appName, "pid": Int(pid), "window": sel, "windows": winsList])
        exit(0)
    }
}

if pid > 0 {
    let appEl = AXUIElementCreateApplication(pid)
    // 某些应用设置超时，避免卡住
    AXUIElementSetMessagingTimeout(appEl, 3.0)
    walk(appEl, depth: 0)
}

elements = combinedElements()
// 指定了具体窗口时，只保留与该窗口相交的控件，避免多窗口控件混在一起
if let sel = selectedWin, let ws = windowSelector, !ws.isEmpty, ws.lowercased() != "auto" {
    if let wx = sel["x"] as? Int, let wy = sel["y"] as? Int, let ww = sel["w"] as? Int, let wh = sel["h"] as? Int {
        elements = elements.filter { el in
            let x = el["x"] as? Int ?? 0, y = el["y"] as? Int ?? 0, w = el["w"] as? Int ?? 0, h = el["h"] as? Int ?? 0
            return x + w >= wx && x <= wx + ww && y + h >= wy && y <= wy + wh
        }
    }
}

var screenInfo: [String: Int] = [:]
if let primary = NSScreen.screens.first {
    screenInfo = ["w": Int(primary.frame.width.rounded()), "h": Int(primary.frame.height.rounded())]
}
var windowFrame: [String: Int]? = nil
var windowId = 0
var active = false
if pid > 0 {
    if let sel = selectedWin {
        windowFrame = ["x": sel["x"] as? Int ?? 0, "y": sel["y"] as? Int ?? 0, "w": sel["w"] as? Int ?? 0, "h": sel["h"] as? Int ?? 0]
        windowId = (sel["id"] as? Int) ?? 0
    }
    if windowFrame == nil {
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 2.0)
        if let win = attr(appEl, kAXFocusedWindowAttribute), let f = frameOf(win as! AXUIElement) {
            windowFrame = ["x": Int(f.0.rounded()), "y": Int(f.1.rounded()), "w": Int(f.2.rounded()), "h": Int(f.3.rounded())]
        }
    }
    if let (wid, b) = cgWindowFor(pid) {
        if windowFrame == nil { windowFrame = b }
        if windowId == 0 { windowId = wid }
    }
    if let front = NSWorkspace.shared.frontmostApplication { active = front.processIdentifier == pid }
}
let out: [String: Any] = [
    "ok": pid > 0,
    "app": appName,
    "bundleId": bundleId,
    "pid": Int(pid),
    "active": active,
    "trusted": AXIsProcessTrusted(),
    "elements": elements,
    "screen": screenInfo,
    "screens": screenList(),
    "window": windowFrame as Any,
    "windowId": windowId,
    "windows": winsList,
]
if let data = try? JSONSerialization.data(withJSONObject: out, options: []),
   let json = String(data: data, encoding: .utf8) {
    print(json)
} else {
    print("{\"app\":\"\",\"trusted\":false,\"elements\":[]}")
}
