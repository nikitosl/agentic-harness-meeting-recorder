// Records a meeting on macOS 14.4+: the call audio (everything the Mac plays,
// through a Core Audio process tap) and the microphone, each into its own AAC
// file, until it reads "stop" on stdin or gets SIGTERM/SIGINT.
//
//   meeting-recorder-helper record --mic <file.m4a> --system <file.m4a>
//
// It prints JSON lines: {"event":"started","channels":["mic","system"]},
// {"event":"error","message":"..."} and {"event":"stopped"}. A channel that
// cannot start is reported and left out; with neither channel it exits 2,
// and it exits 3 when audio could not be written to a file.
//
// The approach follows Apple's process tap API as used by AudioCap
// (github.com/insidegui/AudioCap, BSD-2-Clause).

import AVFoundation
import CoreAudio
import Foundation

func emit(_ fields: [String: Any]) {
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

/// Everything the Mac plays, through a private process tap on an aggregate device.
final class CallAudioRecorder {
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
    FileHandle.standardError.write("usage: meeting-recorder-helper record --mic <file> --system <file>\n".data(using: .utf8)!)
    exit(64)
}

let call = CallAudioRecorder()
let mic = MicrophoneRecorder()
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
        if line.trimmingCharacters(in: .whitespaces) == "stop" { break }
    }
    // "stop", or stdin closed because the app went away.
    DispatchQueue.main.async { finish() }
}
_ = signals
dispatchMain()
