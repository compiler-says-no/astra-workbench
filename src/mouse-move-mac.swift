import Foundation
import CoreGraphics

// Astra Bridge · 自然轨迹移动系统鼠标到指定整屏坐标
guard CommandLine.arguments.count >= 3,
      let x = Double(CommandLine.arguments[1]),
      let y = Double(CommandLine.arguments[2]) else { exit(2) }
let durationMs = CommandLine.arguments.count >= 4 ? max(0, Double(CommandLine.arguments[3]) ?? 0) : 0
let target = CGPoint(x: x, y: y)
let current = CGEvent(source: nil)?.location ?? target

if durationMs <= 0 {
    if let ev = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: target, mouseButton: .left) {
        ev.post(tap: .cghidEventTap)
    }
    CGWarpMouseCursorPosition(target)
    CGAssociateMouseAndMouseCursorPosition(1)
    exit(0)
}

let steps = max(8, min(48, Int(durationMs / 10.0)))
let dx = Double(target.x - current.x)
let dy = Double(target.y - current.y)
let dist = sqrt(dx * dx + dy * dy)
// 曲线控制点：轻微弧线，更接近人的鼠标轨迹
let bend = min(36.0, max(4.0, dist * 0.045))
let norm = max(1.0, dist)
let cx = (current.x + target.x) / 2 - dy / norm * bend
let cy = (current.y + target.y) / 2 + dx / norm * bend

for i in 1...steps {
    let t = Double(i) / Double(steps)
    let ease = t * t * (3 - 2 * t)
    let bx = (1 - ease) * (1 - ease) * Double(current.x) + 2 * (1 - ease) * ease * cx + ease * ease * Double(target.x)
    let by = (1 - ease) * (1 - ease) * Double(current.y) + 2 * (1 - ease) * ease * cy + ease * ease * Double(target.y)
    let pt = CGPoint(x: bx, y: by)
    if let ev = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        ev.post(tap: .cghidEventTap)
    }
    CGWarpMouseCursorPosition(pt)
    usleep(useconds_t(max(4000, durationMs / Double(steps) * 1000)))
}
CGWarpMouseCursorPosition(target)
CGAssociateMouseAndMouseCursorPosition(1)
