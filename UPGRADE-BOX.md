# Обновление бокса со старого бэкенда на новый

От `0dca8bd` (main от 25 сентября) до `1cef0e2` (main от 7 октября).
Проверено на боксе, с которого это написано: 8 новых миграций, новых ключей в `.env` нет.

---

## Сначала три вещи, которые ломают апгрейд чаще всего

**1. `prisma migrate deploy`, никогда `migrate dev`.**
В базе есть объекты, созданные сырым SQL и не объявленные в `schema.prisma`:
`sync_outbox.branch_id`, уникальный индекс на `token_hash`, внешний ключ `tenants.owner_user_id`.
`migrate dev` считает их лишними и предложит миграцию, которая их **удалит** — вместе с
`branch_id` отвалится вся ветвевая адресация синка. `migrate deploy` ничего не сверяет и
просто применяет SQL.

**2. После миграций сервис обязательно перезапустить.**
Бокс читает «докуда он домигрировал» один раз при старте и сообщает это сервером в заголовке
`x-sync-schema`. Домигрировавший, но не перезапущенный бокс продолжает заявлять старое имя, а
сервер продолжает срезать ему новые колонки. Выглядит как «фича не работает».

**3. Запускать из корня репозитория.**
Бокс сверяет применённые миграции с папкой `prisma/migrations`, и ищет её относительно рабочего
каталога. Если сервис стартует из другого места, бокс заявит «не знаю» и **молча** перестанет
получать новые колонки. В логе это будет одной строкой:
`cannot tell the remote how far this box is migrated`.

**И чего делать НЕ надо:** не вызывать `POST /setup/provision`, если бокс уже привязан к своему
кафе. Провизионинг **стирает базу бокса** и загружает снимок филиала заново. Для обновления версии
он не нужен — `sync-config.json` остаётся как есть.

---

## 1. Перед началом

```bash
cd <путь к репозиторию>/tap_cafe_pos_local_backend
```

Посмотреть, чем запущен старый бэк — от этого зависит, как его останавливать и поднимать:

```bash
# macOS / Linux
ps aux | grep -E 'dist/main|nest start' | grep -v grep
lsof -nP -iTCP:3000 -sTCP:LISTEN
```
```powershell
# Windows
Get-Process node | Format-List Id, StartTime, Path
netstat -ano | findstr :3000
```

Если это служба (systemd, pm2, NSSM, Планировщик задач) — останавливать и запускать надо её, а не
процесс руками.

Версия Node должна совпадать по мажору с тем, на чём собирали. На боксе разработки — `v26.4.0`:

```bash
node -v
```

**Снять дамп базы.** Миграции только вперёд, откат — только из дампа:

```bash
pg_dump "$DATABASE_URL" -Fc -f ~/pos_local-before-upgrade-$(date +%F).dump
```
```powershell
pg_dump $env:DATABASE_URL -Fc -f "$HOME\pos_local-before-upgrade.dump"
```

## 2. Обновление

```bash
# 1. остановить сервис (своим способом: systemctl stop …, pm2 stop …, или kill PID)

# 2. не потерять локальные правки — на боксе это обычно .env
git status --short

# 3. забрать новый код
git fetch origin
git switch main
git pull --ff-only origin main
git log --oneline -1          # ожидается 1cef0e2

# 4. зависимости и клиент Prisma
npm ci
npx prisma generate

# 5. миграции — именно deploy
npx prisma migrate deploy

# 6. сборка
npm run build

# 7. запустить сервис ИЗ КОРНЯ репозитория
npm run start:prod
```

`.env` не трогать: новых обязательных ключей в этой версии нет, старый файл подходит целиком.

### Что накатится

```
20260929090000_dish_prep_minutes
20260930090000_branch_translations
20260930120000_branch_settings_v2
20261001090000_branch_booking_closures
20261002090000_schema_batch_3
20261002100000_public_number_allocator
20261003090000_branch_tiktok
20261007090000_public_number_keep
```

Все колонки добавляются с значениями по умолчанию, которые проходят новые ограничения
(слот 30 мин, горизонт 90 дней, удержание 15, последняя посадка 30, радиус NULL), а
`public_number` появляется пустым — поэтому новый уникальный индекс на `(branch_id, public_number)`
на существующих заказах сработать не может. На данных старого бокса эти миграции упасть не должны.

**Чего ожидать при первом старте:** аллокатор пронумерует разом все заказы, у которых номера ещё
нет, и отправит их на сервер. Это не сбой, это разовый догон.

## 3. Проверка — шесть команд

```bash
# 1. сервис отвечает
curl -s http://localhost:3000/health

# 2. миграции все применены
npx prisma migrate deploy      # ожидается "No pending migrations"

# 3. защищённый маршрут отвечает 401, а не 500 — значит приложение живо целиком
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:3000/tables/floor-plan

# 4. состояние синка
curl -s http://localhost:3000/sync/status

# 5. в логе НЕ должно быть этой строки
#    cannot tell the remote how far this box is migrated
```

В `/sync/status` смотреть на `online`. Если `false` и `lastError: push: sync socket not connected` —
бэкенд в порядке, проблема в связи с сервером или в привязке бокса (см. ниже).

Бокс заявляет серверу **ватермарк** — последнюю миграцию, перед которой нет пропусков, а не
самое новое имя в базе. Это не одно и то же: имена миграций мы пишем в параллельных ветках и они
чередуются, так что бокс может иметь имя от 3 октября, не имея имени от 2-го.

Простая проверка — это сам `migrate deploy`: «No pending migrations to apply» означает, что
пропусков нет, и значит ватермарк равен самой новой миграции, `20261007090000_public_number_keep`.

Если пропуски есть, вот где именно:

```bash
comm -13 \
  <(psql "$DATABASE_URL" -At -c "SELECT migration_name FROM _prisma_migrations \
      WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL" | sort) \
  <(ls prisma/migrations | grep -v migration_lock | sort)
```
Пустой вывод — пропусков нет. Что-то вывелось — ватермарк остановился перед первой строкой из
вывода, и всё, что появилось в схеме позже неё, сервер боксу срезает. Лечится `migrate deploy`
и перезапуском.

Не пользуйтесь для этой проверки запросом `ORDER BY migration_name DESC LIMIT 1` — он отдаёт
самое новое имя, а не ватермарк, и на боксе с пропуском соврёт в успокаивающую сторону. Ровно
этот баг исправляла карточка #55.

## 4. Если надо откатиться

```bash
# остановить сервис
git switch --detach 0dca8bd        # старый main
npm ci && npx prisma generate && npm run build
pg_restore -d "$DATABASE_URL" --clean --if-exists ~/pos_local-before-upgrade-*.dump
# запустить сервис
```
Базу откатывать **обязательно**: старый код не знает новых колонок, а новые миграции
останутся в `_prisma_migrations` и бокс будет заявлять серверу схему, которой у него уже нет.

---

## Приложение: если на устройстве репозитория ещё нет

```bash
git clone git@github.com:TAP-Software-Organization/tap_cafe_pos_local_backend.git
cd tap_cafe_pos_local_backend
cp .env.example .env            # заполнить DATABASE_URL, JWT_SECRET, блок SYNC_*
npm ci
npx prisma generate
docker compose up -d            # Postgres 16, если своего нет
npx prisma migrate deploy
npm run seed                    # ТОЛЬКО на пустом боксе
npm run start:prod
```

Роль базы должна уметь загружать снимок, иначе провизионинг филиала не пройдёт:

```sql
GRANT SET ON PARAMETER session_replication_role TO pos_local;   -- PostgreSQL 15+
```
На Postgres младше 15 роль должна быть суперпользователем.

Привязка бокса к кафе делается один раз, из приложения (или запросом) — логином владельца филиала:

```
POST /setup/provision   { "username": "...", "password": "...", "branchId": "..." }
```
Это стирает базу бокса и загружает снимок филиала, поэтому на уже работающем боксе — никогда.
На новом боксе запрос идёт без входа: достаточно логина владельца. На уже привязанном боксе нужен
ещё заголовок `Authorization: Bearer <токен>` сотрудника с правом `settings.manage`, иначе ответ 403.
Не больше пяти неверных паролей на бокс за 15 минут, дальше ответ 429.
Привязка ложится в `sync-config.json` и переживает перезапуски; `branchId` в ней должен
существовать на сервере, иначе приложения увидят
`LOCAL_BRANCH_ID it not a branch in this database`.
