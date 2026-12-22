# Пункти лабораторних робіт → реалізація → перевірка

Виконавець: Шутак І.І. Тут лише обов'язкові пункти (ядро й О), які вже виконано й перевірено.

| Курс | Пункт | Файли | Команда | Результат |
|---|---|---|---|---|
| Web | О1.1 | `README.md` (модель), `docs/architecture.md` | читання | сутності, стани з діаграмою, інваріанти, параметри описано |
| Web | О1.2 | `migrations/001_schema.sql`, `002_demo_data.sql` | `make verify` | міграції застосовуються на порожній базі; PK, FK, NOT NULL, CHECK, UNIQUE |
| Web | О1.3 | `contracts/web.openapi.yaml` | `make contracts`, `make integration-test` | лінт без помилок; відповіді кожної операції відповідають схемам |
| Web | О1.4 | `backend/src/bookings/`, `backend/src/inventory/inventory.ts`, `backend/test/integration/bookings.spec.ts` | `make integration-test` | 201 з `Location` після `COMMIT`; 400, 422, 404, 409; за відмови вставки ночі не втрачаються |
| Web | О1.5 | `backend/src/bookings/cursor.ts`, `bookings.service.ts` | `make integration-test` | усі сторінки без пропусків і повторів за рівного часу; пошкоджений курсор — 400; чужих рядків немає |
| Web | О1.7 | `frontend/`, `frontend/test/api.test.ts` | `cd frontend && npm test` | бронювання, 409 у форматі Problem Details, усі сторінки списку, невідомі поля не заважають |
| Web | О1.6 | `compose.yaml`, `configs/nginx/nginx.conf`, `backend/src/platform/`, `backend/test/unit/http-platform.spec.ts`, `backend/test/stand/core.spec.ts` | `make verify` | `/health` відповідає на `app-a`, `app-b` і через nginx; є `X-Request-ID` і рядок JSON на запит; токен, тіло й параметри запиту в журнал не потрапляють |
| Web | О4.1 | `payments/operations.*`, `migrations/007_operations_outbox.sql` | `make integration-test` | 202 з `Location` і `Retry-After`; той самий ключ — та сама операція; друга передоплата — 409; чужа операція — 404 |
| Web | О4.2 | `platform/outbox.ts`, `payments/publish-batch.ts`, `outbox-publisher.ts` | `make integration-test` | подія в транзакції зміни; два публікатори не беруть один рядок; після збою брокера — ті самі `id` |
| Web | О4.3 | `payments/prepayment-handler.ts`, `gateway.ts`, `backend/src/simulator/` | `make integration-test` | успіх, відмова, 503 і повтор; дві доставки — один ефект і одне сповіщення; після `expires_at` не підтверджує |
| Web | О4.4 | `platform/faults.ts`, ті самі | `node experiments/web-lab4/run.mjs` | обидві відмови з успіхом і відхиленням: стани узгоджені, `keys_with_duplicate_effects=0` |
| Web | О4.5 | `frontend/lib/operation.ts`, `frontend/app/prepayment.tsx` | `cd frontend && npm test`; браузер | пауза за `Retry-After`; у клієнті видно причину відмови й успіх |
| Web | О5.1 | `notifications/gateway.ts`, `notifications.service.ts`, `migrations/008_ws_tickets.sql` | `make integration-test`; `node experiments/web-lab5/run.mjs` | квиток один раз і 30 с, чужий `Origin` — 403; вихід закриває свої з'єднання кодом 1008, чужа сесія лишається |
| Web | О5.2 | `notifications/notify.ts`, `gateway.ts`, `payments/outbox-publisher.ts` | ті самі | два клієнти на різних шлюзах отримують кожну позицію один раз; повторна публікація не застосовується вдруге |
| Web | О5.3 | `notifications/notifications.*`, `frontend/lib/feed.ts` | ті самі, `cd frontend && npm test` | сповіщення між підпискою й читанням межі — один раз; після зупинки `gateway-a` пропущене дочитано |
| Web | О5.4 | `frontend/app/notifications.tsx`, `lib/feed.ts` | `cd frontend && npm test`; браузер | сповіщення з'являється без перезавантаження; історія й повторне підключення |
| DPC | О1.1 | `backend/src/channels/channels.controller.ts`, `channel-store.ts`, `migrations/003_channel_bookings.sql` | `make integration-test` | 202 до оброблення; кожен прийнятий запит доходить до `done`, `rejected` або `failed` |
| DPC | О1.2 | `backend/src/channels/bounded-queue.ts`, `experiments/dpc-lab1/` | `node experiments/dpc-lab1/run.mjs` | черга не довша за 50; 429 з `Retry-After`; p95 `/health` під перевантаженням 5,1 мс (межа 100) |
| DPC | О1.3 | `backend/src/channels/channel-queue.ts` | `make integration-test` | рівно `WORKERS` обробників; приймання не чекає на повільний виклик |
| DPC | О1.4 | `channel-store.ts`, `reserve-unsafe.ts` | `node experiments/dpc-lab1/run.mjs` | unsafe: 8 бронювань на 5 номерів, `invariant_ok=false`; locked: 5, `true` |
| DPC | О1.5 | `channel-view.ts`, `backend/src/platform/metrics.ts` | дослід і `make integration-test` | позначки впорядковані; `/metrics` має чергу, обробку й відмови |
| Web | О2.1 | `backend/src/inventory/inventory.ts` | `node experiments/web-lab2/run.mjs` | 20 раундів по 30 перетинних бронювань на останній номер: 0 перепроданих ночей, 0 часткових |
| Web | О2.2 | `backend/src/bookings/idempotency.ts`, `idempotency-cleanup.ts`, `migrations/004_idempotency.sql` | `make integration-test` | 400 без ключа, повтор — та сама відповідь, інше тіло — 422, в обробленні — 409, прибирання порціями |
| Web | О2.3 | `backend/src/platform/faults.ts` | `node experiments/web-lab2/run.mjs` | `app-a` впав після фіксації; повтор через `app-b` — 201, бронювання одне |
| Web | О2.4 | `frontend/lib/retry.ts`, `frontend/lib/api.ts` | `make client`, `node experiments/web-lab2/run.mjs` | один ключ; 503, пауза 1 с за `Retry-After`, 201; тести меж і «результат невідомий» |
| Web | О3.1 | `backend/src/accounts/`, `migrations/005_login.sql` | `make integration-test`, `make stand-test` | вхід, сесія на обох екземплярах, вихід, строк; `X-User-Id` — 401 |
| Web | О3.2 | `bookings.service.ts`, `current-user.ts`, `catalog/closing.service.ts` | `make integration-test` | чужий і відсутній об'єкт — однаковий 404; зайві поля — 422; гість на функції персоналу — 403 |
| Web | О3.3 | `platform/configure-app.ts`, `tools/evil-origin/` | `make integration-test`, `node tools/evil-origin/serve.mjs` | дозволене лише походження клієнта; у браузері `fetch` зі стороннього сайту заблоковано, форма — 401, бронювань не додалося |
| Web | О3.4 | `frontend/app/` | ручна перевірка в браузері на :8081 | вхід і вихід; чуже бронювання — 404, функція персоналу гостем — 403, персоналом — 200 |
| Web | О6.1 | `011_service_packages.sql`, `bookings/`, `backfill-services.ts`, `tools/feature-flag.sh` | `make integration-test`, `node experiments/web-lab6/run.mjs` | прапорець до заповнення відхилено; повернення до v1 і назад без втрати пакетів |
| Web | О6.2 | `docs/client-v1.json`, `compat.spec.ts`, таблиця в README | `make integration-test` | 14 збережених запитів, старий ключ ідемпотентності й стара подія прийняті |
| Web | О6.3 | `platform/readiness.ts`, `health.controller.ts`, `notifications/gateway.ts` | `shutdown.spec.ts`, `notifications.spec.ts`, дослід ЛР6 | 503, потім відмова в з'єднанні; розпочатий запит 200; шлюз закриває по одному кодом 1012; код виходу 0 |
| Web | О6.4 | `tools/rolling-update.sh` | `node experiments/web-lab6/run.mjs` | 6003 операції за 160 с, 0 технічних помилок; 209 з 209 сповіщень на кожному клієнті |
| DPC | О2.1 | `backend/src/forecast/`, `backend/test/integration/forecast.spec.ts` | `make integration-test`, `node experiments/dpc-lab2/run.mjs` | 1, 2 і 4 потоки збігаються з еталоном: відносна похибка до 1·10⁻¹³ (n = 2·10⁷) |
| DPC | О2.2 | `integrate.worker.js`, `results/dpc-lab2/accuracy.csv` | `node experiments/dpc-lab2/run.mjs` | порядок 2 (середні, трапеції) і 4 (Сімпсон); похибки в межах оцінок |
| DPC | О2.3 | `integrate.ts`, `experiments/dpc-lab2/` | `node experiments/dpc-lab2/run.mjs` | S₄ = 2,64 (block) і 3,19 (cyclic) за медіаною 5 прогонів |
| DPC | О2.4 | `integrate.worker.js`, `results/dpc-lab2/shared-sum.csv` | `node experiments/dpc-lab2/run.mjs` | без синхронізації губиться 58–62 % суми; `lock` і `local` — похибка до 4·10⁻¹⁴ |
| DPC | О3.1 | `backend/src/executor/`, `channels/task-producer.ts` | `node experiments/dpc-lab3/run.mjs` | `docker kill` виконавця: 4 його незавершені задачі виконав інший; 8 із 8 `done` |
| DPC | О3.2 | `channels/channel-queue.ts` | `node experiments/dpc-lab3/run.mjs`, `make integration-test` | за виклику 2 с незавершених і відставання — не більше 8; без ліміту — 67 |
| DPC | О3.3 | `channels/channel-store.ts` (`applyEffect`), `006_channel_effects.sql` | `make integration-test` | 8 одночасних доставок — одне бронювання, `deliveries=8`; повтор — те саме рішення |
| DPC | О3.4 | `executor/task-executor.ts`, `platform/faults.ts` | `node experiments/dpc-lab3/run.mjs` | 5 раундів: дві спроби, `deliveries=2`, одне бронювання, інваріант дотримано |
| DPC | О4.1 | `analytics/jobs/generate_history.py` | `node experiments/dpc-lab4/run.mjs` | 2 000 000 рядків, 17 МБ Parquet, seed 2027, гарячий ключ 29,98 % |
| DPC | О4.2 | `analytics/jobs/report.py`, `backend/src/analytics/report.service.ts` | `make integration-test`, `npm run test:stand` | запуск 202, другий — 409; 96 рядків |
| DPC | О4.3 | `backend/src/analytics/report-reference.ts` | ті самі | 0 розбіжностей на 20 000 і 2 000 000 рядків |
| DPC | О4.4 | `report.py` (`--salt`) | `node experiments/dpc-lab4/run.mjs` | без солі задача читає 30 % записів, із сіллю 8 — 20 %; час задачі не поменшав (4,7 → 5,3 с) |
| DPC | О4.5 | ті самі | той самий | після `kill` процесу виконавця задача завершилась, звіт дорівнює еталону |
| DPC | О5.1 | `analytics/jobs/stream.py` | `node experiments/dpc-lab5/run.mjs` | повтор `event_id` у межах горизонту не змінює вікон |
| DPC | О5.2 | `stream.py`, `panel.service.ts` | `npm run test:stand`, той самий дослід | `/v1/panel` — лише фіналізовані годинні вікна |
| DPC | О5.3 | ті самі | `node experiments/dpc-lab5/run.mjs` | за 30 хв відкинуто 1 подію (старий повтор), за 5 хв — 3, з них 2 заселення; вікно з'являється раніше |
| DPC | О5.4 | `stream.py`, `009_panel_windows.sql` | той самий | пакет записано двічі, 6 рядків на 6 ключів, результат як без відмов |
| DPC | О5.5 | `backend/src/analytics/windows.ts` | той самий, `make integration-test` | за 30 хв `/v1/panel` = `/v1/panel/batch` |
| DPC | О6.1 | `backend/src/allocation/coordinator.service.ts`, `etcd.ts` | `node experiments/dpc-lab6/run.mjs` | після `kill` 4,9–5,5 с, після `stop` 0,85–0,96 с (від запуску команди до реєстрації нового покоління) |
| DPC | О6.2 | `allocation.service.ts`, `010_room_assignments.sql` | `make integration-test` | менше, чуже й незареєстроване покоління — 409 із записом в історії |
| DPC | О6.3 | ті самі | `node experiments/dpc-lab6/run.mjs` | із захистом `ok: true`; без нього два бронювання в номері 1, `ok: false` |
| обидва | 1.10 | `bookings/room-assignment.ts` | `npm run test:stand` | бронювання каналу отримує номер, гість — сповіщення |
