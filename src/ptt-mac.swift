import Foundation
import AppKit
import ApplicationServices

// Astra 工作台 · 全局按住说话监听（不拦截按键，只观察 Cmd/Ctrl+Shift+U 的按下/松开）
// 输出逐行 JSON：{"type":"ptt-down"} / {"type":"ptt-up"} / {"type":"error","error":"NO_AX"}

func emit(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj),
       let line = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
        fflush(stdout)
    }
}

if !AXIsProcessTrusted() {
    emit(["type": "error", "error": "NO_AX"])
    exit(2)
}

var down = false
func hasChord(_ e: NSEvent) -> Bool {
    let f = e.modifierFlags.intersection(.deviceIndependentFlagsMask)
    return f.contains(.command) && f.contains(.shift)
}
func handle(_ e: NSEvent) {
    let isU = e.keyCode == 32
    if e.type == .keyDown && isU && hasChord(e) {
        if !down {
            down = true
            emit(["type": "ptt-down"])
        }
    } else if e.type == .keyUp && isU {
        if down {
            down = false
            emit(["type": "ptt-up"])
        }
    } else if e.type == .flagsChanged && down && !hasChord(e) {
        down = false
        emit(["type": "ptt-up"])
    }
}

let mask: NSEvent.EventTypeMask = [.keyDown, .keyUp, .flagsChanged]
if let g = NSEvent.addGlobalMonitorForEvents(matching: mask, handler: handle) {
    _ = g
}
if let l = NSEvent.addLocalMonitorForEvents(matching: mask, handler: { e in
    handle(e)
    return e
}) {
    _ = l
}
RunLoop.main.run()