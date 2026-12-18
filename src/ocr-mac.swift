import Foundation
import Vision
import AppKit

let args = CommandLine.arguments
let wantBoxes = args.contains("--boxes")
let pathArgs = args.dropFirst().filter { $0 != "--boxes" }
guard let imgPath = pathArgs.first else {
    fputs("用法：astra-ocr [--boxes] <图片路径>\n", stderr)
    exit(2)
}
let url = URL(fileURLWithPath: imgPath)
guard let img = NSImage(contentsOf: url), let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    fputs("无法读取图片\n", stderr)
    exit(3)
}
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
req.usesLanguageCorrection = true
let handler = VNImageRequestHandler(cgImage: cg, options: [:])
do {
    try handler.perform([req])
} catch {
    fputs("OCR 识别失败: \(error)\n", stderr)
    exit(4)
}

if wantBoxes {
    // 输出归一化坐标（左上角为原点，0~1），方便前端按截图像素尺寸换算
    var items: [[String: Any]] = []
    for obs in (req.results ?? []) {
        guard let cand = obs.topCandidates(1).first else { continue }
        let bb = obs.boundingBox
        let x = max(0.0, min(1.0, bb.minX))
        let y = max(0.0, min(1.0, 1.0 - bb.maxY))
        let w = max(0.0, min(1.0, bb.width))
        let h = max(0.0, min(1.0, bb.height))
        items.append([
            "text": cand.string,
            "x": Double(x),
            "y": Double(y),
            "w": Double(w),
            "h": Double(h),
            "conf": Double(cand.confidence),
        ])
    }
    if let data = try? JSONSerialization.data(withJSONObject: items, options: []),
       let json = String(data: data, encoding: .utf8) {
        print(json)
    } else {
        print("[]")
    }
} else {
    let lines = (req.results ?? []).compactMap { $0.topCandidates(1).first?.string }
    print(lines.joined(separator: "\n"))
}