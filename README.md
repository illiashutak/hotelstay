# HotelStay — бронювання готелів

Курсовий проєкт двох курсів: сайт бронювання з передоплатою та живими сповіщеннями (Web) і
черга партнерських каналів, аналітика та розподіл номерів (DPC). Обидві частини продають один
залишок номерів.

NestJS · Next.js · PostgreSQL · Kafka · nginx · Spark · etcd · Docker Compose

## 1. Курс і тема

«Обмін даними у Web-застосунках» і «Розподілені та паралельні обчислення», тема **C07 «Готелі»**.
Команда — [одна особа](#виконавець). Репозиторій: <https://github.com/illiashutak/hotelstay>.

## 2. Проєкт

Гість бронює кілька ночей і сплачує першу, персонал закриває номери на дати. **Інваріант:** на
кожну ніч бронювань номерів певного типу не більше, ніж номерів; ночі бронюються всі або жодної.
DPC додає паралельний прогноз номероночей, пакетний звіт Spark, потік заселень і призначення
номерів одним координатором.

<details><summary>Модель області: сутності, стани, параметри</summary>

Сутності: `hotel`, `room_type` (тип і кількість номерів), `room_night` (вільні номери на ніч і
ціна), `booking`, `app_user` (гість або персонал), `service_package` і `booking_package`.

<!-- diagram: booking-states -->
```mermaid
stateDiagram-v2
  [*] --> held : бронювання створено
  held --> confirmed : передоплата до expires_at
  held --> expired : настав expires_at
  held --> cancelled : гість скасував
  confirmed --> cancelled : гість скасував
  expired --> [*]
  cancelled --> [*]
```

`held` і `confirmed` займають номер; `cancelled` і `expired` повертають його рівно один раз.
`confirmed` ставить лише обробник передоплати.

Числові параметри — навчальні припущення:

| Параметр | Значення |
|---|---|
| ночей в одному бронюванні | 1–30 |
| строк бронювання без передоплати | 30 хв (`HOLD_TTL_SECONDS`) |
| передоплата | ціна першої ночі |
| гроші | цілі мінімальні одиниці валюти готелю |
| заїзд не раніше | сьогодні за часовою зоною готелю |
| перегляд залишку / сторінка списку | 1–62 ночі / 1–50, типово 20 |

</details>

## 3. Архітектура

<!-- diagram: architecture -->
```mermaid
flowchart LR
  browser[Браузер · клієнт Next.js :8081] -->|:8080, CORS| nginx[nginx · least_conn]
  nginx --> a[app-a · ROLE=api]
  nginx --> b[app-b · ROLE=api]
  dpc[Клієнт DPC] -->|:8000| compute[compute · ROLE=compute]
  compute -->|задачі| kafka[(Kafka)]
  kafka --> executors[executor ×2 · ROLE=executor]
  executors -->|PUT ефект| compute
  compute --> pg
  a --> pg[(PostgreSQL)]
  b --> pg
  publisher[publisher] -->|читає outbox| pg
  publisher -->|domain-events| kafka
  kafka --> worker[worker]
  worker -->|POST /charge| sim[external-sim · платіжний шлюз]
  worker --> pg
  publisher -->|notifications| kafka
  kafka --> gw[gateway-a, gateway-b · ROLE=gateway]
  browser -->|/v1/ws| nginx
  nginx --> gw
  gw -->|квитки й сесії| pg
  compute -->|POST /jobs| runner[spark-runner]
  runner --> spark[(Spark · master і 2 workers)]
  stream[stream] --> spark
  kafka -->|stay-events| stream
  stream -->|вікна| pg
  ca[coordinator-a, coordinator-b] -->|оренда ролі| etcd[(etcd)]
  ca -->|покоління й призначення| compute
  compute -->|власник ролі| etcd
  migrate[migrate] -->|SQL-міграції| pg
```

Один образ NestJS, роль задає `ROLE`. Бронювання — одна транзакція; подія йде через `outbox` →
`publisher` → Kafka → `worker` або шлюзи WebSocket.

<details><summary>Ключові рішення та схема розрахунку</summary>

- **Інваріант:** `SELECT … FOR UPDATE` ночей у порядку дат і `UPDATE … WHERE available > 0`.
  Блокування, а не `SERIALIZABLE`: без циклу повторів і взаємних блокувань.
- **Токен** у `sessionStorage`, у базі лише SHA-256. Cookie немає, тож немає CSRF; ризик — XSS.
- **WebSocket:** одноразовий квиток (30 с) прив'язаний до сесії, після виходу з'єднання
  закривається кодом 1008.
- **Замість Ray** — Kafka: задача `channel-tasks`, повтор непідтвердженої, ліміт
  `IN_FLIGHT_LIMIT`, результат через `PUT /v1/channel-effects/{request_id}`.

У розрахунку ЛР2 послідовні лише поділ на частини, запуск потоків і фінальне додавання.

<!-- diagram: parallel-integral -->
```mermaid
flowchart TB
  post["POST /v1/compute: a, b, n, workers"] --> split["Головний потік<br/>перевірка, поділ n частин<br/>послідовно"]
  split --> spawn["Запуск потоків<br/>і передавання часток<br/>послідовно"]
  spawn --> w1["Потік 1: локальна сума"]
  spawn --> w2["Потік 2: локальна сума"]
  spawn --> wk["Потік k: локальна сума"]
  w1 --> reduce["Головний потік<br/>сума k чисел, еталон<br/>послідовно"]
  w2 --> reduce
  wk --> reduce
  reduce --> state["GET /v1/compute/{id}"]
```

</details>

Докладніше: [механізми](docs/mechanisms.md), [послідовності](docs/architecture.md),
[ADR](docs/adr/0001-room-night-two-channels.md).

### Схема бази даних

<!-- diagram: data-model-overview -->
```mermaid
erDiagram
  direction TB
  hotel ||--o{ room_type : ""
  hotel ||--o{ service_package : ""
  room_type ||--o{ room_night : ""
  room_type ||--o{ booking : ""
  app_user ||--o{ booking : ""
  booking ||--o{ booking_package : ""
  service_package ||--o{ booking_package : ""
  booking ||--o{ operation : ""
  app_user ||--o{ operation : ""
  app_user ||--o{ session : ""
  session ||--o{ ws_ticket : ""
  app_user ||--o{ idempotency_key : ""
  app_user ||--o{ notification : ""
  app_user ||--o| notification_counter : ""
  outbox ||..o{ processed_message : ""
  channel_request ||--o| channel_booking : ""
  channel_request ||--o| channel_effect : ""
  channel_booking |o--o| channel_effect : ""
  room_type ||--o{ channel_booking : ""
  room_type ||--o{ room_assignment : ""
  booking |o..o| room_assignment : ""
  channel_booking |o..o| room_assignment : ""
  room_assignment |o..o{ operation_history : ""
  role_generation ||..o{ operation_history : ""
  feature_flag
  panel_window
```

Пунктир — зв'язок без зовнішнього ключа. [Усі стовпці, типи й ключі](docs/database.md).

## 4. Структура репозиторію

| Шлях | Що там |
|---|---|
| `backend/`, `frontend/` | сервер NestJS з тестами; клієнт Next.js |
| `analytics/` | Spark і задачі PySpark |
| `contracts/`, `migrations/`, `configs/` | OpenAPI (ролі `check` — `x-course`), SQL, nginx і Kafka |
| `experiments/`, `results/` | досліди та виміряне |
| `docs/`, `reports/`, `tools/` | документація, звіти, сценарії |

## 5. Збирання й запуск

Docker Engine 25+, Compose 2.20.2+, від 6 ГБ пам'яті та 4 ядер, Node.js 24, `make`.

```bash
cp .env.example .env
```

```bash
docker compose build
```

```bash
docker compose up -d --wait
```

```bash
cd frontend && npm ci && npm run build && npm start
```

Клієнт — http://localhost:8081, API — :8080, DPC — :8000. Демовхід: `guest1` / `guest1-pass`,
`admin` / `admin-pass`; токен DPC — `dev-token`. Усі перевірки — `make verify`, звіти —
`make reports`, зупинка — `docker compose down`.

<details><summary>Порти, параметри, генератор</summary>

Вільні порти (лише `127.0.0.1`): 2379, 5432, 8000–8002, 8080–8082, 8090–8092, 9094.
Міграції й теми Kafka застосовуються під час запуску.

| Параметр (`.env`) | Типово |
|---|---|
| `HOLD_TTL_SECONDS` / `SESSION_TTL_SECONDS` / `IDEMPOTENCY_TTL_SECONDS` | 1800 / 28800 / 86400 |
| `CLIENT_ORIGIN` | `http://localhost:8081` |
| `QUEUE_CAPACITY` / `WORKERS` | 50 / 4 |
| `EXECUTION` / `IN_FLIGHT_LIMIT` | `tasks` / 8 |
| `RESOURCE_MODE` / `FENCING` / `LEASE_TTL_S` | `locked` / `on` / 5 |
| `SIM_DELAY_MS` / `SIM_REJECT_SHARE` / `SIM_ERROR_SHARE` | 2000-8000 / 0.2 / 0.05 |
| `REPORT_ROWS` / `WATERMARK_MINUTES` / `SHUTDOWN_DRAIN_MS` | 20000 / 15 / 2000 |

Решта — у [.env.example](.env.example). Великий набір для звіту:

```bash
docker compose exec spark-runner python /jobs/generate_history.py --rows 2000000 --out /data/bench
```

Не видаляйте лише том `etcd`: покоління стануть меншими за зареєстровані в базі.

</details>

## 6. Лабораторні роботи

Виконано обов'язкові пункти; зіставлення з доказами — [traceability](docs/traceability.md).
Звіти в PDF: [Web](reports/pdf/web/) і [DPC](reports/pdf/dpc/).

<details><summary>Web ЛР1. Контракт, модель і перша операція</summary>

| Пункт | Де | Перевірка |
|---|---|---|
| О1.1. Модель області | розділ 2 | читання |
| О1.2. Схема бази | `migrations/` | `make verify` |
| О1.3. Контракт API | `contracts/web.openapi.yaml` | `make contracts`, `make integration-test` |
| О1.4. Головна операція | `bookings/`, `inventory/` | `make integration-test` |
| О1.5. Список із курсором | `bookings/` | `make integration-test` |
| О1.6. Живучість і журнал | `compose.yaml`, `platform/` | `make verify` |
| О1.7. Клієнт | `frontend/` | `make client`; http://localhost:8081 |

</details>
<details><summary>Web ЛР2. Надійність операції</summary>

| Пункт | Де | Перевірка |
|---|---|---|
| О2.1. Інваріант | `inventory/` | дослід `web-lab2` |
| О2.2. Ідемпотентність | `bookings/idempotency.ts` | `make integration-test` |
| О2.3. Втрачена відповідь | `platform/faults.ts` | дослід `web-lab2` |
| О2.4. Повтори в клієнті | `frontend/lib/retry.ts` | `make client`, дослід `web-lab2` |

</details>
<details><summary>Web ЛР3. Вхід і доступ</summary>

| Пункт | Де | Перевірка |
|---|---|---|
| О3.1. Вхід | `accounts/` | `make integration-test` |
| О3.2. Доступ і функція персоналу | `bookings/`, `catalog/closing.service.ts` | `make integration-test` |
| О3.3. Браузерні запити | `platform/configure-app.ts`, `tools/evil-origin/` | `make integration-test`, чужий сайт |
| О3.4. Вхід у клієнті | `frontend/app/` | клієнт |

</details>
<details><summary>Web ЛР4. Довгі операції, події та зовнішня система</summary>

| Пункт | Де | Перевірка |
|---|---|---|
| О4.1. Асинхронна операція | `payments/operations.*` | `make integration-test` |
| О4.2. Вихідні події | `platform/outbox.ts`, `payments/publish-batch.ts` | `make integration-test` |
| О4.3. Обробник | `payments/prepayment-handler.ts`, `simulator/` | `make integration-test` |
| О4.4. Відновлення | `platform/faults.ts` | дослід `web-lab4` |
| О4.5. Клієнт операції | `frontend/lib/operation.ts`, `app/prepayment.tsx` | `make client`; клієнт |

</details>
<details><summary>Web ЛР5. Сповіщення через WebSocket</summary>

| Пункт | Де | Перевірка |
|---|---|---|
| О5.1. Авторизоване підключення | `notifications/gateway.ts`, `migrations/008_ws_tickets.sql` | `make integration-test` |
| О5.2. Два шлюзи | `notifications/notify.ts`, `payments/outbox-publisher.ts` | `make integration-test`, дослід `web-lab5` |
| О5.3. Стрічка й відновлення | `notifications/`, `frontend/lib/feed.ts` | дослід `web-lab5` |
| О5.4. Клієнт | `frontend/app/notifications.tsx` | `make client`; клієнт |

</details>
<details><summary>Web ЛР6. Зміна системи та поступове оновлення</summary>

| Пункт | Де | Перевірка |
|---|---|---|
| О6.1. Зміна та повернення | `migrations/011_service_packages.sql`, `platform/feature-flag.ts` | `packages.spec.ts`, дослід `web-lab6` |
| О6.2. Сумісність | `docs/client-v1.json` | `compat.spec.ts` |
| О6.3. Завершення (`/ready`, `SIGTERM`, 1012) | `platform/readiness.ts`, `notifications/gateway.ts` | `shutdown.spec.ts`, дослід `web-lab6` |
| О6.4. Поступове оновлення | `tools/rolling-update.sh` | дослід `web-lab6` |

Порядок оновлення: розширення схеми → `tools/rolling-update.sh` → `docker compose run --rm --no-deps app-a node dist/bookings/backfill-services.js` → `tools/feature-flag.sh on`.

**Повернення** можливе після будь-якого кроку: прапорець вимкнути, повернути образ `v1`; схему
назад не повертають. Образ `v1` збирається з коміту `2986dd3` (перед міграцією 011):

```bash
d=$(mktemp -d) && git archive 2986dd3 backend | tar -x -C "$d" && docker build -t hotelstay-backend:v1 "$d/backend"
```

```bash
tools/feature-flag.sh off
```

```bash
APP_TAG=v1 BUILD=0 READY_PATH=/health tools/rolling-update.sh app-a app-b gateway-a gateway-b publisher worker
```

Після повернення куплені пакети лишаються в `booking_package`, а їхня ціна — у `total_minor` (видно
суму без переліку). Нові бронювання мають `services_minor = NULL`, тому перед повторним увімкненням
прапорця заповнення запускають знову.

| Що | Клієнт v1 → сервер v2 | Клієнт v2 → сервер v1 |
|---|---|---|
| `POST /v1/bookings` | без `package_ids`; відбиток ключа той самий | `package_ids` — 422, без нього працює |
| відповіді про бронювання | нові поля ігноруються | полів немає — послуг немає |
| `GET /v1/hotels` | `packages` ігнорується | вибір пакетів не показується |
| подія `prepayment.requested` | схема не змінилася | так само |
| сповіщення `booking.confirmed` | `packages` необов'язкове | текст без пакетів |
| ключ, збережений v1 | повертає збережену відповідь | — |

</details>
<details><summary>DPC ЛР1. Сервіс із чергою та модель виконання</summary>

| Пункт | Де | Перевірка |
|---|---|---|
| О1.1. Приймання | `channels/` | `make integration-test` |
| О1.2. Обмежена черга | `channels/bounded-queue.ts` | дослід `dpc-lab1` |
| О1.3. Пул обробників | `channels/channel-queue.ts` | `make integration-test` |
| О1.4. Захист ресурсу | `channels/channel-store.ts`, `reserve-unsafe.ts` | дослід `dpc-lab1` |
| О1.5. Час і метрики | `channels/channel-view.ts`, `platform/metrics.ts` | дослід `dpc-lab1` |

</details>
<details><summary>DPC ЛР2. Паралельний розрахунок</summary>

| Пункт | Де | Перевірка |
|---|---|---|
| О2.1. Паралельний інтеграл | `forecast/` | `make integration-test`, дослід `dpc-lab2` |
| О2.2. Точність | `forecast/integrate.worker.js` | `results/dpc-lab2/accuracy.csv` |
| О2.3. Прискорення | `forecast/` | `results/dpc-lab2/speedup.csv` |
| О2.4. Спільна сума | `forecast/integrate.worker.js` | `results/dpc-lab2/shared-sum.csv` |

</details>
<details><summary>DPC ЛР3. Розподілені задачі</summary>

| Пункт | Де | Перевірка |
|---|---|---|
| О3.1. Задачі й повтор | `executor/`, `channels/channel-queue.ts` | дослід `dpc-lab3` |
| О3.2. Ліміт незавершених | `channels/channel-queue.ts` | дослід `dpc-lab3` |
| О3.3. Атомарний ефект | `channels/effect-receiver.ts` | `make integration-test` |
| О3.4. Відмова після ефекту | `executor/task-executor.ts` | дослід `dpc-lab3` |

</details>
<details><summary>DPC ЛР4. Пакетний звіт у Spark</summary>

| Пункт | Де | Перевірка |
|---|---|---|
| О4.1. Дані | `analytics/jobs/generate_history.py` | дослід `dpc-lab4` |
| О4.2. Звіт через API | `analytics/jobs/report.py`, `backend/src/analytics/` | `make integration-test` |
| О4.3. Еталон | `analytics/report-reference.ts` | дослід `dpc-lab4` |
| О4.4. План і перекіс | `report.py --salt` | `results/dpc-lab4/` |
| О4.5. Втрата виконавця | ті самі | дослід `dpc-lab4` |

</details>
<details><summary>DPC ЛР5. Потокове оброблення</summary>

| Пункт | Де | Перевірка |
|---|---|---|
| О5.1. Події й дублікати | `analytics/jobs/stream.py` | дослід `dpc-lab5` |
| О5.2. Вікна за часом події | `stream.py`, `GET /v1/panel` | дослід `dpc-lab5` |
| О5.3. Вплив запізнення | ті самі | `results/dpc-lab5/` |
| О5.4. Відновлення | `stream.py`, `migrations/009_panel_windows.sql` | дослід `dpc-lab5` |
| О5.5. Порівняння з пакетним | `analytics/windows.ts` | `make integration-test` |

Фіналізацію вікна просуває подія з `event_time`, не меншим за кінець вікна плюс дозволене запізнення: у дослідному наборі подія 14:00 за 30 хв запізнення закриває вікно [12:00, 13:00).

</details>
<details><summary>DPC ЛР6. Координація ролі</summary>

| Пункт | Де | Перевірка |
|---|---|---|
| О6.1. Оренда ролі | `allocation/coordinator.service.ts` | дослід `dpc-lab6` |
| О6.2. Перевірка покоління | `allocation/allocation.service.ts` | `make integration-test` |
| О6.3. Старий власник | ті самі | дослід `dpc-lab6` |

</details>

## 7. Досліди

`node experiments/<назва>/run.mjs` на піднятому стенді.

<details><summary>Режими, дані, очікуване й фактичне</summary>

| Дослід і режим | Дані й параметри | Очікувано | Фактично |
|---|---|---|---|
| `web-lab2`: одночасні запити, втрачена відповідь | 1 номер, 20 × 30 запитів | не більше 1 бронювання на ніч; повтор — те саме | 49×201, 551×409, перепродажів 0; повтор повернув те саме |
| `web-lab4`: відмови publisher і worker, шлюз 15 с | 20 передоплат, відмови 0,2 | 2–9 с, один ефект | 15 успішних, 5 відхилених, один ефект; 4–40 с через чергу |
| `web-lab5`: два шлюзи, повтори, зупинки | 10 передоплат | кадр < 0,6 с, без пропусків і повторів | медіана 304 мс; пропущене дочитано |
| `web-lab6`: клієнт v1 (`APP_TAG=v1`), оновлення й повернення | 40 операцій/с, 160 с | ≤ 0,5 % помилок | 6003 операції, 0 помилок, сповіщення всі |
| `dpc-lab1`: `RESOURCE_MODE=unsafe` і `locked` | черга 50, 4 обробники; 5 номерів, 40 запитів | ≈ 195 прийнято; без захисту перепродаж | 198 прийнято, p95 `/health` 5,1 мс; 8 проти 5 |
| `dpc-lab2`: `split=block\|cyclic`, `mode=none\|lock\|local` | n = 2·10⁸, 1/2/4 потоки | заважає нерівномірність; cyclic вирівняє | 2,64 проти 3,19 на 4 потоках; `none` хибить на 58–62 % |
| `dpc-lab3`: `IN_FLIGHT_LIMIT=8` і 1000, відмови виконавця | 70 запитів по 2 с | не більше 8 незавершених; ефект один | 8 проти 67; ефект один; задачі вбитого вузла виконано |
| `dpc-lab4`: `--salt 0\|8`, втрата виконавця | 2 000 000 рядків, seed 2027 | найбільша задача 30 % → ≤ 15 %, швидше | 30 % → 20 %, не швидше; звіт = еталону |
| `dpc-lab5`: `WATERMARK_MINUTES=30\|5` | 9 кроків, 14 надсилань | 30 хв = пакетний; 5 хв губить 2 запізнілі | так; за 30 хв відкинуто лише старий повтор |
| `dpc-lab6`: `FENCING=on\|off`, `kill` і `stop` | тип із 2 номерами | перехід 3–6 с і < 2 с; без захисту дубль | 4,9–5,5 с і 0,85–0,96 с; дубль лише з `off` |

Локальний пул замість задач — `EXECUTION=local`. Небезпечні режими вмикають лише досліди на
власних даних.

</details>

## 8. Межі гарантій і керовані відмови

Перевірено на одній машині: мережеві розділення й втрату дисків не досліджено. PostgreSQL і
Kafka — по одному примірнику. Події доставляються щонайменше один раз, WebSocket не підтверджує
отримання, повернення коштів і карантину немає.

<details><summary>Керовані відмови</summary>

`FAULTS=on`; увімкнути — `docker compose exec <сервіс> touch /faults/<назва>`, у журналі —
`fault.hit`. Docker перезапускає впалий процес; паузу координатора знімає видалення файлу.

| Назва | Сервіс | Що відбувається |
|---|---|---|
| `after_commit_before_response` | `app-a` | падіння після фіксації, до відповіді |
| `publisher_before_send` | `publisher` | падіння перед надсиланням події |
| `after_external_before_commit` | `worker` | падіння після відповіді шлюзу |
| `after_effect_before_ack` | `compute` | виконавець падає після ефекту, до підтвердження |
| `stream_after_write` | `stream` | падіння після запису вікон, до фіксації пакета |
| `allocator_hold_coordinator-a` (або `-b`) | `coordinator-a` / `-b` | пауза між перевіркою ролі та записом |

</details>

## Відмінності від каркасів

Python замінено на TypeScript (крім PySpark), NestJS 11 замість 12 (лише ESM), Ray — на Kafka;
сервіс `api` називається `compute`, `rolling-update.sh` перевіряє `/ready`; необов'язкове
прибрано. Ліцензія — [NOTICE](NOTICE).

## Виконавець

Шутак І.І., ст. гр. ІТІНФ-23-2, ХНУРЕ. Викладач — Ковтуненко А.Р.
