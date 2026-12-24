import Foundation
import AVFoundation
import Speech

// Astra 工作台 · 语音听写小工具（macOS Speech framework）
// 用法：astra-stt [最长秒数，默认8] [语言，默认 zh-CN]
// 输出：识别过程中逐行输出 {"partial":"中间文本"}，结束时输出 {"text":"最终文本","error":"错误信息"}

let args = CommandLine.arguments
let maxSeconds: Double = {
    if args.count > 1, let v = Double(args[1]) { return min(max(v, 2), 120) }
    return 8
}()
let localeId = args.count > 2 ? args[2] : "zh-CN"

func emit(_ obj: [String: Any]) -> Never {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let s = String(data: data, encoding: .utf8) {
        print(s)
    } else {
        print("{\"text\":\"\",\"error\":\"输出序列化失败\"}")
    }
    exit(0)
}

// 1) 语音识别权限
let speechSem = DispatchSemaphore(value: 0)
var speechAuth = SFSpeechRecognizerAuthorizationStatus.notDetermined
SFSpeechRecognizer.requestAuthorization { st in
    speechAuth = st
    speechSem.signal()
}
_ = speechSem.wait(timeout: .now() + 30)
switch speechAuth {
case .authorized:
    break
case .denied:
    emit(["text": "", "error": "NO_SPEECH_PERM: 没有语音识别权限。请到「系统设置 → 隐私与安全性 → 语音识别」允许 Astra 工作台（或 Electron/终端），然后重启应用。"])
case .restricted:
    emit(["text": "", "error": "系统限制了语音识别（RESTRICTED）。"])
default:
    emit(["text": "", "error": "语音识别权限未确认，请重试并在系统弹窗中点击「允许」。"])
}

// 2) 麦克风权限
let micSem = DispatchSemaphore(value: 0)
var micGranted = false
AVCaptureDevice.requestAccess(for: .audio) { ok in
    micGranted = ok
    micSem.signal()
}
_ = micSem.wait(timeout: .now() + 30)
if !micGranted {
    emit(["text": "", "error": "NO_MIC_PERM: 没有麦克风权限。请到「系统设置 → 隐私与安全性 → 麦克风」允许 Astra 工作台（或 Electron/终端），然后重启应用。"])
}

guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId)) else {
    emit(["text": "", "error": "不支持的语言：" + localeId])
}
if !recognizer.isAvailable {
    emit(["text": "", "error": "当前系统的语音识别服务暂不可用，请稍后再试。"])
}

let engine = AVAudioEngine()
let request = SFSpeechAudioBufferRecognitionRequest()
request.shouldReportPartialResults = true
if recognizer.supportsOnDeviceRecognition {
    request.requiresOnDeviceRecognition = true
}

let lock = NSLock()
var finalText = ""
var heardFinal = false
var lastChange = Date()
var taskError: String? = nil
var maxRms: Float = 0

let inputNode = engine.inputNode
let format = inputNode.outputFormat(forBus: 0)
if format.sampleRate <= 0 || format.channelCount == 0 {
    emit(["text": "", "error": "没有检测到可用的麦克风输入设备。"])
}
inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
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
                if rms > maxRms { maxRms = rms }
                lock.unlock()
            }
        }
    }
    request.append(buffer)
}
engine.prepare()
do {
    try engine.start()
} catch {
    inputNode.removeTap(onBus: 0)
    emit(["text": "", "error": "无法启动麦克风：" + error.localizedDescription])
}

let task = recognizer.recognitionTask(with: request) { result, error in
    lock.lock()
    if let result = result {
        let t = result.bestTranscription.formattedString
        if t != finalText {
            finalText = t
            lastChange = Date()
        }
        if result.isFinal { heardFinal = true }
    }
    if let error = error {
        let ns = error as NSError
        // 1110 通常表示“没有检测到语音”，不算致命错误
        if ns.code != 1110 {
            taskError = error.localizedDescription
        }
    }
    lock.unlock()
}

let started = Date()
func stopAll() {
    engine.stop()
    inputNode.removeTap(onBus: 0)
    request.endAudio()
    task.cancel()
}

var lastLockedText = ""
var lastPrintedPartial = ""
var stopReason = "timeout"

while true {
    RunLoop.current.run(until: Date().addingTimeInterval(0.08))
    lock.lock()
    let textNow = finalText
    let changed = lastChange
    let fin = heardFinal
    let err = taskError
    lock.unlock()

    let elapsed = Date().timeIntervalSince(started)
    if !textNow.isEmpty && textNow != lastPrintedPartial {
        lastPrintedPartial = textNow
        if let d = try? JSONSerialization.data(withJSONObject: ["partial": textNow], options: []), let line = String(data: d, encoding: .utf8) {
            print(line)
            fflush(stdout)
        }
    }
    if fin { stopReason = "final"; break }
    if err != nil { stopReason = "error"; break }
    if !textNow.isEmpty && Date().timeIntervalSince(changed) > 1.1 { stopReason = "silence"; break }
    if elapsed > maxSeconds { stopReason = "timeout"; break }
    lastLockedText = textNow
}

stopAll()

// 等待最终识别结果稳定一小会儿
let settleUntil = Date().addingTimeInterval(0.7)
while Date() < settleUntil {
    RunLoop.current.run(until: Date().addingTimeInterval(0.05))
    lock.lock()
    let t = finalText
    let fin = heardFinal
    lock.unlock()
    if fin || (!t.isEmpty && t != lastLockedText) { break }
}

lock.lock()
let text = finalText.trimmingCharacters(in: .whitespacesAndNewlines)
let err = taskError
lock.unlock()

if !text.isEmpty {
    emit(["text": text, "error": ""])
}
if let e = err, stopReason == "error" {
    emit(["text": "", "error": "语音识别失败：" + e])
}
lock.lock()
let peak = maxRms
lock.unlock()
if peak < 0.0002 {
    emit(["text": "", "error": "麦克风没有采集到声音：请检查系统设置 → 声音 → 输入设备，确认麦克风没有被静音或被其他应用占用。"])
}
emit(["text": "", "error": "没有听到说话声，请靠近麦克风再试一次。"])