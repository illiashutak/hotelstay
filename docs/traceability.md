# Пункти лабораторних робіт → реалізація → перевірка

Виконавець: Шутак І.І. Тут лише обов'язкові пункти (ядро й О), які вже виконано й перевірено.

| Курс | Пункт | Файли | Команда | Результат |
|---|---|---|---|---|
| Web | О1.6 | `compose.yaml`, `configs/nginx/nginx.conf`, `backend/src/platform/`, `backend/test/unit/http-platform.spec.ts`, `backend/test/stand/core.spec.ts` | `make verify` | `/health` відповідає на `app-a`, `app-b` і через nginx; є `X-Request-ID` і рядок JSON на запит; токен, тіло й параметри запиту в журнал не потрапляють |
