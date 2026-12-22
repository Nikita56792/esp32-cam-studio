# ESP32-CAM Studio (`ESP32CAM-7F9D5C`)

Полнофункциональная веб-студия управления, потоковой трансляции, записи и двусторонней аудиосвязи для платы **AI-Thinker ESP32-CAM** (OV2640, 4 МБ Flash, 4 МБ PSRAM) с пассивным пьезоизлучателем **HW-508** и локальным **Mac Bridge**.

**Веб-интерфейс (GitHub Pages):**
[https://nikita56792.github.io/esp32-cam-studio/](https://nikita56792.github.io/esp32-cam-studio/)

---

## Возможности

- **Эксклюзивное автосопряжение (`ESP32CAM-7F9D5C`)**
  - Автоматический поиск камеры по 4 каналам: USB Serial, UDP Beacon (порт `4210`), mDNS (`esp32cam-7f9d5c.local`) и сканирование подсети с проверкой `device_id` и MAC-адреса (`38:18:2B:7F:9D:5C`).
  - Мгновенное автоподключение веб-интерфейса к локальному Mac Bridge (`http://127.0.0.1:8787`) без проблем Mixed Content на HTTPS-странице GitHub Pages.
  - Автоматический переподбор соединения с экспоненциальной задержкой, heartbeat-мониторингом и детектором зависания видеопотока.
  - Резервная точка доступа Rescue AP (`ESP32CAM-7F9D5C-RESCUE` / `cam7f9d5c`) при недоступности основной сети Wi-Fi `School`.
- **Видеопоток и управление камерой OV2640**
  - Непрерывный MJPEG-поток (порт `81`, `/stream`) с zero-stutter frame broker и fan-out проксированием через Mac Bridge.
  - Выбор разрешения с отображением ожидаемого и фактического FPS, настройка качества JPEG, яркости, контрастности, насыщенности, баланса белого (AWB/WB), экспозиции (AE/AEC2), усиления (AGC/Gain Ceiling), зеркалирования/переворота, спецэффектов и ШИМ-яркости вспышки (`GPIO 4`).
- **Запись фото, видео и таймлапсов (SD-карта и Mac)**
  - Сохранение фото (JPEG), видео (MJPEG AVI на SD-карте или H.264 MP4 на Mac через `ffmpeg`) и таймлапсов с авто-сборкой в MP4.
  - Работа с SD-картой в режиме **1-bit SD_MMC**, встроенное форматирование в FAT32 и создание каталогов `/photos`, `/videos`, `/timelapses`.
- **Файловый менеджер (Finder)**
  - Просмотр, предпросмотр, скачивание, удаление, создание папок на SD-карте ESP32 и в локальной папке Mac (`recordings/`).
  - Синхронизация файлов с SD-карты на Mac одной кнопкой и открытие файла в системном macOS Finder (`open -R`).
- **Аудио-студия HW-508**
  - **Живой микрофонный интерком**: режимы Push-to-Talk (удержание) и непрерывной передачи; Web Audio цепочка (Highpass 350 Гц → пиковый резонансный эквалайзер +12 дБ @ 2500 Гц → компрессор динамики → буст громкости → ресемплинг в 8000 Гц `uint8` PCM, чанки по 512 байт каждые 64 мс по бинарному WebSocket с резервным HTTP `/api/audio/pcm`), осциллограф и VU-метр в реальном времени.
  - **Стример музыки и аудиофайлов**: декодирование MP3, WAV, OGG, M4A прямо в браузере, максимизация громкости + эквализация под пьезоизлучатель и живая трансляция на HW-508.
  - **Сверхгромкие сирены** (`alarm`, `police`, `resonant`, `sos`, `sweep`), **мелодии** (`imperial`, `tetris`, `nokia`, `mario`, `beethoven`), настройка резонансной частоты (по умолчанию `2700 Гц`) и интерактивное пианино.

---

## Схема подключения HW-508 (пьезоизлучатель)

Поскольку SD-карта работает в режиме **1-bit SD_MMC** (заняты только `GPIO 2`, `GPIO 14`, `GPIO 15`), выводы **`GPIO 13`** и **`GPIO 12`** полностью свободны и используются для аудиовыхода.

### Вариант 1: Обычный режим (Normal — GPIO 13 + GND)

Подходит как для 2-выводного пассивного пьезоизлучателя, так и для 3-выводного модуля HW-508 (KY-006):

```text
  ESP32-CAM (AI-Thinker)              HW-508 (Обычный режим)
 ┌──────────────────────┐            ┌──────────────────────┐
 │              GPIO 13 ├───────────►│ S / I/O (Сигнал)     │
 │                  GND ├───────────►│ - / GND (Земля)      │
 │      3.3V (опц. 3pin)├- - - - - -►│ + / VCC (если 3-pin) │
 └──────────────────────┘            └──────────────────────┘
```

- В интерфейсе Audio Studio выберите **Pin: GPIO 13** и оставьте **Differential (+6dB)** выключенным.

### Вариант 2: Максимальная громкость (+6 дБ Differential / BTL Overdrive — GPIO 13 + GPIO 12)

Для удвоения размаха напряжения на пьезоэлементе (`6.6 В` от пика до пика вместо `3.3 В`, прирост громкости **+6 дБ**) подключите пассивный пьезоэлемент напрямую между `GPIO 13` и `GPIO 12`. Прошивка переключает выводы строго в противофазе:

```text
  ESP32-CAM (AI-Thinker)              Пассивный пьезоизлучатель / HW-508
 ┌──────────────────────┐            ┌──────────────────────────────────┐
 │              GPIO 13 ├───────────►│ Контакт A (+ / S)                │
 │              GPIO 12 ├───────────►│ Контакт B (- / GND пищалки)      │
 └──────────────────────┘            └──────────────────────────────────┘
   (фаза 0° / 180° — размах 6.6 Vpp, +6 дБ громкости!)
```

> **Важно про `GPIO 12`:** на ESP32 вывод `GPIO 12` (MTDI) — это strapping-пин, отвечающий за напряжение флеш-памяти при старте. Пассивный пьезоэлемент представляет собой ёмкость и не подтягивает `GPIO 12` к `3.3V` по постоянному току, поэтому плата загружается нормально. Если используется активный транзисторный модуль с подтяжкой к питанию, используйте Вариант 1 (`GPIO 13` + `GND`), либо отключайте `GPIO 12` на момент перепрошивки.
>
> В веб-интерфейсе включите **Differential Mode (+6dB)**, укажите **Pin: GPIO 13**, **Diff Pin: GPIO 12** и нажмите **Save Audio Config**.

### Сводная распиновка AI-Thinker ESP32-CAM

| Назначение | GPIO | Примечание |
|---|---|---|
| Аудио сигнал (HW-508) | `GPIO 13` | Основной выход (LEDC / PWM DAC 8 kHz) |
| Аудио противофаза (Differential) | `GPIO 12` | Опционально для режима +6 дБ |
| Вспышка (Flash LED) | `GPIO 4` | ШИМ регулировка яркости |
| Статусный светодиод | `GPIO 33` | Инверсный (Active LOW) |
| SD-карта (1-bit SD_MMC) | `GPIO 15` (CMD), `GPIO 14` (CLK), `GPIO 2` (D0) | Освобождает GPIO 12 и 13 |
| Камера OV2640 | `PWDN=32`, `XCLK=0`, `SIOD=26`, `SIOC=27`, `Y9..Y2=35,34,39,36,21,19,18,5`, `VSYNC=25`, `HREF=23`, `PCLK=22` | Штатная разводка AI-Thinker |

---

## Запуск локального Mac Bridge

Mac Bridge написан на чистом Node.js (ESM) **без внешних npm-зависимостей**. Он автоматически находит камеру `ESP32CAM-7F9D5C`, проксирует видеопоток и API на `http://127.0.0.1:8787`, пересылает аудио WebSocket и записывает H.264 MP4 в локальную папку `recordings/`.

### Быстрый запуск

```bash
cd /Users/nikitasyzdykov/Desktop/esp
./bridge/start-bridge.sh
```

Или напрямую через Node.js:

```bash
cd /Users/nikitasyzdykov/Desktop/esp
node bridge/server.mjs
```

Для записи H.264 MP4 и сборки таймлапсов убедитесь, что установлен `ffmpeg`:

```bash
brew install ffmpeg
```

После запуска откройте:
- [https://nikita56792.github.io/esp32-cam-studio/](https://nikita56792.github.io/esp32-cam-studio/) — интерфейс автоматически обнаружит Bridge на `http://127.0.0.1:8787` за < 500 мс.
- Проверка состояния моста: `curl http://127.0.0.1:8787/bridge/health`

---

## Прошивка ESP32-CAM (PlatformIO)

Проект использует платформу **pioarduino `espressif32` v55.03.38** (Arduino-ESP32 `3.3.8` / ESP-IDF `5.5`).

### 1. Подключение USB-TTL программатора

| USB-TTL адаптер | ESP32-CAM |
|---|---|
| `5V` | `5V` |
| `GND` | `GND` |
| `TX` | `U0R` (`GPIO 3`) |
| `RX` | `U0T` (`GPIO 1`) |
| — | Перемычка `IO0` (`GPIO 0`) ↔ `GND` (только на время прошивки!) |

### 2. Сборка и загрузка прошивки

```bash
cd /Users/nikitasyzdykov/Desktop/esp/firmware
pio run -t upload
```

Если плата не перешла в режим загрузчика автоматически, нажмите кнопку **RST** на ESP32-CAM при установленной перемычке `IO0 ↔ GND`.

### 3. Первый запуск и мониторинг

1. **Снимите перемычку** `IO0 ↔ GND`.
2. Нажмите кнопку **RST**.
3. Откройте последовательный монитор (115200 бод):

```bash
cd /Users/nikitasyzdykov/Desktop/esp/firmware
pio device monitor -b 115200
```

Камера подключится к Wi-Fi сети `School`, поднимет mDNS `esp32cam-7f9d5c.local` и начнёт отправлять UDP-маяки на порт `4210`.

---

## Основные эндпоинты

### ESP32-CAM (порт `80` — API, порт `81` — поток и аудио WS)

- `GET /api/identity` — идентификация устройства (`ESP32CAM-7F9D5C`, MAC, IP, статус сопряжения)
- `GET /api/status` — полная телеметрия (Wi-Fi, система, камера, SD-карта, аудио)
- `POST /api/camera/config`, `GET /api/camera/resolutions`, `GET /api/snapshot`
- `GET /api/sd/list`, `GET /api/sd/download`, `POST /api/sd/format`, `DELETE /api/sd/file`
- `POST /api/record/photo`, `POST /api/record/video/start|stop`, `POST /api/record/timelapse/start|stop`
- `POST /api/audio/config`, `POST /api/audio/tone`, `POST /api/audio/siren`, `POST /api/audio/pcm`, `POST /api/audio/stop`
- `GET :81/stream` (MJPEG), `GET :81/jpg`, `WS :81/ws/audio` (бинарный 8 кГц `uint8` PCM)

### Mac Bridge (`http://127.0.0.1:8787`)

- `GET /bridge/health`, `POST /bridge/discover`, `POST /bridge/set-ip`
- `ALL /esp/*`, `GET /esp-stream`, `GET /esp-jpg`, `WS /ws/audio`, `WS /ws/events`
- `GET /local/finder`, `GET /local/file`, `POST /local/sync-from-sd`, `POST /local/reveal`
- `POST /local/record/photo`, `POST /local/record/video/start|stop`, `POST /local/record/timelapse/start|stop`

---

## Структура проекта

```text
esp/
├── firmware/                      # Прошивка ESP32-CAM (PlatformIO, pioarduino ESP32)
│   ├── platformio.ini
│   ├── include/
│   └── src/
├── bridge/                        # Локальный Mac Bridge (Node.js ESM, 0 зависимостей)
│   ├── start-bridge.sh            # Скрипт быстрого запуска
│   ├── server.mjs                 # HTTP/WS прокси и маршрутизация
│   ├── discovery.mjs              # 4-методное автообнаружение ESP32CAM-7F9D5C
│   ├── recorder.mjs               # Запись фото, H.264 MP4 и таймлапсов (ffmpeg)
│   ├── finder.mjs                 # Файловый менеджер recordings/ и синхронизация с SD
│   └── audio_relay.mjs            # Бинарный WebSocket ретранслятор PCM 8 кГц
├── recordings/                    # Локальные записи на Mac (photos, videos, timelapses)
├── docs/                          # Веб-студия для GitHub Pages (чистые ES Modules + CSS3)
│   ├── index.html
│   ├── manifest.json
│   ├── css/
│   └── js/
│       ├── config.js              # Константы устройства и сопряжения
│       ├── transport.js           # Автосопряжение и транспортный слой
│       ├── stream_engine.js       # MJPEG движок и детектор зависаний
│       ├── camera_controls.js     # Управление сенсором OV2640
│       ├── recorder_ui.js         # Фото / Видео / Таймлапс контроллер
│       ├── finder_ui.js           # SD и Mac Finder + предпросмотр
│       ├── audio_studio.js        # HW-508 Audio Studio (интерком, музыка, сирены, пианино)
│       └── app.js                 # Главный модуль приложения и диагностика
└── .github/workflows/pages.yml    # Автодеплой docs/ на GitHub Pages
```
