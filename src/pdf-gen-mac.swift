import Foundation
import CoreGraphics
import CoreText
import AppKit

let args = CommandLine.arguments
guard args.count > 2 else {
    fputs("用法：astra-pdfgen <输出.pdf> <输入.txt>\n", stderr)
    exit(2)
}
let outURL = URL(fileURLWithPath: args[1])
let inURL = URL(fileURLWithPath: args[2])
guard let text = try? String(contentsOf: inURL, encoding: .utf8) else {
    fputs("无法读取输入文本\n", stderr)
    exit(3)
}

let pageW: CGFloat = 595
let pageH: CGFloat = 842
let margin: CGFloat = 48
var mediaBox = CGRect(x: 0, y: 0, width: pageW, height: pageH)
guard let ctx = CGContext(outURL as CFURL, mediaBox: &mediaBox, nil) else {
    fputs("无法创建 PDF 文件\n", stderr)
    exit(4)
}

let font = CTFontCreateWithName("PingFangSC-Regular" as CFString, 12, nil)
let paragraph = NSMutableParagraphStyle()
paragraph.lineSpacing = 5
let attrs: [NSAttributedString.Key: Any] = [.font: font, .paragraphStyle: paragraph]
let attrStr = NSAttributedString(string: text, attributes: attrs)
let framesetter = CTFramesetterCreateWithAttributedString(attrStr)
let box = CGRect(x: margin, y: margin, width: pageW - 2 * margin, height: pageH - 2 * margin)
let path = CGPath(rect: box, transform: nil)

let total = attrStr.length
var start = 0
var pages = 0
while start < total && pages < 500 {
    let frame = CTFramesetterCreateFrame(framesetter, CFRange(location: start, length: 0), path, nil)
    let visible = CTFrameGetVisibleStringRange(frame)
    if visible.length <= 0 { break }
    ctx.beginPDFPage(nil)
    CTFrameDraw(frame, ctx)
    ctx.endPDFPage()
    start += visible.length
    pages += 1
}
ctx.closePDF()
print("OK \(pages)")