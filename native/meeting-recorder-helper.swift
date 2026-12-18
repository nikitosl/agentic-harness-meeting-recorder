// Records a meeting on macOS 14.4+: the call audio (everything the Mac plays,
// through a Core Audio process tap) and the microphone, each into its own AAC
// file, until it reads "stop" on stdin or gets SIGTERM/SIGINT.
//
//   meeting-recorder-helper record --mic <file.m4a> --system <file.m4a> [--live-dir <dir>]
//
// It prints JSON lines: {"event":"started","channels":["mic","system"]},
// {"event":"error","message":"..."} and {"event":"stopped"}. After a
// "live on" line on stdin it also cuts each channel at pauses into 16 kHz
// WAV chunks in --live-dir for the live transcript, and reports each with
// {"event":"chunk","channel":"mic","file":"...","start":1.5,"end":9.2}
// (seconds from the start of the recording), until "live off". A channel that
// cannot start is reported and left out; with neither channel it exits 2,
// and it exits 3 when audio could not be written to a file.
//
// The approach follows Apple's process tap API as used by AudioCap
// (github.com/insidegui/AudioCap, BSD-2-Clause).

import AVFoundation
import CoreAudio
import Foundation

let emitLock = NSLock()

func emit(_ fields: [String: Any]) {
    emitLock.lock()
    defer { emitLock.unlock() }
    if let data = try? JSONSerialization.data(withJSONObject: fields),
       let line = String(data: data, encoding: .utf8) {
        print(line)
        fflush(stdout)
    }
}

struct HelperError: Error, CustomStringConvertible {
    let description: String
}

func check(_ status: OSStatus, _ what: String) throws {
    if status != noErr { throw HelperError(description: "\(what) failed (OSStatus \(status))") }
}

/// AAC at 64 kbit/s: about 30 MB per hour, plenty for speech.
func aacSettings(_ format: AVAudioFormat) -> [String: Any] {
    [
        AVFormatIDKey: kAudioFormatMPEG4AAC,
        AVSampleRateKey: format.sampleRate,
        AVNumberOfChannelsKey: min(format.channelCount, 2),
        AVEncoderBitRateKey: 64_000,
    ]
}

func defaultOutputDeviceUID() throws -> String {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultSystemOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    var device = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    try check(
        AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device),
        "Reading the output device")
    address.mSelector = kAudioDevicePropertyDeviceUID
    var uid: Unmanaged<CFString>?
    size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    try check(AudioObjectGetPropertyData(device, &address, 0, nil, &size, &uid), "Reading the output device id")
    guard let value = uid?.takeRetainedValue() else { throw HelperError(description: "No output device") }
    return value as String
}

/// Cuts one channel into chunks of speech for the live transcript. Audio
/// comes in on the channel's recording thread; it is converted to 16 kHz mono
/// and a chunk ends at a pause, or after `maxSeconds` without one. Chunks
/// with too little sound are dropped, so silence never reaches Whisper.
final class LiveChunker {
    static let rate = 16_000.0
    static let maxSeconds = 15.0
    static let minSeconds = 2.0
    static let pauseSeconds = 0.6
    static let minSpeechSeconds = 0.3
    /// RMS of a block above which it counts as sound (about -42 dBFS).
    static let speechLevel: Float = 0.008

    private let channel: String
    private let dir: URL?
    private let lock = NSLock()
    private var on = false
    private var converter: AVAudioConverter?
    private let format = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: LiveChunker.rate, channels: 1, interleaved: false)!
    private let writer = DispatchQueue(label: "live-chunks")
    /// Seconds of the channel recorded so far, live or not.
    private var position = 0.0
    private var samples: [Float] = []
    private var chunkStart = 0.0
    private var speech = 0.0
    private var quiet = 0.0
    private var count = 0

    init(channel: String, dir: URL?) {
        self.channel = channel
        self.dir = dir
    }

    var enabled: Bool {
        get { lock.lock(); defer { lock.unlock() }; return on }
        set { lock.lock(); on = newValue; lock.unlock() }
    }

    func process(_ buffer: AVAudioPCMBuffer) {
        let seconds = Double(buffer.frameLength) / buffer.format.sampleRate
        defer { position += seconds }
        guard dir != nil, enabled else {
            samples.removeAll(keepingCapacity: true)
            speech = 0
            quiet = 0
            return
        }
        if converter == nil || converter?.inputFormat != buffer.format {
            converter = AVAudioConverter(from: buffer.format, to: format)
            converter?.downmix = true
        }
        guard let converter,
              let out = AVAudioPCMBuffer(
                pcmFormat: format,
                frameCapacity: AVAudioFrameCount(Double(buffer.frameLength) * LiveChunker.rate / buffer.format.sampleRate) + 64)
        else { return }
        var fed = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return buffer
        }
        guard error == nil, let data = out.floatChannelData, out.frameLength > 0 else { return }
        let block = Array(UnsafeBufferPointer(start: data[0], count: Int(out.frameLength)))
        let rms = (block.reduce(0) { $0 + $1 * $1 } / Float(block.count)).squareRoot()
        let loud = rms >= LiveChunker.speechLevel

        if samples.isEmpty { chunkStart = position }
        samples.append(contentsOf: block)
        if loud {
            speech += seconds
            quiet = 0
        } else {
            quiet += seconds
        }
        // Before any speech, keep only the last moment of quiet.
        if speech == 0 {
            let keep = Int(LiveChunker.pauseSeconds * LiveChunker.rate)
            if samples.count > keep {
                samples.removeFirst(samples.count - keep)
                chunkStart = position + seconds - Double(keep) / LiveChunker.rate
            }
            return
        }
        let length = Double(samples.count) / LiveChunker.rate
        if length >= LiveChunker.maxSeconds
            || (quiet >= LiveChunker.pauseSeconds && length >= LiveChunker.minSeconds) {
            cut()
        }
    }

    private func cut() {
        let chunk = samples
        let start = chunkStart
        let end = start + Double(chunk.count) / LiveChunker.rate
        let enough = speech >= LiveChunker.minSpeechSeconds
        samples.removeAll(keepingCapacity: true)
        speech = 0
        quiet = 0
        guard enough, let dir else { return }
        count += 1
        let url = dir.appendingPathComponent("\(channel)-\(count).wav")
        let channel = self.channel
        let format = self.format
        writer.async {
            do {
                try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(chunk.count))
                else { return }
                buffer.frameLength = AVAudioFrameCount(chunk.count)
                chunk.withUnsafeBufferPointer { buffer.floatChannelData![0].update(from: $0.baseAddress!, count: chunk.count) }
                let file = try AVAudioFile(
                    forWriting: url,
                    settings: [
                        AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: LiveChunker.rate,
                        AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false,
                    ],
                    commonFormat: .pcmFormatFloat32, interleaved: false)
                try file.write(from: buffer)
            } catch {
                emit(["event": "warning", "channel": channel, "message": "Live chunk not written: \(error)"])
                return
            }
            emit(["event": "chunk", "channel": channel, "file": url.path, "start": start, "end": end])
        }
    }
}

/// Everything the Mac plays, through a private process tap on an aggregate device.
final class CallAudioRecorder {
    let live: LiveChunker
    init(live: LiveChunker) { self.live = live }
    private(set) var frames: Int64 = 0
    private(set) var writeErrors = 0
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var deviceID = AudioObjectID(kAudioObjectUnknown)
    private var procID: AudioDeviceIOProcID?
    private var file: AVAudioFile?
    private let queue = DispatchQueue(label: "call-audio")

    func start(writingTo url: URL) throws {
        let description = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
        description.uuid = UUID()
        description.isPrivate = true
        description.muteBehavior = .unmuted
        try check(AudioHardwareCreateProcessTap(description, &tapID), "Creating the system audio tap")

        var address = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain)
        var stream = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        try check(AudioObjectGetPropertyData(tapID, &address, 0, nil, &size, &stream), "Reading the tap format")
        guard let format = AVAudioFormat(streamDescription: &stream) else {
            throw HelperError(description: "Unsupported tap format")
        }

        let outputUID = try defaultOutputDeviceUID()
        let aggregate: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Agentic Harness Meeting Recorder",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceMainSubDeviceKey: outputUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
            kAudioAggregateDeviceTapListKey: [
                [kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: description.uuid.uuidString]
            ],
        ]
        try check(
            AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &deviceID),
            "Creating the recording device")

        file = try AVAudioFile(
            forWriting: url, settings: aacSettings(format),
            commonFormat: format.commonFormat, interleaved: format.isInterleaved)
        try check(
            AudioDeviceCreateIOProcIDWithBlock(&procID, deviceID, queue) { [weak self] _, input, _, _, _ in
                guard let self, let file = self.file,
                      let buffer = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: input, deallocator: nil)
                else { return }
                do {
                    try file.write(from: buffer)
                    self.frames += Int64(buffer.frameLength)
                } catch {
                    self.writeErrors += 1
                }
                self.live.process(buffer)
            },
            "Attaching to the recording device")
        try check(AudioDeviceStart(deviceID, procID), "Starting the system audio recording")
    }

    func stop() {
        if deviceID != kAudioObjectUnknown {
            AudioDeviceStop(deviceID, procID)
            if let procID { AudioDeviceDestroyIOProcID(deviceID, procID) }
            AudioHardwareDestroyAggregateDevice(deviceID)
        }
        if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID) }
        queue.sync { file = nil }  // closing the file finishes it
    }
}

/// The default microphone.
final class MicrophoneRecorder {
    let live: LiveChunker
    init(live: LiveChunker) { self.live = live }
    private(set) var frames: Int64 = 0
    private(set) var writeErrors = 0
    private let engine = AVAudioEngine()
    private var file: AVAudioFile?

    func start(writingTo url: URL) throws {
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0 else { throw HelperError(description: "No microphone") }
        file = try AVAudioFile(
            forWriting: url, settings: aacSettings(format),
            commonFormat: format.commonFormat, interleaved: format.isInterleaved)
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self] buffer, _ in
            guard let self, let file = self.file else { return }
            do {
                try file.write(from: buffer)
                self.frames += Int64(buffer.frameLength)
            } catch {
                self.writeErrors += 1
            }
            self.live.process(buffer)
        }
        try engine.start()
    }

    func stop() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        file = nil
    }
}

func option(_ name: String, in args: [String]) -> String? {
    guard let index = args.firstIndex(of: name), index + 1 < args.count else { return nil }
    return args[index + 1]
}

let args = Array(CommandLine.arguments.dropFirst())
guard args.first == "record", let micPath = option("--mic", in: args),
      let systemPath = option("--system", in: args)
else {
    FileHandle.standardError.write("usage: meeting-recorder-helper record --mic <file> --system <file> [--live-dir <dir>]\n".data(using: .utf8)!)
    exit(64)
}

let liveDir = option("--live-dir", in: args).map { URL(fileURLWithPath: $0) }
let call = CallAudioRecorder(live: LiveChunker(channel: "system", dir: liveDir))
let mic = MicrophoneRecorder(live: LiveChunker(channel: "mic", dir: liveDir))
var channels: [String] = []
do {
    try call.start(writingTo: URL(fileURLWithPath: systemPath))
    channels.append("system")
} catch {
    call.stop()
    emit(["event": "warning", "channel": "system", "message": "\(error)"])
}
do {
    try mic.start(writingTo: URL(fileURLWithPath: micPath))
    channels.append("mic")
} catch {
    mic.stop()
    emit(["event": "warning", "channel": "mic", "message": "\(error)"])
}
if channels.isEmpty {
    emit(["event": "error", "message": "Neither the microphone nor the system audio could be recorded."])
    exit(2)
}
emit(["event": "started", "channels": channels])

var finished = false
func finish() {
    if finished { return }
    finished = true
    mic.stop()
    call.stop()
    emit([
        "event": "stopped",
        "frames": ["mic": mic.frames, "system": call.frames],
        "writeErrors": ["mic": mic.writeErrors, "system": call.writeErrors],
    ])
    // Audio that could not be written makes the recording unusable.
    exit(mic.writeErrors + call.writeErrors > 0 ? 3 : 0)
}

signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)
let signals = [SIGTERM, SIGINT].map { number -> DispatchSourceSignal in
    let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
    source.setEventHandler { finish() }
    source.resume()
    return source
}
DispatchQueue.global().async {
    while let line = readLine() {
        let command = line.trimmingCharacters(in: .whitespaces)
        if command == "stop" { break }
        if command == "live on" || command == "live off" {
            call.live.enabled = command == "live on"
            mic.live.enabled = command == "live on"
        }
    }
    // "stop", or stdin closed because the app went away.
    DispatchQueue.main.async { finish() }
}
_ = signals
dispatchMain()
