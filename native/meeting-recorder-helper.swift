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

/// One channel's AAC file. Its format is fixed when it opens, but the device
/// can change rate or channels during a recording (AirPods switch to 24 kHz
/// for a call), so audio in any other format is converted before writing.
final class ChannelFile {
    private let file: AVAudioFile
    private var converter: AVAudioConverter?

    init(url: URL, format: AVAudioFormat) throws {
        file = try AVAudioFile(
            forWriting: url, settings: aacSettings(format),
            commonFormat: format.commonFormat, interleaved: format.isInterleaved)
    }

    func write(_ buffer: AVAudioPCMBuffer) throws {
        if buffer.format == file.processingFormat {
            try file.write(from: buffer)
            return
        }
        if converter == nil || converter?.inputFormat != buffer.format {
            converter = AVAudioConverter(from: buffer.format, to: file.processingFormat)
        }
        let ratio = file.processingFormat.sampleRate / buffer.format.sampleRate
        guard let converter,
              let out = AVAudioPCMBuffer(
                pcmFormat: file.processingFormat,
                frameCapacity: AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64)
        else { throw HelperError(description: "Cannot convert \(buffer.format) for writing") }
        var fed = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return buffer
        }
        if let error { throw error }
        if out.frameLength > 0 { try file.write(from: out) }
    }

    /// Silence for audio the device did not deliver, so the channel stays in
    /// step with the other one.
    func writeSilence(seconds: Double) throws {
        let frames = AVAudioFrameCount(seconds * file.processingFormat.sampleRate)
        guard frames > 0, let silence = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: frames)
        else { return }
        silence.frameLength = frames  // a new buffer is zeroed
        try file.write(from: silence)
    }
}

func nominalSampleRate(_ device: AudioObjectID) -> Double? {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyNominalSampleRate,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    var rate = Float64(0)
    var size = UInt32(MemoryLayout<Float64>.size)
    let status = AudioObjectGetPropertyData(device, &address, 0, nil, &size, &rate)
    return status == noErr && rate > 0 ? rate : nil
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

    /// Audio the device did not deliver: time moves on, the chunk is dropped.
    func skip(seconds: Double) {
        position += seconds
        samples.removeAll(keepingCapacity: true)
        speech = 0
        quiet = 0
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
    private var file: ChannelFile?
    private let queue = DispatchQueue(label: "call-audio")

    /// The tap's format at another sample rate.
    private static func format(_ tap: AudioStreamBasicDescription, rate: Double) -> AVAudioFormat? {
        var stream = tap
        stream.mSampleRate = rate
        return AVAudioFormat(streamDescription: &stream)
    }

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

        // The tap reports 48 kHz, but the device delivers its audio at the
        // output device's rate (44.1 kHz speakers, 24 kHz AirPods in a call),
        // which can change during the recording; it is read for every buffer.
        let tap = stream
        guard var format = Self.format(tap, rate: nominalSampleRate(deviceID) ?? tap.mSampleRate) else {
            throw HelperError(description: "Unsupported tap format")
        }
        file = try ChannelFile(url: url, format: format)
        let device = deviceID
        try check(
            AudioDeviceCreateIOProcIDWithBlock(&procID, deviceID, queue) { [weak self] _, input, _, _, _ in
                if let rate = nominalSampleRate(device), rate != format.sampleRate,
                   let changed = Self.format(tap, rate: rate) {
                    format = changed
                }
                guard let self, let file = self.file,
                      let buffer = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: input, deallocator: nil)
                else { return }
                do {
                    try file.write(buffer)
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

/// The default microphone. AVAudioEngine stops when the input device changes
/// or its rate (headphones connected, a call app switching the microphone);
/// the recorder then listens through a new engine, which picks up the new
/// format, and fills the gap with silence.
final class MicrophoneRecorder {
    let live: LiveChunker
    init(live: LiveChunker) { self.live = live }
    private(set) var frames: Int64 = 0
    private(set) var writeErrors = 0
    private var engine = AVAudioEngine()
    private var file: ChannelFile?
    private var observer: NSObjectProtocol?
    private let restarts = DispatchQueue(label: "microphone-restarts")
    /// When the last buffer arrived, to measure a gap after a restart.
    private var lastBufferAt: Date?
    /// Counts device changes; a retry left over from an earlier one stops.
    private var changes = 0

    func start(writingTo url: URL) throws {
        let format = engine.inputNode.outputFormat(forBus: 0)
        guard format.channelCount > 0 else { throw HelperError(description: "No microphone") }
        file = try ChannelFile(url: url, format: format)
        try listen()
    }

    private func listen() throws {
        let input = engine.inputNode
        guard input.inputFormat(forBus: 0).channelCount > 0 else { throw HelperError(description: "No microphone") }
        var resumed = lastBufferAt != nil
        observer = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
        ) { [weak self] _ in self?.restart() }
        // No format: right after a device change the node's output format is
        // stale, and a tap in that format throws; buffers come in whatever the
        // device delivers and ChannelFile converts them.
        input.installTap(onBus: 0, bufferSize: 4096, format: nil) { [weak self] buffer, _ in
            guard let self, let file = self.file else { return }
            let now = Date()
            if resumed, let last = self.lastBufferAt {
                resumed = false
                let gap = now.timeIntervalSince(last) - Double(buffer.frameLength) / buffer.format.sampleRate
                if gap > 0.05 {
                    do { try file.writeSilence(seconds: gap) } catch { self.writeErrors += 1 }
                    self.live.skip(seconds: gap)
                }
            }
            self.lastBufferAt = now
            do {
                try file.write(buffer)
                self.frames += Int64(buffer.frameLength)
            } catch {
                self.writeErrors += 1
            }
            self.live.process(buffer)
        }
        try engine.start()
    }

    private func detach() {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }

    private func restart() {
        restarts.async {
            self.changes += 1
            self.relisten(change: self.changes, attempt: 1)
        }
    }

    /// A device that is still switching can refuse to start; it is tried
    /// again every half second for a while, then on the next device change.
    /// Runs on `restarts`.
    private func relisten(change: Int, attempt: Int) {
        guard change == changes, file != nil else { return }
        detach()
        engine = AVAudioEngine()
        do {
            try listen()
        } catch where attempt < 10 {
            restarts.asyncAfter(deadline: .now() + 0.5) {
                self.relisten(change: change, attempt: attempt + 1)
            }
        } catch {
            emit(["event": "warning", "channel": "mic", "message": "Microphone not restarted: \(error)"])
        }
    }

    func stop() {
        restarts.sync {
            detach()
            file = nil
        }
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
