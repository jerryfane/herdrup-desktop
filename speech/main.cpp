#include "whisper.h"
#define MA_NO_ENCODING
#define MA_NO_RESOURCE_MANAGER
#define MA_NO_NODE_GRAPH
#define MA_NO_ENGINE
#define MA_NO_NULL
#define MINIAUDIO_IMPLEMENTATION
#include "miniaudio.h"
#include "json.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <cstdlib>
#include <iostream>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

using json = nlohmann::json;
constexpr size_t rate = WHISPER_SAMPLE_RATE;

// Audio never leaves this process: native capture -> bounded PCM ring -> whisper.
// The control pipe carries only stop and finish; stdout carries text, state and an RMS meter.
struct Capture {
    std::mutex mutex;
    std::condition_variable changed;
    std::vector<float> ring = std::vector<float>(rate * 30);
    // stopped aborts inference at once; finishing (capture already released) transcribes the
    // audio not yet inferred and reports the result as final.
    std::atomic<bool> stopped{false};
    std::atomic<bool> finishing{false};
    bool overflow = false;
    size_t read = 0, count = 0;
    std::atomic<float> level{0};

    static void receive(ma_device * device, void *, const void * input, ma_uint32 frames) {
        auto & self = *static_cast<Capture *>(device->pUserData);
        if (!input) return;
        const auto * pcm = static_cast<const float *>(input);
        double energy = 0;
        for (size_t i = 0; i < frames; ++i) energy += pcm[i] * pcm[i];
        self.level = std::min(1.0f, static_cast<float>(std::sqrt(energy / std::max(1u, frames))) * 8);
        {
            std::lock_guard<std::mutex> lock(self.mutex);
            if (frames > self.ring.size() - self.count) { self.overflow = true; }
            else {
                const size_t write = (self.read + self.count) % self.ring.size();
                const size_t first = std::min<size_t>(frames, self.ring.size() - write);
                std::copy_n(pcm, first, self.ring.data() + write);
                std::copy_n(pcm + first, frames - first, self.ring.data());
                self.count += frames;
            }
        }
        self.changed.notify_one();
    }
};

static std::mutex emitMutex;
static void emit(const json & event) {
    std::lock_guard<std::mutex> lock(emitMutex);
    std::cout << event.dump() << '\n' << std::flush;
}
static std::string normalizeLocale(std::string locale) {
    const auto separator = locale.find_first_of("-_");
    if (separator != std::string::npos) locale.resize(separator);
    std::transform(locale.begin(), locale.end(), locale.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return locale;
}
static std::string trim(std::string text) {
    const auto first = text.find_first_not_of(" \t\r\n");
    if (first == std::string::npos) return {};
    const auto last = text.find_last_not_of(" \t\r\n");
    return text.substr(first, last - first + 1);
}
static bool silentTail(const std::vector<float> & audio, size_t count) {
    count = std::min(count, audio.size());
    if (count == 0) return true;
    double energy = 0;
    for (size_t i = audio.size() - count; i < audio.size(); ++i) energy += audio[i] * audio[i];
    return energy / count < 0.000001;
}
static void transcribe(whisper_context * context, Capture & capture, const std::string & locale, bool previewOnly = false) {
    auto params = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
    params.n_threads = std::max(1u, std::min(4u, std::thread::hardware_concurrency()));
    params.language = locale.c_str();
    params.translate = false;
    params.no_context = true;
    params.abort_callback_user_data = &capture;
    params.no_timestamps = true;
    params.single_segment = true;
    params.print_progress = params.print_realtime = params.print_timestamps = params.print_special = false;
    params.greedy.best_of = 1;
    // A finish also aborts a partial inference in flight, so a finish costs at most one
    // inference: the final one, over the same audio and more. Only stop aborts the final one.
    auto finalParams = params;
    params.abort_callback = [](void * user) {
        const auto & self = *static_cast<Capture *>(user);
        return self.stopped.load() || self.finishing.load();
    };
    finalParams.abort_callback = [](void * user) { return static_cast<Capture *>(user)->stopped.load(); };
    std::vector<float> audio;
    audio.reserve(rate * 30);
    size_t inferred = 0;
    std::string committed, previous, partial;
    auto lastMeter = std::chrono::steady_clock::now();
    for (;;) {
        bool stopped, finishing;
        {
            std::unique_lock<std::mutex> lock(capture.mutex);
            capture.changed.wait_for(lock, std::chrono::milliseconds(100), [&] { return capture.stopped.load() || capture.finishing.load() || capture.count >= rate / 10 || capture.overflow; });
            if (capture.overflow || audio.size() + capture.count > rate * 30) {
                if (previewOnly) {
                    // OpenRouter's PCM16 capture is the source of truth: drop stale preview audio
                    // rather than aborting the recording on a slow CPU.
                    capture.read = 0;
                    capture.count = 0;
                    capture.overflow = false;
                    audio.clear();
                    inferred = 0;
                    partial.clear();
                    if (capture.stopped) return;
                    continue;
                }
                emit({{"state", "error"}, {"error", "Dictation could not keep up with the microphone. Try again with fewer applications running."}});
                std::exit(1);
            }
            const size_t first = std::min(capture.count, capture.ring.size() - capture.read);
            audio.insert(audio.end(), capture.ring.data() + capture.read, capture.ring.data() + capture.read + first);
            audio.insert(audio.end(), capture.ring.data(), capture.ring.data() + capture.count - first);
            capture.read = (capture.read + capture.count) % capture.ring.size();
            capture.count = 0;
            stopped = capture.stopped;
            finishing = capture.finishing;
        }
        const auto now = std::chrono::steady_clock::now();
        if (stopped) { if (!previewOnly) emit({{"state", "stopped"}}); return; }
        if (finishing && !previewOnly) {
            // The tail said since the last inference, however short: whisper takes at least
            // half a second, so a shorter one is padded with silence.
            if (audio.size() > inferred && !silentTail(audio, audio.size())) {
                if (audio.size() < rate / 2) audio.resize(rate / 2, 0.0f);
                if (whisper_full(context, finalParams, audio.data(), static_cast<int>(audio.size())) != 0) {
                    if (capture.stopped) { emit({{"state", "stopped"}}); return; }
                    emit({{"state", "error"}, {"error", "On-device speech recognition failed."}}); std::exit(1);
                }
                partial.clear();
                for (int i = 0; i < whisper_full_n_segments(context); ++i) partial += whisper_full_get_segment_text(context, i);
                partial = trim(std::move(partial));
            } else if (audio.size() > inferred) { partial.clear(); }
            const std::string text = committed.empty() ? partial : partial.empty() ? committed : committed + " " + partial;
            emit({{"state", "final"}, {"text", text}});
            emit({{"state", "stopped"}});
            return;
        }
        if (!previewOnly && now - lastMeter >= std::chrono::milliseconds(100)) {
            emit({{"state", "recording"}, {"level", capture.level.load()}}); lastMeter = now;
        }
        const bool commit = audio.size() >= rate * 20 || (audio.size() >= rate * 10 && silentTail(audio, rate / 2));
        if (audio.size() >= rate / 2 && (commit || audio.size() >= inferred + rate)) {
            if (!silentTail(audio, audio.size())) {
                if (whisper_full(context, params, audio.data(), static_cast<int>(audio.size())) != 0) {
                    if (capture.stopped) { if (!previewOnly) emit({{"state", "stopped"}}); return; }
                    // Finish aborted it: the final inference covers this audio, uncommitted.
                    if (capture.finishing && !previewOnly) continue;
                    if (previewOnly) return;
                    emit({{"state", "error"}, {"error", "On-device speech recognition failed."}}); std::exit(1);
                }
                partial.clear();
                for (int i = 0; i < whisper_full_n_segments(context); ++i) partial += whisper_full_get_segment_text(context, i);
                partial = trim(std::move(partial));
            } else { partial.clear(); }
            inferred = audio.size();
            const std::string text = committed.empty() ? partial : partial.empty() ? committed : committed + " " + partial;
            if (text != previous) { emit({{"state", "recording"}, {"text", text}}); previous = text; }
        }
        if (commit) {
            if (!partial.empty()) { if (!committed.empty()) committed += " "; committed += partial; }
            partial.clear(); audio.clear(); inferred = 0;
        }
    }
}

// Capture only (--capture [model locale]), for OpenRouter dictation: records 16 kHz mono PCM16,
// at most 120 s (the rest is dropped), in memory only. When a local model and locale are given
// and load cleanly, whisper runs in parallel for live partial text while recording; on finish
// stdout carries the recording as one line and the process ends, whatever the preview is doing:
// {"state":"audio","samples":N,"data":"<base64 WAV>"}. Never a file.
struct Recording {
    static constexpr size_t maxSamples = rate * 120;
    std::mutex mutex;
    std::vector<int16_t> pcm;
    std::atomic<float> level{0};
    Capture * preview = nullptr;

    static void receive(ma_device * device, void *, const void * input, ma_uint32 frames) {
        auto & self = *static_cast<Recording *>(device->pUserData);
        if (!input) return;
        const auto * samples = static_cast<const float *>(input);
        size_t kept = 0;
        {
            std::lock_guard<std::mutex> lock(self.mutex);
            // At the cap recording stops: the meter falls silent with it.
            if (self.pcm.size() >= maxSamples) { self.level = 0; return; }
            double energy = 0;
            for (size_t i = 0; i < frames; ++i) energy += samples[i] * samples[i];
            self.level = std::min(1.0f, static_cast<float>(std::sqrt(energy / std::max(1u, frames))) * 8);
            kept = std::min<size_t>(frames, maxSamples - self.pcm.size());
            for (size_t i = 0; i < kept; ++i) {
                self.pcm.push_back(static_cast<int16_t>(std::lround(std::clamp(samples[i], -1.0f, 1.0f) * 32767.0f)));
            }
        }
        if (self.preview && kept > 0) {
            auto & preview = *self.preview;
            {
                std::lock_guard<std::mutex> lock(preview.mutex);
                if (kept > preview.ring.size() - preview.count) { preview.overflow = true; }
                else {
                    const size_t write = (preview.read + preview.count) % preview.ring.size();
                    const size_t first = std::min<size_t>(kept, preview.ring.size() - write);
                    std::copy_n(samples, first, preview.ring.data() + write);
                    std::copy_n(samples + first, kept - first, preview.ring.data());
                    preview.count += kept;
                }
            }
            preview.changed.notify_one();
        }
    }
};

static std::string base64(const std::string & bytes) {
    static const char * alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve((bytes.size() + 2) / 3 * 4);
    size_t i = 0;
    for (; i + 2 < bytes.size(); i += 3) {
        const uint32_t n = (uint8_t(bytes[i]) << 16) | (uint8_t(bytes[i + 1]) << 8) | uint8_t(bytes[i + 2]);
        out += alphabet[n >> 18]; out += alphabet[(n >> 12) & 63]; out += alphabet[(n >> 6) & 63]; out += alphabet[n & 63];
    }
    if (i < bytes.size()) {
        uint32_t n = uint8_t(bytes[i]) << 16;
        if (i + 1 < bytes.size()) n |= uint8_t(bytes[i + 1]) << 8;
        out += alphabet[n >> 18]; out += alphabet[(n >> 12) & 63];
        out += i + 1 < bytes.size() ? alphabet[(n >> 6) & 63] : '=';
        out += '=';
    }
    return out;
}

// A RIFF WAV of 16 kHz mono PCM16 little-endian samples (VoiceWAVEncoder).
static std::string wav(const std::vector<int16_t> & pcm) {
    std::string out;
    const auto put = [&](uint32_t value, int bytes) { for (int i = 0; i < bytes; ++i) out += static_cast<char>((value >> (8 * i)) & 0xff); };
    const uint32_t dataBytes = static_cast<uint32_t>(pcm.size() * 2);
    out.reserve(44 + dataBytes);
    out += "RIFF"; put(36 + dataBytes, 4); out += "WAVE";
    out += "fmt "; put(16, 4); put(1, 2); put(1, 2); put(rate, 4); put(rate * 2, 4); put(2, 2); put(16, 2);
    out += "data"; put(dataBytes, 4);
    for (const int16_t sample : pcm) put(static_cast<uint16_t>(sample), 2);
    return out;
}

static int captureOnly(const std::string & modelPath = {}, const std::string & rawLocale = {}) {
    whisper_context * previewContext = nullptr;
    std::string locale;
    if (!modelPath.empty() && !rawLocale.empty()) {
        locale = normalizeLocale(rawLocale);
        if (whisper_lang_id(locale.c_str()) >= 0) {
            auto options = whisper_context_default_params();
            options.use_gpu = false;
            previewContext = whisper_init_from_file_with_params(modelPath.c_str(), options);
            if (previewContext && !whisper_is_multilingual(previewContext) && locale != "en") {
                whisper_free(previewContext);
                previewContext = nullptr;
            }
        }
    }
    Capture previewCapture;
    Recording recording;
    recording.pcm.reserve(Recording::maxSamples);
    if (previewContext) recording.preview = &previewCapture;
    auto config = ma_device_config_init(ma_device_type_capture);
    config.capture.format = ma_format_f32;
    config.capture.channels = 1;
    config.sampleRate = rate;
    config.dataCallback = Recording::receive;
    config.pUserData = &recording;
    ma_device device;
    if (ma_device_init(nullptr, &config, &device) != MA_SUCCESS) {
        if (previewContext) whisper_free(previewContext);
        emit({{"state", "error"}, {"error", "Microphone unavailable. Allow Herdrup microphone access in system settings and try again."}}); return 1;
    }
    if (ma_device_start(&device) != MA_SUCCESS) {
        ma_device_uninit(&device);
        if (previewContext) whisper_free(previewContext);
        emit({{"state", "error"}, {"error", "The microphone could not start."}}); return 1;
    }
    emit({{"state", "recording"}, {"level", 0}});
    std::mutex meterMutex;
    std::condition_variable meterChanged;
    bool ended = false;
    std::thread meter([&] {
        std::unique_lock<std::mutex> lock(meterMutex);
        while (!meterChanged.wait_for(lock, std::chrono::milliseconds(100), [&] { return ended; })) {
            emit({{"state", "recording"}, {"level", recording.level.load()}});
        }
    });
    std::thread previewWorker;
    if (previewContext) {
        previewWorker = std::thread([&] { transcribe(previewContext, previewCapture, locale, true); });
    }
    std::string command;
    while (std::getline(std::cin, command) && command != "stop" && command != "finish") {}
    ma_device_uninit(&device);
    { std::lock_guard<std::mutex> lock(meterMutex); ended = true; }
    meterChanged.notify_one();
    meter.join();
    json last = {{"state", "stopped"}};
    if (command == "finish") last = {{"state", "audio"}, {"samples", recording.pcm.size()}, {"data", base64(wav(recording.pcm))}};
    // The preview isn't joined: whisper can't be aborted inside an encoder pass, which takes
    // seconds on a slow CPU. emitMutex stays held to the end, so no partial of it is written,
    // whole or cut off, after the last line.
    std::lock_guard<std::mutex> lock(emitMutex);
    std::cout << last.dump() << '\n' << std::flush;
    std::_Exit(0);
}

int main(int argc, char ** argv) {
    if (argc == 2 && std::string(argv[1]) == "--capture") return captureOnly();
    if (argc == 4 && std::string(argv[1]) == "--capture") return captureOnly(argv[2], argv[3]);
    if (argc != 3) { emit({{"state", "error"}, {"error", "Expected a local model path and speech locale."}}); return 2; }
    const std::string locale = normalizeLocale(argv[2]);
    if (whisper_lang_id(locale.c_str()) < 0) { emit({{"state", "error"}, {"error", "On-device dictation is not available for this language."}}); return 1; }
    auto options = whisper_context_default_params(); options.use_gpu = false;
    auto * context = whisper_init_from_file_with_params(argv[1], options);
    if (!context) { emit({{"state", "error"}, {"error", "The offline speech model could not be loaded. Reinstall Herdrup to restore it."}}); return 1; }
    if (!whisper_is_multilingual(context) && locale != "en") {
        whisper_free(context); emit({{"state", "error"}, {"error", "The installed speech model does not support this language."}}); return 1;
    }
    Capture capture;
    auto config = ma_device_config_init(ma_device_type_capture);
    config.capture.format = ma_format_f32;
    config.capture.channels = 1;
    config.sampleRate = rate;
    config.dataCallback = Capture::receive;
    config.pUserData = &capture;
    ma_device device;
    if (ma_device_init(nullptr, &config, &device) != MA_SUCCESS) {
        whisper_free(context); emit({{"state", "error"}, {"error", "Microphone unavailable. Allow Herdrup microphone access in system settings and try again."}}); return 1;
    }
    if (ma_device_start(&device) != MA_SUCCESS) {
        ma_device_uninit(&device); whisper_free(context); emit({{"state", "error"}, {"error", "The microphone could not start."}}); return 1;
    }
    emit({{"state", "recording"}, {"level", 0}});
    std::thread worker([&] { transcribe(context, capture, locale); });
    // stop (or the control pipe closing) aborts; finish transcribes what was captured first.
    std::string command;
    while (std::getline(std::cin, command) && command != "stop" && command != "finish") {}
    const bool finish = command == "finish";
    // Release capture before waiting for final inference: every captured sample is in the ring.
    ma_device_uninit(&device);
    {
        std::lock_guard<std::mutex> lock(capture.mutex);
        if (finish) capture.finishing = true; else capture.stopped = true;
    }
    capture.changed.notify_one();
    worker.join();
    whisper_free(context);
    return 0;
}
