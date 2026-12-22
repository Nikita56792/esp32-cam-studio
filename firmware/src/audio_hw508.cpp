#include "audio_hw508.h"

#include <Preferences.h>
#include <driver/gpio.h>
#include <driver/i2s_std.h>
#include <driver/ledc.h>
#include <esp_heap_caps.h>
#include <esp_timer.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <freertos/task.h>
#include <math.h>
#include <atomic>
#include <string.h>

#include "app_state.h"

namespace {

// ============================================================================
// Constants & Hardware Isolation
// ============================================================================
constexpr ledc_mode_t    kLedcMode    = LEDC_LOW_SPEED_MODE;
constexpr ledc_timer_t   kLedcTimer   = LEDC_TIMER_2;
constexpr ledc_channel_t kLedcChMain  = LEDC_CHANNEL_2;
constexpr ledc_channel_t kLedcChDiff  = LEDC_CHANNEL_3;

constexpr uint32_t kPcmRingSamples    = 32768U;  // 32768 int16 samples = 64 KB (~2s @ 16kHz)
constexpr uint32_t kPcmRingMask       = kPcmRingSamples - 1U;
constexpr uint32_t kPcmUnderrunMs     = 280UL;
constexpr size_t   kI2sChunkFrames    = 256U;    // 256 stereo frames = 16ms @ 16kHz
constexpr float    kTwoPi             = 6.28318530718f;

enum AudioMode : uint8_t {
  MODE_IDLE = 0,
  MODE_TONE,
  MODE_SIREN,
  MODE_MELODY,
  MODE_PCM,
};

enum AudioBackend : uint8_t {
  BACKEND_I2S = 0,  // Freenove ES7148 + PAM8403 (I2S_NUM_1, 16-bit stereo Hi-Fi)
  BACKEND_PWM = 1,  // HW-508 passive piezo (LEDC Timer 2 / Ch 2-3)
};

enum SirenKind : uint8_t {
  SIREN_NONE = 0,
  SIREN_ALARM,
  SIREN_POLICE,
  SIREN_RESONANT,
  SIREN_SOS,
  SIREN_SWEEP,
};

struct NoteStep {
  uint16_t freq;
  uint16_t durMs;
};

// Built-in melodies
static const NoteStep kMelImperial[] = {
  {440,500},{440,500},{440,500},{349,350},{523,150},
  {440,500},{349,350},{523,150},{440,900},{0,120},
  {659,500},{659,500},{659,500},{698,350},{523,150},
  {415,500},{349,350},{523,150},{440,900}
};
static const NoteStep kMelTetris[] = {
  {659,400},{494,200},{523,200},{587,400},{523,200},{494,200},
  {440,400},{440,200},{523,200},{659,400},{587,200},{523,200},
  {494,600},{523,200},{587,400},{659,400},{523,400},{440,400},{440,400}
};
static const NoteStep kMelNokia[] = {
  {1319,140},{1175,140},{740,280},{831,280},
  {1109,140},{988,140},{587,280},{659,280},
  {988,140},{880,140},{554,280},{659,280},{880,520}
};
static const NoteStep kMelMario[] = {
  {659,150},{659,150},{0,150},{659,150},{0,150},{523,150},{659,300},
  {784,300},{0,300},{392,300},{0,300},
  {523,250},{0,150},{392,250},{0,150},{330,250},{0,150},
  {440,200},{494,200},{466,150},{440,250}
};
static const NoteStep kMelBeethoven[] = {
  {659,350},{659,350},{698,350},{784,350},
  {784,350},{698,350},{659,350},{587,350},
  {523,350},{523,350},{587,350},{659,350},
  {659,520},{587,180},{587,700}
};

// ============================================================================
// Module-Private State
// ============================================================================
SemaphoreHandle_t s_audioMutex = nullptr;
TaskHandle_t s_audioTask = nullptr;
esp_timer_handle_t s_pwmTimer = nullptr;
i2s_chan_handle_t s_i2sTx = nullptr;

int16_t* s_pcmRing = nullptr;
std::atomic<uint32_t> s_ringHead{0};
std::atomic<uint32_t> s_ringTail{0};
std::atomic<uint32_t> s_lastPcmPushMs{0};

AudioBackend s_backend = BACKEND_I2S;
AudioMode s_mode = MODE_IDLE;
int s_pin = AUDIO_DEFAULT_PIN;
int s_diffPin = AUDIO_DEFAULT_DIFF_PIN;
bool s_differential = AUDIO_DEFAULT_DIFFERENTIAL;
int s_volume = AUDIO_DEFAULT_VOLUME;
bool s_boost = (AUDIO_DEFAULT_BOOST != 0);
int s_sampleRate = AUDIO_I2S_SAMPLE_RATE;

bool s_i2sActive = false;
bool s_pwmAttached = false;
bool s_pwmInPcmMode = false;
bool s_pwmDiffActive = false;

// Active tone / siren / melody playback state
uint32_t s_activeFreqHz = 0;
uint32_t s_modeStartMs = 0;
uint32_t s_modeDurationMs = 0;
int s_toneDutyPct = 50;
bool s_toneDiff = false;

SirenKind s_sirenKind = SIREN_NONE;
int s_sirenFreqMin = 1200;
int s_sirenFreqMax = 3200;

const NoteStep* s_melodyPtr = nullptr;
size_t s_melodyLen = 0;
size_t s_melodyIdx = 0;
uint32_t s_melodyStepEndMs = 0;

// Smooth sine oscillator phase for Hi-Fi I2S synthesis
float s_synthPhase = 0.0f;
int16_t s_i2sStereoBuf[kI2sChunkFrames * 2];

// ============================================================================
// Ring Buffer Helpers (Lock-Free Single-Producer / Single-Consumer)
// ============================================================================
inline uint32_t ringAvailable() {
  uint32_t h = s_ringHead.load(std::memory_order_acquire);
  uint32_t t = s_ringTail.load(std::memory_order_relaxed);
  return (h - t) & kPcmRingMask;
}

inline uint32_t ringFree() {
  return (kPcmRingSamples - 1U) - ringAvailable();
}

inline void ringClear() {
  s_ringTail.store(s_ringHead.load(std::memory_order_acquire), std::memory_order_release);
}

inline int16_t applyGainAndLimit(int32_t sample) {
  // Volume 0..100 + optional soft boost (+6 dB with smooth soft-clip)
  int32_t scaled = (sample * s_volume) / 100;
  if (s_boost) {
    scaled = (scaled * 180) / 100;
  }
  if (scaled > 32767) return 32767;
  if (scaled < -32768) return -32768;
  return static_cast<int16_t>(scaled);
}

void syncStateLocked() {
  const char* modeName = "idle";
  switch (s_mode) {
    case MODE_TONE:   modeName = "tone";   break;
    case MODE_SIREN:  modeName = "siren";  break;
    case MODE_MELODY: modeName = "melody"; break;
    case MODE_PCM:    modeName = "pcm";    break;
    default:          modeName = "idle";   break;
  }
  const uint8_t pct = static_cast<uint8_t>((ringAvailable() * 100U) / (kPcmRingSamples - 1U));
  WITH_STATE_LOCK({
    snprintf(g_state.audio.backend, sizeof(g_state.audio.backend), "%s",
             s_backend == BACKEND_I2S ? "i2s" : "pwm");
    g_state.audio.pin = static_cast<int8_t>(s_pin);
    g_state.audio.diff_pin = static_cast<int8_t>(s_diffPin);
    g_state.audio.differential = s_differential;
    snprintf(g_state.audio.mode, sizeof(g_state.audio.mode), "%s", modeName);
    g_state.audio.volume = static_cast<uint8_t>(s_volume);
    g_state.audio.boost = s_boost ? 1 : 0;
    g_state.audio.sample_rate = static_cast<uint16_t>(s_sampleRate);
    g_state.audio.buffer_pct = pct;
    g_state.audio.freq_hz = s_activeFreqHz;
  });
}

// ============================================================================
// I2S Backend (I2S_NUM_1 — Freenove ES7148 DAC + PAM8403 3W Stereo Amp)
// ============================================================================
void teardownI2sLocked() {
  if (s_i2sTx != nullptr) {
    i2s_channel_disable(s_i2sTx);
    i2s_del_channel(s_i2sTx);
    s_i2sTx = nullptr;
  }
  s_i2sActive = false;
}

bool setupI2sLocked(int sampleRate) {
  teardownI2sLocked();

  // Release UART0 pins (GPIO 1 = MCLK, GPIO 3 = WS) cleanly after boot messages flush
  Serial.flush();
  delay(20);
  Serial.end();

  i2s_chan_config_t chanCfg = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_1, I2S_ROLE_MASTER);
  chanCfg.dma_desc_num = 6;
  chanCfg.dma_frame_num = kI2sChunkFrames;
  chanCfg.auto_clear = true;

  esp_err_t err = i2s_new_channel(&chanCfg, &s_i2sTx, nullptr);
  if (err != ESP_OK || s_i2sTx == nullptr) {
    s_i2sTx = nullptr;
    return false;
  }

  i2s_std_config_t stdCfg = {};
  stdCfg.clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(static_cast<uint32_t>(sampleRate));
  stdCfg.clk_cfg.clk_src = I2S_CLK_SRC_APLL;
  stdCfg.clk_cfg.mclk_multiple = I2S_MCLK_MULTIPLE_256;

  stdCfg.slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(
      I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO);

  stdCfg.gpio_cfg.mclk = static_cast<gpio_num_t>(AUDIO_I2S_MCLK_PIN);
  stdCfg.gpio_cfg.bclk = static_cast<gpio_num_t>(AUDIO_I2S_BCLK_PIN);
  stdCfg.gpio_cfg.ws   = static_cast<gpio_num_t>(AUDIO_I2S_WS_PIN);
  stdCfg.gpio_cfg.dout = static_cast<gpio_num_t>(AUDIO_I2S_DOUT_PIN);
  stdCfg.gpio_cfg.din  = I2S_GPIO_UNUSED;
  stdCfg.gpio_cfg.invert_flags.mclk_inv = false;
  stdCfg.gpio_cfg.invert_flags.bclk_inv = false;
  stdCfg.gpio_cfg.invert_flags.ws_inv   = false;

  err = i2s_channel_init_std_mode(s_i2sTx, &stdCfg);
  if (err != ESP_OK) {
    // Fallback to default PLL clock source if APLL unavailable
    stdCfg.clk_cfg.clk_src = I2S_CLK_SRC_DEFAULT;
    err = i2s_channel_init_std_mode(s_i2sTx, &stdCfg);
    if (err != ESP_OK) {
      i2s_del_channel(s_i2sTx);
      s_i2sTx = nullptr;
      return false;
    }
  }

  err = i2s_channel_enable(s_i2sTx);
  if (err != ESP_OK) {
    i2s_del_channel(s_i2sTx);
    s_i2sTx = nullptr;
    return false;
  }

  s_i2sActive = true;
  return true;
}

// ============================================================================
// PWM Backend (LEDC Timer 2 / Ch 2-3 — HW-508 Passive Piezo Buzzer Fallback)
// ============================================================================
void pwmStopTimerLocked() {
  if (s_pwmTimer != nullptr) {
    esp_timer_stop(s_pwmTimer);
  }
}

void pwmDetachLocked() {
  pwmStopTimerLocked();
  if (s_pwmAttached) {
    ledc_stop(kLedcMode, kLedcChMain, 0);
    if (s_pwmDiffActive) {
      ledc_stop(kLedcMode, kLedcChDiff, 0);
    }
    gpio_set_direction(static_cast<gpio_num_t>(s_pin), GPIO_MODE_OUTPUT);
    gpio_set_level(static_cast<gpio_num_t>(s_pin), 0);
    if (s_pwmDiffActive && audioIsAllowedPin(s_diffPin)) {
      gpio_set_direction(static_cast<gpio_num_t>(s_diffPin), GPIO_MODE_OUTPUT);
      gpio_set_level(static_cast<gpio_num_t>(s_diffPin), 0);
    }
    s_pwmAttached = false;
    s_pwmInPcmMode = false;
    s_pwmDiffActive = false;
  }
}

void pwmConfigureLedcLocked(uint32_t freqHz, ledc_timer_bit_t resBits, uint32_t duty,
                            bool useDiff, uint32_t diffDuty, uint32_t diffHpoint) {
  ledc_timer_config_t tcfg = {};
  tcfg.speed_mode = kLedcMode;
  tcfg.duty_resolution = resBits;
  tcfg.timer_num = kLedcTimer;
  tcfg.freq_hz = freqHz;
  tcfg.clk_cfg = LEDC_AUTO_CLK;
  ledc_timer_config(&tcfg);

  ledc_channel_config_t chMain = {};
  chMain.gpio_num = s_pin;
  chMain.speed_mode = kLedcMode;
  chMain.channel = kLedcChMain;
  chMain.intr_type = LEDC_INTR_DISABLE;
  chMain.timer_sel = kLedcTimer;
  chMain.duty = duty;
  chMain.hpoint = 0;
  ledc_channel_config(&chMain);

  s_pwmDiffActive = useDiff && audioIsAllowedPin(s_diffPin) && (s_diffPin != s_pin);
  if (s_pwmDiffActive) {
    ledc_channel_config_t chDiff = {};
    chDiff.gpio_num = s_diffPin;
    chDiff.speed_mode = kLedcMode;
    chDiff.channel = kLedcChDiff;
    chDiff.intr_type = LEDC_INTR_DISABLE;
    chDiff.timer_sel = kLedcTimer;
    chDiff.duty = diffDuty;
    chDiff.hpoint = diffHpoint;
    ledc_channel_config(&chDiff);
  }
  s_pwmAttached = true;
}

void pwmTimerCallback(void* /*arg*/) {
  if (s_backend != BACKEND_PWM || s_mode != MODE_PCM || !s_pwmInPcmMode) {
    return;
  }
  uint32_t t = s_ringTail.load(std::memory_order_relaxed);
  uint32_t h = s_ringHead.load(std::memory_order_acquire);
  if (t == h) {
    return;
  }
  int16_t raw = s_pcmRing[t];
  s_ringTail.store((t + 1U) & kPcmRingMask, std::memory_order_release);

  int32_t scaled = applyGainAndLimit(raw);
  uint32_t duty = static_cast<uint32_t>((scaled + 32768) >> 8);
  if (duty > 255U) duty = 255U;

  ledc_set_duty(kLedcMode, kLedcChMain, duty);
  ledc_update_duty(kLedcMode, kLedcChMain);
  if (s_pwmDiffActive) {
    ledc_set_duty(kLedcMode, kLedcChDiff, 255U - duty);
    ledc_update_duty(kLedcMode, kLedcChDiff);
  }
}

void pwmSetToneFreqLocked(uint32_t freqHz, int dutyPct, bool useDiff) {
  if (freqHz < AUDIO_MIN_TONE_FREQ_HZ) {
    pwmDetachLocked();
    return;
  }
  if (freqHz > AUDIO_MAX_TONE_FREQ_HZ) freqHz = AUDIO_MAX_TONE_FREQ_HZ;
  pwmStopTimerLocked();
  s_pwmInPcmMode = false;

  uint32_t duty = static_cast<uint32_t>((1024 * dutyPct) / 100);
  if (duty > 1023U) duty = 1023U;
  pwmConfigureLedcLocked(freqHz, LEDC_TIMER_10_BIT, duty, useDiff, duty, 512U);
}

void pwmEnterPcmLocked() {
  if (s_pwmInPcmMode && s_pwmAttached) return;
  pwmConfigureLedcLocked(AUDIO_PWM_CARRIER_FREQ, LEDC_TIMER_8_BIT, 128U, s_differential, 127U, 0U);
  s_pwmInPcmMode = true;
  if (s_pwmTimer != nullptr) {
    esp_timer_stop(s_pwmTimer);
    uint64_t periodUs = 1000000ULL / static_cast<uint64_t>(max(4000, s_sampleRate));
    esp_timer_start_periodic(s_pwmTimer, periodUs);
  }
}

// ============================================================================
// Pattern / Melody / Siren Update (Shared Across Both I2S and PWM!)
// ============================================================================
void updatePatternsLocked(uint32_t now) {
  if (s_mode == MODE_TONE) {
    if (s_modeDurationMs > 0 && (now - s_modeStartMs >= s_modeDurationMs)) {
      s_mode = MODE_IDLE;
      s_activeFreqHz = 0;
      if (s_backend == BACKEND_PWM) pwmDetachLocked();
      syncStateLocked();
    }
    return;
  }

  if (s_mode == MODE_PCM) {
    uint32_t lastPush = s_lastPcmPushMs.load(std::memory_order_acquire);
    if (ringAvailable() == 0 && (now - lastPush >= kPcmUnderrunMs)) {
      s_mode = MODE_IDLE;
      s_activeFreqHz = 0;
      if (s_backend == BACKEND_PWM) pwmDetachLocked();
      syncStateLocked();
    }
    return;
  }

  if (s_mode == MODE_MELODY) {
    if (s_melodyPtr == nullptr || s_melodyIdx >= s_melodyLen) {
      s_mode = MODE_IDLE;
      s_activeFreqHz = 0;
      if (s_backend == BACKEND_PWM) pwmDetachLocked();
      syncStateLocked();
      return;
    }
    if (now >= s_melodyStepEndMs) {
      const NoteStep& st = s_melodyPtr[s_melodyIdx++];
      s_activeFreqHz = st.freq;
      s_melodyStepEndMs = now + st.durMs;
      if (s_backend == BACKEND_PWM) {
        pwmSetToneFreqLocked(s_activeFreqHz, 50, s_differential);
      }
      syncStateLocked();
    }
    return;
  }

  if (s_mode == MODE_SIREN) {
    if (s_modeDurationMs > 0 && (now - s_modeStartMs >= s_modeDurationMs)) {
      s_mode = MODE_IDLE;
      s_activeFreqHz = 0;
      s_sirenKind = SIREN_NONE;
      if (s_backend == BACKEND_PWM) pwmDetachLocked();
      syncStateLocked();
      return;
    }

    uint32_t elapsed = now - s_modeStartMs;
    uint32_t nextFreq = 0;
    switch (s_sirenKind) {
      case SIREN_ALARM: {
        uint32_t cyc = elapsed % 700UL;
        nextFreq = (cyc < 350UL)
                       ? static_cast<uint32_t>(s_sirenFreqMin + ((s_sirenFreqMax - s_sirenFreqMin) * cyc) / 350UL)
                       : static_cast<uint32_t>(s_sirenFreqMax - ((s_sirenFreqMax - s_sirenFreqMin) * (cyc - 350UL)) / 350UL);
        break;
      }
      case SIREN_POLICE:
        nextFreq = ((elapsed / 320UL) % 2UL == 0UL) ? static_cast<uint32_t>(s_sirenFreqMin)
                                                    : static_cast<uint32_t>(s_sirenFreqMax);
        break;
      case SIREN_RESONANT:
        nextFreq = ((elapsed % 280UL) < 180UL) ? 2700U : 0U;
        break;
      case SIREN_SOS: {
        static const uint16_t kSos[] = {120,100,120,100,120,260,340,100,340,100,340,260,120,100,120,100,120,550};
        uint32_t sum = 0;
        for (size_t i = 0; i < sizeof(kSos) / sizeof(kSos[0]); ++i) sum += kSos[i];
        uint32_t pos = elapsed % sum;
        uint32_t acc = 0;
        for (size_t i = 0; i < sizeof(kSos) / sizeof(kSos[0]); ++i) {
          acc += kSos[i];
          if (pos < acc) {
            nextFreq = (i % 2 == 0) ? 2400U : 0U;
            break;
          }
        }
        break;
      }
      case SIREN_SWEEP: {
        uint32_t dur = max(1000UL, static_cast<unsigned long>(s_modeDurationMs));
        uint32_t pos = min(elapsed, dur);
        nextFreq = static_cast<uint32_t>(s_sirenFreqMin + ((s_sirenFreqMax - s_sirenFreqMin) * pos) / dur);
        break;
      }
      default:
        nextFreq = 0;
        break;
    }

    if (nextFreq != s_activeFreqHz) {
      s_activeFreqHz = nextFreq;
      if (s_backend == BACKEND_PWM) {
        pwmSetToneFreqLocked(s_activeFreqHz, 50, s_differential);
      }
    }
  }
}

// Render 256 stereo 16-bit frames into I2S_NUM_1 DMA (runs continuously while active!)
void i2sFeedOneChunk() {
  if (!s_i2sActive || s_i2sTx == nullptr) return;

  AudioMode mode;
  uint32_t freqHz;
  int sampleRate;

  if (xSemaphoreTake(s_audioMutex, pdMS_TO_TICKS(5)) != pdTRUE) return;
  mode = s_mode;
  freqHz = s_activeFreqHz;
  sampleRate = max(4000, s_sampleRate);
  xSemaphoreGive(s_audioMutex);

  if (mode == MODE_IDLE) {
    // Silence: let DMA auto_clear keep ES7148 dead quiet without burning CPU
    vTaskDelay(pdMS_TO_TICKS(10));
    return;
  }

  if (mode == MODE_PCM) {
    for (size_t i = 0; i < kI2sChunkFrames; ++i) {
      uint32_t t = s_ringTail.load(std::memory_order_relaxed);
      uint32_t h = s_ringHead.load(std::memory_order_acquire);
      int16_t s = 0;
      if (t != h) {
        s = applyGainAndLimit(s_pcmRing[t]);
        s_ringTail.store((t + 1U) & kPcmRingMask, std::memory_order_release);
      }
      s_i2sStereoBuf[i * 2] = s;
      s_i2sStereoBuf[i * 2 + 1] = s;
    }
  } else {
    // Pure warm sine synthesis (fundamental + 18% 2nd harmonic for crisp presence on 3W speaker)
    const float phaseInc = (freqHz > 0) ? (kTwoPi * static_cast<float>(freqHz) / static_cast<float>(sampleRate)) : 0.0f;
    for (size_t i = 0; i < kI2sChunkFrames; ++i) {
      int16_t s = 0;
      if (freqHz > 0) {
        float wave = 0.85f * sinf(s_synthPhase) + 0.15f * sinf(2.0f * s_synthPhase);
        s_synthPhase += phaseInc;
        if (s_synthPhase >= kTwoPi) s_synthPhase -= kTwoPi;
        s = applyGainAndLimit(static_cast<int32_t>(wave * 28000.0f));
      }
      s_i2sStereoBuf[i * 2] = s;
      s_i2sStereoBuf[i * 2 + 1] = s;
    }
  }

  size_t bytesWritten = 0;
  i2s_channel_write(s_i2sTx, s_i2sStereoBuf, sizeof(s_i2sStereoBuf), &bytesWritten, pdMS_TO_TICKS(40));
}

void audioTaskFn(void* /*arg*/) {
  while (true) {
    audioTick();
    if (s_backend == BACKEND_I2S && s_i2sActive) {
      i2sFeedOneChunk();
    } else {
      vTaskDelay(pdMS_TO_TICKS(10));
    }
  }
}

void loadPrefs() {
  Preferences prefs;
  if (prefs.begin(NVS_NAMESPACE, true)) {
    String b = prefs.getString("aud_bknd", AUDIO_DEFAULT_BACKEND);
    b.toLowerCase();
    s_backend = (b == "pwm") ? BACKEND_PWM : BACKEND_I2S;
    s_pin = prefs.getInt("aud_pin", AUDIO_DEFAULT_PIN);
    s_diffPin = prefs.getInt("aud_dpin", AUDIO_DEFAULT_DIFF_PIN);
    s_differential = prefs.getBool("aud_diff", AUDIO_DEFAULT_DIFFERENTIAL);
    s_volume = prefs.getInt("aud_vol", AUDIO_DEFAULT_VOLUME);
    s_boost = prefs.getBool("aud_bst", AUDIO_DEFAULT_BOOST != 0);
    s_sampleRate = prefs.getInt("aud_sr", s_backend == BACKEND_I2S ? AUDIO_I2S_SAMPLE_RATE : 8000);
    prefs.end();
  }
  if (!audioIsAllowedPin(s_pin)) s_pin = AUDIO_DEFAULT_PIN;
  if (!audioIsAllowedPin(s_diffPin)) s_diffPin = AUDIO_DEFAULT_DIFF_PIN;
  if (s_volume < 0) s_volume = 0;
  if (s_volume > 100) s_volume = 100;
  if (s_sampleRate < AUDIO_MIN_SAMPLE_RATE || s_sampleRate > AUDIO_MAX_SAMPLE_RATE) {
    s_sampleRate = (s_backend == BACKEND_I2S) ? AUDIO_I2S_SAMPLE_RATE : 8000;
  }
}

void savePrefs() {
  Preferences prefs;
  if (prefs.begin(NVS_NAMESPACE, false)) {
    prefs.putString("aud_bknd", s_backend == BACKEND_I2S ? "i2s" : "pwm");
    prefs.putInt("aud_pin", s_pin);
    prefs.putInt("aud_dpin", s_diffPin);
    prefs.putBool("aud_diff", s_differential);
    prefs.putInt("aud_vol", s_volume);
    prefs.putBool("aud_bst", s_boost);
    prefs.putInt("aud_sr", s_sampleRate);
    prefs.end();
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
  if (s_audioMutex == nullptr) {
    s_audioMutex = xSemaphoreCreateMutex();
  }
  if (s_pcmRing == nullptr) {
    size_t bytes = kPcmRingSamples * sizeof(int16_t);
    s_pcmRing = static_cast<int16_t*>(
        psramFound() ? heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) : malloc(bytes));
    if (!s_pcmRing) s_pcmRing = static_cast<int16_t*>(malloc(bytes));
  }
  if (s_pwmTimer == nullptr) {
    esp_timer_create_args_t targs = {};
    targs.callback = &pwmTimerCallback;
    targs.name = "audio_pwm";
    esp_timer_create(&targs, &s_pwmTimer);
  }

  loadPrefs();

  if (xSemaphoreTake(s_audioMutex, pdMS_TO_TICKS(200)) == pdTRUE) {
    s_mode = MODE_IDLE;
    s_activeFreqHz = 0;
    ringClear();
    if (s_backend == BACKEND_I2S) {
      pwmDetachLocked();
      setupI2sLocked(s_sampleRate);
    } else {
      teardownI2sLocked();
      pwmDetachLocked();
    }
    syncStateLocked();
    xSemaphoreGive(s_audioMutex);
  }
  return (s_pcmRing != nullptr);
}

void audioStartTask() {
  if (s_audioTask != nullptr) return;
  xTaskCreatePinnedToCore(audioTaskFn, "audio_engine", 4096, nullptr, 3, &s_audioTask, 0);
}

void audioTick() {
  if (s_audioMutex == nullptr) return;
  if (xSemaphoreTake(s_audioMutex, pdMS_TO_TICKS(5)) == pdTRUE) {
    updatePatternsLocked(millis());
    xSemaphoreGive(s_audioMutex);
  }
}

bool audioConfigure(int pin, int diffPin, bool differential, int volume, bool boost,
                    int sampleRate, const char* backend) {
  if (pin >= 0 && !audioIsAllowedPin(pin)) return false;
  if (diffPin >= 0 && !audioIsAllowedPin(diffPin)) return false;

  if (xSemaphoreTake(s_audioMutex, pdMS_TO_TICKS(300)) != pdTRUE) return false;

  AudioBackend newBackend = s_backend;
  if (backend != nullptr && backend[0] != '\0') {
    String b(backend);
    b.trim();
    b.toLowerCase();
    if (b == "i2s") newBackend = BACKEND_I2S;
    else if (b == "pwm") newBackend = BACKEND_PWM;
  }

  bool needReinit = (newBackend != s_backend);
  s_backend = newBackend;

  if (pin >= 0) {
    if (pin != s_pin) needReinit = true;
    s_pin = pin;
  }
  if (diffPin >= 0) {
    if (diffPin != s_diffPin) needReinit = true;
    s_diffPin = diffPin;
  }
  s_differential = differential;
  if (volume >= 0) {
    s_volume = (volume > 100) ? 100 : volume;
  }
  s_boost = boost;

  if (sampleRate > 0) {
    int clamped = sampleRate;
    if (clamped < AUDIO_MIN_SAMPLE_RATE) clamped = AUDIO_MIN_SAMPLE_RATE;
    if (clamped > AUDIO_MAX_SAMPLE_RATE) clamped = AUDIO_MAX_SAMPLE_RATE;
    if (clamped != s_sampleRate) needReinit = true;
    s_sampleRate = clamped;
  }

  if (needReinit) {
    s_mode = MODE_IDLE;
    s_activeFreqHz = 0;
    ringClear();
    if (s_backend == BACKEND_I2S) {
      pwmDetachLocked();
      setupI2sLocked(s_sampleRate);
    } else {
      teardownI2sLocked();
      pwmDetachLocked();
    }
  }

  savePrefs();
  syncStateLocked();
  xSemaphoreGive(s_audioMutex);
  return true;
}

bool audioPlayTone(int freq, int durationMs, int dutyPct, int diffOverride) {
  if (freq < AUDIO_MIN_TONE_FREQ_HZ) freq = AUDIO_MIN_TONE_FREQ_HZ;
  if (freq > AUDIO_MAX_TONE_FREQ_HZ) freq = AUDIO_MAX_TONE_FREQ_HZ;
  if (dutyPct < 1) dutyPct = 1;
  if (dutyPct > 95) dutyPct = 95;

  if (xSemaphoreTake(s_audioMutex, pdMS_TO_TICKS(150)) != pdTRUE) return false;
  ringClear();
  s_mode = MODE_TONE;
  s_activeFreqHz = static_cast<uint32_t>(freq);
  s_modeStartMs = millis();
  s_modeDurationMs = (durationMs < 0) ? 0UL : static_cast<uint32_t>(durationMs);
  s_toneDutyPct = dutyPct;
  s_toneDiff = (diffOverride < 0) ? s_differential : (diffOverride != 0);

  if (s_backend == BACKEND_PWM) {
    pwmSetToneFreqLocked(s_activeFreqHz, s_toneDutyPct, s_toneDiff);
  }
  syncStateLocked();
  xSemaphoreGive(s_audioMutex);
  return true;
}

bool audioPlaySiren(const String& pattern, const String& melody, int durationMs,
                    int freqMin, int freqMax) {
  String p = pattern;
  p.trim();
  p.toLowerCase();
  String m = melody;
  m.trim();
  m.toLowerCase();
  if (m.length() == 0 && (p == "imperial" || p == "tetris" || p == "nokia" || p == "mario" || p == "beethoven")) {
    m = p;
  }

  if (xSemaphoreTake(s_audioMutex, pdMS_TO_TICKS(150)) != pdTRUE) return false;
  ringClear();
  s_modeStartMs = millis();
  s_modeDurationMs = (durationMs <= 0) ? 5000UL : static_cast<uint32_t>(durationMs);

  if (m.length() > 0) {
    s_melodyPtr = kMelImperial;
    s_melodyLen = sizeof(kMelImperial) / sizeof(kMelImperial[0]);
    if (m == "tetris")         { s_melodyPtr = kMelTetris;    s_melodyLen = sizeof(kMelTetris) / sizeof(kMelTetris[0]); }
    else if (m == "nokia")     { s_melodyPtr = kMelNokia;     s_melodyLen = sizeof(kMelNokia) / sizeof(kMelNokia[0]); }
    else if (m == "mario")     { s_melodyPtr = kMelMario;     s_melodyLen = sizeof(kMelMario) / sizeof(kMelMario[0]); }
    else if (m == "beethoven") { s_melodyPtr = kMelBeethoven; s_melodyLen = sizeof(kMelBeethoven) / sizeof(kMelBeethoven[0]); }
    s_mode = MODE_MELODY;
    s_melodyIdx = 0;
    s_melodyStepEndMs = 0;  // Start immediately on next tick
  } else {
    s_mode = MODE_SIREN;
    s_sirenFreqMin = max(AUDIO_MIN_TONE_FREQ_HZ, min(freqMin, AUDIO_MAX_TONE_FREQ_HZ));
    s_sirenFreqMax = max(s_sirenFreqMin + 50, min(freqMax, AUDIO_MAX_TONE_FREQ_HZ));
    if (p == "police")        s_sirenKind = SIREN_POLICE;
    else if (p == "resonant") s_sirenKind = SIREN_RESONANT;
    else if (p == "sos")      s_sirenKind = SIREN_SOS;
    else if (p == "sweep")    s_sirenKind = SIREN_SWEEP;
    else                      s_sirenKind = SIREN_ALARM;
  }

  updatePatternsLocked(millis());
  syncStateLocked();
  xSemaphoreGive(s_audioMutex);
  return true;
}

size_t audioPushPcm(const uint8_t* data, size_t len) {
  if (s_pcmRing == nullptr || data == nullptr || len == 0) return 0;

  // Detect 16-bit signed LE PCM ('P','2' header) vs legacy 8-bit unsigned PCM
  bool isPcm16 = (len >= 4 && data[0] == 'P' && data[1] == '2');
  const uint8_t* payload = isPcm16 ? (data + 2) : data;
  size_t sampleCount = isPcm16 ? ((len - 2) / 2) : len;

  if (s_mode != MODE_PCM) {
    if (xSemaphoreTake(s_audioMutex, pdMS_TO_TICKS(30)) == pdTRUE) {
      s_mode = MODE_PCM;
      s_activeFreqHz = 0;
      if (s_backend == BACKEND_PWM) {
        pwmEnterPcmLocked();
      }
      syncStateLocked();
      xSemaphoreGive(s_audioMutex);
    }
  }

  uint32_t freeSlots = ringFree();
  size_t toWrite = min(sampleCount, static_cast<size_t>(freeSlots));
  uint32_t h = s_ringHead.load(std::memory_order_relaxed);

  if (isPcm16) {
    for (size_t i = 0; i < toWrite; ++i) {
      int16_t s = static_cast<int16_t>(
          static_cast<uint16_t>(payload[i * 2]) |
          (static_cast<uint16_t>(payload[i * 2 + 1]) << 8));
      s_pcmRing[h] = s;
      h = (h + 1U) & kPcmRingMask;
    }
  } else {
    for (size_t i = 0; i < toWrite; ++i) {
      s_pcmRing[h] = static_cast<int16_t>((static_cast<int32_t>(payload[i]) - 128) << 8);
      h = (h + 1U) & kPcmRingMask;
    }
  }

  s_ringHead.store(h, std::memory_order_release);
  s_lastPcmPushMs.store(millis(), std::memory_order_release);
  return toWrite;
}

void audioStop() {
  if (s_audioMutex == nullptr) return;
  if (xSemaphoreTake(s_audioMutex, pdMS_TO_TICKS(150)) == pdTRUE) {
    s_mode = MODE_IDLE;
    s_activeFreqHz = 0;
    s_sirenKind = SIREN_NONE;
    s_melodyPtr = nullptr;
    ringClear();
    if (s_backend == BACKEND_PWM) {
      pwmDetachLocked();
    }
    syncStateLocked();
    xSemaphoreGive(s_audioMutex);
  }
}

int audioGetBufferPct() {
  if (s_pcmRing == nullptr) return 0;
  return static_cast<int>((ringAvailable() * 100U) / (kPcmRingSamples - 1U));
}
