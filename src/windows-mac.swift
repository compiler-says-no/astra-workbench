import Foundation
import CoreGraphics

// Astra 工作台 · 列出当前屏幕上的可见窗口（用于“共享屏幕 / 应用窗口”选择器与窗口跟踪）
// 输出逐行 JSON：{"id":123,"app":"Safari","title":"...","x":0,"y":0,"w":1200,"h":800,"pid":123}

func emit(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj),
       let line = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
        fflush(stdout)
    }
}

let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
guard let infos = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else { exit(0) }
let skipApps: Set<String> = ["Window Server", "Dock", "Control Center", "SystemUIServer", "Spotlight", "Notification Center", "TextInputMenuAgent", "Wallpaper"]
var count = 0
for info in infos {
    if count >= 40 { break }
    let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
    if layer != 0 { continue }
    let alpha = (info[kCGWindowAlpha as String] as? Double) ?? 1.0
    if alpha <= 0.05 { continue }
    let owner = String((info[kCGWindowOwnerName as String] as? String) ?? "")
    if owner.isEmpty || skipApps.contains(owner) { continue }
    guard let rawBounds = info[kCGWindowBounds as String] else { continue }
    let bdict = rawBounds as! CFDictionary
    var rect = CGRect.zero
    if !CGRectMakeWithDictionaryRepresentation(bdict, &rect) { continue }
    let w = Int(rect.width.rounded())
    let h = Int(rect.height.rounded())
    if w < 120 || h < 80 { continue }
    let id = (info[kCGWindowNumber as String] as? Int) ?? 0
    let title = String((info[kCGWindowName as String] as? String) ?? "")
    let pid = (info[kCGWindowOwnerPID as String] as? Int) ?? 0
    emit([
        "id": id,
        "app": owner,
        "title": title,
        "x": Int(rect.origin.x.rounded()),
        "y": Int(rect.origin.y.rounded()),
        "w": w,
        "h": h,
        "pid": pid,
    ])
    count += 1
}