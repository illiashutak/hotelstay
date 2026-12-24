# HotelStay — спільний проєкт курсів Web і DPC

## 1. Курс і тема

- Курси: «Обмін даними у Web-застосунках» (Web) і «Розподілені та паралельні обчислення» (DPC).
- Тема: **C07 «Готелі»**, спільна для обох курсів.
- Виконавець — див. розділ «Виконавець».

Репозиторій проєкту: <https://github.com/illiashutak/hotelstay>.

## 2. Проєкт

Платформа бронювань готелів: гості бронюють номери на сайті (Web), партнерські канали надсилають
бронювання в чергу (DPC), обидва шляхи змінюють один залишок номероночей за одним правилом.

- **Ролі.** Гість (`user`) шукає готелі, бронює, сплачує першу ніч і отримує сповіщення; персонал
  (`staff`) закриває тип номера на дати.
- **Головна операція** — бронювання кількох ночей з пакетами послуг: `POST /v1/bookings` з
  `Idempotency-Key`; далі передоплата як довга операція.
- **Спільний ресурс та інваріант.** Залишок номерів типу на кожну ніч (`room_night`): **кількість
  бронювань номерів певного типу на ніч не перевищує кількості номерів цього типу**, а кілька
  ночей бронюються всі або жодної.
- **Розрахунок ЛР2 (DPC).** Прогноз зайнятих номероночей за період — чисельний інтеграл функції
  попиту з картки, паралельно в кількох потоках.
- **Звіт і потік (DPC).** Пакетний звіт Spark: заброньовані номероночі та виручка за готелями й
  місяцями; потокова задача рахує заїзди й виїзди за готелями у вікнах часу події.
- **Ресурс із роллю (DPC).** Призначення номерів кімнат веде один координатор, обраний через
  etcd; база відхиляє записи старого покоління.

Стан виконання пунктів — у [docs/traceability.md](docs/traceability.md).

### Модель області

#### Сутності

| Сутність | Що це |
|---|---|
| `hotel` | готель: часова зона (назва IANA), валюта, місцевий час заїзду |
| `room_type` | тип номера в готелі й кількість таких номерів |
| `room_night` | ресурс: скільки номерів типу вільно на конкретну ніч, ціна ночі, ознака «закрито» |
| `booking` | бронювання гостя: дата заїзду, кількість ночей, сума, передоплата, стан, версія |
| `app_user` | користувач: гість (`user`) або персонал (`staff`) |
| `service_package` | пакет послуг готелю: назва, ціна, за ніч чи за проживання |
| `booking_package` | куплений пакет бронювання та його ціна на момент купівлі |

#### Стани бронювання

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
повертає ночі рівно один раз. Перехід `held → confirmed` робить лише обробник передоплати і лише
поки `expires_at` не настав (див. «Передоплата»).

Прострочення настає за часом бази: читання одразу показує `expired`, а рядок і ночі
оновлюються перед наступним переглядом залишку чи бронюванням цього типу номера.

#### Інваріанти

1. На кожну ніч кількість бронювань номерів певного типу не перевищує кількості номерів цього
   типу.
2. Кілька ночей бронюються атомарно: усі або жодної.

#### Числові параметри — навчальні припущення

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

Увесь бекенд — один пакет NestJS і один образ; роль процесу задає змінна `ROLE`. Клієнт працює
поза Compose й звертається лише до Web-частини через nginx. До DPC API клієнт не звертається
(обов’язкові пункти цього не вимагають): його викликають сценарії дослідів і тести з токеном із
`.env`. Замість Ray задачі партнерського каналу несе Kafka (тема `channel-tasks`).

**Шлях головної операції:** клієнт → nginx → `app-a` або `app-b` → одна транзакція PostgreSQL
(ідемпотентність, резерв ночей, бронювання, подія в `outbox`). Передоплата: `202` і операція →
`publisher` → `domain-events` → `worker` → платіжний шлюз → одна транзакція з результатом.

**Шлях сповіщення:** транзакція, що змінює стан, пише сповіщення й подію в `outbox` →
`publisher` → `notifications` → обидва шлюзи → WebSocket клієнта; пропущене клієнт дочитує зі
стрічки.

Докладніше про дані, транзакції та послідовності — [docs/architecture.md](docs/architecture.md).

### Вхід і доступ (Web)

| Логін | Пароль | Роль |
|---|---|---|
| `guest1` | `guest1-pass` | `user` |
| `guest2` | `guest2-pass` | `user` |
| `admin` | `admin-pass` | `staff` |

Це демодані розробки з `migrations/005_login.sql`, де зберігаються лише хеші (`scrypt`).

- `POST /v1/auth/login` видає непрозорий токен; у базі лежить тільки його SHA-256, тому вихід
  справді завершує сесію. Строк — `SESSION_TTL_SECONDS` (8 год). Сесія діє на обох екземплярах.
- Токен передається як `Authorization: Bearer`; `X-User-Id` більше не приймається.
- Власника перевіряє сам запит до бази (`WHERE id = $1 AND user_id = $2`): чуже й відсутнє
  бронювання відповідають однаковим 404. `PATCH /v1/bookings/{id}` змінює лише `guest_name`,
  інші поля — 422.
- `POST /v1/room-types/{id}/close` — функція персоналу, іншим 403. Ночі `[from, to)` більше не
  продаються (бронювання на них — 409); наявні бронювання не змінюються.

```bash
curl -s -X POST http://localhost:8080/v1/auth/login -H 'Content-Type: application/json' -d '{"login":"guest1","password":"guest1-pass"}'
```

#### Запити з браузера

CORS дозволяє лише походження `CLIENT_ORIGIN` (типово `http://localhost:8081`), без `*` і без
облікових даних; `OPTIONS` обробляється для всіх маршрутів. Cookie немає: клієнт тримає токен у
`sessionStorage` і сам додає заголовок. Тому чужий сайт не може діяти від імені користувача:
браузер нічого не надсилає сам. Ціна вибору — скрипт, впроваджений у сторінку клієнта, міг би
прочитати токен (від цього захищала б cookie з `HttpOnly`, але тоді був би потрібен захист від
CSRF).

Перевірка сторонньою сторінкою:

```bash
node tools/evil-origin/serve.mjs
```

На http://localhost:8082 `fetch` зупиняється на preflight (сторінка не читає відповідь, запит не
надсилається), а HTML-форма отримує 401.

### Надійність бронювання (Web)

**Інваріант за одночасних запитів.** `inventory` блокує рядки ночей `SELECT … FOR UPDATE` у
порядку дат і зменшує залишок умовним `UPDATE … WHERE available > 0`; змінених рядків має бути
рівно стільки, скільки ночей, інакше транзакція відкочується. Обрано блокування рядків:
конфліктні запити чекають, а не відкочуються, тому не потрібен цикл повторів, як за рівня
`SERIALIZABLE`; однаковий порядок блокування не дає взаємних блокувань. Локальний м'ютекс не
підійшов би, бо екземплярів два.

**Idempotency-Key.** `POST /v1/bookings` вимагає заголовок (8–128 символів), без нього — 400.
В одній транзакції з бронюванням зберігаються користувач, операція, ключ, відбиток параметрів
(SHA-256), стан, код і тіло відповіді та строк (`idempotency_key`, типово 24 год).

| Повтор із тим самим ключем | Відповідь |
|---|---|
| те саме тіло (порядок полів не важить) | перша відповідь, зокрема й відмова 404, 409 чи 422 |
| інше тіло | 422 |
| перший запит ще обробляється | 409 з `Retry-After` |
| ключ прострочений | операція виконується знову |

«Ще обробляється» визначає `pg_try_advisory_xact_lock` ключа: другий запит не чекає. Помилка 500
відкочує все разом із ключем. Прострочені ключі прибираються порціями по 1000
(`IDEMPOTENCY_CLEANUP_SECONDS`, `FOR UPDATE SKIP LOCKED`).

**Керована відмова.** `FAULTS=on` увімкнено на `app-a` і `app-b`; файл
`/faults/after_commit_before_response` спиняє процес після фіксації бронювання, до відповіді
(журнал: `fault.hit`). Docker перезапускає процес, прапорець уже забраний.

```bash
docker compose exec app-a touch /faults/after_commit_before_response
```

```bash
docker compose exec app-a rm -f /faults/after_commit_before_response
```

**Повтори в клієнті** (`frontend/lib/retry.ts`): той самий ключ, до 5 спроб і 30 с разом, пауза
випадкова від 0 до 0,5 · 2ⁿ с (не більше 8 с) і не менша за `Retry-After`; спроба триває не
довше 10 с. Повторюються: немає відповіді, 500, 502, 503, 504, 429 і 409 з `Retry-After`. Коли
спроби вичерпано, клієнт показує «Результат невідомий», а наступне натискання з тими самими
даними повторює той самий ключ.

Досліди — `node experiments/web-lab2/run.mjs` ([умови](experiments/web-lab2/README.md),
[результати](results/web-lab2/summary.json)).

### Передоплата (Web)

`POST /v1/bookings/{id}/prepayments` не звертається до платіжного шлюзу. В одній транзакції він
створює операцію та вихідну подію й відповідає `202` з `Location: /v1/operations/{op}` і
`Retry-After`. Далі:

1. `publisher` читає непубліковані рядки `outbox` (`FOR UPDATE SKIP LOCKED`), надсилає їх у тему
   `domain-events` (ключ — id бронювання) і позначає опублікованими після підтвердження брокера.
2. `worker` отримує `prepayment.requested`, позначає операцію `running` і викликає шлюз із ключем
   `Idempotency-Key`, рівним id операції; одна спроба триває не довше `GATEWAY_TIMEOUT_MS` (10 с).
3. Остаточну відповідь фіксує одна транзакція: стан операції й бронювання, подія
   `prepayment.succeeded`, сповіщення, позначка «обробник — подія». Лише після цього
   підтверджується повідомлення брокеру.

| Відповідь шлюзу | Наслідок |
|---|---|
| прийнято, `expires_at` не настав | бронювання `confirmed`, операція `succeeded` |
| відхилено | операція `failed` з причиною, бронювання лишається `held`, можна спробувати знову |
| 503, тайм-аут, немає зв'язку | повтор із тим самим ключем, пауза 0,5–5 с і не менша за `Retry-After` |
| прийнято, але бронювання вже прострочене чи скасоване | операція `failed`, `refund_required` |

Одне бронювання має щонайбільше одну незавершену або успішну передоплату (унікальний частковий
індекс); повтор із тим самим `Idempotency-Key` повертає ту саму операцію. Події
`booking.created` і `booking.cancelled` пишуться в `outbox` тими транзакціями, що створюють і
скасовують бронювання.

Симулятор шлюзу (`external-sim`, http://localhost:8090) — перенесений на TypeScript симулятор
каркаса: `POST /charge` триває 2–8 с, 20 % відмов, 5 % тимчасових 503, `GET /effects`,
`POST /admin/unavailable?seconds=N`. Параметри — `SIM_DELAY_MS`, `SIM_REJECT_SHARE`,
`SIM_ERROR_SHARE`, `SIM_SEED`.

Керовані відмови: `publisher_before_send` (публікатор падає перед надсиланням) і
`after_external_before_commit` (обробник падає після відповіді шлюзу, до фіксації).

```bash
docker compose exec publisher touch /faults/publisher_before_send
```

```bash
docker compose exec worker touch /faults/after_external_before_commit
```

Досліди — `node experiments/web-lab4/run.mjs`
([умови й прогноз](experiments/web-lab4/README.md), [результати](results/web-lab4/summary.json)).

Межі: якщо гроші списано, а бронювання вже не можна підтвердити, повернення коштів не
виконується — операція лише позначає, що воно потрібне. Проблемні повідомлення не мають
карантину: недоступний шлюз затримує наступні події тієї самої партиції.

### Черга партнерських каналів (DPC)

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
- Хто обробляє прийняті запити, задає `EXECUTION`: `local` — пул із рівно `WORKERS` асинхронних
  обробників у `compute` (ЛР1; робота — очікування вводу-виводу); `tasks` — вузли-виконавці
  (ЛР3, типово в Compose, див. нижче).
- `GET /metrics`: `latency_ms` — час відповіді HTTP (останні 2000 відповідей), `completion_ms` —
  від приймання запиту каналу до завершення оброблення (останні 2000 запитів), `queue_length`,
  `in_flight`, `rejected`. Те саме у форматі Prometheus — `/metrics/prom`.
- `RESOURCE_MODE=unsafe` вимикає захист ресурсу лише для досліду О1.4.
- Прострочені бронювання сайту звільняє Web перед наступним переглядом залишку чи бронюванням;
  `compute` їх не змінює.

#### Задачі виконавців (`EXECUTION=tasks`)

Замість Ray задачі роздає Kafka (методичка, п. 1.4, дозволяє іншу технологію з тими самими
механізмами):

| Механізм Ray | Тут |
|---|---|
| вузли-виконавці | дві копії сервісу `executor` (`ROLE=executor`), без доступу до бази |
| задача | повідомлення теми `channel-tasks` із `request_id` |
| повтор після відмови виконавця | непідтверджене зміщення дістає інший або перезапущений споживач (строк сесії 8 с) |
| обмеження незавершених задач | `IN_FLIGHT_LIMIT` (типово 8) у диспетчері `compute`; решта чекає в черзі ЛР1 |
| результат задачі | `PUT /v1/channel-effects/{request_id}` — приймач у `compute` |

- Вузол виконує до `WORKERS` задач одночасно — по одному споживачу `kafkajs` на задачу; тема має
  8 партицій.
- Приймач однією транзакцією додає рядок `channel_effect` (ключ `request_id`), змінює ночі, створює
  бронювання й записує рішення. Повторна доставка повертає збережене рішення й лише збільшує
  `deliveries`. Помилка, яку повтор не виправить, дає рішення `failed`; тимчасова — 503, і
  виконавець доставляє ефект знову.
- Повтори не обмежені. Повільний виклик у повторі виконується знову: рівно один раз гарантовано
  зміну в базі, а не звернення до каналу.
- Запит, задачу якого вже подано, переживає перезапуск `compute`; запити з черги в пам'яті
  позначаються `failed` (`interrupted`).

Керована відмова виконавця після запису ефекту, до підтвердження задачі:

```bash
docker compose exec compute touch /faults/after_effect_before_ack
```

Після наступного запиту в журналі `docker compose logs compute executor` з'являться `fault.hit`,
другий `task.started` і `effect.replayed`. Досліди ЛР3 — `node experiments/dpc-lab3/run.mjs`
([умови й прогноз](experiments/dpc-lab3/README.md), [результати](results/dpc-lab3/summary.json)).

Досліди — `node experiments/dpc-lab1/run.mjs` ([умови й прогноз](experiments/dpc-lab1/README.md),
[результати](results/dpc-lab1/summary.json)). На Apple M4 (50 місць, 4 обробники, 60 клієнтів,
20 с): прийнято 198 запитів, 22 409 відмов 429, p95 `/health` 5,1 мс; без синхронізації 8
бронювань на 5 номерів, із блокуванням — 5.

### Прогноз номероночей (DPC)

`POST /v1/compute` рахує номероночі за проміжок днів — інтеграл
`n(d) = N (0,6 + 0,3 cos 2π(d−196)/365)`, де `N` — кількість номерів (типово 506, готель
«Дніпро» з демонстраційних даних). Відповідь 202 з `Location`, результат —
`GET /v1/compute/{id}`: значення, еталон через первісну, похибка, час і кількість потоків.

```bash
curl -i -X POST http://localhost:8000/v1/compute -H 'Authorization: Bearer dev-token' -H 'Content-Type: application/json' -d '{"a":0,"b":365,"n":20000000,"workers":4}'
```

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

- Паралельність — `worker_threads`; цикл подій головного потоку під час обчислення вільний.
  Код потоку — `backend/src/forecast/integrate.worker.js` (CommonJS, щоб той самий файл
  запускався і в Jest, і в образі).
- `method`: `midpoint` (типово), `trapezoid`, `simpson`; `order`: порядок додавання частин;
  `split`: суцільні відрізки (`block`, типово) або частини по черзі (`cyclic`).
- `mode`: `local` (типово) — локальні суми; `lock` — спільна сума в `SharedArrayBuffer` під
  м'ютексом на `Atomics`; `none` — та сама сума без синхронізації, лише для досліду О2.4.
- `function: exp` — тестова функція для порядку збіжності: функцію картки за повний рік квадратури
  інтегрують точно.
- Розрахунки виконуються по одному; стани живуть у пам'яті процесу (останні 100).

Досліди — `node experiments/dpc-lab2/run.mjs` ([умови й гіпотеза](experiments/dpc-lab2/README.md),
[результати](results/dpc-lab2/summary.json)). На Apple M4 (n = 2·10⁸, 4 потоки): прискорення 2,64
із суцільними відрізками та 3,19 із частинами по черзі.

### Живі сповіщення (Web)

Підключення: `POST /v1/ws-tickets` видає квиток на 30 с, потім `GET /v1/ws?ticket=` (напряму
`ws://localhost:8091`, `ws://localhost:8092` або через nginx `ws://localhost:8080`). Шлюз приймає
з'єднання лише з `Origin`, рівним `CLIENT_ORIGIN`, і з невикористаним квитком, інакше — 403.
Вихід закриває з'єднання цієї сесії кодом 1008, зупинка шлюзу — 1012.

Кожен шлюз читає тему `notifications` власною групою споживачів, тож отримує всі сповіщення й
надсилає їх своїм з'єднанням потрібного користувача. Стрічка —
`GET /v1/me/notifications?after=` і `GET /v1/me/notifications/head`; як клієнт поєднує її з
каналом без пропусків і повторів — [docs/architecture.md](docs/architecture.md).

Досліди — `node experiments/web-lab5/run.mjs`
([умови й прогноз](experiments/web-lab5/README.md), [результати](results/web-lab5/summary.json)).

Межі: запис у сокет не є підтвердженням отримання — пропущене клієнт дочитує зі стрічки; вихід
закриває з'єднання не миттєво, а під час наступної перевірки (до 1 с); стрічка не скорочується,
тому застарілого курсора не буває.

### Пакети послуг і поступове оновлення (Web)

Зміна з картки: гість може додати до бронювання пакети послуг готелю (сніданок за кожну ніч,
трансфер за проживання) з окремою ціною. Бронювання, створені раніше, і запити клієнта версії 1
означають «без додаткових послуг».

#### Порядок зміни

1. **Розширення схеми** (`migrations/011_service_packages.sql`): таблиці `service_package`,
   `booking_package`, `feature_flag` і стовпець `booking.services_minor` без `NOT NULL` і без
   типового значення. Версія 1 нічого з цього не читає й не пише, тому працює далі.
2. **Перехідний режим.** Нова версія завжди пише `services_minor`, а читає
   `coalesce(services_minor, 0)`. Прапорець `service_packages` вимкнений: `GET /v1/hotels`
   повертає порожній `packages`, а `package_ids` відхиляються (422).
3. **Оновлення** всіх компонентів по одному: `tools/rolling-update.sh`.
4. **Заповнення порціями** рядків, записаних версією 1 (500 рядків на транзакцію):

   ```bash
   docker compose run --rm --no-deps app-a node dist/bookings/backfill-services.js
   ```

5. **Увімкнення прапорця** — сценарій відмовляє, доки лишаються незаповнені рядки:

   ```bash
   tools/feature-flag.sh on
   ```

Нічого старого зміна не видаляє й не перейменовує, `NOT NULL` не додається.

#### Межа повернення

Незворотного кроку немає: **застосунок** можна повернути до версії 1 після будь-якого з кроків,
а схему назад не повертають (версії 1 вона не заважає).

1. `tools/feature-flag.sh off`;
2. повернути образ (тег `v1` — попередня версія):

   ```bash
   APP_TAG=v1 BUILD=0 READY_PATH=/health tools/rolling-update.sh app-a app-b gateway-a gateway-b publisher worker
   ```

Стан даних після повернення: пакети, куплені за новою версією, лишаються в `booking_package`, а
їхня ціна — у `total_minor`, тож гість і персонал бачать повну суму, але не перелік послуг.
Бронювання, створені версією 1 після повернення, мають `services_minor = NULL`; після повторного
оновлення перед увімкненням прапорця заповнення треба запустити ще раз.

#### Сумісність версій

| Що | Клієнт або повідомлення версії 1 → сервер версії 2 | Клієнт версії 2 → сервер версії 1 |
|---|---|---|
| `POST /v1/bookings` | без `package_ids` — бронювання без послуг; відбиток ключа ідемпотентності не змінився | `package_ids` — 422 (невідоме поле); без нього працює |
| відповіді про бронювання | нові поля `services_minor`, `packages` клієнт ігнорує | полів немає — клієнт вважає, що послуг немає |
| `GET /v1/hotels` | нове поле `packages` ігнорується | поля немає — вибір пакетів не показується |
| подія `prepayment.requested` | схема не змінилася, новий обробник її виконує | так само |
| сповіщення `booking.confirmed` | `packages` — необов'язкове поле | без поля — клієнт показує текст без пакетів |
| ключ ідемпотентності, збережений версією 1 | повертає збережену відповідь | — |

Перевірка: `backend/test/integration/compat.spec.ts` надсилає збережені запити клієнта версії 1
([docs/client-v1.json](docs/client-v1.json)) новому серверу з увімкненим прапорцем, повторює
ключ, збережений до оновлення, і передає новому обробнику подію старої схеми.

#### Готовність і коректне завершення

`GET /health` каже, що процес живий; `GET /ready` — що він приймає запити (база відповідає і
завершення не почалося). Після `SIGTERM`:

1. `/ready` відповідає 503, а відповіді отримують `Connection: close`; запити ще обслуговуються
   `SHUTDOWN_DRAIN_MS` (у стенді 2 с), щоб балансувальник перевів нові запити на інший примірник;
2. шлюз відмовляє в нових підключеннях (503) і закриває наявні по черзі кодом 1012 протягом
   цього ж часу;
3. прослуховуваний сокет закривається — нову роботу процес більше не приймає; розпочаті запити
   мають `SHUTDOWN_TIMEOUT_MS` (10 с), потім з'єднання обриваються;
4. обробник і публікатор доводять поточну порцію; зсув у Kafka підтверджується лише після
   фіксації транзакції. `stop_grace_period` у Compose — 20 с.

nginx повторює на іншому примірнику лише запит, який ще не був надісланий, або безпечний метод;
`POST` після обриву відповіді повторює клієнт із тим самим ключем ідемпотентності.

Дослід — `node experiments/web-lab6/run.mjs`
([умови, правило підрахунку помилок і прогноз](experiments/web-lab6/README.md),
[результати](results/web-lab6/summary.json)). У збереженому запуску за 160 с виконано 6003
операції клієнта версії 1 — 0 технічних помилок, 746 відхилень 409; усі сповіщення доставлено.

### Пакетний звіт у Spark (DPC)

Звіт картки — середня ціна ночі й завантаженість за готелями та місяцями. `POST
/v1/reports/main/refresh` запускає задачу `analytics/jobs/report.py` через `spark-runner`
(друга одночасна — 409), `GET /v1/reports/main` повертає стан задачі (`job.state`) і рядки,
`GET /v1/reports/main/reference` — еталон тих самих даних без Spark. Ключі рядка — `hotel_id` і
`month`; ночі й суми (`revenue_minor`, мінорні одиниці валюти готелю) цілі й збігаються точно,
`avg_price_minor` і `occupancy` — з відносним допуском 1e-9.

```bash
curl -X POST http://localhost:8000/v1/reports/main/refresh -H 'Authorization: Bearer dev-token'
```

```bash
curl http://localhost:8000/v1/reports/main -H 'Authorization: Bearer dev-token'
```

Дані створює `analytics/jobs/generate_history.py` з фіксованим seed: 8 готелів, гарячий ключ —
гірськолижний готель `h-ski` (30 % бронювань). Набір звіту (`/data/report`, `REPORT_ROWS`,
20 000 рядків) з'являється під час запуску `spark-runner`; великий набір для вимірювань:

```bash
docker compose exec spark-runner python /jobs/generate_history.py --rows 2000000 --out /data/bench
```

Це 2 000 000 рядків, 17 МБ Parquet, seed 2027, частка гарячого ключа 29,98 %. Перекіс і втрата
виконавця — `node experiments/dpc-lab4/run.mjs` ([умови й прогноз](experiments/dpc-lab4/README.md),
[результати](results/dpc-lab4/summary.json)).

### Потоковий розрахунок (DPC)

Тема `stay-events` (одна партиція), JSON: `event_id` (стабільний ідентифікатор події),
`booking_id`, `hotel_id`, `kind` (`check_in` або `check_out`), `event_time` (ISO 8601, UTC).
Задача `analytics/jobs/stream.py` рахує заселення (`check_in`) готелю у фіксованих годинних вікнах
`[початок, кінець)` за часом події.

- Дозволене запізнення — `WATERMARK_MINUTES`, типово 15 хв (застаріла система готелю вивантажує
  зміни із запізненням до 15 хв).
- Повтори `event_id` прибирає `dropDuplicatesWithinWatermark`: горизонт усунення — те саме
  дозволене запізнення; старіші події відкидаються як запізнілі.
- `GET /v1/panel` повертає лише фіналізовані вікна. Вікно фіналізує подія з `event_time`, не
  меншим за кінець вікна плюс дозволене запізнення: у дослідному наборі це остання подія
  14:00, яка за запізнення 30 хв закриває вікно [12:00, 13:00).
- Вікна записуються в таблицю `panel_window` вставленням або заміною за ключем «запуск, готель,
  вікно», тому повторний мікропакет у `foreachBatch` не створює нових рядків і не додає вдруге.
- Контрольна точка — `/data/checkpoints/<STREAM_NAME>`; якщо збережений зсув більший за кінець
  теми (брокер втратив дані), задача скидає її й читає спочатку.
- `GET /v1/panel/batch` обчислює ті самі вікна з усієї теми за тими самими правилами.

```bash
docker compose exec stream touch /faults/stream_after_write
```

Ця відмова зупиняє задачу після запису вікон, до фіксації мікропакета. Досліди —
`node experiments/dpc-lab5/run.mjs` ([умови й прогноз](experiments/dpc-lab5/README.md),
[результати](results/dpc-lab5/summary.json)).

### Розподільник номерів (DPC)

Підтверджені бронювання сайту й каналів отримують номер кімнати. Призначає його один із двох
процесів `coordinator-a`, `coordinator-b` — власник ролі.

- **Оренда.** Ключ `/roles/assigner` в etcd створюється транзакцією лише коли його немає й
  прив'язаний до оренди з TTL `LEASE_TTL_S` = 5 с; власник продовжує її кожні 1,7 с. Покоління —
  ревізія створення ключа, тож кожен новий власник має більше. `GET /v1/coordinator` повертає
  власника й покоління. Зупинка за `SIGTERM` відкликає оренду одразу.
- **Ресурс.** Таблиця `room_assignment` у `compute`. Новий власник реєструє покоління
  (`POST /v1/allocation/generations`), кожен запис (`POST /v1/allocation/assignments`) несе
  власника й покоління. Ресурс перевіряє їх у тій самій транзакції, що змінює призначення й
  пише `operation_history`; застаріле або незареєстроване покоління — 409.
- **Інваріант.** Один номер — одне бронювання на ніч. Унікального обмеження на це в базі
  навмисно немає: його тримає єдиний чинний власник, і саме це перевіряє дослід.
- **Перевірка однією командою:**

```bash
curl http://localhost:8000/v1/history/check -H 'Authorization: Bearer dev-token'
```

- **План.** Раніші заїзди першими, найменший вільний номер. Якщо жоден номер не вільний усі
  ночі бронювання (ночей вистачає, але в різних номерах), воно лишається без номера: гостей між
  номерами розподільник не переселяє.
- **Web.** Призначення — подія `room.assigned`; `worker` застосовує її один раз за
  `assignment_id`: записує `booking.room_no`, публікує `room.ready` і надсилає гостю сповіщення.
  Партнерський запит може нести `guest_id` — тоді про номер дізнається й гість каналу.

Досліди — `node experiments/dpc-lab6/run.mjs`
([умови й прогноз](experiments/dpc-lab6/README.md), [результати](results/dpc-lab6/summary.json)).
`FENCING=off` прибирає перевірку покоління лише для досліду.

### Спільна тема двох курсів

Наскрізний сценарій «канал → номер призначено → гість бачить у клієнті»: `POST
/v1/channel-bookings` з `guest_id` (DPC приймає й підтверджує, ночі — з тієї самої `room_night`,
що й сайт) → координатор призначає номер → `worker` (Web) сповіщає гостя → клієнт показує
сповіщення наживо. Перевіряє тест стенда `a partner booking reaches the guest`
(`backend/test/stand/core.spec.ts`).

## 4. Структура репозиторію

| Шлях | Призначення |
|---|---|
| `backend/` | NestJS: `src/platform`, `src/roles`, `src/inventory`, `src/catalog`, `src/bookings`, `src/accounts`, `src/payments`, `src/notifications`, `src/analytics`, `src/allocation`, `src/simulator`, `src/channels`, `src/forecast`, `src/executor`; `test/` |
| `frontend/` | клієнт Next.js (порт 8081) |
| `experiments/`, `results/` | сценарії дослідів і їхні вимірювання |
| `reports/`, `tools/reports/` | тексти, шаблон і збирач PDF-звітів |
| `contracts/` | OpenAPI Web і DPC — джерело правди для маршрутів |
| `migrations/` | SQL-міграції |
| `configs/` | nginx, міграції, теми Kafka, Spark |
| `analytics/` | образ Spark, запускач задач і задачі PySpark: генератор даних, звіт, потік |
| `tools/` | сторінка стороннього походження, поступове оновлення, прапорець функції, збирач звітів |
| `docs/` | архітектура, рішення та зіставлення з пунктами лабораторних робіт |
| `checks.yaml` | налаштування перевірки викладача |

## 5. Збирання й запуск

Потрібні:

- Docker Engine 25+ і Docker Compose 2.20.2+ (перевірено на 29.8.2 і 5.6.0, macOS arm64), не
  менше 6 ГБ пам'яті для Docker (із кластером Spark);
- Node.js 24 LTS і `make` — для тестів і лінту на хості;
- вільні порти 2379, 8000–8002, 8080, 8081, 8090–8092, 5432, 9094.

Запуск зі стандартними параметрами (піднімає nginx, `app-a`, `app-b`, `publisher`, `worker`,
`gateway-a`, `gateway-b`, `external-sim`, `compute`, два `executor`, `spark-master`,
два `spark-worker`, `spark-runner`, `stream`, `etcd`, `coordinator-a`, `coordinator-b`,
PostgreSQL і Kafka; міграції та теми створюються
самі):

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
тести на окремій базі `app_test` та окремих темах Kafka і тести стенда):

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

Покоління ролі — ревізії etcd, тому його дані лежать у томі `etcd`. Якщо видалити лише цей
том, а базу лишити, ресурс відхилятиме нові покоління, менші за зареєстроване.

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
| http://localhost:8090 | симулятор платіжного шлюзу |
| `ws://localhost:8091/v1/ws`, `ws://localhost:8092/v1/ws` | `gateway-a`, `gateway-b` напряму |
| `localhost:5432` | PostgreSQL (`app` / `app`, база `app`) |
| `localhost:9094` | Kafka з хоста |
| `localhost:2379` | etcd |

Порти змінюються в `.env`. Тоді виправте адреси в `checks.yaml`, а тестам стенда передайте
`NGINX_URL`, `APP_A_URL`, `APP_B_URL`, `COMPUTE_URL`, `DATABASE_URL`, `TEST_KAFKA`.

Параметри `.env` і типові значення — у [.env.example](.env.example); для DPC: `QUEUE_CAPACITY`
(50), `WORKERS` (4), `EXECUTION` (`tasks`), `IN_FLIGHT_LIMIT` (8), `RESOURCE_MODE` (`locked`), `LEASE_TTL_S` (5), `FENCING` (`on`).

Міграції застосовуються під час запуску; стан — [migrations/README.md](migrations/README.md).

## 6. Лабораторні роботи

Перевірка всіх виконаних пунктів однією командою — `make verify`; досліди запускаються окремо на піднятому стенді.

### Web ЛР1. Контракт, модель і перша операція

Перевірка: `make verify`.

Міграції застосовуються на порожній базі, відповіді відповідають контракту.

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О1.1. Модель області | розділ «Модель області» вище | — |
| О1.2. Схема бази | `migrations/` | `make verify`: міграції на порожній базі |
| О1.3. Контракт API | `contracts/web.openapi.yaml` | `make contracts`; відповіді звіряє `backend/test/integration/` |
| О1.4. Головна операція | `backend/src/bookings/`, `backend/src/inventory/` | `make integration-test` |
| О1.5. Список із курсором | `backend/src/bookings/` | `make integration-test` |
| О1.6. Система, живучість і журнал | `compose.yaml`, `backend/src/platform/` | `make verify` |
| О1.7. Клієнт | `frontend/` | `cd frontend && npm test`; вручну на http://localhost:8081 |

### Web ЛР2. Надійність операції

Дослід: `node experiments/web-lab2/run.mjs`.

20 раундів по 30 одночасних бронювань останнього номера: 49 відповідей 201, 551 — 409, перепродажів і часткових бронювань немає. Після втраченої відповіді повтор повертає той самий результат.

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О2.1. Інваріант за одночасних запитів | `backend/src/inventory/` | дослід Web ЛР2, `results/web-lab2/` |
| О2.2. Ідемпотентність | `backend/src/bookings/idempotency.ts` | `make integration-test` |
| О2.3. Втрачена відповідь | `backend/src/platform/faults.ts` | дослід Web ЛР2 |
| О2.4. Повтори в клієнті | `frontend/lib/retry.ts` | `make client`, дослід Web ЛР2 |

### Web ЛР3. Вхід і доступ

Перевірка: `make integration-test`; сторонній сайт — `node tools/evil-origin/serve.mjs`.

Чужі об’єкти недоступні, чуже походження не отримує дозволу CORS.

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О3.1. Вхід | `backend/src/accounts/` | `make integration-test` |
| О3.2. Доступ і функція персоналу | `bookings.service.ts`, `catalog/closing.service.ts` | `make integration-test` |
| О3.3. Захист браузерних запитів | `platform/configure-app.ts`, `tools/evil-origin/` | `make integration-test`, сторонній сайт |
| О3.4. Вхід і доступ у клієнті | `frontend/app/` | клієнт на :8081 |

### Web ЛР4. Довгі операції, події та зовнішня система

Дослід: `node experiments/web-lab4/run.mjs`.

20 передоплат: 15 успішних, 5 відхилених, неузгоджених немає; у дослідах відмов — не більше одного ефекту шлюзу; після 15 с недоступності шлюзу операція успішна.

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О4.1. Асинхронна операція | `backend/src/payments/operations.*` | `make integration-test` |
| О4.2. Вихідні події | `platform/outbox.ts`, `payments/publish-batch.ts` | `make integration-test` |
| О4.3. Обробник події | `payments/prepayment-handler.ts`, `backend/src/simulator/` | `make integration-test` |
| О4.4. Відновлення після відмов | ті самі, `platform/faults.ts` | дослід ЛР4, `results/web-lab4/` |
| О4.5. Клієнт операції | `frontend/lib/operation.ts`, `app/prepayment.tsx` | `cd frontend && npm test`; клієнт на :8081 |

### Web ЛР5. Сповіщення через WebSocket

Дослід: `node experiments/web-lab5/run.mjs`.

Кожна позиція застосована один раз обома клієнтами; медіана доставки 304 мс; пропущене під час зупинки шлюзу дочитано.

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О5.1. Авторизоване підключення | `backend/src/notifications/gateway.ts`, `migrations/008_ws_tickets.sql` | `make integration-test` |
| О5.2. Доставка через два шлюзи | `notifications/notify.ts`, `gateway.ts`, `payments/outbox-publisher.ts` | `make integration-test`, дослід ЛР5 |
| О5.3. Стрічка й відновлення | `notifications/notifications.*`, `frontend/lib/feed.ts` | дослід ЛР5, `results/web-lab5/` |
| О5.4. Клієнт сповіщень | `frontend/app/notifications.tsx` | `cd frontend && npm test`; клієнт на :8081 |

### Web ЛР6. Зміна системи та поступове оновлення

Дослід: `node experiments/web-lab6/run.mjs`.

6003 операції клієнта попередньої версії за 160 с: 0 технічних помилок; усі сповіщення доставлено.

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О6.1. Зміна та повернення | `migrations/011_service_packages.sql`, `bookings/`, `platform/feature-flag.ts`, `tools/feature-flag.sh` | `packages.spec.ts`, дослід Web ЛР6 |
| О6.2. Сумісність | `docs/client-v1.json`, таблиця вище | `make integration-test` (`compat.spec.ts`) |
| О6.3. Завершення | `platform/readiness.ts`, `notifications/gateway.ts` | `shutdown.spec.ts`, дослід Web ЛР6 |
| О6.4. Поступове оновлення | `tools/rolling-update.sh` | дослід Web ЛР6, `results/web-lab6/` |

### DPC ЛР1. Сервіс із чергою та модель виконання

Дослід: `node experiments/dpc-lab1/run.mjs`.

Перевантаження: 198 прийнято, решта 429, черга не більша за 50, p95 `/health` 5,1 мс. Без захисту — 8 підтверджень на 5 номерів, із блокуванням — 5.

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О1.1. Приймання запитів | `backend/src/channels/` | `make integration-test` |
| О1.2. Обмежена черга | `backend/src/channels/bounded-queue.ts` | дослід ЛР1, `results/dpc-lab1/` |
| О1.3. Пул обробників | `backend/src/channels/channel-queue.ts` | `make integration-test` |
| О1.4. Захист ресурсу | `channel-store.ts`, `reserve-unsafe.ts` | дослід ЛР1 |
| О1.5. Час і метрики | `channel-view.ts`, `backend/src/platform/metrics.ts` | дослід ЛР1, `GET /metrics` |

### DPC ЛР2. Паралельний розрахунок

Дослід: `node experiments/dpc-lab2/run.mjs`.

Прискорення на 4 потоках 2,64 (суцільні відрізки) і 3,19 (чергування частин); без захисту спільна сума хибна на 58–62 %.

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О2.1. Паралельний інтеграл | `backend/src/forecast/` | `make integration-test`, дослід ЛР2 |
| О2.2. Точність | `integrate.worker.js` | дослід ЛР2, `results/dpc-lab2/accuracy.csv` |
| О2.3. Прискорення | `backend/src/forecast/` | дослід ЛР2, `results/dpc-lab2/speedup.csv` |
| О2.4. Спільна сума | `integrate.worker.js` | дослід ЛР2, `results/dpc-lab2/shared-sum.csv` |

### DPC ЛР3. Розподілені задачі

Дослід: `node experiments/dpc-lab3/run.mjs`.

З лімітом 8 незавершених задач не більше 8 (без ліміту — 67); після відмови виконавця ефект один; задачі вбитого вузла виконав інший.

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О3.1. Задачі й повтор | `backend/src/executor/`, `channels/channel-queue.ts` | дослід ЛР3, `make integration-test` |
| О3.2. Ліміт незавершених | `channels/channel-queue.ts` | дослід ЛР3, `results/dpc-lab3/slowdown-*.csv` |
| О3.3. Атомарний ефект | `channels/effect-receiver.ts`, `migrations/006_channel_effects.sql` | `make integration-test` |
| О3.4. Відмова після ефекту | `executor/task-executor.ts` | дослід ЛР3, `results/dpc-lab3/fault.csv` |

### DPC ЛР4. Пакетний звіт у Spark

Дослід: `node experiments/dpc-lab4/run.mjs`.

2 000 000 рядків, звіт дорівнює еталону; сіль зменшує найбільшу задачу з 30 до 20 % записів; втрата виконавця результату не змінює.

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О4.1. Дані | `analytics/jobs/generate_history.py` | 2 000 000 рядків, seed, частка ключа |
| О4.2. Звіт через API | `analytics/jobs/report.py`, `backend/src/analytics/` | `make integration-test`, тест стенда |
| О4.3. Еталон | `backend/src/analytics/report-reference.ts` | тест стенда, дослід ЛР4 |
| О4.4. План і перекіс | `report.py` (`--salt`) | дослід ЛР4, `results/dpc-lab4/` |
| О4.5. Втрата виконавця | ті самі | дослід ЛР4 |

### DPC ЛР5. Потокове оброблення

Дослід: `node experiments/dpc-lab5/run.mjs`.

Запізнення 30 хв — вікна дорівнюють пакетним; 5 хв — 3 з 14 подій відкинуто; після аварії результат той самий.

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О5.1. Події й дублікати | `analytics/jobs/stream.py` | дослід ЛР5 |
| О5.2. Вікна за часом події | `stream.py`, `GET /v1/panel` | тест стенда, дослід ЛР5 |
| О5.3. Вплив запізнення | ті самі | дослід ЛР5, `results/dpc-lab5/` |
| О5.4. Відновлення | `stream.py`, `migrations/009_panel_windows.sql` | дослід ЛР5 |
| О5.5. Порівняння з пакетним | `backend/src/analytics/windows.ts` | `make integration-test`, дослід ЛР5 |

### DPC ЛР6. Координація ролі

Дослід: `node experiments/dpc-lab6/run.mjs`.

Перехід ролі: 4,9–5,5 с після `kill`, 0,85–0,96 с після `stop`; із захистом запис старого власника відхилено.

| Пункт | Де реалізовано | Як перевірити |
|---|---|---|
| О6.1. Оренда ролі | `backend/src/allocation/coordinator.service.ts` | дослід ЛР6, `results/dpc-lab6/` |
| О6.2. Перевірка покоління | `allocation/allocation.service.ts`, `migrations/010_room_assignments.sql` | `make integration-test` |
| О6.3. Старий власник | ті самі | дослід ЛР6 |

## 7. Досліди

Дані кожен дослід створює сам (типи номерів `rt-lab-*`, окремі теми й контрольні точки) і
прибирає наприкінці. Умови та записаний до запуску прогноз — у `README.md` поруч зі сценарієм,
фактичні числа — у `results/`.

| Дослід | Режим і команда | Дані | Що видно |
|---|---|---|---|
| одночасні запити (Web) | `node experiments/web-lab2/run.mjs` | тип з одним номером, 20 × 30 запитів | інваріант тримається через обидва примірники |
| без захисту й із захистом (DPC) | `node experiments/dpc-lab1/run.mjs`; режим `RESOURCE_MODE=unsafe\|locked` | тип із 5 номерами, 40 запитів | 8 проти 5 підтверджень |
| спільна сума (DPC) | `POST /v1/compute` з `mode=none\|lock\|local` | функція картки, n = 2·10⁶ | `none` губить додавання |
| поділ роботи між потоками (DPC) | `split=block\|cyclic`, дослід ЛР2 | n = 2·10⁸ | вплив нерівномірності на прискорення |
| пул у `compute` і задачі (DPC) | `EXECUTION=local\|tasks`; досліди ЛР1 і ЛР3 | повільний виклик, черга 50 | пул одного процесу; виконавці з лімітом незавершених і відмовами |
| перекіс (DPC) | `--salt 0\|8`, дослід ЛР4 | 2 000 000 рядків, seed 2027 | розподіл записів між задачами |
| водяний знак (DPC) | `WATERMARK_MINUTES=30\|5`, дослід ЛР5 | 14 подій із запізнілими й повторами | що відкидається й коли з’являються вікна |
| стара роль (DPC) | `FENCING=on\|off`, дослід ЛР6 | тип із 2 номерами | подвійне призначення без перевірки покоління |
| клієнт попередньої версії (Web) | `node experiments/web-lab6/run.mjs`; образ `v1` — з коміту перед міграцією 011 | стале навантаження 40 операцій/с | оновлення й повернення без технічних помилок |

Небезпечні режими (`unsafe`, `FENCING=off`, `mode=none`) вмикаються лише дослідами на окремих
тестових даних; типові значення — захищені.

## 8. Межі гарантій і керовані відмови

**Керовані відмови** працюють лише з `FAULTS=on`; місце задає прапорець
`PUT /faults/<назва>` або файл у каталозі відмов:

| Назва | Що відбувається | Де перевіряється |
|---|---|---|
| `after_commit_before_response` | процес завершується після фіксації, до відповіді | Web ЛР2 |
| `publisher_before_send` | публікатор падає перед надсиланням події | Web ЛР4 |
| `after_external_before_commit` | обробник падає після відповіді шлюзу | Web ЛР4 |
| `after_effect_before_ack` | виконавець падає після ефекту, до підтвердження задачі | DPC ЛР3 |
| `allocator_hold_<назва>` | координатор зупиняється між перевіркою ролі та записом | DPC ЛР6 |

**Межі гарантій:**

- досліди виконано на одній машині (Apple M4, Docker з 8 ГБ); вони не говорять про мережеві
  розділення між вузлами та втрату дисків;
- PostgreSQL і Kafka — по одному примірнику: їхня відмова зупиняє зміни стану;
- «ефект один» забезпечують ідемпотентний ключ шлюзу та приймач ефектів, а не брокер: події
  доставляються щонайменше один раз;
- запис у WebSocket не є підтвердженням отримання — повноту дає лише стрічка;
- координація ролі захищає ресурс, що перевіряє покоління; сторонній ресурс без такої перевірки
  захищеним не стане;
- результати оновлення під навантаженням отримано на 40 операціях/с і не є гарантією для іншого
  навантаження.

Межі кожного механізму — у відповідному підрозділі «Архітектури».

## Відмінності від каркасів

- Сторінку стороннього походження з каркаса (`tools/evil-origin`) подає `serve.mjs` на Node
  замість `python -m http.server`.
- Сервер — NestJS (TypeScript) замість Python. NestJS 11, а не 12: версія 12 постачається лише
  як ESM, і Jest запускає її тільки з експериментальним прапорцем Node.
- Замість кластера Ray — Kafka та копії сервісу `executor`: задачі Ray пишуться лише на Python
  або Java, а сервіс — TypeScript. Відповідність механізмів — у розділі про чергу каналів.
- Координатор — роль того самого бекенду на TypeScript (клієнт `etcd3`) замість заготовки на
  Python; він не спостерігає за ключем, а перевіряє його кожні 500 мс.
- Симулятор зовнішньої системи переписано на TypeScript; маршрут `/charge` з картки.
- Опису подій AsyncAPI немає: це додатковий пункт Д4.2; події перелічено в
  [docs/architecture.md](docs/architecture.md).
- Один `compose.yaml` і один Kafka (`kafka`) для обох частин; сервіс DPC `api` називається
  `compute`.
- Порти опубліковано лише на `127.0.0.1`, бо стенд використовує відомі паролі розробки.
- `pg_isready` перевіряє PostgreSQL через TCP, щоб міграції не стартували під час первинної
  ініціалізації бази.
- `tools/rolling-update.sh` з каркаса перевіряє `/ready` через `node` усередині контейнера
  замість окремого образу `curl`, а шлях перевірки задається `READY_PATH`.
- З каркасів прибрано те, чого не вимагають обов'язкові пункти (канаркове оновлення, SSE тощо).

Походження файлів і ліцензія — [NOTICE](NOTICE).

## Виконавець

Шутак І.І., ст. гр. ІТІНФ-23-2, ХНУРЕ. Викладач — Ковтуненко А.Р.
