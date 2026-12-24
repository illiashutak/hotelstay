# Схема бази даних: таблиці та стовпці

PostgreSQL, схему створюють `migrations/`. Суцільна лінія — зовнішній ключ, пунктирна — логічний
зв'язок без нього; `null` — стовпець може бути порожнім. Службова таблиця `schema_migrations` не
показана. Загальна схема — у [README](../README.md#схема-бази-даних).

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
