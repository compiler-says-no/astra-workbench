import Foundation
import AVFoundation

// Astra 工作台 · Whisper 录音小工具（只负责录一段 16kHz 单声道 WAV，交给 whisper-cli 识别）
// 用法：astra-rec [最长秒数，默认8] [输出 wav 路径]
// 输出：结束时输出一行 JSON {"ok":true,"peak":0.12,"seconds":3.2} 或 {"error":"..."}

let args = CommandLine.arguments
let maxSeconds: Double = {
    if args.count > 1, let v = Double(args[1]) { return min(max(v, 2), 30) }
    return 8
}()
let outPath: String = args.count > 2 ? args[2] : (NSTemporaryDirectory() + "astra-rec-\(getpid()).wav")

func emit(_ obj: [String: Any]) -> Never {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let s = String(data: data, encoding: .utf8) {
        print(s)
    } else {
        print("{\"error\":\"输出序列化失败\"}")
    }
    exit(0)
}

// 麦克风权限
let micSem = DispatchSemaphore(value: 0)
var micGranted = false
AVCaptureDevice.requestAccess(for: .audio) { ok in
    micGranted = ok
    micSem.signal()
}
_ = micSem.wait(timeout: .now() + 30)
if !micGranted {
    emit(["error": "NO_MIC_PERM: 没有麦克风权限。请到「系统设置 → 隐私与安全性 → 麦克风」允许 Astra 工作台（或 Electron/终端），然后重启应用。"])
}

let engine = AVAudioEngine()
let inputNode = engine.inputNode
let inFormat = inputNode.outputFormat(forBus: 0)
if inFormat.sampleRate <= 0 || inFormat.channelCount == 0 {
    emit(["error": "没有检测到可用的麦克风输入设备。"])
}

let settings: [String: Any] = [
    AVFormatIDKey: Int(kAudioFormatLinearPCM),
    AVSampleRateKey: 16000.0,
    AVNumberOfChannelsKey: 1,
    AVLinearPCMBitDepthKey: 16,
    AVLinearPCMIsFloatKey: false,
    AVLinearPCMIsBigEndianKey: false,
    AVLinearPCMIsNonInterleaved: false,
]
let outURL = URL(fileURLWithPath: outPath)
try? FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
if FileManager.default.fileExists(atPath: outPath) {
    try? FileManager.default.removeItem(atPath: outPath)
}
var outFile: AVAudioFile?
do {
    outFile = try AVAudioFile(forWriting: outURL, settings: settings)
} catch {
    emit(["error": "无法写入录音文件：" + error.localizedDescription])
}

// 写入缓冲区必须使用文件自身的 processingFormat（16kHz 单声道 Float32），
// 由 AVAudioFile 负责转成 16bit PCM；直接把 Int16 交错缓冲塞给 write 会触发 CoreAudio 断言崩溃
let outFormat = outFile!.processingFormat
guard let converter = AVAudioConverter(from: inFormat, to: outFormat) else {
    emit(["error": "无法创建音频转换器"])
}

let lock = NSLock()
var peak: Float = 0
var lastVoice = Date()
var heardVoice = false

inputNode.installTap(onBus: 0, bufferSize: 1024, format: inFormat) { buffer, _ in
    // 统计音量（用于静音截断）
    if let ch = buffer.floatChannelData?[0] {
        let n = Int(buffer.frameLength)
        if n > 0 {
            var sum: Float = 0
            var count = 0
            var i = 0
            while i < n {
                let v = ch[i]
                sum += v * v
                count += 1
                i += 4
            }
            if count > 0 {
                let rms = sqrt(sum / Float(count))
                lock.lock()
                if rms > peak { peak = rms }
                if rms > 0.012 {
                    heardVoice = true
                    lastVoice = Date()
                }
                lock.unlock()
            }
        }
    }
    // 转成 16kHz 单声道 16bit 写入 WAV
    let ratio = 16000.0 / inFormat.sampleRate
    let cap = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
    guard let outBuf = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: cap) else { return }
    var consumed = false
    var convErr: NSError?
    let status = converter.convert(to: outBuf, error: &convErr) { _, outStatus in
        if consumed {
            outStatus.pointee = .noDataNow
            return nil
        }
        consumed = true
        outStatus.pointee = .haveData
        return buffer
    }
    if status != .error, outBuf.frameLength > 0, let f = outFile {
        try? f.write(from: outBuf)
    }
}

engine.prepare()
do {
    try engine.start()
} catch {
    inputNode.removeTap(onBus: 0)
    emit(["error": "无法启动麦克风：" + error.localizedDescription])
}

let started = Date()
while true {
    RunLoop.current.run(until: Date().addingTimeInterval(0.05))
    let elapsed = Date().timeIntervalSince(started)
    lock.lock()
    let hv = heardVoice
    let lv = lastVoice
    lock.unlock()
    if hv && Date().timeIntervalSince(lv) > 0.9 { break }
    if elapsed >= maxSeconds { break }
}

let elapsed = Date().timeIntervalSince(started)
engine.stop()
inputNode.removeTap(onBus: 0)
outFile = nil

lock.lock()
let pk = peak
let hv2 = heardVoice
lock.unlock()
if pk < 0.0002 {
    try? FileManager.default.removeItem(atPath: outPath)
    emit(["error": "麦克风没有采集到声音：请检查系统设置 → 声音 → 输入设备，确认麦克风没有被静音或被其他应用占用。"])
}
// 整段都没听到人声：直接结束，不要把纯静音/底噪交给 Whisper（它会对静音产生重复幻觉文本）
if !hv2 {
    try? FileManager.default.removeItem(atPath: outPath)
    emit(["error": "没有听到说话声，请靠近麦克风再试一次。"])
}
emit(["ok": true, "peak": Double(pk), "seconds": elapsed])