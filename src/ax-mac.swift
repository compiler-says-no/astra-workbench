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

func shortRole(_ r: String) -> String {
    return r.hasPrefix("AX") ? String(r.dropFirst(2)) : r
}

var elements: [[String: Any]] = []
var visited = 0
var staticCount = 0

func walk(_ el: AXUIElement, depth: Int) {
    if depth > 22 || visited >= 3000 || elements.count >= maxNodes { return }
    visited += 1
    let role = asString(attr(el, kAXRoleAttribute))
    if role == "AXMenuBar" || role == "AXMenuBarItem" { return }
    let subrole = asString(attr(el, kAXSubroleAttribute))
    let title = asString(attr(el, kAXTitleAttribute)).trimmingCharacters(in: .whitespacesAndNewlines)
    let desc = asString(attr(el, kAXDescriptionAttribute)).trimmingCharacters(in: .whitespacesAndNewlines)
    let value = asString(attr(el, kAXValueAttribute)).trimmingCharacters(in: .whitespacesAndNewlines)
    let ident = asString(attr(el, kAXIdentifierAttribute)).trimmingCharacters(in: .whitespacesAndNewlines)

    let roleOk = interestingRoles.contains(role)
    let isStatic = role == "AXStaticText" || role == "AXCell" || role == "AXRow" || role == "AXOutline" || role == "AXList" || role == "AXTable"
    let hasText = !(title.isEmpty && desc.isEmpty && value.isEmpty)
    if roleOk && hasText {
        if !(isStatic && staticCount >= 35) {
            if let f = frameOf(el) {
                if f.2 >= 4 && f.3 >= 4 && f.2 < 6000 && f.3 < 6000 {
                    var item: [String: Any] = [
                        "role": shortRole(role),
                        "title": String(title.prefix(70)),
                        "x": Int(f.0.rounded()),
                        "y": Int(f.1.rounded()),
                        "w": Int(f.2.rounded()),
                        "h": Int(f.3.rounded()),
                    ]
                    if !value.isEmpty && value != title { item["value"] = String(value.prefix(70)) }
                    if !desc.isEmpty && desc != title { item["desc"] = String(desc.prefix(70)) }
                    if !ident.isEmpty { item["id"] = String(ident.prefix(40)) }
                    if !subrole.isEmpty { item["subrole"] = shortRole(subrole) }
                    elements.append(item)
                    if isStatic { staticCount += 1 }
                }
            }
        }
    }

    if let children = attr(el, kAXChildrenAttribute) as? [AXUIElement] {
        for c in children {
            walk(c, depth: depth + 1)
            if elements.count >= maxNodes { return }
        }
    }
}

var appName = ""
var pid: pid_t = 0
if let front = NSWorkspace.shared.frontmostApplication {
    appName = front.localizedName ?? ""
    pid = front.processIdentifier
} else if let f = NSWorkspace.shared.frontmostApplication {
    appName = f.localizedName ?? ""
    pid = f.processIdentifier
}

if pid == 0 {
    let sysWide = AXUIElementCreateSystemWide()
    if let focused = attr(sysWide, kAXFocusedApplicationAttribute) {
        // 兜底：取当前聚焦应用
        let el = focused as! AXUIElement
        var p: pid_t = 0
        if AXUIElementGetPid(el, &p) == .success && p > 0 {
            pid = p
        }
    }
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
    guard let xs = argValue("--press") ?? argValue("--focus"), let x = Double(xs) else { return nil }
    // 坐标格式：--press "x,y" 或 --press x --press y（后者不支持），统一用逗号
    let parts = xs.split(separator: ",")
    if parts.count == 2, let px = Double(parts[0]), let py = Double(parts[1]) { return CGPoint(x: px, y: py) }
    _ = x
    return nil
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

if actionMode == "set-value" {
    if pid == 0 { emit(["ok": false, "error": "no-frontmost-app"]); exit(0) }
    let appEl = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appEl, 2.0)
    let text = argValue("--set-value") ?? ""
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

if actionMode == "geometry" {
    var sc: [String: Int] = [:]
    if let primary = NSScreen.screens.first { sc = ["w": Int(primary.frame.width.rounded()), "h": Int(primary.frame.height.rounded())] }
    var win: [String: Int]? = nil
    var appNm = ""
    var bundleId = ""
    var frontPid = 0
    if pid > 0 {
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, 1.5)
        if let w = attr(appEl, kAXFocusedWindowAttribute), let f = frameOf(w as! AXUIElement) {
            win = ["x": Int(f.0.rounded()), "y": Int(f.1.rounded()), "w": Int(f.2.rounded()), "h": Int(f.3.rounded())]
        }
        if let fa = NSWorkspace.shared.frontmostApplication {
            appNm = fa.localizedName ?? ""
            bundleId = fa.bundleIdentifier ?? ""
            frontPid = Int(fa.processIdentifier)
        }
    }
    var isSelf = false
    if let sp = argValue("--self-pid"), let want = Int(sp) { isSelf = frontPid == want }
    emit(["app": appNm, "bundleId": bundleId, "pid": frontPid, "self": isSelf, "trusted": AXIsProcessTrusted(), "screen": sc, "window": win as Any])
    exit(0)
}

if pid > 0 {
    let appEl = AXUIElementCreateApplication(pid)
    // 某些应用设置超时，避免卡住
    AXUIElementSetMessagingTimeout(appEl, 3.0)
    walk(appEl, depth: 0)
}

var screenInfo: [String: Int] = [:]
if let primary = NSScreen.screens.first {
    screenInfo = ["w": Int(primary.frame.width.rounded()), "h": Int(primary.frame.height.rounded())]
}
var windowFrame: [String: Int]? = nil
if pid > 0 {
    let appEl = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appEl, 2.0)
    if let win = attr(appEl, kAXFocusedWindowAttribute), let f = frameOf(win as! AXUIElement) {
        windowFrame = ["x": Int(f.0.rounded()), "y": Int(f.1.rounded()), "w": Int(f.2.rounded()), "h": Int(f.3.rounded())]
    }
}
let out: [String: Any] = [
    "app": appName,
    "trusted": AXIsProcessTrusted(),
    "elements": elements,
    "screen": screenInfo,
    "window": windowFrame as Any,
]
if let data = try? JSONSerialization.data(withJSONObject: out, options: []),
   let json = String(data: data, encoding: .utf8) {
    print(json)
} else {
    print("{\"app\":\"\",\"trusted\":false,\"elements\":[]}")
}