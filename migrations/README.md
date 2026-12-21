# Міграції

Файли `NNN_name.sql` застосовує сервіс `migrate` під час `docker compose up`: по черзі, кожен
один раз і в одній транзакції (`NNN_name.notx.sql` — без транзакції). Застосований файл не
змінюють: для нової зміни схеми створюють наступний.

```bash
docker compose run --rm migrate sh /migrate/migrate.sh --list
```
