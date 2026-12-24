# HotelStay — бронювання готелів

Курсовий проєкт, спільний для двох курсів: сайт бронювання з передоплатою та живими
сповіщеннями (Web) і обробка бронювань партнерських каналів, розрахунки, аналітика та
розподіл номерів (DPC). Обидві частини продають один залишок номерів.

NestJS (TypeScript) · Next.js · PostgreSQL · Kafka · nginx · Spark · etcd · Docker Compose

```bash
cp .env.example .env
```

```bash
docker compose up -d --build --wait
```

## 1. Курс і тема

- Курси: «Обмін даними у Web-застосунках» (Web) і «Розподілені та паралельні обчислення» (DPC).
- Тема: **C07 «Готелі»**.
- Склад команди: одна особа, див. [«Виконавець»](#виконавець).
- Репозиторій: <https://github.com/illiashutak/hotelstay>.

## 2. Проєкт

- **Ролі.** Гість (`user`) бронює, сплачує першу ніч і отримує сповіщення; персонал (`staff`)
  закриває тип номера на дати.
- **Головна операція** — бронювання кількох ночей: `POST /v1/bookings` з `Idempotency-Key`; потім
  передоплата як довга операція.
- **Спільний ресурс та інваріант:** на кожну ніч бронювань номерів певного типу не більше, ніж
  номерів цього типу; кілька ночей бронюються всі або жодної.
- **Розрахунок ЛР2:** прогноз зайнятих номероночей — паралельний чисельний інтеграл функції
  попиту.
- **Звіт і потік:** пакетний звіт Spark (ціна ночі й завантаженість за готелями та місяцями) і
  заселення готелів у годинних вікнах часу події.
- **Ресурс із роллю:** номери кімнат призначає один координатор, обраний через etcd.

### Модель області

| Сутність | Що це |
|---|---|
| `hotel` | готель: часова зона, валюта, час заїзду |
| `room_type` | тип номера й кількість таких номерів |
| `room_night` | вільні номери типу на конкретну ніч, ціна, ознака «закрито» |
| `booking` | бронювання гостя: дати, сума, передоплата, стан, версія |
| `app_user` | гість або персонал |
| `service_package`, `booking_package` | пакет послуг готелю та куплений пакет із ціною покупки |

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

`held` і `confirmed` займають номер на всі свої ночі; `cancelled` і `expired` повертають їх рівно
один раз. `confirmed` ставить лише обробник передоплати. Прострочення настає за часом бази.

Числові параметри — навчальні припущення:

| Параметр | Значення |
|---|---|
| ночей в одному бронюванні | 1–30 |
| строк бронювання без передоплати | 30 хв (`HOLD_TTL_SECONDS`) |
| передоплата | ціна першої ночі |
| гроші | цілі мінімальні одиниці валюти готелю |
| заїзд не раніше | сьогодні за часовою зоною готелю |
| перегляд залишку / сторінка списку | 1–62 ночі / 1–50, типово 20 |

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

Увесь бекенд — один пакет NestJS і один образ; роль процесу задає `ROLE`. Клієнт працює поза
Compose й звертається лише до Web через nginx; DPC API викликають сценарії й тести з токеном.

- **Шлях запиту:** клієнт → nginx → `app-a`/`app-b` → одна транзакція (ключ ідемпотентності,
  ночі, бронювання, подія в `outbox`).
- **Шлях події:** `outbox` → `publisher` → `domain-events` → `worker` → платіжний шлюз →
  транзакція з результатом і сповіщенням.
- **Шлях сповіщення:** `outbox` → `publisher` → `notifications` → обидва шлюзи → WebSocket;
  пропущене клієнт дочитує зі стрічки.

Ключові рішення:

- **Інваріант** тримають `SELECT … FOR UPDATE` ночей у порядку дат і `UPDATE … WHERE
  available > 0`. Обрано блокування рядків, а не `SERIALIZABLE`: конфліктні запити чекають без
  циклу повторів, однаковий порядок виключає взаємні блокування. М'ютекс у процесі не підходить,
  бо екземплярів два.
- **Токен** непрозорий, клієнт тримає його в `sessionStorage`, у базі лежить лише SHA-256. CSRF
  немає, бо немає cookie; ціна — скрипт, впроваджений у сторінку клієнта, міг би його прочитати.
- **Сесія і WebSocket.** Одноразовий квиток (30 с) прив'язаний до сесії; шлюз щосекунди перевіряє
  сесії своїх з'єднань і після виходу закриває їх кодом 1008.
- **Замість Ray** задачі несе Kafka: вузли — дві копії `executor`, задача — повідомлення
  `channel-tasks`, повтор — непідтверджене зміщення дістає інший споживач, ліміт незавершених —
  `IN_FLIGHT_LIMIT`, результат — `PUT /v1/channel-effects/{request_id}`.

Розрахунок ЛР2: послідовні лише поділ на частини, запуск потоків і фінальне додавання.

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

Докладніше: [поведінка механізмів](docs/mechanisms.md),
[послідовності](docs/architecture.md),
[ADR: один залишок для двох каналів](docs/adr/0001-room-night-two-channels.md).

### Схема бази даних

PostgreSQL, схему створюють `migrations/`. Суцільна лінія — зовнішній ключ, пунктирна — логічний
зв'язок без нього; `null` — стовпець може бути порожнім. Службова таблиця `schema_migrations` не
показана.

**Готелі, бронювання, передоплата**

<!-- diagram: data-model -->
```mermaid
erDiagram
  hotel ||--o{ room_type : "має"
  room_type ||--o{ room_night : "по ночах"
  room_type ||--o{ booking : "бронюється"
  app_user ||--o{ booking : "володіє"
  booking ||--o{ operation : "передоплата"
  app_user ||--o{ operation : "запускає"
  hotel ||--o{ service_package : "пропонує"
  booking ||--o{ booking_package : "містить"
  service_package ||--o{ booking_package : "куплений"
  hotel {
    text id PK
    text name
    text tz
    char currency
    time check_in_time
  }
  room_type {
    text id PK
    text hotel_id FK
    text name
    int rooms
  }
  room_night {
    text room_type_id PK, FK
    date night PK
    int rooms FK
    int available
    bigint price_minor
    bool closed
  }
  app_user {
    text id PK
    text login UK
    text name
    text role
    text password_hash
  }
  booking {
    uuid id PK
    text user_id FK
    text room_type_id FK
    date check_in
    int nights
    text guest_name
    bigint total_minor
    bigint prepayment_minor
    char currency
    text status
    int version
    timestamptz created_at
    timestamptz expires_at "null"
    int room_no "null"
    bigint services_minor "null"
  }
  operation {
    uuid id PK
    text user_id FK
    uuid booking_id FK
    text kind
    text status
    int version
    jsonb result "null"
    timestamptz created_at
    timestamptz updated_at
  }
  service_package {
    text id PK
    text hotel_id FK
    text name
    bigint price_minor
    bool per_night
  }
  booking_package {
    uuid booking_id PK, FK
    text package_id PK, FK
    bigint amount_minor
  }
```

**Сесії, ідемпотентність, події та сповіщення**

<!-- diagram: data-model-accounts -->
```mermaid
erDiagram
  app_user ||--o{ session : "має"
  session ||--o{ ws_ticket : "видає"
  app_user ||--o{ idempotency_key : "має"
  app_user ||--o{ notification : "отримує"
  app_user ||--o| notification_counter : "позиція"
  outbox ||..o{ processed_message : "оброблено"
  session {
    text token_hash PK
    text user_id FK
    timestamptz created_at
    timestamptz expires_at
  }
  ws_ticket {
    text ticket_hash PK
    text session_hash FK
    text user_id
    timestamptz expires_at
  }
  idempotency_key {
    text user_id PK, FK
    text operation PK
    text key PK
    text fingerprint
    text state
    int status "null"
    jsonb response "null"
    timestamptz created_at
    timestamptz expires_at
  }
  notification {
    text user_id PK, FK
    bigint position PK
    text type
    jsonb data
    timestamptz created_at
  }
  notification_counter {
    text user_id PK, FK
    bigint last_position
  }
  outbox {
    bigint seq PK
    uuid id UK
    text type
    text entity_id
    int entity_version
    jsonb data
    timestamptz occurred_at
    timestamptz published_at "null"
  }
  processed_message {
    text handler PK
    uuid event_id PK
    timestamptz processed_at
  }
  feature_flag {
    text name PK
    bool enabled
    timestamptz updated_at
  }
```

**Партнерські канали, розподіл номерів, аналітика (DPC)**

<!-- diagram: data-model-dpc -->
```mermaid
erDiagram
  channel_request ||--o| channel_booking : "стає"
  channel_request ||--o| channel_effect : "ефект"
  channel_booking |o--o| channel_effect : "створює"
  room_type ||--o{ channel_booking : "бронюється"
  room_type ||--o{ room_assignment : "номери"
  channel_booking |o..o| room_assignment : "номер"
  room_assignment |o..o{ operation_history : "записи"
  role_generation ||..o{ operation_history : "покоління"
  room_type {
    text id PK
  }
  channel_request {
    text request_id PK
    text room_type_id
    date check_in
    int nights
    text state
    text reason "null"
    text accepted_by
    timestamptz received_at
    bigint received_ns
    bigint started_ns "null"
    bigint finished_ns "null"
    bigint delivered_ns "null"
    text guest_id "null"
  }
  channel_booking {
    uuid booking_id PK
    text request_id UK, FK
    text room_type_id FK
    date check_in
    int nights
    bigint total_minor
    char currency
    timestamptz confirmed_at
  }
  channel_effect {
    text request_id PK, FK
    text decision
    text reason "null"
    uuid booking_id FK "null"
    int deliveries
    timestamptz created_at
  }
  room_assignment {
    uuid booking_id PK
    uuid assignment_id UK
    text source
    text room_type_id FK
    int room_no
    date check_in
    int nights
    bigint generation
    timestamptz assigned_at
  }
  role_generation {
    text role PK
    text owner "null"
    bigint generation
    timestamptz registered_at "null"
  }
  operation_history {
    bigint seq PK
    text kind
    text owner
    bigint generation
    uuid booking_id "null"
    text room_type_id "null"
    int room_no "null"
    bool accepted
    text reason "null"
    timestamptz at
  }
  panel_window {
    text stream PK
    text hotel_id PK
    timestamptz window_start PK
    timestamptz window_end
    bigint check_ins
    bigint batch_id
    timestamptz written_at
  }
```

`room_assignment.booking_id` вказує на `booking` або `channel_booking` (це визначає `source`), тому
зовнішнього ключа там немає.

## 4. Структура репозиторію

| Шлях | Що там |
|---|---|
| `backend/src/` | `platform` (спільне), `roles` (кореневі модулі), `inventory`, `catalog`, `bookings`, `accounts`, `payments`, `notifications`, `simulator` (шлюз) — Web; `channels`, `executor`, `forecast`, `analytics`, `allocation` — DPC |
| `backend/test/` | модульні, інтеграційні та стендові тести |
| `frontend/` | клієнт Next.js |
| `analytics/` | образ Spark і задачі PySpark: генератор, звіт, потік |
| `contracts/` | OpenAPI Web і DPC — джерело правди; ролі маршрутів для `check` позначено `x-course` |
| `migrations/`, `configs/` | SQL-міграції; nginx, теми Kafka, Spark |
| `experiments/`, `results/` | сценарії дослідів і виміряне |
| `docs/`, `reports/`, `tools/` | документація, тексти звітів, допоміжні сценарії |

## 5. Збирання й запуск

**Потрібно:** Docker Engine 25+ і Compose 2.20.2+ (перевірено на 29.8.2 і 5.6.0, macOS arm64); від
6 ГБ пам'яті для Docker; від 4 ядер (стільки займає Spark; перевірено на Apple M4, 10 ядер);
Node.js 24 і `make` для перевірок; вільні порти 2379, 5432, 8000–8002, 8080–8082, 8090–8092, 9094.

```bash
cp .env.example .env
```

```bash
docker compose build
```

```bash
docker compose up -d --wait
```

Міграції та теми Kafka застосовуються самі під час запуску. Клієнт (http://localhost:8081):

```bash
cd frontend && npm ci && npm run build && npm start
```

Генератор історії для звіту (малий набір створюється сам; події потоку надсилає дослід DPC ЛР5):

```bash
docker compose exec spark-runner python /jobs/generate_history.py --rows 2000000 --out /data/bench
```

Демокористувачі: `guest1` / `guest1-pass`, `guest2` / `guest2-pass` (гості), `admin` /
`admin-pass` (персонал). Токен DPC — `API_TOKEN=dev-token`.

| Параметр (`.env`) | Типово | Що задає |
|---|---|---|
| `HOLD_TTL_SECONDS` / `SESSION_TTL_SECONDS` | 1800 / 28800 | строк бронювання / сесії |
| `IDEMPOTENCY_TTL_SECONDS` | 86400 | строк ключа ідемпотентності |
| `CLIENT_ORIGIN` | `http://localhost:8081` | дозволене походження |
| `QUEUE_CAPACITY` / `WORKERS` | 50 / 4 | черга й обробники |
| `EXECUTION` / `IN_FLIGHT_LIMIT` | `tasks` / 8 | хто виконує запити каналу |
| `RESOURCE_MODE` / `FENCING` | `locked` / `on` | захист ресурсу й покоління |
| `LEASE_TTL_S` | 5 | оренда ролі |
| `SIM_DELAY_MS` / `SIM_REJECT_SHARE` / `SIM_ERROR_SHARE` | 2000-8000 / 0.2 / 0.05 | платіжний шлюз |
| `REPORT_ROWS` / `WATERMARK_MINUTES` | 20000 / 15 | звіт і потік |
| `SHUTDOWN_DRAIN_MS` | 2000 | дренаж перед зупинкою |

Повний список — [.env.example](.env.example). Адреси: API через nginx `:8080`, DPC `:8000`,
`app-a`/`app-b` `:8001`/`:8002`, шлюзи `:8091`/`:8092`, симулятор `:8090`, PostgreSQL `:5432`
(`app`/`app`), Kafka `:9094`, etcd `:2379`; усі лише на `127.0.0.1`.

**Перевірка всього однією командою** (типи, лінт, тести, контракти, збірка, стенд):

```bash
make verify
```

PDF-звіти (у `reports/out/`):

```bash
make reports
```

Зупинка:

```bash
docker compose down
```

`down -v` видаляє дані. Не видаляйте лише том `etcd`: нові покоління стануть меншими за
зареєстровані в базі, і ресурс їх відхилить.

## 6. Лабораторні роботи

Усі пункти перевіряє `make verify`; досліди запускаються окремо (розділ 7). Маршрути — у
`contracts/`, зіставлення з доказами — [docs/traceability.md](docs/traceability.md).

### Web ЛР1. Контракт, модель і перша операція

Модель, схема, контракт, бронювання, список із курсором, журнал, клієнт.

<details><summary>Пункт → де → як перевірити</summary>

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О1.1. Модель області | розділ 2 | читання |
| О1.2. Схема бази | `migrations/` | `make verify` |
| О1.3. Контракт API | `contracts/web.openapi.yaml` | `make contracts`, `make integration-test` |
| О1.4. Головна операція | `bookings/`, `inventory/` | `make integration-test` |
| О1.5. Список із курсором | `bookings/` | `make integration-test` |
| О1.6. Живучість і журнал | `compose.yaml`, `platform/` | `make verify` |
| О1.7. Клієнт | `frontend/` | `make client`; http://localhost:8081 |

</details>

### Web ЛР2. Надійність операції

Інваріант за одночасних запитів, `Idempotency-Key` (повтор — та сама відповідь, інше тіло — 422,
ще обробляється — 409), повтори в клієнті (до 5 спроб і 30 с).

<details><summary>Пункт → де → як перевірити</summary>

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О2.1. Інваріант | `inventory/` | дослід `web-lab2` |
| О2.2. Ідемпотентність | `bookings/idempotency.ts` | `make integration-test` |
| О2.3. Втрачена відповідь | `platform/faults.ts` | дослід `web-lab2` |
| О2.4. Повтори в клієнті | `frontend/lib/retry.ts` | `make client`, дослід `web-lab2` |

</details>

### Web ЛР3. Вхід і доступ

Вхід і вихід, чужий об'єкт — 404, функція персоналу — 403, CORS лише для `CLIENT_ORIGIN`.
Заборонений сценарій із чужого сайту (http://localhost:8082):

```bash
node tools/evil-origin/serve.mjs
```

<details><summary>Пункт → де → як перевірити</summary>

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О3.1. Вхід | `accounts/` | `make integration-test` |
| О3.2. Доступ і функція персоналу | `bookings/`, `catalog/closing.service.ts` | `make integration-test` |
| О3.3. Браузерні запити | `platform/configure-app.ts`, `tools/evil-origin/` | `make integration-test`, чужий сайт |
| О3.4. Вхід у клієнті | `frontend/app/` | клієнт |

</details>

### Web ЛР4. Довгі операції, події та зовнішня система

Передоплата `202` + операція, outbox, обробник, відновлення після відмов. Прийнятий платіж за вже
простроченим бронюванням лише позначається `refund_required`.

<details><summary>Пункт → де → як перевірити</summary>

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О4.1. Асинхронна операція | `payments/operations.*` | `make integration-test` |
| О4.2. Вихідні події | `platform/outbox.ts`, `payments/publish-batch.ts` | `make integration-test` |
| О4.3. Обробник | `payments/prepayment-handler.ts`, `simulator/` | `make integration-test` |
| О4.4. Відновлення | `platform/faults.ts` | дослід `web-lab4` |
| О4.5. Клієнт операції | `frontend/lib/operation.ts`, `app/prepayment.tsx` | `make client`; клієнт |

</details>

### Web ЛР5. Сповіщення через WebSocket

Квиток і `Origin`, два шлюзи, стрічка з позиціями, дочитування після розриву.

<details><summary>Пункт → де → як перевірити</summary>

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О5.1. Авторизоване підключення | `notifications/gateway.ts`, `migrations/008_ws_tickets.sql` | `make integration-test` |
| О5.2. Два шлюзи | `notifications/notify.ts`, `payments/outbox-publisher.ts` | `make integration-test`, дослід `web-lab5` |
| О5.3. Стрічка й відновлення | `notifications/`, `frontend/lib/feed.ts` | дослід `web-lab5` |
| О5.4. Клієнт | `frontend/app/notifications.tsx` | `make client`; клієнт |

</details>

### Web ЛР6. Зміна системи та поступове оновлення

Зміна: пакети послуг із ціною. Порядок: розширення схеми → `tools/rolling-update.sh` → заповнення
старих рядків → прапорець.

```bash
docker compose run --rm --no-deps app-a node dist/bookings/backfill-services.js
```

```bash
tools/feature-flag.sh on
```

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

<details><summary>Пункт → де → як перевірити</summary>

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О6.1. Зміна та повернення | `migrations/011_service_packages.sql`, `platform/feature-flag.ts` | `packages.spec.ts`, дослід `web-lab6` |
| О6.2. Сумісність | `docs/client-v1.json` | `compat.spec.ts` |
| О6.3. Завершення (`/ready`, `SIGTERM`, 1012) | `platform/readiness.ts`, `notifications/gateway.ts` | `shutdown.spec.ts`, дослід `web-lab6` |
| О6.4. Поступове оновлення | `tools/rolling-update.sh` | дослід `web-lab6` |

</details>

### DPC ЛР1. Сервіс із чергою та модель виконання

`202` і стани `queued → processing → done | rejected | failed`; обмежена черга (429), пул
обробників, метрики `/metrics`.

```bash
curl -i -X POST http://localhost:8000/v1/channel-bookings -H 'Authorization: Bearer dev-token' -H 'Content-Type: application/json' -d '{"request_id":"demo-1","room_type_id":"rt-standard","check_in":"2027-09-01","nights":1}'
```

<details><summary>Пункт → де → як перевірити</summary>

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О1.1. Приймання | `channels/` | `make integration-test` |
| О1.2. Обмежена черга | `channels/bounded-queue.ts` | дослід `dpc-lab1` |
| О1.3. Пул обробників | `channels/channel-queue.ts` | `make integration-test` |
| О1.4. Захист ресурсу | `channels/channel-store.ts`, `reserve-unsafe.ts` | дослід `dpc-lab1` |
| О1.5. Час і метрики | `channels/channel-view.ts`, `platform/metrics.ts` | дослід `dpc-lab1` |

</details>

### DPC ЛР2. Паралельний розрахунок

`worker_threads`; `method`: `midpoint`, `trapezoid`, `simpson`; `mode`: `local`, `lock`, `none`.
Час вимірювання включає запуск потоків і передавання даних.

```bash
curl -i -X POST http://localhost:8000/v1/compute -H 'Authorization: Bearer dev-token' -H 'Content-Type: application/json' -d '{"a":0,"b":365,"n":20000000,"workers":4}'
```

<details><summary>Пункт → де → як перевірити</summary>

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О2.1. Паралельний інтеграл | `forecast/` | `make integration-test`, дослід `dpc-lab2` |
| О2.2. Точність | `forecast/integrate.worker.js` | `results/dpc-lab2/accuracy.csv` |
| О2.3. Прискорення | `forecast/` | `results/dpc-lab2/speedup.csv` |
| О2.4. Спільна сума | `forecast/integrate.worker.js` | `results/dpc-lab2/shared-sum.csv` |

</details>

### DPC ЛР3. Розподілені задачі

Виконавці без доступу до бази, ліміт незавершених задач, ефект застосовується один раз за
`request_id`.

<details><summary>Пункт → де → як перевірити</summary>

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О3.1. Задачі й повтор | `executor/`, `channels/channel-queue.ts` | дослід `dpc-lab3` |
| О3.2. Ліміт незавершених | `channels/channel-queue.ts` | дослід `dpc-lab3` |
| О3.3. Атомарний ефект | `channels/effect-receiver.ts` | `make integration-test` |
| О3.4. Відмова після ефекту | `executor/task-executor.ts` | дослід `dpc-lab3` |

</details>

### DPC ЛР4. Пакетний звіт у Spark

```bash
curl -X POST http://localhost:8000/v1/reports/main/refresh -H 'Authorization: Bearer dev-token'
```

`GET /v1/reports/main` — стан і рядки, `GET /v1/reports/main/reference` — еталон без Spark.

<details><summary>Пункт → де → як перевірити</summary>

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О4.1. Дані | `analytics/jobs/generate_history.py` | дослід `dpc-lab4` |
| О4.2. Звіт через API | `analytics/jobs/report.py`, `backend/src/analytics/` | `make integration-test` |
| О4.3. Еталон | `analytics/report-reference.ts` | дослід `dpc-lab4` |
| О4.4. План і перекіс | `report.py --salt` | `results/dpc-lab4/` |
| О4.5. Втрата виконавця | ті самі | дослід `dpc-lab4` |

</details>

### DPC ЛР5. Потокове оброблення

Тема `stay-events`, годинні вікна заселень, дозволене запізнення `WATERMARK_MINUTES`; повтори
`event_id` відкидаються в межах того самого горизонту. **Фіналізацію вікна** просуває подія з
`event_time`, не меншим за кінець вікна плюс запізнення: у дослідному наборі це подія 14:00, яка
за 30 хв закриває вікно [12:00, 13:00). `GET /v1/panel` повертає лише фіналізовані вікна,
`GET /v1/panel/batch` рахує їх пакетно.

<details><summary>Пункт → де → як перевірити</summary>

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О5.1. Події й дублікати | `analytics/jobs/stream.py` | дослід `dpc-lab5` |
| О5.2. Вікна за часом події | `stream.py`, `GET /v1/panel` | дослід `dpc-lab5` |
| О5.3. Вплив запізнення | ті самі | `results/dpc-lab5/` |
| О5.4. Відновлення | `stream.py`, `migrations/009_panel_windows.sql` | дослід `dpc-lab5` |
| О5.5. Порівняння з пакетним | `analytics/windows.ts` | `make integration-test` |

</details>

### DPC ЛР6. Координація ролі

Оренда в etcd (TTL 5 с), покоління перевіряє сам ресурс у транзакції запису. Інваріант «один
номер — одне бронювання на ніч»:

```bash
curl http://localhost:8000/v1/history/check -H 'Authorization: Bearer dev-token'
```

<details><summary>Пункт → де → як перевірити</summary>

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О6.1. Оренда ролі | `allocation/coordinator.service.ts` | дослід `dpc-lab6` |
| О6.2. Перевірка покоління | `allocation/allocation.service.ts` | `make integration-test` |
| О6.3. Старий власник | ті самі | дослід `dpc-lab6` |

</details>

**Спільна тема:** бронювання каналу з `guest_id` (DPC) → номер призначає координатор → `worker`
(Web) сповіщає гостя → клієнт показує наживо. Тест: `a partner booking reaches the guest`.

## 7. Досліди

Запуск: `node experiments/<назва>/run.mjs` на піднятому стенді. Дані кожен дослід створює й
прибирає сам. Умови та записаний до запуску прогноз — у `experiments/<назва>/README.md`, числа — у
`results/<назва>/` (одна машина, Apple M4).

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

Локальний пул ЛР1 замість задач — `EXECUTION=local`. Небезпечні режими (`unsafe`, `off`, `none`)
вмикають лише досліди на власних тестових даних.

## 8. Межі гарантій і керовані відмови

Відмови діють за `FAULTS=on`: сервіс забирає файл `/faults/<назва>` і пише в журнал `fault.hit`.
Увімкнути: `docker compose exec <сервіс> touch /faults/<назва>`. Відновлення: Docker сам
перезапускає впалий процес; паузу координатора знімає видалення файлу.

| Назва | Сервіс | Що відбувається |
|---|---|---|
| `after_commit_before_response` | `app-a` | падіння після фіксації, до відповіді |
| `publisher_before_send` | `publisher` | падіння перед надсиланням події |
| `after_external_before_commit` | `worker` | падіння після відповіді шлюзу |
| `after_effect_before_ack` | `compute` | виконавець падає після ефекту, до підтвердження |
| `stream_after_write` | `stream` | падіння після запису вікон, до фіксації пакета |
| `allocator_hold_coordinator-a` (або `-b`) | `coordinator-a` / `-b` | пауза між перевіркою ролі та записом |

```bash
docker compose exec app-a touch /faults/after_commit_before_response
```

Чого досліди **не** доводять:

- все запускалося на одній машині: мережеві розділення та втрату дисків не перевірено;
- PostgreSQL і Kafka — по одному примірнику, їхня відмова зупиняє зміни стану;
- доставка подій — щонайменше один раз; «ефект один» дають ключ шлюзу та приймач ефектів;
- запис у WebSocket не підтверджує отримання: повноту дає лише стрічка;
- захист поколінням діє лише для ресурсу, який його перевіряє;
- повернення коштів не виконується; карантину проблемних повідомлень немає;
- оновлення без помилок виміряно лише для 40 операцій/с.

## Відмінності від каркасів

- Python замінено на TypeScript: сервер (NestJS 11, бо 12 — лише ESM), симулятор, координатор
  (`etcd3`, перевіряє ключ кожні 500 мс), сторінка чужого походження. Python лишився тільки в
  PySpark.
- Замість Ray — Kafka та `executor` (задачі Ray пишуться лише на Python або Java).
- Один `compose.yaml` і один Kafka; сервіс DPC `api` називається `compute`; порти лише на
  `127.0.0.1`.
- `pg_isready` — через TCP; `rolling-update.sh` перевіряє `/ready` (`READY_PATH`) через `node`.
- Прибрано все, чого не вимагають обов'язкові пункти (AsyncAPI, канаркове оновлення, SSE тощо).

Походження файлів і ліцензія — [NOTICE](NOTICE).

## Виконавець

Шутак І.І., ст. гр. ІТІНФ-23-2, ХНУРЕ. Викладач — Ковтуненко А.Р.
