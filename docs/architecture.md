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
  migrate[migrate] -->|SQL-міграції| pg
```

Увесь бекенд — один пакет NestJS і один образ; роль процесу задає змінна `ROLE`, кожна роль має
власний кореневий модуль (`backend/src/roles/`). Клієнт працює поза Compose й звертається до Web
лише через nginx. Kafka несе задачі партнерського каналу (`channel-tasks`) від `compute` до
виконавців і предметні події (`domain-events`) від `publisher` до `worker`; виконавці не мають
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

Подія — JSON з полями `id`, `type`, `entity_id` (id бронювання, він же ключ повідомлення),
`entity_version`, `occurred_at`, `data`. `id` присвоюється під час запису в `outbox`, тому повторна
публікація його зберігає. Картка C07 називає ще `room.ready`: вона з'явиться разом із
призначенням номерів.

Обробник бере блокування завжди в порядку «бронювання, операція»; позначка
`processed_message (handler, event_id)` пишеться тією ж транзакцією, що й наслідки. Позиції
сповіщень користувача видає лічильник під блокуванням рядка, тому вони зростають у порядку
фіксації.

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
