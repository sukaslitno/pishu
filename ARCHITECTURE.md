# Пишу — Архитектура расширения

Лёгкое браузерное расширение Manifest V3 для Chromium-браузеров (Chrome, Dia, Arc, Brave, Edge) для фоновой записи видео и звука вкладки вместе с микрофоном.

---

## 1. Ключевые архитектурные решения

### 1.1 Фоновая запись видео + аудио вкладки
- Используется `chrome.tabCapture.getMediaStreamId({ targetTabId })` в Service Worker с передачей `streamId` в Offscreen Document (`chrome.offscreen.createDocument`, `USER_MEDIA`).
- Chromium захватывает композитор конкретной вкладки напрямую — запись продолжается стабильно, даже если вы переключились на другую вкладку или работаете в другом приложении.

### 1.2 Двухканальное микширование аудио (Звонок + Микрофон без эха)
В Offscreen Document строится граф **Web Audio API**:
```text
Tab Audio Track ──┬──► AudioContext.destination   (пасстру: вы слышите звонок)
                  ├──► tabAnalyser                (индикатор уровня звука вкладки)
                  └──► tabGain ──┐
                                 ├──► DynamicsCompressor ──► MediaStreamDestination ──► MediaRecorder
Mic Audio Track ──┬──► micAnalyser                (индикатор уровня микрофона)
                  └──► micGain ──┘   (не подключается к destination → 0 эха)
```
- Плавный мьют/анмьют микрофона на лету через `micGain.gain.setTargetAtTime(...)`.
- Доступ к микрофону запрашивается один раз на странице настроек (`setup/index.html`, общий origin `chrome-extension://<id>`).

### 1.3 Потоковая запись без переполнения памяти (Zero-OOM)
1. **Direct-to-Disk**: при наличии `FileSystemDirectoryHandle` из IndexedDB со статусом `granted` Offscreen Document сразу создаёт файл в выбранной папке и потоково пишет каждый чанк (`MediaRecorder.timeslice = 2000ms`) через `FileSystemWritableFileStream`.
2. **Резерв через OPFS**: если папка ещё не выбрана или браузер сбросил разрешение в `prompt`, чанки потоково пишутся во временный файл в **Origin Private File System** (без нагрузки на RAM), после чего сохраняются в выбранную папку или через `chrome.downloads`.
3. **Защита от закрытия вкладки**: при закрытии записываемой вкладки (`tabVideoTrack.onended` / `chrome.tabs.onRemoved`) запись корректно финализируется и сохраняется.

### 1.4 Кодеки и пресеты
- **Контейнеры**: нативный `MP4` (`video/mp4;codecs=avc1...,mp4a.40.2`) с автоматическим fallback на `WebM` (`vp9/vp8 + opus`).
- **Пресеты**: `720p` (компактный), `1080p` (сбалансированный по умолчанию), `Чётко` (высокий битрейт), выбор `15 / 24 / 30 / 60 fps`.

### 1.5 Умное определение названия звонка
On-demand скрипт (`src/content/callDetector.ts`) через `chrome.scripting.executeScript` извлекает название встречи из DOM или очищает `document.title` для Google Meet, Контур.Толк, Яндекс.Телемост, Zoom, Teams, Discord, Jitsi, Slack, Telegram, VK Звонки, SaluteJazz и любых других сайтов.

### 1.6 Интерфейс и минимальный вес
- **Pure Preact** (`preact` + `preact/hooks`, без `preact/compat` и внешних UI-фреймворков).
- **Иконки**: встроенные SVG-пути Font Awesome 6 Solid (`fa6-solid`), оптимизированные PNG-иконки расширения (`pngquant`).
- **Плавающая пилюля (`src/content/hudOverlay.ts`)**: автономный IIFE-скрипт в изолированном Shadow DOM (`Trusted Types`-совместимый, с минифицированным CSS и синхронизацией тёмной/светлой темы).

---

## 2. Структура проекта

```text
pishu/
├── ARCHITECTURE.md
├── README.md
├── package.json
├── tsconfig.json
├── vite.config.ts
├── scripts/
│   └── build-hud.mjs            # Сборка и минификация плавающей пилюли + manifest.json
├── public/
│   ├── manifest.json            # Manifest V3
│   └── icons/                   # Оптимизированные PNG-иконки (idle + recording)
└── src/
    ├── shared/
    │   ├── brand.ts             # Название и константы бренда
    │   ├── codecs.ts            # Пресеты видео и детект поддерживаемых кодеков
    │   ├── folderHandle.ts      # IndexedDB для FileSystemDirectoryHandle + запись
    │   ├── icons.tsx            # Официальные SVG-иконки fa6-solid
    │   ├── naming.ts            # Шаблоны имён, санитизация, детект платформ
    │   ├── storage.ts           # Типизированная обёртка chrome.storage (local + session)
    │   ├── theme.ts             # Синхронизация тёмной и светлой темы
    │   ├── types.ts             # Общие типы состояния, сообщений, настроек, истории
    │   └── __tests__/
    │       └── naming.test.ts   # Юнит-тесты Vitest
    ├── content/
    │   ├── callDetector.ts      # Извлечение названия звонка со страницы
    │   ├── hudOverlay.ts        # Плавающая полупрозрачная пилюля (Shadow DOM)
    │   └── hudOverlay.css       # Стили пилюли (минифицируются при сборке)
    ├── background/
    │   └── index.ts             # MV3 Service Worker: tabCapture, offscreen, badge, hotkeys, HUD
    ├── offscreen/
    │   ├── index.html
    │   └── main.ts              # Web Audio микшер, MediaRecorder, запись Disk/OPFS
    ├── styles/
    │   └── dia-tokens.css       # Токены ахроматической дизайн-системы (dark/light)
    ├── popup/
    │   ├── index.html
    │   ├── main.tsx
    │   ├── Popup.tsx            # Попап: старт/стоп, уровни, история, быстрые настройки
    │   └── popup.css
    └── setup/
        ├── index.html
        ├── main.tsx
        ├── Setup.tsx            # Настройки: папка, микрофон и проверка, шаблоны, горячие клавиши
        └── setup.css
```
