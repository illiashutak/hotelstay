# HotelStay — спільний проєкт курсів Web і DPC

## 1. Курс і тема

- Курси: «Обмін даними у Web-застосунках» (Web) і «Розподілені та паралельні обчислення» (DPC).
- Тема: **C07 «Готелі»**, спільна для обох курсів.
- Виконавець — див. розділ «Виконавець».

## 2. Проєкт

Платформа бронювань готелів: гості бронюють номери на сайті (Web), партнерські канали надсилають
бронювання в чергу (DPC), обидва шляхи змінюють один залишок номероночей за одним правилом.

Головний інваріант: **на кожну ніч кількість бронювань номерів певного типу не перевищує
кількості номерів цього типу**, а кілька ночей бронюються всі або жодної.

Зараз реалізовано: пошук готелів і залишку за ночами, бронювання, список і скасування своїх
бронювань, браузерний клієнт, бронювання партнерських каналів через обмежену чергу з метриками, а
також фундамент (балансування, `/health`, журнал, помилки, міграції). Входу ще немає: користувача називає заголовок `X-User-Id`. Стан виконання пунктів —
у [docs/traceability.md](docs/traceability.md).

## 3. Модель області

### Сутності

| Сутність | Що це |
|---|---|
| `hotel` | готель: часова зона (назва IANA), валюта, місцевий час заїзду |
| `room_type` | тип номера в готелі й кількість таких номерів |
| `room_night` | ресурс: скільки номерів типу вільно на конкретну ніч, ціна ночі, ознака «закрито» |
| `booking` | бронювання гостя: дата заїзду, кількість ночей, сума, передоплата, стан, версія |
| `app_user` | користувач: гість (`user`) або персонал (`staff`) |

### Стани бронювання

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

`held` і `confirmed` займають номер на всі свої ночі; перехід у `cancelled` або `expired`
повертає ночі рівно один раз. Перехід `held → confirmed` з'явиться разом із передоплатою
(Web ЛР4): зараз кожне бронювання або скасовують, або воно прострочується.

Прострочення настає за часом бази: читання одразу показує `expired`, а рядок і ночі
оновлюються перед наступним переглядом залишку чи бронюванням цього типу номера.

### Інваріанти

1. На кожну ніч кількість бронювань номерів певного типу не перевищує кількості номерів цього
   типу.
2. Кілька ночей бронюються атомарно: усі або жодної.

### Числові параметри — навчальні припущення

| Параметр | Значення | Де задано |
|---|---|---|
| Ночей в одному бронюванні | 1–30 | контракт, `CHECK` у базі |
| Строк бронювання без передоплати | 30 хв | `HOLD_TTL_SECONDS` |
| Передоплата | ціна першої ночі | картка C07 |
| Вартість | сума цін усіх ночей, цілі мінімальні одиниці (копійки, центи) | `room_night.price_minor` |
| Заїзд не раніше | сьогодні за часовою зоною готелю | `hotel.tz` |
| Проміжок перегляду залишку | 1–62 ночі | контракт |
| Сторінка списку | 1–50, типово 20 | контракт |

Демодані (`migrations/002_demo_data.sql`): два готелі (Київ, Лісабон), чотири типи номерів
(зокрема «Мансарда» з одним номером), продаж з 2026-12-01 до 2028-12-31, п'ятниця й субота
дорожчі на п'яту частину; користувачі `u-guest1`, `u-guest2`, `u-staff`.

Схема, компоненти й транзакція бронювання — [docs/architecture.md](docs/architecture.md).
Рішення — [ADR 0001: один залишок номероночей для двох каналів](docs/adr/0001-room-night-two-channels.md).

## Черга партнерських каналів (DPC)

Маршрути `compute` описано в [contracts/dpc.openapi.yaml](contracts/dpc.openapi.yaml);
усі `/v1` потребують `Authorization: Bearer $API_TOKEN`.

```bash
curl -i -X POST http://localhost:8000/v1/channel-bookings -H 'Authorization: Bearer dev-token' -H 'Content-Type: application/json' -d '{"request_id":"demo-1","room_type_id":"rt-standard","check_in":"2027-09-01","nights":1}'
```

```bash
curl -s http://localhost:8000/v1/channel-bookings/demo-1 -H 'Authorization: Bearer dev-token'
```

- Стани: `queued → processing → done | rejected | failed`. `rejected` — правило предметної
  області (`sold_out`, `not_on_sale`, `unknown_room_type`, `past_date`), `failed` — помилка
  оброблення (`processing_error`) або перезапуск (`interrupted`).
- Черга — `BoundedQueue` (`backend/src/channels/bounded-queue.ts`) місткості `QUEUE_CAPACITY`.
  Примітив синхронізації — `Promise` на кожного обробника, що чекає; атомарність дає однопотоковий
  цикл подій (між перевіркою й зміною немає `await`). Порожня черга — обробник спить до
  наступного додавання.
- Обробників рівно `WORKERS`; це асинхронні задачі одного процесу, бо робота — очікування
  вводу-виводу.
- `GET /metrics`: `latency_ms` — час відповіді HTTP (останні 2000 відповідей), `completion_ms` —
  від приймання запиту каналу до завершення оброблення (останні 2000 запитів), `queue_length`,
  `in_flight`, `rejected`. Те саме у форматі Prometheus — `/metrics/prom`.
- `RESOURCE_MODE=unsafe` вимикає захист ресурсу лише для досліду О1.4.
- Прострочені бронювання сайту звільняє Web перед наступним переглядом залишку чи бронюванням;
  `compute` їх не змінює.

Досліди — `node experiments/dpc-lab1/run.mjs` ([умови й прогноз](experiments/dpc-lab1/README.md),
[результати](results/dpc-lab1/summary.json)). На Apple M4 (50 місць, 4 обробники, 60 клієнтів,
20 с): прийнято 198 запитів, 22 409 відмов 429, p95 `/health` 5,1 мс; без синхронізації 8
бронювань на 5 номерів, із блокуванням — 5.

## 4. Структура репозиторію

| Шлях | Призначення |
|---|---|
| `backend/` | NestJS: `src/platform`, `src/roles`, `src/inventory`, `src/catalog`, `src/bookings`, `src/accounts`, `src/channels`; `test/` |
| `frontend/` | клієнт Next.js (порт 8081) |
| `experiments/`, `results/` | сценарії дослідів і їхні вимірювання |
| `reports/`, `tools/reports/` | тексти, шаблон і збирач PDF-звітів |
| `contracts/` | OpenAPI Web і DPC — джерело правди для маршрутів |
| `migrations/` | SQL-міграції |
| `configs/` | nginx, міграції, теми Kafka, Spark |
| `analytics/` | файли образу Spark із каркаса DPC; до Compose ще не підключені |
| `tools/` | поступове оновлення й сторінка стороннього походження з каркаса Web; ще не використовуються |
| `docs/` | архітектура, рішення та зіставлення з пунктами лабораторних робіт |
| `checks.yaml` | налаштування перевірки викладача |

## 5. Збирання й запуск

Потрібні:

- Docker Engine 25+ і Docker Compose 2.20.2+ (перевірено на 29.8.2 і 5.6.0, macOS arm64);
- Node.js 24 LTS і `make` — для тестів і лінту на хості;
- вільні порти 8000–8002, 8080, 8081, 5432, 9094.

Запуск зі стандартними параметрами:

```bash
cp .env.example .env
```

```bash
docker compose up -d --build --wait
```

```bash
curl -i http://localhost:8080/health
```

Клієнт (окремо від Compose), після чого відкрийте http://localhost:8081:

```bash
cd frontend && npm ci && npm run build && npm start
```

Адресу API для клієнта задає `NEXT_PUBLIC_API_URL` під час збирання (типово
`http://localhost:8080`), а дозволене походження клієнта для API — `CLIENT_ORIGIN` у `.env`.

Повна перевірка (залежності, типи, лінт, тести, контракти, збірка клієнта, стенд, інтеграційні
тести на окремій базі `app_test` і тести стенда):

```bash
make verify
```

PDF-звіти (потрібен лише Docker; результат у `reports/out/`):

```bash
make reports
```

```bash
make reports LAB=web-1
```

Зупинка (`docker compose down -v` також видаляє дані бази):

```bash
docker compose down
```

| Адреса | Що там |
|---|---|
| http://localhost:8081 | клієнт |
| http://localhost:8080 | Web API через nginx |
| http://localhost:8001, http://localhost:8002 | `app-a`, `app-b` напряму |
| http://localhost:8000 | DPC API (`compute`) |
| `localhost:5432` | PostgreSQL (`app` / `app`, база `app`) |
| `localhost:9094` | Kafka з хоста |

Порти змінюються в `.env`. Тоді виправте адреси в `checks.yaml`, а тестам стенда передайте
`NGINX_URL`, `APP_A_URL`, `APP_B_URL`, `COMPUTE_URL`, `DATABASE_URL`.

Міграції застосовуються під час запуску; стан — [migrations/README.md](migrations/README.md).

## 6. Лабораторні роботи

| Пункт | Де реалізовано | Перевірка та свідчення |
|---|---|---|
| Web О1.1. Модель області | розділ «Модель області» вище | — |
| Web О1.2. Схема бази | `migrations/` | `make verify`: міграції на порожній базі |
| Web О1.3. Контракт API | `contracts/web.openapi.yaml` | `make contracts`; відповіді звіряє `backend/test/integration/` |
| Web О1.4. Головна операція | `backend/src/bookings/`, `backend/src/inventory/` | `make integration-test` |
| Web О1.5. Список із курсором | `backend/src/bookings/` | `make integration-test` |
| Web О1.6. Система, живучість і журнал | `compose.yaml`, `backend/src/platform/` | `make verify` |
| Web О1.7. Клієнт | `frontend/` | `cd frontend && npm test`; вручну на http://localhost:8081 |

| DPC О1.1. Приймання запитів | `backend/src/channels/` | `make integration-test` |
| DPC О1.2. Обмежена черга | `backend/src/channels/bounded-queue.ts` | дослід ЛР1, `results/dpc-lab1/` |
| DPC О1.3. Пул обробників | `backend/src/channels/channel-queue.ts` | `make integration-test` |
| DPC О1.4. Захист ресурсу | `channel-store.ts`, `reserve-unsafe.ts` | дослід ЛР1 |
| DPC О1.5. Час і метрики | `channel-view.ts`, `backend/src/platform/metrics.ts` | дослід ЛР1, `GET /metrics` |

## 7. Відмінності від каркасів

- CORS для походження клієнта ввімкнено вже зараз: без нього клієнт на :8081 не працював би.
- Сервер — NestJS (TypeScript) замість Python. NestJS 11, а не 12: версія 12 постачається лише
  як ESM, і Jest запускає її тільки з експериментальним прапорцем Node.
- Один `compose.yaml` і один Kafka (`kafka`) для обох частин; сервіс DPC `api` називається
  `compute`.
- Порти опубліковано лише на `127.0.0.1`, бо стенд використовує відомі паролі розробки.
- `pg_isready` перевіряє PostgreSQL через TCP, щоб міграції не стартували під час первинної
  ініціалізації бази.
- З каркасів прибрано те, чого не вимагають обов'язкові пункти (канаркове оновлення, SSE тощо).

Походження файлів і ліцензія — [NOTICE](NOTICE).

## Виконавець

Шутак І.І., ст. гр. ІТІНФ-23-2, ХНУРЕ. Викладач — Ковтуненко А.Р.
