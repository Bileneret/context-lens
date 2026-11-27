<div align="center">

# Context Lens

[![CI](https://github.com/Bileneret/context-lens/actions/workflows/ci.yml/badge.svg)](https://github.com/Bileneret/context-lens/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Bileneret/context-lens)](https://github.com/Bileneret/context-lens/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Stand With Ukraine](https://raw.githubusercontent.com/vshymanskyy/StandWithUkraine/main/badges/StandWithUkraine.svg)](https://vshymanskyy.github.io/StandWithUkraine/)

[English](README.md) · **Русский**

</div>

**Официальное MCP App (`ui://`) для мониторинга контекстного окна и prompt-кэша — Zero-RPC, Zero-OAuth, Zero-CDP, Zero-Python.**

Context Lens — локальный read-only плагин MCP App для Antigravity App. Он показывает,
насколько реально заполнено контекстное окно, на что уходят токены промпта и как
работает кэш промптов — без sidecar-сервера, автоматизации браузера, OAuth-прокси
и зависимости от Python.

Плагин поставляется как один MCP-сервер (stdio) и один HTML-бандл:

```text
ui://context-lens/app.html   →  dist/app.html   (единый файл со встроенными CSS/JS)
tools: show_context_lens, refresh_context_lens, save_lens_settings
```

Базовый инструмент `show_context_lens` работает в режиме **app-only**
(`visibility: ["app"]`): модель его не видит, поэтому монитор тратит **0 токенов промпта**.

## Скриншоты

Синтетические снимки с тестовыми данными (без реальных переписок). Боковая панель в
светлой теме (сетка 10×10) и тёмной теме (сегментированная полоса), а также
полноэкранный дашборд.

| Light — сетка 10×10 | Dark — сегментированная полоса |
| :---: | :---: |
| ![Боковая панель Context Lens, светлая тема, сетка](assets/preview-light.png) | ![Боковая панель Context Lens, тёмная тема, полоса](assets/preview-dark.png) |

Глобальный дашборд (Dark, двухколоночная раскладка):

![Глобальный дашборд Context Lens, тёмная тема](assets/preview-global-dark.png)

---

## Возможности

### Двойной лимит (Dual Cap)
В Antigravity действуют два разных порога, и Context Lens показывает оба:

- **Бюджет компакции (Compaction budget)** — фактический лимит `request_budget_tokens` /
  чекпоинтера, при достижении которого история сжимается (`CHECKPOINT`).
- **Нативное окно (Native window)** — полный размер контекстного окна модели (например,
  `1M`), с отметкой порога длинного контекста `200K`.

В заголовке отображаются занятые токены и процент (например, `284.5K / 512K (55.6%)`)
вместе с бейджем `Native window`, а переключатель позволяет мгновенно менять шкалу;
на полосе отмечен порог начала компакции.

### Гибридный движок данных (точная БД → откат на транскрипт)
- **`exact_db`** — читает локальный файл `conversations/<id>.db` в режиме **read-only**
  через встроенный модуль `node:sqlite` (без runtime-зависимостей npm и без Python).
  Нативная разбивка `TopLevelTokenGroup`, `request_budget_tokens`, лимит чекпоинтера,
  счётчики использования и имя модели берутся напрямую из базы.
- **Откат на транскрипт (Transcript fallback)** — если `node:sqlite` недоступен, файл БД
  отсутствует или схема изменилась, Context Lens автоматически переключается на
  `transcript.jsonl` с поддержкой всех трёх поколений формата (Gen 1 без токенов,
  Gen 2 без поля модели, Gen 3 с токенами и моделью).
- Корректно обрабатывает `CHECKPOINT` со встроенными токенами и без них, экономию от
  компакции (`до → после`), состояние `post_compaction` (обновляется на следующем ходе),
  пустые чаты (`0%`) и частичные данные (`partial`) для логов больше 4 МиБ без чекпоинта.

### Две честные метрики кэша
- **Last turn cache hit** — процент попадания в prompt-кэш на последнем запросе.
- **Active window average** — средняя доля кэша по всему активному окну после последнего
  `CHECKPOINT`.

### Пять категорий, две визуализации, Top-5 тяжёлых шагов
- Категории: **messages, MCP tools, skills, meta context, system base** — в сумме всегда
  дают 100%, с бейджем **Exact (DB)** или **Estimated**.
- Переключатель **сегментированная полоса ↔ сетка 10×10**; оба представления показывают
  одни и те же доли.
- **Top-5 самых тяжёлых шагов** только с обезличенными метаданными (номер шага, тип,
  очищенная метка, число токенов).

### Три поверхности из одного бандла
| Поверхность | По умолчанию | Токены промпта | Примечания |
| :--- | :--- | :--- | :--- |
| `aux_pane` (боковая панель по кнопке `+`) | вкл | **0** | Поддерживает **Attach context summary** |
| `global` (вкладка Plugins) | вкл | **0** | Полноширинный дашборд; без действий в чат |
| `inline` (карточка в ленте чата, opt-in) | выкл | добавляет описание одного инструмента | Включается в настройках; нужен перезапуск MCP-сервера и новый чат |

### Нативные возможности MCP App
- **Copy `/context`** — компактный очищенный отчёт для буфера обмена.
- **Attach context summary** — использует `app.updateModelContext()` (строго проверяется
  через `getHostCapabilities()`, поэтому доступна только в `aux_pane`), чтобы прикрепить
  к следующему сообщению остаток до компакции, разбивку по категориям, метрики кэша и
  Top-5 тяжёлых шагов. Удобно для подготовки handoff-сводки перед сжатием контекста.
- **Строгое автоследование по `last_user_view_time`** — монитор следует за чатом, который
  вы реально открыли, а не за фоновой генерацией; сабагенты изолированы.
- **Закрепление чата (Pin)** — фиксация монитора на одном диалоге; снятие `Pin` сразу
  возвращает автоследование.
- **Экономичный поллинг (idle-backoff)** — 3 с при изменениях, замедление до 15 с при
  ответах `unchanged`, пауза при скрытии вкладки, не более одного запроса в полёте.

### Локализация и доступность
- Интерфейс **EN / RU**, переключается в панели настроек и сохраняется на сервере.
- Поддержка тем хоста **Light / Dark** через `applyDocumentTheme` и
  `applyHostStyleVariables`.
- Контраст уровня WCAG AA, навигация с клавиатуры, `role="progressbar"` с доступным
  именем, `aria-pressed` для переключателей и синхронизация атрибута `lang`.

---

## Сравнение архитектуры и безопасности

В таблице обобщена типичная архитектура публично документированных мониторов.
Конкретные проекты могут отличаться; формулировки носят фактический характер.

| | **Context Lens** (MCP App `ui://`) | **Sidecar + LS RPC мониторы** | **CDP / OAuth / proxy мониторы** |
| :--- | :--- | :--- | :--- |
| Стандарт интеграции | Документированный ресурс MCP App + app-only инструменты | Внутренний недокументированный RPC Language Server | Browser DevTools Protocol / инъекция скриптов |
| Локальный HTTP-порт | **Нет** (MCP через stdio) | Обычно локальный HTTP-сервер | Обычно локальный прокси |
| Внутренний LS RPC | **Нет** | Да | Иногда |
| CDP / DOM-инъекция | **Нет** | Нет | Да |
| OAuth / прокси | **Нет** | Нет | Как правило, да |
| Требуется Python | **Нет** | Часто | Иногда |
| Точная БД + откат на транскрипт | **Да** (`node:sqlite` read-only + Gen 1/2/3 JSONL) | Зависит от реализации | Нет (скрапинг UI) |
| Расход токенов промпта (по умолчанию) | **0** | По-разному | По-разному |

---

## Требования

- Antigravity App с поддержкой MCP Apps (`v2.34.0+`).
- Node.js `^20.19.0 || >=22.12.0` для сборки из исходников. В рантайме подходит встроенный
  Node приложения: при наличии `node:sqlite` (Node ≥ 22.5) работает точный режим БД,
  иначе — откат на транскрипт.
- Без Python. Без автоматизации браузера. Без сетевых запросов.

---

## Установка (без `curl | sh` и без `irm | iex`)

### 1. Скачивание

Скачайте оба файла со страницы [Releases](https://github.com/Bileneret/context-lens/releases/latest) этого репозитория:

- `context-lens-vX.Y.Z.zip`
- `SHA256SUMS.txt`

### 2. Проверка контрольной суммы

macOS / Linux:

```bash
sha256sum -c SHA256SUMS.txt
# На macOS без GNU coreutils:
shasum -a 256 -c SHA256SUMS.txt
```

Windows PowerShell:

```powershell
$expected = (Get-Content .\SHA256SUMS.txt).Split(" ")[0]
$actual   = (Get-FileHash .\context-lens-vX.Y.Z.zip -Algorithm SHA256).Hash.ToLower()
if ($actual -eq $expected) { "checksum OK" } else { "CHECKSUM MISMATCH" }
```

### 3. Предварительный аудит без запуска кода (опционально)

`agy plugin validate --strict` проверяет манифест и бандл без установки и выполнения кода:

```bash
agy plugin validate --strict ./context-lens-vX.Y.Z.zip
```

В Windows CLI обычно находится по пути `%USERPROFILE%\.gemini\bin\agy.exe`.

### 4. Установка

Распакуйте архив в каталог плагинов:

| Платформа | Путь |
| :--- | :--- |
| macOS / Linux | `~/.gemini/config/plugins/context-lens/` |
| Windows | `%USERPROFILE%\.gemini\config\plugins\context-lens\` |

Либо установите распакованную папку через CLI:

```bash
agy plugin install ./context-lens
```

### 5. Включение и запуск

1. Откройте **Customizations → Installed**, найдите **Context Lens** и включите его.
2. Откройте боковую панель через `+` (`aux_pane`) или вкладку **Plugins** (`global`).
   Обе поверхности работают с пустым вводом `{}`.
3. Чтобы использовать карточку `inline`, включите её в настройках внутри виджета, затем
   перезапустите MCP-сервер (**Customizations → Installed → Context Lens → MCP →
   Restart**) и начните новый чат.

### Сборка из исходников

```bash
npm ci
npm run build     # dist/server.mjs + dist/app.html
npm run package   # release/context-lens-vX.Y.Z.zip + release/SHA256SUMS.txt
npm test
```

`npm run package` создаёт детерминированный архив и совместимый с `sha256sum` файл
`SHA256SUMS.txt` (два пробела между хэшем и именем, перенос строки LF).

---

## Приватность и дисклеймер

Context Lens читает только те файлы, которые уже хранятся локально на вашем компьютере,
исключительно в режиме чтения (read-only):

- `~/.gemini/antigravity/brain/**` — `transcript.jsonl` и `transcript_full.jsonl`;
- `~/.gemini/antigravity/annotations/*.pbtxt` — названия диалогов и `last_user_view_time`;
- `~/.gemini/antigravity/conversations/<id>.db` — открывается с флагом `readOnly: true`;
- `~/.gemini/config/**` — `GEMINI.md`, конфигурация, скиллы и настройки MCP-серверов
  (для оценки веса инструментов и скиллов).

Плагин выполняет **ноль сетевых запросов**, не собирает **никакой телеметрии**, никогда
не читает OAuth-токены или cookies и не переключает аккаунты. Значения, похожие на
секреты (`SECRET_PATTERNS`), маскируются ещё до выхода данных из серверного процесса.
В iframe виджета попадают только числа, доли и очищенные метки — никогда не передаётся
сырой текст сообщений. Отчёт для буфера обмена и сводка для `Attach context summary`
формируются из тех же очищенных метаданных.

Это независимый проект под лицензией MIT. Он **не аффилирован с Google, не одобрен и не
поддерживается Google**. Antigravity является продуктом Google LLC; название используется
исключительно для обозначения совместимости. Название плагина и графика намеренно не
используют брендинг Google или Antigravity.

---

## Конвейер обработки данных (кратко)

1. `discovery.ts` разбирает `annotations/*.pbtxt` для получения заголовков и
   `last_user_view_time`, отфильтровывает сабагентов и сортирует чаты со строгим
   приоритетом `last_user_view_time`.
2. `transcript.ts` инкрементально читает `transcript.jsonl` (Gen 1/2/3), учитывает
   границы `CHECKPOINT` и экономию от компакции, а также определяет размеры медиафайлов.
3. `db_reader.ts` опционально обогащает снимок из SQLite (модель, бюджет, нативные группы
   токенов); `config_reader.ts` оценивает вес скиллов и MCP-инструментов (Lazy по
   умолчанию, Eager только для явно настроенных серверов).
4. `breakdown.ts` объединяет оба источника в структуру `schemaVersion: 1`: пять категорий
   с суммой ровно 100%, лимиты Dual Cap, метрики кэша, статистику компакции, Top-5
   тяжёлых шагов и хэш `revision` для ответов `unchanged`.

---

## Лицензия

MIT — см. [LICENSE](LICENSE).
