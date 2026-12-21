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
