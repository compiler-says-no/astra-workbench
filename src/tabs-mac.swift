import Foundation
import AppKit
import ApplicationServices

// Astra 工作台 · 浏览器标签页 AX 读取/切换/关闭（重点支持 Firefox 等不提供 AppleScript 标签接口的浏览器）
// 用法：
//   astra-tabs list <AppName>
//   astra-tabs switch <AppName> <Index>
//   astra-tabs close <AppName> <Index>
// 输出一行 JSON：{"ok":true,"app":"Firefox","active":1,"tabs":[{"index":1,"title":"...","url":"","active":true}]}

func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
    var v: AnyObject?
    let err = AXUIElementCopyAttributeValue(el, name as CFString, &v)
    return err == .success ? v : nil
}

func strAttr(_ el: AXUIElement, _ name: String) -> String {
    guard let v = attr(el, name) else { return "" }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return ""
}

func boolAttr(_ el: AXUIElement, _ name: String) -> Bool? {
    guard let v = attr(el, name) else { return nil }
    if let b = v as? Bool { return b }
    if let n = v as? NSNumber { return n.boolValue }
    return nil
}

func children(_ el: AXUIElement) -> [AXUIElement] {
    if let arr = attr(el, kAXChildrenAttribute) as? [AXUIElement] { return arr }
    return []
}

func findTabs(_ el: AXUIElement, _ depth: Int) -> [AXUIElement] {
    if depth > 9 { return [] }
    let role = strAttr(el, kAXRoleAttribute)
    if role == "AXTabGroup" {
        let ch = children(el).filter {
            let r = strAttr($0, kAXRoleAttribute)
            return r == "AXRadioButton" || r == "AXTab"
        }
        if !ch.isEmpty { return ch }
    }
    for c in children(el) {
        let found = findTabs(c, depth + 1)
        if !found.isEmpty { return found }
    }
    return []
}

func tabURL(_ el: AXUIElement) -> String {
    for key in [kAXURLAttribute, "AXDocument", "AXURL"] {
        if let v = attr(el, key) {
            if let u = v as? URL { return u.absoluteString }
            if let s = v as? String, !s.isEmpty { return s }
        }
    }
    return ""
}

func tabTitle(_ el: AXUIElement) -> String {
    for key in [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute] {
        let s = strAttr(el, key).trimmingCharacters(in: .whitespacesAndNewlines)
        if !s.isEmpty { return s }
    }
    return ""
}

func isSelected(_ el: AXUIElement) -> Bool {
    if let b = boolAttr(el, kAXSelectedAttribute) { return b }
    if let v = attr(el, kAXValueAttribute) as? NSNumber { return v.intValue == 1 }
    if let b = boolAttr(el, "AXFocused") { return b }
    return false
}

func emit(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj),
       let line = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
    }
}

let args = CommandLine.arguments
let action = args.count > 1 ? args[1].lowercased() : "list"
let appName = args.count > 2 ? args[2] : "Firefox"
let targetIndex = max(1, (args.count > 3 ? Int(args[3]) : nil) ?? 1)

guard let app = NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == appName || ($0.bundleIdentifier ?? "").lowercased().contains("firefox") && appName.lowercased().contains("firefox") }),
      let pid = Optional(app.processIdentifier) else {
    emit(["ok": false, "app": appName, "error": "应用未运行：\(appName)"])
    exit(0)
}

let appEl = AXUIElementCreateApplication(pid)
let trusted = AXIsProcessTrusted()
guard let wins = attr(appEl, kAXWindowsAttribute) as? [AXUIElement], !wins.isEmpty else {
    emit(["ok": false, "app": appName, "error": trusted ? "没有找到窗口" : "未授予辅助功能权限", "needsAccessibility": !trusted])
    exit(0)
}

var tabs: [AXUIElement] = []
for w in wins {
    let t = findTabs(w, 0)
    if !t.isEmpty { tabs = t; break }
}
if tabs.isEmpty {
    emit(["ok": false, "app": appName, "error": "当前窗口没有可读取的标签页（可在 Firefox 设置中开启辅助功能支持）", "tabs": []])
    exit(0)
}

if action == "list" {
    var out: [[String: Any]] = []
    var active = 0
    for (i, t) in tabs.enumerated() {
        let sel = isSelected(t)
        if sel { active = i + 1 }
        out.append([
            "index": i + 1,
            "title": tabTitle(t),
            "url": tabURL(t),
            "active": sel,
        ])
    }
    if active == 0 { active = 1 }
    emit(["ok": true, "app": appName, "active": active, "tabs": out, "source": "accessibility"])
    exit(0)
}

let idx = min(tabs.count, targetIndex) - 1
let tab = tabs[idx]

func pressClose(_ t: AXUIElement) -> Bool {
    var stack = [t]
    var visited = 0
    while let cur = stack.popLast(), visited < 60 {
        visited += 1
        let role = strAttr(cur, kAXRoleAttribute)
        let sub = strAttr(cur, kAXSubroleAttribute)
        if role == "AXButton" && (sub == "AXCloseButton" || strAttr(cur, kAXTitleAttribute).lowercased().contains("close")) {
            let r = AXUIElementPerformAction(cur, kAXPressAction as CFString)
            if r == .success { return true }
        }
        for c in children(cur) { stack.append(c) }
    }
    return false
}

if action == "switch" {
    let r = AXUIElementPerformAction(tab, kAXPressAction as CFString)
    if r != .success {
        emit(["ok": false, "app": appName, "error": "切换标签页失败（AXPress 返回 \(r.rawValue)）"])
        exit(0)
    }
    emit(["ok": true, "app": appName, "action": "switch", "index": idx + 1, "title": tabTitle(tab)])
    exit(0)
}

if action == "close" {
    if pressClose(tab) {
        emit(["ok": true, "app": appName, "action": "close", "index": idx + 1])
        exit(0)
    }
    // 回退：先选中标签页，再发送 Cmd+W
    _ = AXUIElementPerformAction(tab, kAXPressAction as CFString)
    app.activate(options: [.activateIgnoringOtherApps])
    usleep(180_000)
    let src = CGEventSource(stateID: .hidSystemState)
    let down = CGEvent(keyboardEventSource: src, virtualKey: 13, keyDown: true)
    down?.flags = .maskCommand
    let up = CGEvent(keyboardEventSource: src, virtualKey: 13, keyDown: false)
    up?.flags = .maskCommand
    down?.post(tap: .cghidEventTap)
    up?.post(tap: .cghidEventTap)
    emit(["ok": true, "app": appName, "action": "close", "index": idx + 1, "note": "已切换并发送 Cmd+W 关闭"])
    exit(0)
}

emit(["ok": false, "app": appName, "error": "未知动作：\(action)"])
