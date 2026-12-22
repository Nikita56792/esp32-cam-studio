#pragma once

#include <Arduino.h>
#include <stddef.h>
#include <stdint.h>

#include "config.h"

// ============================================================================
// HW-508 Max-Loudness Passive Piezo Buzzer Audio Engine
// ----------------------------------------------------------------------------
// Hardware isolation (AI-Thinker ESP32-CAM):
//   - Camera XCLK : LEDC Timer 0 / Channel 0
//   - Flash LED   : LEDC Timer 1 / Channel 1
//   - Audio Engine: LEDC_LOW_SPEED_MODE, LEDC_TIMER_2,
//                   LEDC_CHANNEL_2 (primary pin, default GPIO 13),
//                   LEDC_CHANNEL_3 (differential overdrive pin, default GPIO 12)
//
// Dual-mode output:
//   1. PCM Voice/Music Streaming (62.5 kHz 8-bit PWM DAC + optional 6.6 Vpp
//      push-pull differential overdrive, 32 KB lock-free ring buffer, esp_timer)
//   2. Max-Loudness Square-Wave Tone / Siren / Alarm / Melody Engine
//      (10-bit resonant square wave, 180-deg hpoint=512 differential H-bridge)
// ============================================================================

static constexpr int AUDIO_DEFAULT_TONE_FREQ_HZ = 2700;
static constexpr int AUDIO_MIN_TONE_FREQ_HZ = 100;
static constexpr int AUDIO_MAX_TONE_FREQ_HZ = 10000;

// Validate GPIO against safe ESP32-CAM pins (13, 12, 4, 2, 14, 15).
// Rejects all camera, PSRAM, SPI flash, UART, and status LED pins.
bool audioIsAllowedPin(int pin);

// Initialize ring buffer, mutexes, esp_timer, load NVS config, sync g_state.audio.
bool audioInit();

// Start background FreeRTOS task driving non-blocking tones, sirens, melodies,
// and PCM auto-silence / buffer telemetry via audioTick().
void audioStartTask();

// Non-blocking periodic engine tick (called by audio task every ~10 ms).
void audioTick();

// Validate, apply, and persist audio configuration (I2S ES7148 or PWM HW-508) to NVS.
// Pass negative values for pin/diffPin/volume, <=0 for sampleRate, or nullptr for backend to keep current.
bool audioConfigure(int pin,
                    int diffPin,
                    bool differential,
                    int volume,
                    bool boost,
                    int sampleRate = AUDIO_DEFAULT_SAMPLE_RATE,
                    const char* backend = nullptr);

// Play a resonant square-wave tone (100..10000 Hz, default 2700 Hz sweet-spot).
// durationMs: >0 auto-stops after durationMs; 0 plays continuously until audioStop().
// dutyPct: 1..95 (50 = maximum acoustic output).
// diffOverride: -1 = use configured differential, 0 = force single-ended, 1 = force differential.
bool audioPlayTone(int freq,
                   int durationMs = 500,
                   int dutyPct = 50,
                   int diffOverride = -1);

// Play a built-in siren or melody pattern non-blockingly via audioTick().
// Sirens  : "alarm", "police", "resonant", "sos", "sweep"
// Melodies: "imperial", "tetris", "nokia", "mario", "beethoven"
// If melody is non-empty, plays that melody; otherwise plays pattern (or melody if pattern matches one).
bool audioPlaySiren(const String& pattern,
                    const String& melody = "",
                    int durationMs = 5000,
                    int freqMin = 2000,
                    int freqMax = 4000);

// Push unsigned 8-bit PCM samples (default 8 kHz) into the lock-free 32 KB ring buffer.
// Automatically switches engine into 62.5 kHz PWM-DAC streaming mode.
// Returns number of bytes accepted into the ring buffer.
size_t audioPushPcm(const uint8_t* data, size_t len);

// Immediately silence all HW-508 outputs (0% duty / LOW idle), stop timers/patterns,
// clear ring buffer, and reset g_state.audio to idle.
void audioStop();

// Current PCM ring buffer fill level (0..100%).
int audioGetBufferPct();
