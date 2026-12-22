import Foundation
import AppKit

func emit(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj),
       let line = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
        fflush(stdout)
    }
}

let screenH = NSScreen.screens.first?.frame.height ?? 0
func mousePoint() -> [Double] {
    let p = NSEvent.mouseLocation
    return [p.x, screenH - p.y]
}
func mods(_ f: NSEvent.ModifierFlags) -> [String] {
    var out: [String] = []
    if f.contains(.command) { out.append("cmd") }
    if f.contains(.control) { out.append("ctrl") }
    if f.contains(.option) { out.append("alt") }
    if f.contains(.shift) { out.append("shift") }
    return out
}

let mask: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown, .keyDown, .scrollWheel]
let globalMon = NSEvent.addGlobalMonitorForEvents(matching: mask) { e in
    let ts = Date().timeIntervalSince1970 * 1000
    if e.type == .leftMouseDown || e.type == .rightMouseDown {
        let p = mousePoint()
        emit(["ts": ts, "type": e.type == .rightMouseDown ? "right_click" : "click", "x": p[0], "y": p[1], "clicks": e.clickCount, "mods": mods(e.modifierFlags)])
    } else if e.type == .scrollWheel {
        emit(["ts": ts, "type": "scroll", "dx": e.scrollingDeltaX, "dy": e.scrollingDeltaY])
    } else if e.type == .keyDown {
        let chars = e.charactersIgnoringModifiers ?? ""
        emit(["ts": ts, "type": "key", "keyCode": Int(e.keyCode), "chars": e.characters ?? "", "mods": mods(e.modifierFlags)])
        _ = chars
    }
}
let localMon = NSEvent.addLocalMonitorForEvents(matching: mask) { e in
    let ts = Date().timeIntervalSince1970 * 1000
    if e.type == .keyDown {
        emit(["ts": ts, "type": "key", "keyCode": Int(e.keyCode), "chars": e.characters ?? "", "mods": mods(e.modifierFlags)])
    } else if e.type == .leftMouseDown || e.type == .rightMouseDown {
        let p = mousePoint()
        emit(["ts": ts, "type": e.type == .rightMouseDown ? "right_click" : "click", "x": p[0], "y": p[1], "clicks": e.clickCount, "mods": mods(e.modifierFlags)])
    }
    return e
}

var lastApp = ""
let ws = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { note in
    if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication {
        let name = app.localizedName ?? ""
        if name != lastApp {
            lastApp = name
            emit(["ts": Date().timeIntervalSince1970 * 1000, "type": "window_switch", "app": name])
        }
    }
}
_ = globalMon
_ = localMon
_ = ws
RunLoop.main.run()
