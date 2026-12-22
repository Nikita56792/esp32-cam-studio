#include "audio_hw508.h"

#include <Preferences.h>
#include <atomic>
#include <string.h>

#include "app_state.h"
#include "driver/gpio.h"
#include "driver/ledc.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

namespace {

static const char* TAG = "audio_hw508";
static constexpr const char* AUDIO_NVS_NS = "audio_hw508";

// Dedicated LEDC hardware resources (zero overlap with Camera Timer0/Ch0 & Flash Timer1/Ch1)
static constexpr ledc_mode_t AUDIO_LEDC_MODE = LEDC_LOW_SPEED_MODE;
static constexpr ledc_timer_t AUDIO_LEDC_TIMER = LEDC_TIMER_2;
static constexpr ledc_channel_t AUDIO_LEDC_CH_PRIMARY = LEDC_CHANNEL_2;
static constexpr ledc_channel_t AUDIO_LEDC_CH_DIFF = LEDC_CHANNEL_3;

// PCM PWM-DAC settings (62.5 kHz, 8-bit -> exact APB_CLK/5 integer divider on ESP32)
static constexpr uint32_t AUDIO_PCM_CARRIER_HZ = AUDIO_PWM_CARRIER_FREQ;
static constexpr ledc_timer_bit_t AUDIO_PCM_RES_BITS = LEDC_TIMER_8_BIT;
static constexpr uint32_t AUDIO_PCM_MAX_DUTY = 255;

// Square-wave Tone/Siren/Melody settings (10-bit: 100..10000 Hz, 50% duty = 512, diff hpoint = 512)
static constexpr ledc_timer_bit_t AUDIO_TONE_RES_BITS = LEDC_TIMER_10_BIT;
static constexpr uint32_t AUDIO_TONE_MAX_DUTY = 1023;
static constexpr uint32_t AUDIO_TONE_HALF_CYCLE = 512;

// Lock-free circular ring buffer (32,768 bytes = ~4.1 s at 8 kHz)
static constexpr uint32_t RING_SIZE = AUDIO_RINGBUF_SIZE;
static constexpr uint32_t RING_MASK = RING_SIZE - 1;
static_assert((RING_SIZE & (RING_SIZE - 1)) == 0, "AUDIO_RINGBUF_SIZE must be a power of 2");

static constexpr uint32_t PCM_UNDERRUN_SILENCE_MS = 250;

enum HwMode : uint8_t {
  HW_MODE_NONE = 0,
  HW_MODE_PCM = 1,
  HW_MODE_TONE = 2
};

enum EngineMode : uint8_t {
  ENGINE_IDLE = 0,
  ENGINE_PCM = 1,
  ENGINE_TONE = 2,
  ENGINE_SIREN = 3,
  ENGINE_MELODY = 4
};

enum SirenType : uint8_t {
  SIREN_NONE = 0,
  SIREN_ALARM = 1,
  SIREN_POLICE = 2,
  SIREN_RESONANT = 3,
  SIREN_SOS = 4,
  SIREN_SWEEP = 5
};

struct MelodyNote {
  uint16_t freq;
  uint16_t durationMs;
};

// Musical note frequencies (Octaves 5..7 for maximum HW-508 passive piezo SPL & clarity)
static constexpr uint16_t N_REST = 0;
static constexpr uint16_t N_C5 = 523;
static constexpr uint16_t N_CS5 = 554;
static constexpr uint16_t N_D5 = 587;
static constexpr uint16_t N_DS5 = 622;
static constexpr uint16_t N_E5 = 659;
static constexpr uint16_t N_F5 = 698;
static constexpr uint16_t N_FS5 = 740;
static constexpr uint16_t N_G5 = 784;
static constexpr uint16_t N_GS5 = 831;
static constexpr uint16_t N_A5 = 880;
static constexpr uint16_t N_AS5 = 932;
static constexpr uint16_t N_B5 = 988;

static constexpr uint16_t N_C6 = 1047;
static constexpr uint16_t N_CS6 = 1109;
static constexpr uint16_t N_D6 = 1175;
static constexpr uint16_t N_DS6 = 1245;
static constexpr uint16_t N_E6 = 1319;
static constexpr uint16_t N_F6 = 1397;
static constexpr uint16_t N_FS6 = 1480;
static constexpr uint16_t N_G6 = 1568;
static constexpr uint16_t N_GS6 = 1661;
static constexpr uint16_t N_A6 = 1760;
static constexpr uint16_t N_AS6 = 1865;
static constexpr uint16_t N_B6 = 1976;

static constexpr uint16_t N_C7 = 2093;
static constexpr uint16_t N_CS7 = 2217;
static constexpr uint16_t N_D7 = 2349;
static constexpr uint16_t N_DS7 = 2489;
static constexpr uint16_t N_E7 = 2637;

// 1. Star Wars - Imperial March
static const MelodyNote kMelodyImperial[] = {
    {N_A5, 500},  {N_A5, 500},  {N_A5, 500},  {N_F5, 350},  {N_C6, 150},
    {N_A5, 500},  {N_F5, 350},  {N_C6, 150},  {N_A5, 650},  {N_REST, 150},
    {N_E6, 500},  {N_E6, 500},  {N_E6, 500},  {N_F6, 350},  {N_C6, 150},
    {N_GS5, 500}, {N_F5, 350},  {N_C6, 150},  {N_A5, 650},  {N_REST, 150},
    {N_A6, 500},  {N_A5, 300},  {N_A5, 150},  {N_A6, 500},  {N_GS6, 325},
    {N_G6, 175},  {N_FS6, 125}, {N_F6, 125},  {N_FS6, 250}, {N_REST, 200},
    {N_AS5, 250}, {N_DS6, 500}, {N_D6, 325},  {N_CS6, 175}, {N_C6, 125},
    {N_B5, 125},  {N_C6, 250},  {N_REST, 200},
    {N_F5, 250},  {N_GS5, 500}, {N_F5, 350},  {N_A5, 125},  {N_C6, 500},
    {N_A5, 375},  {N_C6, 125},  {N_E6, 650},
};

// 2. Tetris - Korobeiniki
static const MelodyNote kMelodyTetris[] = {
    {N_E6, 400}, {N_B5, 200}, {N_C6, 200}, {N_D6, 400}, {N_C6, 200}, {N_B5, 200},
    {N_A5, 400}, {N_A5, 200}, {N_C6, 200}, {N_E6, 400}, {N_D6, 200}, {N_C6, 200},
    {N_B5, 400}, {N_B5, 200}, {N_C6, 200}, {N_D6, 400}, {N_E6, 400},
    {N_C6, 400}, {N_A5, 400}, {N_A5, 400}, {N_REST, 200},
    {N_D6, 400}, {N_F6, 200}, {N_A6, 400}, {N_G6, 200}, {N_F6, 200},
    {N_E6, 600}, {N_C6, 200}, {N_E6, 400}, {N_D6, 200}, {N_C6, 200},
    {N_B5, 400}, {N_B5, 200}, {N_C6, 200}, {N_D6, 400}, {N_E6, 400},
    {N_C6, 400}, {N_A5, 400}, {N_A5, 400},
};

// 3. Nokia Tune - Gran Vals (octave 6-7 piezo sweet spot)
static const MelodyNote kMelodyNokia[] = {
    {N_E7, 150},  {N_D7, 150},  {N_FS6, 300}, {N_GS6, 300},
    {N_CS7, 150}, {N_B6, 150},  {N_D6, 300},  {N_E6, 300},
    {N_B6, 150},  {N_A6, 150},  {N_CS6, 300}, {N_E6, 300},
    {N_A6, 650},
};

// 4. Super Mario Bros. - Overworld Theme
static const MelodyNote kMelodyMario[] = {
    {N_E6, 150}, {N_E6, 150}, {N_REST, 150}, {N_E6, 150}, {N_REST, 150},
    {N_C6, 150}, {N_E6, 300}, {N_G6, 300},   {N_REST, 300}, {N_G5, 300}, {N_REST, 300},
    {N_C6, 300}, {N_REST, 150}, {N_G5, 300}, {N_REST, 150}, {N_E5, 300}, {N_REST, 150},
    {N_A5, 250}, {N_B5, 250}, {N_AS5, 150},  {N_A5, 300},
    {N_G5, 200}, {N_E6, 200}, {N_G6, 200},   {N_A6, 300}, {N_F6, 150}, {N_G6, 150},
    {N_REST, 150}, {N_E6, 300}, {N_C6, 150}, {N_D6, 150}, {N_B5, 350},
};

// 5. Beethoven - Fur Elise
static const MelodyNote kMelodyBeethoven[] = {
    {N_E6, 180}, {N_DS6, 180}, {N_E6, 180}, {N_DS6, 180}, {N_E6, 180},
    {N_B5, 180}, {N_D6, 180},  {N_C6, 180}, {N_A5, 360},  {N_REST, 180},
    {N_C5, 180}, {N_E5, 180},  {N_A5, 180}, {N_B5, 360},  {N_REST, 180},
    {N_E5, 180}, {N_GS5, 180}, {N_B5, 180}, {N_C6, 360},  {N_REST, 180},
    {N_E5, 180}, {N_E6, 180},  {N_DS6, 180}, {N_E6, 180}, {N_DS6, 180},
    {N_E6, 180}, {N_B5, 180},  {N_D6, 180}, {N_C6, 180},  {N_A5, 450},
};

// International Morse SOS step sequence at 2700 Hz (on/off duration in ms)
struct SosStep {
  bool on;
  uint16_t durationMs;
};

static const SosStep kSosSteps[] = {
    // S: . . .
    {true, 120}, {false, 100}, {true, 120}, {false, 100}, {true, 120}, {false, 260},
    // O: - - -
    {true, 360}, {false, 100}, {true, 360}, {false, 100}, {true, 360}, {false, 260},
    // S: . . .
    {true, 120}, {false, 100}, {true, 120}, {false, 100}, {true, 120}, {false, 700},
};

// Synchronization & runtime handles
static SemaphoreHandle_t s_ledcMutex = nullptr;
static SemaphoreHandle_t s_pushMutex = nullptr;
static TaskHandle_t s_audioTaskHandle = nullptr;
static esp_timer_handle_t s_pcmTimer = nullptr;
static bool s_initialized = false;

// Lock-free SPSC ring buffer state (consumer = esp_timer, producer = s_pushMutex guarded)
static uint8_t* s_ringBuf = nullptr;
static std::atomic<uint32_t> s_ringHead{0};
static std::atomic<uint32_t> s_ringTail{0};

// Saved configuration
static int s_cfgPin = AUDIO_DEFAULT_PIN;
static int s_cfgDiffPin = AUDIO_DEFAULT_DIFF_PIN;
static bool s_cfgDifferential = AUDIO_DEFAULT_DIFFERENTIAL;
static int s_cfgVolume = AUDIO_DEFAULT_VOLUME;
static bool s_cfgBoost = (AUDIO_DEFAULT_BOOST != 0);
static int s_cfgSampleRate = AUDIO_DEFAULT_SAMPLE_RATE;

// Real-time atomics read directly by 8 kHz PCM callback
static std::atomic<bool> s_pcmTimerActive{false};
static std::atomic<bool> s_pcmAutoSilenced{false};
static std::atomic<bool> s_rtDiffEnabled{false};
static std::atomic<int> s_rtVolume{AUDIO_DEFAULT_VOLUME};
static std::atomic<bool> s_rtBoost{AUDIO_DEFAULT_BOOST != 0};
static std::atomic<uint32_t> s_rtUnderrunLimitTicks{AUDIO_DEFAULT_SAMPLE_RATE / 4};
static uint32_t s_pcmUnderrunTicks = 0;

// Hardware state (protected by s_ledcMutex)
static HwMode s_hwMode = HW_MODE_NONE;
static int s_boundPrimaryPin = -1;
static int s_boundDiffPin = -1;
static bool s_hwDiffActive = false;
static uint32_t s_currentToneFreq = 0;
static uint32_t s_currentToneDuty = 0;

// High-level playback state (protected by s_ledcMutex)
static EngineMode s_engineMode = ENGINE_IDLE;
static uint32_t s_playbackStartMs = 0;
static uint32_t s_playbackEndMs = 0;  // 0 = continuous / until melody ends

// Tone parameters
static int s_toneDutyPct = 50;
static bool s_toneUseDiff = false;

// Siren state
static SirenType s_sirenType = SIREN_NONE;
static int s_sirenFreqMin = 2000;
static int s_sirenFreqMax = 4000;
static uint32_t s_sirenStepMs = 0;
static uint32_t s_sirenPhase = 0;
static int s_sirenCurFreq = AUDIO_DEFAULT_TONE_FREQ_HZ;
static bool s_sirenRising = true;
static bool s_sirenOn = true;

// Melody state
static const MelodyNote* s_melodyNotes = nullptr;
static size_t s_melodyCount = 0;
static size_t s_melodyIdx = 0;
static uint32_t s_melodyStepMs = 0;
static bool s_melodyInGap = false;
static constexpr uint32_t MELODY_ARTICULATION_GAP_MS = 22;

static inline int clampInt(int v, int lo, int hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

static const char* engineModeName(EngineMode mode) {
  switch (mode) {
    case ENGINE_PCM:
      return "pcm";
    case ENGINE_TONE:
      return "tone";
    case ENGINE_SIREN:
      return "siren";
    case ENGINE_MELODY:
      return "melody";
    case ENGINE_IDLE:
    default:
      return "idle";
  }
}

static int computeBufferPct() {
  uint32_t head = s_ringHead.load(std::memory_order_acquire);
  uint32_t tail = s_ringTail.load(std::memory_order_acquire);
  uint32_t used = head - tail;
  if (used > RING_SIZE) {
    used = RING_SIZE;
  }
  return static_cast<int>((used * 100U) / RING_SIZE);
}

static void syncGlobalState(EngineMode mode, uint32_t freqHz, int bufferPct) {
  auto writeFields = [&]() {
    g_state.audio.pin = static_cast<int8_t>(s_cfgPin);
    g_state.audio.diff_pin = static_cast<int8_t>(s_cfgDiffPin);
    g_state.audio.differential = s_cfgDifferential;
    const char* name = engineModeName(mode);
    strncpy(g_state.audio.mode, name, sizeof(g_state.audio.mode) - 1);
    g_state.audio.mode[sizeof(g_state.audio.mode) - 1] = '\0';
    g_state.audio.volume = static_cast<uint8_t>(s_cfgVolume);
    g_state.audio.boost = s_cfgBoost ? 1 : 0;
    g_state.audio.sample_rate = static_cast<uint16_t>(s_cfgSampleRate);
    g_state.audio.buffer_pct = static_cast<uint8_t>(clampInt(bufferPct, 0, 100));
    g_state.audio.freq_hz = freqHz;
  };

  if (g_stateMutex != nullptr) {
    StateLockGuard lock(pdMS_TO_TICKS(50));
    if (lock.locked()) {
      writeFields();
    }
  } else {
    writeFields();
  }
}

static void releasePinLow(int pin) {
  if (!audioIsAllowedPin(pin)) {
    return;
  }
  gpio_reset_pin(static_cast<gpio_num_t>(pin));
  gpio_set_direction(static_cast<gpio_num_t>(pin), GPIO_MODE_OUTPUT);
  gpio_set_level(static_cast<gpio_num_t>(pin), 0);
}

// Stop both audio LEDC channels cleanly to 0V idle (caller must hold s_ledcMutex)
static void hwSilenceLocked() {
  if (s_boundPrimaryPin >= 0) {
    ledc_set_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY, 0);
    ledc_update_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY);
    ledc_stop(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY, 0);
  }
  if (s_boundDiffPin >= 0) {
    ledc_set_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF, 0);
    ledc_update_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF);
    ledc_stop(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF, 0);
  }
  s_currentToneFreq = 0;
  s_currentToneDuty = 0;
}

// Detach previously bound pins if pin assignment changed (caller must hold s_ledcMutex)
static void hwDetachAllLocked() {
  hwSilenceLocked();
  if (s_boundPrimaryPin >= 0) {
    releasePinLow(s_boundPrimaryPin);
    s_boundPrimaryPin = -1;
  }
  if (s_boundDiffPin >= 0) {
    releasePinLow(s_boundDiffPin);
    s_boundDiffPin = -1;
  }
  s_hwDiffActive = false;
  s_hwMode = HW_MODE_NONE;
}

// Configure LEDC Timer 2 + Channels 2 & 3 for 62.5 kHz 8-bit PCM PWM-DAC
// (caller must hold s_ledcMutex)
static bool hwConfigurePcmLocked(bool useDiff) {
  if (useDiff && (!audioIsAllowedPin(s_cfgDiffPin) || s_cfgDiffPin == s_cfgPin)) {
    useDiff = false;
  }

  // Release stale pins if changed
  if (s_boundPrimaryPin >= 0 && s_boundPrimaryPin != s_cfgPin) {
    ledc_stop(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY, 0);
    releasePinLow(s_boundPrimaryPin);
    s_boundPrimaryPin = -1;
  }
  if (s_boundDiffPin >= 0 && (!useDiff || s_boundDiffPin != s_cfgDiffPin)) {
    ledc_stop(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF, 0);
    releasePinLow(s_boundDiffPin);
    s_boundDiffPin = -1;
  }

  ledc_timer_config_t timerCfg = {};
  timerCfg.speed_mode = AUDIO_LEDC_MODE;
  timerCfg.duty_resolution = AUDIO_PCM_RES_BITS;
  timerCfg.timer_num = AUDIO_LEDC_TIMER;
  timerCfg.freq_hz = AUDIO_PCM_CARRIER_HZ;
  timerCfg.clk_cfg = LEDC_AUTO_CLK;
  timerCfg.deconfigure = false;

  esp_err_t err = ledc_timer_config(&timerCfg);
  if (err != ESP_OK) {
    ESP_LOGE(TAG, "ledc_timer_config PCM failed: %d", static_cast<int>(err));
    return false;
  }

  ledc_channel_config_t primaryCfg = {};
  primaryCfg.gpio_num = s_cfgPin;
  primaryCfg.speed_mode = AUDIO_LEDC_MODE;
  primaryCfg.channel = AUDIO_LEDC_CH_PRIMARY;
  primaryCfg.intr_type = LEDC_INTR_DISABLE;
  primaryCfg.timer_sel = AUDIO_LEDC_TIMER;
  primaryCfg.duty = 0;
  primaryCfg.hpoint = 0;
  primaryCfg.sleep_mode = LEDC_SLEEP_MODE_NO_ALIVE_NO_PD;
  primaryCfg.flags.output_invert = 0;

  err = ledc_channel_config(&primaryCfg);
  if (err != ESP_OK) {
    ESP_LOGE(TAG, "ledc_channel_config primary PCM failed: %d", static_cast<int>(err));
    return false;
  }
  s_boundPrimaryPin = s_cfgPin;

  if (useDiff) {
    ledc_channel_config_t diffCfg = {};
    diffCfg.gpio_num = s_cfgDiffPin;
    diffCfg.speed_mode = AUDIO_LEDC_MODE;
    diffCfg.channel = AUDIO_LEDC_CH_DIFF;
    diffCfg.intr_type = LEDC_INTR_DISABLE;
    diffCfg.timer_sel = AUDIO_LEDC_TIMER;
    diffCfg.duty = 0;
    diffCfg.hpoint = 0;
    diffCfg.sleep_mode = LEDC_SLEEP_MODE_NO_ALIVE_NO_PD;
    diffCfg.flags.output_invert = 0;

    err = ledc_channel_config(&diffCfg);
    if (err != ESP_OK) {
      ESP_LOGE(TAG, "ledc_channel_config diff PCM failed: %d", static_cast<int>(err));
      useDiff = false;
    } else {
      s_boundDiffPin = s_cfgDiffPin;
    }
  }

  s_hwDiffActive = useDiff;
  s_rtDiffEnabled.store(useDiff, std::memory_order_release);
  s_hwMode = HW_MODE_PCM;
  s_currentToneFreq = 0;
  s_currentToneDuty = 0;
  return true;
}

// Compute 10-bit square-wave duty from requested dutyPct (1..95) & volume (0..100).
// At dutyPct=50 and volume=100, duty = 512 (exact 50% square wave = maximum loudness).
static uint32_t computeToneDuty(int dutyPct) {
  if (s_cfgVolume <= 0 || dutyPct <= 0) {
    return 0;
  }
  int clampedPct = clampInt(dutyPct, 1, 95);
  uint32_t baseDuty = (clampedPct == 50)
                          ? AUDIO_TONE_HALF_CYCLE
                          : static_cast<uint32_t>((AUDIO_TONE_MAX_DUTY * clampedPct) / 100);
  uint32_t scaled = (baseDuty * static_cast<uint32_t>(s_cfgVolume)) / 100U;
  if (scaled == 0 && s_cfgVolume > 0) {
    scaled = 1;
  }
  if (scaled > AUDIO_TONE_MAX_DUTY) {
    scaled = AUDIO_TONE_MAX_DUTY;
  }
  return scaled;
}

// Configure LEDC Timer 2 + Channels 2 & 3 for 10-bit resonant square-wave mode.
// Differential pin uses hpoint = 512 (exact 180-degree inverted phase -> 6.6 Vpp H-bridge).
// (caller must hold s_ledcMutex)
static bool hwConfigureToneLocked(uint32_t freqHz, bool useDiff) {
  freqHz = static_cast<uint32_t>(
      clampInt(static_cast<int>(freqHz), AUDIO_MIN_TONE_FREQ_HZ, AUDIO_MAX_TONE_FREQ_HZ));

  if (useDiff && (!audioIsAllowedPin(s_cfgDiffPin) || s_cfgDiffPin == s_cfgPin)) {
    useDiff = false;
  }

  if (s_boundPrimaryPin >= 0 && s_boundPrimaryPin != s_cfgPin) {
    ledc_stop(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY, 0);
    releasePinLow(s_boundPrimaryPin);
    s_boundPrimaryPin = -1;
  }
  if (s_boundDiffPin >= 0 && (!useDiff || s_boundDiffPin != s_cfgDiffPin)) {
    ledc_stop(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF, 0);
    releasePinLow(s_boundDiffPin);
    s_boundDiffPin = -1;
  }

  ledc_timer_config_t timerCfg = {};
  timerCfg.speed_mode = AUDIO_LEDC_MODE;
  timerCfg.duty_resolution = AUDIO_TONE_RES_BITS;
  timerCfg.timer_num = AUDIO_LEDC_TIMER;
  timerCfg.freq_hz = freqHz;
  timerCfg.clk_cfg = LEDC_AUTO_CLK;
  timerCfg.deconfigure = false;

  esp_err_t err = ledc_timer_config(&timerCfg);
  if (err != ESP_OK) {
    ESP_LOGE(TAG, "ledc_timer_config tone (%lu Hz) failed: %d",
             static_cast<unsigned long>(freqHz), static_cast<int>(err));
    return false;
  }

  ledc_channel_config_t primaryCfg = {};
  primaryCfg.gpio_num = s_cfgPin;
  primaryCfg.speed_mode = AUDIO_LEDC_MODE;
  primaryCfg.channel = AUDIO_LEDC_CH_PRIMARY;
  primaryCfg.intr_type = LEDC_INTR_DISABLE;
  primaryCfg.timer_sel = AUDIO_LEDC_TIMER;
  primaryCfg.duty = 0;
  primaryCfg.hpoint = 0;
  primaryCfg.sleep_mode = LEDC_SLEEP_MODE_NO_ALIVE_NO_PD;
  primaryCfg.flags.output_invert = 0;

  err = ledc_channel_config(&primaryCfg);
  if (err != ESP_OK) {
    ESP_LOGE(TAG, "ledc_channel_config primary tone failed: %d", static_cast<int>(err));
    return false;
  }
  s_boundPrimaryPin = s_cfgPin;

  if (useDiff) {
    ledc_channel_config_t diffCfg = {};
    diffCfg.gpio_num = s_cfgDiffPin;
    diffCfg.speed_mode = AUDIO_LEDC_MODE;
    diffCfg.channel = AUDIO_LEDC_CH_DIFF;
    diffCfg.intr_type = LEDC_INTR_DISABLE;
    diffCfg.timer_sel = AUDIO_LEDC_TIMER;
    diffCfg.duty = 0;
    diffCfg.hpoint = AUDIO_TONE_HALF_CYCLE;
    diffCfg.sleep_mode = LEDC_SLEEP_MODE_NO_ALIVE_NO_PD;
    diffCfg.flags.output_invert = 0;

    err = ledc_channel_config(&diffCfg);
    if (err != ESP_OK) {
      ESP_LOGE(TAG, "ledc_channel_config diff tone failed: %d", static_cast<int>(err));
      useDiff = false;
    } else {
      s_boundDiffPin = s_cfgDiffPin;
    }
  }

  s_hwDiffActive = useDiff;
  s_rtDiffEnabled.store(useDiff, std::memory_order_release);
  s_hwMode = HW_MODE_TONE;
  s_currentToneFreq = freqHz;
  s_currentToneDuty = 0;
  return true;
}

// Set active square-wave tone frequency & duty (freqHz == 0 mutes cleanly without detaching timer)
// (caller must hold s_ledcMutex)
static bool hwSetToneOutputLocked(uint32_t freqHz, int dutyPct, bool useDiff) {
  if (useDiff && (!audioIsAllowedPin(s_cfgDiffPin) || s_cfgDiffPin == s_cfgPin)) {
    useDiff = false;
  }

  if (freqHz == 0) {
    if (s_hwMode == HW_MODE_TONE) {
      if (s_boundPrimaryPin >= 0) {
        ledc_set_duty_with_hpoint(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY, 0, 0);
        ledc_update_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY);
      }
      if (s_hwDiffActive && s_boundDiffPin >= 0) {
        ledc_set_duty_with_hpoint(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF, 0, AUDIO_TONE_HALF_CYCLE);
        ledc_update_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF);
      }
      s_currentToneDuty = 0;
    }
    return true;
  }

  freqHz = static_cast<uint32_t>(
      clampInt(static_cast<int>(freqHz), AUDIO_MIN_TONE_FREQ_HZ, AUDIO_MAX_TONE_FREQ_HZ));

  bool needReconfig = (s_hwMode != HW_MODE_TONE) || (s_hwDiffActive != useDiff) ||
                      (s_boundPrimaryPin != s_cfgPin) ||
                      (useDiff && s_boundDiffPin != s_cfgDiffPin);

  if (needReconfig) {
    if (!hwConfigureToneLocked(freqHz, useDiff)) {
      return false;
    }
  } else if (s_currentToneFreq != freqHz) {
    if (ledc_set_freq(AUDIO_LEDC_MODE, AUDIO_LEDC_TIMER, freqHz) != ESP_OK) {
      // Fallback full timer reconfigure if frequency jump requires divider recalc
      if (!hwConfigureToneLocked(freqHz, useDiff)) {
        return false;
      }
    } else {
      s_currentToneFreq = freqHz;
    }
  }

  uint32_t duty = computeToneDuty(dutyPct);
  ledc_set_duty_with_hpoint(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY, duty, 0);
  ledc_update_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY);

  if (s_hwDiffActive && s_boundDiffPin >= 0) {
    ledc_set_duty_with_hpoint(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF, duty, AUDIO_TONE_HALF_CYCLE);
    ledc_update_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF);
  }

  s_currentToneDuty = duty;
  return true;
}

// Stop periodic PCM esp_timer safely (caller must hold s_ledcMutex)
static void stopPcmTimerLocked() {
  s_pcmTimerActive.store(false, std::memory_order_release);
  s_pcmAutoSilenced.store(false, std::memory_order_release);
  if (s_pcmTimer != nullptr && esp_timer_is_active(s_pcmTimer)) {
    esp_timer_stop(s_pcmTimer);
  }
  s_pcmUnderrunTicks = 0;
}

// Fast integer volume + 2.5x loudness boost with soft-knee peak compression -> [0..255]
static inline uint32_t processPcmSample(uint8_t raw, int volume, bool boost) {
  if (volume <= 0) {
    return 128;
  }

  int32_t centered = static_cast<int32_t>(raw) - 128;
  if (volume < 100) {
    centered = (centered * volume) / 100;
  }

  if (boost) {
    // 2.5x loudness boost in pure integer math
    int32_t boosted = (centered * 5) >> 1;
    // Soft-knee compression above |104| for punchy, loud voice without harsh buzz
    if (boosted > 104) {
      boosted = 104 + ((boosted - 104) >> 2);
    } else if (boosted < -104) {
      boosted = -104 + ((boosted + 104) >> 2);
    }
    centered = boosted;
  }

  int32_t out = 128 + centered;
  if (out < 0) out = 0;
  if (out > 255) out = 255;
  return static_cast<uint32_t>(out);
}

// Periodic esp_timer callback (runs in ESP_TIMER_TASK at s_cfgSampleRate, e.g. 8000 Hz = 125 us)
static void pcmTimerCallback(void* /*arg*/) {
  if (!s_pcmTimerActive.load(std::memory_order_acquire)) {
    return;
  }
  if (s_ledcMutex == nullptr || xSemaphoreTake(s_ledcMutex, 0) != pdTRUE) {
    return;
  }
  if (!s_pcmTimerActive.load(std::memory_order_acquire) || s_hwMode != HW_MODE_PCM ||
      s_ringBuf == nullptr) {
    xSemaphoreGive(s_ledcMutex);
    return;
  }

  const bool diff = s_rtDiffEnabled.load(std::memory_order_relaxed);
  uint32_t tail = s_ringTail.load(std::memory_order_relaxed);
  uint32_t head = s_ringHead.load(std::memory_order_acquire);

  if (tail != head) {
    uint8_t raw = s_ringBuf[tail & RING_MASK];
    s_ringTail.store(tail + 1U, std::memory_order_release);
    s_pcmUnderrunTicks = 0;
    s_pcmAutoSilenced.store(false, std::memory_order_relaxed);

    uint32_t duty = processPcmSample(raw,
                                     s_rtVolume.load(std::memory_order_relaxed),
                                     s_rtBoost.load(std::memory_order_relaxed));

    ledc_set_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY, duty);
    ledc_update_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY);
    if (diff) {
      ledc_set_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF, AUDIO_PCM_MAX_DUTY - duty);
      ledc_update_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF);
    }
  } else {
    uint32_t limitTicks = s_rtUnderrunLimitTicks.load(std::memory_order_relaxed);
    if (s_pcmUnderrunTicks < limitTicks) {
      ++s_pcmUnderrunTicks;
      // Hold quiet zero-DC midpoint during brief jitter (< 250 ms)
      if (s_pcmUnderrunTicks == 1) {
        ledc_set_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY, 128);
        ledc_update_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY);
        if (diff) {
          ledc_set_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF, 127);
          ledc_update_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF);
        }
      }
    } else if (!s_pcmAutoSilenced.load(std::memory_order_relaxed)) {
      // 250 ms underrun reached -> drop outputs to 0% duty so zero stuck DC heat/buzz!
      ledc_set_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY, 0);
      ledc_update_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_PRIMARY);
      if (diff) {
        ledc_set_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF, 0);
        ledc_update_duty(AUDIO_LEDC_MODE, AUDIO_LEDC_CH_DIFF);
      }
      s_pcmAutoSilenced.store(true, std::memory_order_release);
    }
  }

  xSemaphoreGive(s_ledcMutex);
}

// Reset PCM ring buffer safely while holding s_ledcMutex (strict lock order: s_ledcMutex -> s_pushMutex)
static void resetRingBufferLocked() {
  if (s_pushMutex != nullptr) {
    xSemaphoreTake(s_pushMutex, portMAX_DELAY);
  }
  s_ringHead.store(0, std::memory_order_release);
  s_ringTail.store(0, std::memory_order_release);
  if (s_pushMutex != nullptr) {
    xSemaphoreGive(s_pushMutex);
  }
}

// Stop everything cleanly (caller must hold s_ledcMutex)
static void stopAllLocked() {
  stopPcmTimerLocked();
  resetRingBufferLocked();

  hwSilenceLocked();
  s_hwMode = HW_MODE_NONE;

  s_engineMode = ENGINE_IDLE;
  s_playbackStartMs = 0;
  s_playbackEndMs = 0;
  s_sirenType = SIREN_NONE;
  s_melodyNotes = nullptr;
  s_melodyCount = 0;
  s_melodyIdx = 0;
  s_melodyInGap = false;

  syncGlobalState(ENGINE_IDLE, 0, 0);
}

static bool lookupMelody(const String& nameLower, const MelodyNote*& outNotes, size_t& outCount) {
  if (nameLower == "imperial") {
    outNotes = kMelodyImperial;
    outCount = sizeof(kMelodyImperial) / sizeof(kMelodyImperial[0]);
    return true;
  }
  if (nameLower == "tetris") {
    outNotes = kMelodyTetris;
    outCount = sizeof(kMelodyTetris) / sizeof(kMelodyTetris[0]);
    return true;
  }
  if (nameLower == "nokia") {
    outNotes = kMelodyNokia;
    outCount = sizeof(kMelodyNokia) / sizeof(kMelodyNokia[0]);
    return true;
  }
  if (nameLower == "mario") {
    outNotes = kMelodyMario;
    outCount = sizeof(kMelodyMario) / sizeof(kMelodyMario[0]);
    return true;
  }
  if (nameLower == "beethoven") {
    outNotes = kMelodyBeethoven;
    outCount = sizeof(kMelodyBeethoven) / sizeof(kMelodyBeethoven[0]);
    return true;
  }
  return false;
}

static SirenType lookupSiren(const String& nameLower) {
  if (nameLower == "alarm") return SIREN_ALARM;
  if (nameLower == "police") return SIREN_POLICE;
  if (nameLower == "resonant") return SIREN_RESONANT;
  if (nameLower == "sos") return SIREN_SOS;
  if (nameLower == "sweep") return SIREN_SWEEP;
  return SIREN_NONE;
}

static void saveConfigToNvs() {
  Preferences prefs;
  if (!prefs.begin(AUDIO_NVS_NS, false)) {
    ESP_LOGW(TAG, "Failed to open NVS namespace %s for writing", AUDIO_NVS_NS);
    return;
  }
  prefs.putInt("pin", s_cfgPin);
  prefs.putInt("diff_pin", s_cfgDiffPin);
  prefs.putBool("diff", s_cfgDifferential);
  prefs.putInt("vol", s_cfgVolume);
  prefs.putBool("boost", s_cfgBoost);
  prefs.putInt("srate", s_cfgSampleRate);
  prefs.end();
}

static void loadConfigFromNvs() {
  Preferences prefs;
  if (!prefs.begin(AUDIO_NVS_NS, true)) {
    return;
  }

  int pin = prefs.getInt("pin", AUDIO_DEFAULT_PIN);
  int diffPin = prefs.getInt("diff_pin", AUDIO_DEFAULT_DIFF_PIN);
  bool diff = prefs.getBool("diff", AUDIO_DEFAULT_DIFFERENTIAL);
  int vol = prefs.getInt("vol", AUDIO_DEFAULT_VOLUME);
  bool boost = prefs.getBool("boost", AUDIO_DEFAULT_BOOST != 0);
  int srate = prefs.getInt("srate", AUDIO_DEFAULT_SAMPLE_RATE);
  prefs.end();

  if (!audioIsAllowedPin(pin)) pin = AUDIO_DEFAULT_PIN;
  if (!audioIsAllowedPin(diffPin)) diffPin = AUDIO_DEFAULT_DIFF_PIN;
  if (diff && pin == diffPin) diff = false;

  s_cfgPin = pin;
  s_cfgDiffPin = diffPin;
  s_cfgDifferential = diff;
  s_cfgVolume = clampInt(vol, 0, 100);
  s_cfgBoost = boost;
  s_cfgSampleRate = clampInt(srate, AUDIO_MIN_SAMPLE_RATE, AUDIO_MAX_SAMPLE_RATE);
}

static void audioTaskLoop(void* /*param*/) {
  for (;;) {
    audioTick();
    vTaskDelay(pdMS_TO_TICKS(10));
  }
}

}  // namespace

// ============================================================================
// Public API
// ============================================================================

bool audioIsAllowedPin(int pin) {
  switch (pin) {
    case 13:
    case 12:
    case 4:
    case 2:
    case 14:
    case 15:
      return true;
    default:
      return false;
  }
}

bool audioInit() {
  if (s_initialized) {
    return true;
  }

  s_ledcMutex = xSemaphoreCreateMutex();
  s_pushMutex = xSemaphoreCreateMutex();
  if (s_ledcMutex == nullptr || s_pushMutex == nullptr) {
    ESP_LOGE(TAG, "Failed to allocate audio mutexes");
    return false;
  }

  // Allocate 32 KB circular PCM ring buffer (PSRAM preferred, internal SRAM fallback)
  s_ringBuf = static_cast<uint8_t*>(
      heap_caps_malloc(RING_SIZE, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (s_ringBuf == nullptr) {
    s_ringBuf = static_cast<uint8_t*>(
        heap_caps_malloc(RING_SIZE, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
  }
  if (s_ringBuf == nullptr) {
    ESP_LOGE(TAG, "Failed to allocate %lu-byte PCM ring buffer",
             static_cast<unsigned long>(RING_SIZE));
    return false;
  }
  memset(s_ringBuf, 128, RING_SIZE);
  s_ringHead.store(0, std::memory_order_release);
  s_ringTail.store(0, std::memory_order_release);

  loadConfigFromNvs();

  s_rtVolume.store(s_cfgVolume, std::memory_order_release);
  s_rtBoost.store(s_cfgBoost, std::memory_order_release);
  s_rtDiffEnabled.store(s_cfgDifferential, std::memory_order_release);
  s_rtUnderrunLimitTicks.store(
      static_cast<uint32_t>((static_cast<uint64_t>(s_cfgSampleRate) * PCM_UNDERRUN_SILENCE_MS) /
                            1000ULL),
      std::memory_order_release);

  esp_timer_create_args_t timerArgs = {};
  timerArgs.callback = &pcmTimerCallback;
  timerArgs.arg = nullptr;
  timerArgs.dispatch_method = ESP_TIMER_TASK;
  timerArgs.name = "hw508_pcm";
  timerArgs.skip_unhandled_events = true;

  esp_err_t err = esp_timer_create(&timerArgs, &s_pcmTimer);
  if (err != ESP_OK) {
    ESP_LOGE(TAG, "esp_timer_create failed: %d", static_cast<int>(err));
    return false;
  }

  // Ensure primary pin starts quietly LOW (do not disturb diffPin unless differential is enabled)
  releasePinLow(s_cfgPin);
  if (s_cfgDifferential && s_cfgDiffPin != s_cfgPin) {
    releasePinLow(s_cfgDiffPin);
  }

  s_engineMode = ENGINE_IDLE;
  s_hwMode = HW_MODE_NONE;
  s_initialized = true;
  syncGlobalState(ENGINE_IDLE, 0, 0);

  ESP_LOGI(TAG, "HW-508 Audio Engine ready (pin=%d diff_pin=%d diff=%d vol=%d boost=%d rate=%d)",
           s_cfgPin, s_cfgDiffPin, s_cfgDifferential ? 1 : 0, s_cfgVolume, s_cfgBoost ? 1 : 0,
           s_cfgSampleRate);
  return true;
}

void audioStartTask() {
  if (!s_initialized) {
    if (!audioInit()) {
      return;
    }
  }
  if (s_audioTaskHandle != nullptr) {
    return;
  }

  xTaskCreatePinnedToCore(audioTaskLoop,
                          "audio_hw508",
                          AUDIO_TASK_STACK_SIZE,
                          nullptr,
                          2,
                          &s_audioTaskHandle,
                          AUDIO_TASK_CORE);
}

bool audioConfigure(int pin,
                    int diffPin,
                    bool differential,
                    int volume,
                    bool boost,
                    int sampleRate) {
  if (!s_initialized && !audioInit()) {
    return false;
  }

  xSemaphoreTake(s_ledcMutex, portMAX_DELAY);

  int newPin = (pin < 0) ? s_cfgPin : pin;
  int newDiffPin = (diffPin < 0) ? s_cfgDiffPin : diffPin;
  int newVol = (volume < 0) ? s_cfgVolume : clampInt(volume, 0, 100);
  int newRate =
      (sampleRate <= 0) ? s_cfgSampleRate : clampInt(sampleRate, AUDIO_MIN_SAMPLE_RATE, AUDIO_MAX_SAMPLE_RATE);

  if (!audioIsAllowedPin(newPin) || !audioIsAllowedPin(newDiffPin)) {
    ESP_LOGW(TAG, "Rejected disallowed audio GPIO(s): pin=%d diff_pin=%d", newPin, newDiffPin);
    xSemaphoreGive(s_ledcMutex);
    return false;
  }
  if (differential && newPin == newDiffPin) {
    ESP_LOGW(TAG, "Rejected differential mode with identical pin=%d and diff_pin=%d", newPin,
             newDiffPin);
    xSemaphoreGive(s_ledcMutex);
    return false;
  }

  bool pinsChanged = (newPin != s_cfgPin) || (newDiffPin != s_cfgDiffPin) ||
                     (differential != s_cfgDifferential);
  bool rateChanged = (newRate != s_cfgSampleRate);

  s_cfgPin = newPin;
  s_cfgDiffPin = newDiffPin;
  s_cfgDifferential = differential;
  s_cfgVolume = newVol;
  s_cfgBoost = boost;
  s_cfgSampleRate = newRate;

  s_rtVolume.store(s_cfgVolume, std::memory_order_release);
  s_rtBoost.store(s_cfgBoost, std::memory_order_release);
  s_rtUnderrunLimitTicks.store(
      static_cast<uint32_t>((static_cast<uint64_t>(s_cfgSampleRate) * PCM_UNDERRUN_SILENCE_MS) /
                            1000ULL),
      std::memory_order_release);

  if (pinsChanged) {
    bool wasPcm = (s_engineMode == ENGINE_PCM);
    bool wasToneGroup =
        (s_engineMode == ENGINE_TONE || s_engineMode == ENGINE_SIREN || s_engineMode == ENGINE_MELODY);
    uint32_t prevFreq = s_currentToneFreq;
    bool prevHadSound = (s_currentToneDuty > 0);

    if (wasPcm) {
      stopPcmTimerLocked();
      hwDetachAllLocked();
      if (hwConfigurePcmLocked(s_cfgDifferential)) {
        uint64_t periodUs = 1000000ULL / static_cast<uint64_t>(s_cfgSampleRate);
        s_pcmTimerActive.store(true, std::memory_order_release);
        esp_timer_start_periodic(s_pcmTimer, periodUs);
      }
    } else if (wasToneGroup) {
      hwDetachAllLocked();
      s_toneUseDiff = s_cfgDifferential;
      if (prevHadSound && prevFreq >= AUDIO_MIN_TONE_FREQ_HZ) {
        hwSetToneOutputLocked(prevFreq, s_toneDutyPct, s_toneUseDiff);
      }
    } else {
      hwDetachAllLocked();
      releasePinLow(s_cfgPin);
      if (s_cfgDifferential) {
        releasePinLow(s_cfgDiffPin);
      }
    }
  } else {
    if (rateChanged && s_engineMode == ENGINE_PCM && s_pcmTimer != nullptr) {
      stopPcmTimerLocked();
      uint64_t periodUs = 1000000ULL / static_cast<uint64_t>(s_cfgSampleRate);
      s_pcmTimerActive.store(true, std::memory_order_release);
      esp_timer_start_periodic(s_pcmTimer, periodUs);
    }
    if ((s_engineMode == ENGINE_TONE || s_engineMode == ENGINE_SIREN ||
         s_engineMode == ENGINE_MELODY) &&
        s_currentToneDuty > 0 && s_currentToneFreq >= AUDIO_MIN_TONE_FREQ_HZ) {
      hwSetToneOutputLocked(s_currentToneFreq, s_toneDutyPct, s_toneUseDiff);
    }
  }

  saveConfigToNvs();
  syncGlobalState(s_engineMode,
                  (s_engineMode == ENGINE_TONE || s_engineMode == ENGINE_SIREN ||
                   s_engineMode == ENGINE_MELODY)
                      ? s_currentToneFreq
                      : 0,
                  (s_engineMode == ENGINE_PCM) ? computeBufferPct() : 0);

  xSemaphoreGive(s_ledcMutex);
  return true;
}

bool audioPlayTone(int freq, int durationMs, int dutyPct, int diffOverride) {
  if (!s_initialized && !audioInit()) {
    return false;
  }

  if (freq <= 0 || dutyPct <= 0) {
    audioStop();
    return true;
  }

  int clampedFreq = clampInt(freq, AUDIO_MIN_TONE_FREQ_HZ, AUDIO_MAX_TONE_FREQ_HZ);
  int clampedDuty = clampInt(dutyPct, 1, 95);

  xSemaphoreTake(s_ledcMutex, portMAX_DELAY);

  stopPcmTimerLocked();
  resetRingBufferLocked();

  bool useDiff = s_cfgDifferential;
  if (diffOverride == 0) {
    useDiff = false;
  } else if (diffOverride > 0) {
    useDiff = (audioIsAllowedPin(s_cfgDiffPin) && s_cfgDiffPin != s_cfgPin);
  }

  s_toneDutyPct = clampedDuty;
  s_toneUseDiff = useDiff;
  s_sirenType = SIREN_NONE;
  s_melodyNotes = nullptr;
  s_melodyCount = 0;

  if (!hwSetToneOutputLocked(static_cast<uint32_t>(clampedFreq), clampedDuty, useDiff)) {
    stopAllLocked();
    xSemaphoreGive(s_ledcMutex);
    return false;
  }

  uint32_t now = millis();
  s_engineMode = ENGINE_TONE;
  s_playbackStartMs = now;
  if (durationMs > 0) {
    uint32_t endMs = now + static_cast<uint32_t>(durationMs);
    s_playbackEndMs = (endMs == 0) ? 1 : endMs;
  } else {
    s_playbackEndMs = 0;
  }

  syncGlobalState(ENGINE_TONE, static_cast<uint32_t>(clampedFreq), 0);
  xSemaphoreGive(s_ledcMutex);
  return true;
}

bool audioPlaySiren(const String& pattern,
                    const String& melody,
                    int durationMs,
                    int freqMin,
                    int freqMax) {
  if (!s_initialized && !audioInit()) {
    return false;
  }

  String patLower = pattern;
  patLower.trim();
  patLower.toLowerCase();

  String melLower = melody;
  melLower.trim();
  melLower.toLowerCase();

  const MelodyNote* notes = nullptr;
  size_t noteCount = 0;
  SirenType siren = SIREN_NONE;
  bool isMelody = false;

  if (melLower.length() > 0) {
    if (!lookupMelody(melLower, notes, noteCount)) {
      ESP_LOGW(TAG, "Unknown melody: %s", melLower.c_str());
      return false;
    }
    isMelody = true;
  } else if (patLower.length() > 0 && lookupMelody(patLower, notes, noteCount)) {
    isMelody = true;
  } else {
    if (patLower.length() == 0) {
      patLower = "alarm";
    }
    siren = lookupSiren(patLower);
    if (siren == SIREN_NONE) {
      ESP_LOGW(TAG, "Unknown siren pattern: %s", patLower.c_str());
      return false;
    }
  }

  int fMin = (freqMin > 0) ? clampInt(freqMin, AUDIO_MIN_TONE_FREQ_HZ, AUDIO_MAX_TONE_FREQ_HZ)
                           : 2000;
  int fMax = (freqMax > 0) ? clampInt(freqMax, AUDIO_MIN_TONE_FREQ_HZ, AUDIO_MAX_TONE_FREQ_HZ)
                           : 4000;
  if (fMin > fMax) {
    int tmp = fMin;
    fMin = fMax;
    fMax = tmp;
  }
  if (fMin == fMax) {
    fMax = clampInt(fMin + 500, AUDIO_MIN_TONE_FREQ_HZ, AUDIO_MAX_TONE_FREQ_HZ);
  }

  xSemaphoreTake(s_ledcMutex, portMAX_DELAY);

  stopPcmTimerLocked();
  resetRingBufferLocked();

  uint32_t now = millis();
  s_playbackStartMs = now;
  if (durationMs > 0) {
    uint32_t endMs = now + static_cast<uint32_t>(durationMs);
    s_playbackEndMs = (endMs == 0) ? 1 : endMs;
  } else {
    s_playbackEndMs = 0;
  }

  s_toneDutyPct = 50;
  s_toneUseDiff = s_cfgDifferential;

  if (isMelody) {
    s_engineMode = ENGINE_MELODY;
    s_sirenType = SIREN_NONE;
    s_melodyNotes = notes;
    s_melodyCount = noteCount;
    s_melodyIdx = 0;
    s_melodyStepMs = now;
    s_melodyInGap = false;

    uint16_t firstFreq = notes[0].freq;
    if (!hwSetToneOutputLocked(firstFreq, 50, s_toneUseDiff)) {
      stopAllLocked();
      xSemaphoreGive(s_ledcMutex);
      return false;
    }
    syncGlobalState(ENGINE_MELODY, firstFreq, 0);
  } else {
    s_engineMode = ENGINE_SIREN;
    s_sirenType = siren;
    s_melodyNotes = nullptr;
    s_melodyCount = 0;
    s_sirenFreqMin = fMin;
    s_sirenFreqMax = fMax;
    s_sirenStepMs = now;
    s_sirenPhase = 0;
    s_sirenRising = true;
    s_sirenOn = true;

    int startFreq = AUDIO_DEFAULT_TONE_FREQ_HZ;
    switch (siren) {
      case SIREN_ALARM:
        // Loud alternating two-tone around piezo resonance peak
        startFreq = (freqMin > 0) ? fMin : 2400;
        if (freqMin <= 0) s_sirenFreqMin = 2400;
        if (freqMax <= 0) s_sirenFreqMax = 3100;
        break;
      case SIREN_POLICE:
        startFreq = (freqMin > 0) ? fMin : 1500;
        if (freqMin <= 0) s_sirenFreqMin = 1500;
        if (freqMax <= 0) s_sirenFreqMax = 3400;
        break;
      case SIREN_RESONANT:
        startFreq = AUDIO_DEFAULT_TONE_FREQ_HZ;
        break;
      case SIREN_SOS:
        startFreq = AUDIO_DEFAULT_TONE_FREQ_HZ;
        break;
      case SIREN_SWEEP:
        startFreq = fMin;
        break;
      default:
        break;
    }

    s_sirenCurFreq = startFreq;
    if (!hwSetToneOutputLocked(static_cast<uint32_t>(startFreq), 50, s_toneUseDiff)) {
      stopAllLocked();
      xSemaphoreGive(s_ledcMutex);
      return false;
    }
    syncGlobalState(ENGINE_SIREN, static_cast<uint32_t>(startFreq), 0);
  }

  xSemaphoreGive(s_ledcMutex);
  return true;
}

size_t audioPushPcm(const uint8_t* data, size_t len) {
  if (data == nullptr || len == 0) {
    return 0;
  }
  if (!s_initialized && !audioInit()) {
    return 0;
  }
  if (s_ringBuf == nullptr) {
    return 0;
  }

  // Lock-free SPSC write FIRST (guarded by s_pushMutex against concurrent HTTP/WS producers)
  // Writing before arming the timer eliminates both initial underrun ticks and
  // any auto-silence race between audioTick() and audioPushPcm().
  xSemaphoreTake(s_pushMutex, portMAX_DELAY);

  uint32_t head = s_ringHead.load(std::memory_order_relaxed);
  uint32_t tail = s_ringTail.load(std::memory_order_acquire);
  uint32_t used = head - tail;
  uint32_t freeSpace = (used < RING_SIZE) ? (RING_SIZE - used) : 0;
  size_t toWrite = (len < freeSpace) ? len : freeSpace;

  if (toWrite > 0) {
    uint32_t writePos = head & RING_MASK;
    uint32_t firstChunk = RING_SIZE - writePos;
    if (firstChunk > toWrite) {
      firstChunk = static_cast<uint32_t>(toWrite);
    }
    memcpy(s_ringBuf + writePos, data, firstChunk);
    if (toWrite > firstChunk) {
      memcpy(s_ringBuf, data + firstChunk, toWrite - firstChunk);
    }
    s_ringHead.store(head + static_cast<uint32_t>(toWrite), std::memory_order_release);
  }

  xSemaphoreGive(s_pushMutex);

  // Ensure hardware & periodic esp_timer are in PCM PWM-DAC streaming mode.
  // Fast path skips s_ledcMutex once PCM mode is already running.
  if (!s_pcmTimerActive.load(std::memory_order_acquire) ||
      s_pcmAutoSilenced.load(std::memory_order_acquire)) {
    xSemaphoreTake(s_ledcMutex, portMAX_DELAY);
    if (s_engineMode != ENGINE_PCM || s_hwMode != HW_MODE_PCM) {
      stopPcmTimerLocked();
      s_sirenType = SIREN_NONE;
      s_melodyNotes = nullptr;
      s_melodyCount = 0;
      s_playbackEndMs = 0;

      if (!hwConfigurePcmLocked(s_cfgDifferential)) {
        xSemaphoreGive(s_ledcMutex);
        return 0;
      }

      s_engineMode = ENGINE_PCM;
      s_pcmUnderrunTicks = 0;
      s_pcmAutoSilenced.store(false, std::memory_order_release);

      uint64_t periodUs = 1000000ULL / static_cast<uint64_t>(s_cfgSampleRate);
      if (periodUs < 50) periodUs = 50;
      s_pcmTimerActive.store(true, std::memory_order_release);
      esp_err_t err = esp_timer_start_periodic(s_pcmTimer, periodUs);
      if (err != ESP_OK) {
        ESP_LOGE(TAG, "esp_timer_start_periodic failed: %d", static_cast<int>(err));
        stopAllLocked();
        xSemaphoreGive(s_ledcMutex);
        return 0;
      }
      syncGlobalState(ENGINE_PCM, 0, computeBufferPct());
    } else if (s_pcmAutoSilenced.load(std::memory_order_acquire)) {
      s_pcmUnderrunTicks = 0;
      s_pcmAutoSilenced.store(false, std::memory_order_release);
      syncGlobalState(ENGINE_PCM, 0, computeBufferPct());
    }
    xSemaphoreGive(s_ledcMutex);
  }

  return toWrite;
}

void audioStop() {
  if (!s_initialized || s_ledcMutex == nullptr) {
    return;
  }

  xSemaphoreTake(s_ledcMutex, portMAX_DELAY);
  stopAllLocked();
  xSemaphoreGive(s_ledcMutex);
}

int audioGetBufferPct() {
  if (!s_initialized) {
    return 0;
  }
  return computeBufferPct();
}

void audioTick() {
  if (!s_initialized || s_ledcMutex == nullptr) {
    return;
  }

  xSemaphoreTake(s_ledcMutex, portMAX_DELAY);

  uint32_t now = millis();

  if (s_engineMode == ENGINE_IDLE) {
    xSemaphoreGive(s_ledcMutex);
    return;
  }

  // PCM mode housekeeping: update buffer_pct & cleanly stop timer after 250ms auto-silence
  if (s_engineMode == ENGINE_PCM) {
    if (s_pcmAutoSilenced.load(std::memory_order_acquire)) {
      // Double-check no fresh bytes arrived since auto-silence triggered
      if (s_ringHead.load(std::memory_order_acquire) ==
          s_ringTail.load(std::memory_order_acquire)) {
        stopAllLocked();
      } else {
        s_pcmAutoSilenced.store(false, std::memory_order_release);
        syncGlobalState(ENGINE_PCM, 0, computeBufferPct());
      }
    } else {
      syncGlobalState(ENGINE_PCM, 0, computeBufferPct());
    }
    xSemaphoreGive(s_ledcMutex);
    return;
  }

  // Check overall duration expiration for Tone / Siren / Melody
  if (s_playbackEndMs != 0 && static_cast<int32_t>(now - s_playbackEndMs) >= 0) {
    stopAllLocked();
    xSemaphoreGive(s_ledcMutex);
    return;
  }

  if (s_engineMode == ENGINE_TONE) {
    xSemaphoreGive(s_ledcMutex);
    return;
  }

  if (s_engineMode == ENGINE_SIREN) {
    uint32_t elapsed = now - s_sirenStepMs;

    switch (s_sirenType) {
      case SIREN_ALARM: {
        // Rapid alternating two-tone alarm (160 ms per tone)
        if (elapsed >= 160) {
          s_sirenStepMs = now;
          s_sirenOn = !s_sirenOn;
          s_sirenCurFreq = s_sirenOn ? s_sirenFreqMin : s_sirenFreqMax;
          hwSetToneOutputLocked(static_cast<uint32_t>(s_sirenCurFreq), 50, s_toneUseDiff);
          syncGlobalState(ENGINE_SIREN, static_cast<uint32_t>(s_sirenCurFreq), 0);
        }
        break;
      }

      case SIREN_POLICE: {
        // Smooth high-energy wail sweep between freqMin and freqMax (~1.1s cycle)
        if (elapsed >= 15) {
          s_sirenStepMs = now;
          int span = s_sirenFreqMax - s_sirenFreqMin;
          int step = span / 36;
          if (step < 15) step = 15;

          if (s_sirenRising) {
            s_sirenCurFreq += step;
            if (s_sirenCurFreq >= s_sirenFreqMax) {
              s_sirenCurFreq = s_sirenFreqMax;
              s_sirenRising = false;
            }
          } else {
            s_sirenCurFreq -= step;
            if (s_sirenCurFreq <= s_sirenFreqMin) {
              s_sirenCurFreq = s_sirenFreqMin;
              s_sirenRising = true;
            }
          }
          hwSetToneOutputLocked(static_cast<uint32_t>(s_sirenCurFreq), 50, s_toneUseDiff);
          syncGlobalState(ENGINE_SIREN, static_cast<uint32_t>(s_sirenCurFreq), 0);
        }
        break;
      }

      case SIREN_RESONANT: {
        // Max-SPL 2700 Hz HW-508 resonant pulse (220 ms ON, 100 ms OFF)
        uint32_t stepDur = s_sirenOn ? 220 : 100;
        if (elapsed >= stepDur) {
          s_sirenStepMs = now;
          s_sirenOn = !s_sirenOn;
          uint32_t freq = s_sirenOn ? AUDIO_DEFAULT_TONE_FREQ_HZ : 0;
          hwSetToneOutputLocked(freq, 50, s_toneUseDiff);
          syncGlobalState(ENGINE_SIREN, freq, 0);
        }
        break;
      }

      case SIREN_SOS: {
        // International Morse SOS (... --- ...) at 2700 Hz
        constexpr size_t kNumSteps = sizeof(kSosSteps) / sizeof(kSosSteps[0]);
        const SosStep& cur = kSosSteps[s_sirenPhase % kNumSteps];
        if (elapsed >= cur.durationMs) {
          s_sirenStepMs = now;
          s_sirenPhase = (s_sirenPhase + 1U) % kNumSteps;
          const SosStep& next = kSosSteps[s_sirenPhase];
          uint32_t freq = next.on ? AUDIO_DEFAULT_TONE_FREQ_HZ : 0;
          hwSetToneOutputLocked(freq, 50, s_toneUseDiff);
          syncGlobalState(ENGINE_SIREN, freq, 0);
        }
        break;
      }

      case SIREN_SWEEP: {
        // Piezo resonance finder sweep (linear sweep freqMin..freqMax, brief 200ms pause, repeat)
        if (!s_sirenOn) {
          if (elapsed >= 200) {
            s_sirenStepMs = now;
            s_sirenOn = true;
            s_sirenCurFreq = s_sirenFreqMin;
            hwSetToneOutputLocked(static_cast<uint32_t>(s_sirenCurFreq), 50, s_toneUseDiff);
            syncGlobalState(ENGINE_SIREN, static_cast<uint32_t>(s_sirenCurFreq), 0);
          }
        } else if (elapsed >= 20) {
          s_sirenStepMs = now;
          int span = s_sirenFreqMax - s_sirenFreqMin;
          int step = span / 100;  // ~2.0 s full sweep across range
          if (step < 10) step = 10;

          s_sirenCurFreq += step;
          if (s_sirenCurFreq > s_sirenFreqMax) {
            s_sirenOn = false;
            hwSetToneOutputLocked(0, 50, s_toneUseDiff);
            syncGlobalState(ENGINE_SIREN, 0, 0);
          } else {
            hwSetToneOutputLocked(static_cast<uint32_t>(s_sirenCurFreq), 50, s_toneUseDiff);
            syncGlobalState(ENGINE_SIREN, static_cast<uint32_t>(s_sirenCurFreq), 0);
          }
        }
        break;
      }

      default:
        stopAllLocked();
        break;
    }

    xSemaphoreGive(s_ledcMutex);
    return;
  }

  if (s_engineMode == ENGINE_MELODY) {
    if (s_melodyNotes == nullptr || s_melodyCount == 0 || s_melodyIdx >= s_melodyCount) {
      stopAllLocked();
      xSemaphoreGive(s_ledcMutex);
      return;
    }

    const MelodyNote& cur = s_melodyNotes[s_melodyIdx];
    uint32_t elapsed = now - s_melodyStepMs;

    if (!s_melodyInGap) {
      uint32_t playMs = (cur.freq > 0 && cur.durationMs > MELODY_ARTICULATION_GAP_MS)
                            ? (cur.durationMs - MELODY_ARTICULATION_GAP_MS)
                            : cur.durationMs;
      if (elapsed >= playMs) {
        if (cur.freq > 0 && cur.durationMs > MELODY_ARTICULATION_GAP_MS) {
          // Brief crisp articulation gap between notes
          s_melodyInGap = true;
          s_melodyStepMs = now;
          hwSetToneOutputLocked(0, 50, s_toneUseDiff);
          syncGlobalState(ENGINE_MELODY, 0, 0);
        } else {
          // Advance directly to next note
          ++s_melodyIdx;
          if (s_melodyIdx >= s_melodyCount) {
            stopAllLocked();
          } else {
            s_melodyStepMs = now;
            uint16_t nextFreq = s_melodyNotes[s_melodyIdx].freq;
            hwSetToneOutputLocked(nextFreq, 50, s_toneUseDiff);
            syncGlobalState(ENGINE_MELODY, nextFreq, 0);
          }
        }
      }
    } else {
      if (elapsed >= MELODY_ARTICULATION_GAP_MS) {
        s_melodyInGap = false;
        ++s_melodyIdx;
        if (s_melodyIdx >= s_melodyCount) {
          stopAllLocked();
        } else {
          s_melodyStepMs = now;
          uint16_t nextFreq = s_melodyNotes[s_melodyIdx].freq;
          hwSetToneOutputLocked(nextFreq, 50, s_toneUseDiff);
          syncGlobalState(ENGINE_MELODY, nextFreq, 0);
        }
      }
    }

    xSemaphoreGive(s_ledcMutex);
    return;
  }

  xSemaphoreGive(s_ledcMutex);
}
