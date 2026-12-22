# Архітектура

## Компоненти

<!-- diagram: architecture -->
```mermaid
flowchart TD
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

Увесь бекенд — один пакет NestJS і один образ; роль процесу задає змінна `ROLE`, кожна роль має
власний кореневий модуль (`backend/src/roles/`). Клієнт працює поза Compose й звертається до Web
лише через nginx. Kafka несе задачі партнерського каналу (`channel-tasks`) від `compute` до
виконавців, предметні події (`domain-events`) від `publisher` до `worker` і сповіщення
(`notifications`) від `publisher` до обох шлюзів WebSocket; виконавці не мають
доступу до бази й змінюють стан лише викликом приймача в `compute`.

## Дані

<!-- diagram: data-model -->
```mermaid
erDiagram
  direction LR
  hotel ||--o{ room_type : "має"
  room_type ||--o{ room_night : "продається по ночах"
  room_type ||--o{ booking : "бронюється"
  app_user ||--o{ booking : "володіє"
  app_user ||--o{ session : "має"
  app_user ||--o{ idempotency_key : "має"
  booking ||--o{ operation : "передоплата"
  app_user ||--o{ notification : "отримує"
  session ||--o{ ws_ticket : "видає"
  hotel ||--o{ service_package : "пропонує"
  booking ||--o{ booking_package : "містить"
  service_package ||--o{ booking_package : "куплений як"
  room_night {
    text room_type_id PK
    date night PK
    int rooms
    int available
    bigint price_minor
    bool closed
  }
  booking {
    uuid id PK
    text user_id FK
    text room_type_id FK
    date check_in
    int nights
    bigint total_minor
    bigint prepayment_minor
    text status
    int version
    timestamptz expires_at
    bigint services_minor
  }
  booking_package {
    uuid booking_id PK
    text package_id PK
    bigint amount_minor
  }
  ws_ticket {
    text ticket_hash PK
    text session_hash FK
    text user_id
    timestamptz expires_at
  }
  session {
    text token_hash PK
    text user_id FK
    timestamptz expires_at
  }
  idempotency_key {
    text user_id PK
    text operation PK
    text key PK
    text fingerprint
    jsonb response
    timestamptz expires_at
  }
```

Бронювання не посилається на окремі рядки `room_night`: ночі визначаються типом номера, датою
заїзду й кількістю ночей. Рядки `room_night` змінює лише модуль `backend/src/inventory/`.

## Транзакція бронювання

1. Окремою транзакцією завершуються прострочені `held` цього типу номера, їхні ночі повертаються.
2. `SELECT … FOR UPDATE` блокує всі ночі запиту в порядку дат.
3. Умовний `UPDATE … WHERE available > 0 AND NOT closed` має змінити рівно стільки рядків,
   скільки ночей; інакше відкат і 409.
4. У тій самій транзакції додається рядок `booking`; відповідь 201 надсилається після `COMMIT`.

Усі, хто змінює ночі, блокують їх у порядку дат, тому транзакції стають у чергу без взаємних
блокувань. Обмеження `CHECK (available BETWEEN 0 AND rooms)` не дає зберегти ні перепродаж, ні
подвійне повернення ночі.

## Черга партнерських бронювань (compute)

<!-- diagram: channel-queue -->
```mermaid
flowchart TD
  subgraph accept[Приймання]
    direction LR
    post[POST /v1/channel-bookings] --> place{є місце<br>в черзі?}
    place -->|ні| busy[429]
    place -->|так| queue[рядок queued<br>і черга]
  end
  subgraph work[Обробник]
    direction LR
    take[processing] --> slow[повільний виклик<br>200–900 мс] --> tx[транзакція:<br>ночі й done]
  end
  accept --> work
```

Місце в черзі займається синхронно, до запису в базу, тому перевірка «чи є місце» не відділена
від його заняття. Обробник, якому нема чого робити, чекає на `Promise`, який виконає наступне
додавання в чергу; опитування немає. Черга живе в пам'яті: після перезапуску `compute` свої
незавершені запити позначає `failed` з причиною `interrupted`.

Критична секція — одна транзакція: блокування ночей у порядку дат, умовне зменшення залишку,
рядок `channel_booking` і стан `done`. Повільний виклик виконується до неї.

## Задачі виконавців і приймач ефектів

<!-- diagram: channel-tasks -->
```mermaid
sequenceDiagram
  participant C as compute
  participant K as Kafka
  participant E as executor
  participant P as PostgreSQL
  C->>K: задача {request_id},<br/>якщо є місце в ліміті
  K->>E: задача
  E->>E: виклик<br/>200–900 мс
  E->>C: PUT ефект {request_id}
  C->>P: одна транзакція:<br/>ключ, ночі, рішення
  C-->>E: рішення
  Note over E: after_effect_before_ack
  E->>K: підтвердження
  K->>E: без підтвердження<br/>задача приходить знову
  E->>C: PUT з тим самим ключем
  C-->>E: збережене рішення,<br/>deliveries = 2
```

Схема показує режим `EXECUTION=tasks`. Задача несе лише `request_id` — він же ключ ефекту, тому
в усіх спробах однаковий. Приймач спершу додає рядок `channel_effect` з унікальним ключем:
одночасна чи повторна доставка на ньому зупиняється й дістає збережене рішення.

## Передоплата: довга операція

<!-- diagram: prepayment -->
```mermaid
%%{init: {'sequence': {'actorMargin': 10, 'width': 110, 'messageFontSize': 19, 'actorFontSize': 19}}}%%
sequenceDiagram
  participant C as Клієнт
  participant A as API
  participant P as PostgreSQL
  participant U as publisher
  participant W as worker
  participant S as шлюз
  C->>A: POST prepayments
  A->>P: операція<br/>й подія
  A-->>C: 202
  U->>P: нові події
  U->>W: подія<br/>(Kafka)
  W->>S: POST /charge
  S-->>W: рішення
  W->>P: наслідки однією<br/>транзакцією
  C->>A: GET операції
  A-->>C: стан
```

На схемі Kafka показано стрілкою від `publisher` до `worker`. Ключ звернення до шлюзу — id
операції; повідомлення підтверджується брокеру після транзакції з наслідками.

| Подія `domain-events` | Коли пишеться в `outbox` | Хто обробляє |
|---|---|---|
| `booking.created` | створено бронювання | — |
| `booking.cancelled` | бронювання скасовано | — |
| `prepayment.requested` | прийнято передоплату | `worker` |
| `prepayment.succeeded` | шлюз прийняв платіж і бронювання підтверджено | — |
| `room.assigned` | ресурс розподільника прийняв номер | `worker` |
| `room.ready` | Web записав номер бронювання | — |

Подія — JSON з полями `id`, `type`, `entity_id` (id бронювання, він же ключ повідомлення),
`entity_version`, `occurred_at`, `data`. `id` присвоюється під час запису в `outbox`, тому повторна
публікація його зберігає. `room.ready` названа в картці C07; `room.assigned` — команда
розподільника (DPC) частині Web.

Обробник бере блокування завжди в порядку «бронювання, операція»; позначка
`processed_message (handler, event_id)` пишеться тією ж транзакцією, що й наслідки. Позиції
сповіщень користувача видає лічильник під блокуванням рядка, тому вони зростають у порядку
фіксації.

## Живі сповіщення

<!-- diagram: notifications -->
```mermaid
%%{init: {'sequence': {'actorMargin': 10, 'width': 110, 'messageFontSize': 19, 'actorFontSize': 19}}}%%
sequenceDiagram
  participant C as Клієнт
  participant A as API
  participant P as PostgreSQL
  participant U as publisher
  participant G as шлюз
  C->>A: POST ws-tickets
  A-->>C: квиток, 30 с
  C->>G: WebSocket з квитком
  G->>P: забрати квиток
  C->>A: межа й історія
  A-->>C: сповіщення
  Note over P: зміна стану,<br/>сповіщення й подія<br/>однією транзакцією
  U->>P: нові події
  U->>G: notifications<br/>(Kafka)
  G-->>C: кадр наживо
  G->>P: чи жива сесія
```

Сповіщення пише транзакція, яка змінює стан: рядок `notification` зі своєю позицією та подія
`notification` в `outbox` (ключ — id користувача, `entity_version` — позиція). `publisher`
надсилає такі події в тему `notifications`, решту — в `domain-events`.

| `kind` | Коли | `payload` |
|---|---|---|
| `booking.confirmed` | шлюз прийняв передоплату | `booking_id`, `operation_id` |
| `prepayment.failed` | передоплата не вдалася | `booking_id`, `operation_id`, `reason` |
| `room_type.closed` | персонал закрив ночі наявного бронювання | `booking_id`, `room_type_id`, `from`, `to`, `suggested_room_type_id` |

| `room.ready` | бронюванню призначено номер | `booking_id`, `room_type_id`, `room_no`, `check_in` |

Кадр WebSocket і запис стрічки однакові: `{position, kind, payload, created_at}`.

**Сесія і з'єднання.** Квиток видається сесії, яка його просила (`ws_ticket.session_hash`, у базі
лише SHA-256 квитка), і забирається одним `DELETE … RETURNING`, тому діє один раз. Шлюз пам'ятає
для кожного з'єднання користувача та хеш сесії і щосекунди перевіряє, чи ці сесії ще існують.
Вихід видаляє рядок сесії, тож з'єднання цієї сесії на обох шлюзах закриваються кодом 1008; так
само закриваються з'єднання простроченої сесії. Невикористані квитки видаляються разом із сесією.

**Порядок і відновлення.** Позицію видає лічильник користувача під блокуванням рядка до кінця
транзакції, тому позиція `n` стає видимою не раніше за всі менші. Клієнт (`frontend/lib/feed.ts`)
спершу підписується й накопичує кадри, потім читає межу та історію до неї, після чого застосовує
накопичене; позицію, не більшу за вже застосовану, пропускає, а дірку дочитує зі стрічки. Після
розриву підключається знову (пауза 0,5–8 с) і читає від останньої застосованої позиції.

## Аналітика: звіт і потік

<!-- diagram: analytics -->
```mermaid
flowchart TB
  refresh["POST /v1/reports/main/refresh"] --> runner["spark-runner<br/>report.py"]
  gen["generate_history.py<br/>seed 2027"] --> data[("/data/report<br/>CSV і Parquet")]
  data --> runner
  runner --> out[("/data/reports/main.json")]
  out --> get["GET /v1/reports/main"]
  data --> ref["GET .../reference<br/>без Spark"]
  events[("stay-events")] --> stream["stream.py<br/>watermark, повтори,<br/>вікна 1 год"]
  stream -->|foreachBatch| windows[("panel_window")]
  windows --> panel["GET /v1/panel"]
  events --> batch["GET /v1/panel/batch<br/>уся тема одразу"]
```

Spark, запускач і потокова задача — один образ (`analytics/`), єдиний Python проєкту. Спільний
том `analytics` несе набори даних, опублікований звіт, журнали подій і контрольні точки;
`compute` читає його лише на читання. Звіт публікується перейменуванням файлу, тому читач бачить
попередній або новий повністю. Ночі бронювання розгортаються по одній, з'єднуються з довідником
готелів і групуються за готелем і місяцем; середня ціна й завантаженість обчислюються із
загальних сум.

Мікропакет потоку, перерваний після запису, Spark виконує ще раз з тих самих зсувів; приймач
замінює рядок за ключем `(stream, hotel_id, window_start)`, тож повтор нічого не додає.

## Розподільник номерів

<!-- diagram: fencing -->
```mermaid
sequenceDiagram
  participant A as coordinator-a
  participant E as etcd
  participant B as coordinator-b
  participant R as ресурс (compute)
  A->>E: створити ключ з орендою
  E-->>A: покоління 34
  A->>R: зареєструвати 34
  Note over A: пауза довша за оренду
  E-->>E: оренда минула, ключ зник
  B->>E: створити ключ з орендою
  E-->>B: покоління 36
  B->>R: зареєструвати 36
  B->>R: b0 → номер 1 (покоління 36)
  B->>R: b1 → номер 2 (покоління 36)
  A->>R: b1 → номер 1 (покоління 34)
  R-->>A: 409, покоління застаріле
```

Реєстрація блокує рядок `role_generation` на зміну, запис — на читання. Тому реєстрація чекає
на розпочаті записи, а після неї жоден запис старого покоління не проходить; порядок
`operation_history.seq` відповідає цьому порядку. Власник перевіряє свою оренду перед кожним
записом, але пауза між перевіркою й записом робить цю перевірку марною — захищає лише ресурс.

Зміна призначення й подія `room.assigned` записуються однією транзакцією. Web застосовує подію
раз за `assignment_id` (`processed_message`), тож повторна доставка не створює другого
сповіщення.

## Зміна схеми й поступове оновлення

<!-- diagram: rollout -->
```mermaid
sequenceDiagram
  autonumber
  actor O as Оператор
  participant N as nginx
  participant A as app-a
  participant B as app-b
  participant D as PostgreSQL
  O->>D: міграція 011, лише розширення
  Note over N,D: попередня версія працює з новою схемою
  O->>A: SIGTERM
  Note over N,B: app-a: /ready 503, дренаж, закриття сокета
  N->>B: нові запити
  O->>A: запуск нового образу
  O->>A: GET /ready, доки не 200
  O->>B: те саме для app-b
  Note over N,D: далі так само шлюзи, publisher і worker
  O->>D: заповнення services_minor порціями
  O->>D: прапорець service_packages = on
```

Порядок важливий: прапорець вмикається лише тоді, коли не лишилося компонентів попередньої
версії та рядків без `services_minor`. Повернення застосунку — у зворотному порядку: прапорець
вимкнути, образ замінити; схема й нові дані лишаються.

## Повтор бронювання після втраченої відповіді

<!-- diagram: idempotent-repeat -->
```mermaid
sequenceDiagram
  participant C as Клієнт
  participant N as nginx
  participant A as app-a
  participant B as app-b
  participant P as PostgreSQL
  C->>N: POST /v1/bookings, ключ K
  N->>A: запит
  A->>P: одна транзакція: ночі, booking, ключ K і відповідь
  P-->>A: зафіксовано
  Note over A: after_commit_before_response
  N-->>C: 503, Retry-After
  C->>N: повтор із ключем K
  N->>B: запит
  B->>P: пошук ключа K
  P-->>B: збережена відповідь
  B-->>C: 201, те саме бронювання
```

## Вхід і перевірка доступу

<!-- diagram: access -->
```mermaid
flowchart TD
  request[запит до Web API] --> public{публічний маршрут?}
  public -->|так| run[виконання]
  public -->|ні| session{чинна сесія?}
  session -->|ні| e401[401]
  session -->|так| staff{функція персоналу?}
  staff -->|так, роль user| e403[403]
  staff -->|так, роль staff| run
  staff -->|ні| owner[запит до бази з умовою user_id]
  owner -->|рядка немає| e404[404]
  owner -->|рядок є| run
```
