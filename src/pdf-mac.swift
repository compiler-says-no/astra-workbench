import Foundation
import PDFKit

let args = CommandLine.arguments
guard args.count > 1 else {
    fputs("用法：astra-pdf <文件路径>\n", stderr)
    exit(2)
}
let url = URL(fileURLWithPath: args[1])
guard let doc = PDFDocument(url: url) else {
    fputs("无法打开 PDF 文件\n", stderr)
    exit(3)
}
var out: [String] = []
for i in 0..<doc.pageCount {
    if let page = doc.page(at: i), let text = page.string, !text.isEmpty {
        out.append(text)
    }
}
print(out.joined(separator: "\n\n"))