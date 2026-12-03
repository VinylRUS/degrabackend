# degrabackend — бэкенд премии «Деградач · 2026»

Сервер номинаций и голосования для сайта [2026.degradach.ru](https://2026.degradach.ru).
Контракт публичного API — `docs/BACKEND_SPEC.md` в репозитории сайта.

- **Ноль внешних зависимостей** — только встроенные модули Node.js ≥ 16, ничего не надо
  компилировать и `npm install` не нужен.
- **Данные переживают деплой**: всё пишется в каталог `/app/data` (переменная `DATA_DIR`),
  на Bothost он сохраняется между обновлениями.
- В комплекте:
  - публичное API (`/api/state`, `/api/categories`, `/api/vote`, `/api/results`, `/api/applications`, `/health`);
  - **служебная панель жюри** `/admin` — в визуальном стиле основного сайта;
  - **страница голосования** `/vote` — Telegram Mini App, тоже в стиле сайта.

## Запуск локально

```bash
git clone https://github.com/VinylRUS/degrabackend.git
cd degrabackend
ADMIN_PASSWORD=test BOT_TOKEN=123:abc node server.js
# слушает http://localhost:3000
```

При первом старте база наполняется демо-номинациями из `seed.json` (8 категорий,
`source: "demo"` — на сайте будет плашка «демо-номинанты»).

## Переменные окружения

| Переменная            | Обязательна | Что делает |
|-----------------------|-------------|------------|
| `ADMIN_PASSWORD`      | да          | пароль входа в `/admin`. Если не задать — при старте генерируется разовый и печатается в лог |
| `BOT_TOKEN`           | для миниаппа | токен бота из BotFather; нужна для проверки подписи `initData` страницы `/vote` (вариант B спеки) |
| `INTERNAL_VOTE_TOKEN` | для бота    | если голосование идёт ботом, а не миниаппом (вариант A спеки): бот передаёт токен в заголовке `X-Internal-Token` и `voterId` в теле |
| `PORT`                | нет         | порт HTTP (на Bothost задаётся автоматически, по умолчанию 3000) |
| `DATA_DIR`            | нет         | каталог данных; по умолчанию `/app/data` (если существует) или `./data` |
| `CORS_ORIGINS`        | нет         | список разрешённых источников через запятую. По умолчанию `https://2026.degradach.ru,http://localhost:8000,http://localhost:3000` |

Хотя бы один из `BOT_TOKEN` / `INTERNAL_VOTE_TOKEN` должен быть задан, иначе
`POST /api/vote` отвечает `503` (приём голосов отключён).

## Деплой на Bothost

1. Зарегистрируйтесь на [bothost.ru](https://bothost.ru) и создайте нового бота (Node.js).
2. Подключите репозиторий `VinylRUS/degrabackend` (Git-деплой; для приватной репы —
   deploy-ключ или токен в настройках Bothost). Автодетект найдёт `package.json`,
   команда запуска — `npm start` (т.е. `node server.js`).
3. В настройках бота задайте переменные окружения: `ADMIN_PASSWORD`, `BOT_TOKEN`
   (и при необходимости `INTERNAL_VOTE_TOKEN`, `CORS_ORIGINS`).
4. Данные пишутся в `/app/data` — при деплоях не теряются (см. документацию Bothost
   «Хранение базы данных»).
5. Привяжите домен/поддомен (например `api.2026.degradach.ru`) к веб-приложению —
   Bothost выдаёт HTTPS-сертификат автоматически. Сервер слушает `0.0.0.0:$PORT`.
6. Проверьте: `https://<ваш-домен>/health` → `{"ok":true}`.

### Подключение к сайту

В `js/config.js` репозитория сайта:

```js
dataSource: 'api',
apiBaseUrl: 'https://api.2026.degradach.ru',
```

### Открытие голосования

1. Жюри в панели `/admin` (вкладка «Заявки») модерирует заявки, во вкладке
   «Номинации» правит шортлист, переключает источник шортлиста на `jury`.
2. Вкладка «Обзор»: убедиться, что календарь корректен; при необходимости
   закрепить стадию `voting` вручную и указать `voteUrl`.
3. Голосование миниаппом: у бота в BotFather включить кнопку Menu Button →
   Web App на адрес `https://<домен>/vote`. Либо вариант A: бот сам принимает
   голоса и отправляет их на `POST /api/vote` с `X-Internal-Token`.
4. Сайт сам подтянет `voteUrl` из `/api/state`.

### Подведение итогов (после 31.12 23:59 МСК)

Вкладка «Итоги» → «Посчитать сейчас» (предпросмотр и проверка ничьих) →
«Опубликовать итоги». Сервер зафиксирует победителей, переключит стадию на
`results` и включит `GET /api/results` — сайт отрисует секцию «Итоги» сам.

## API

### Публичное

| Метод | Путь               | Описание |
|-------|--------------------|----------|
| GET   | `/health`          | `{"ok":true}` — мониторинг |
| GET   | `/api/state`       | стадия, даты, `voteUrl`, `resultsAvailable` (кеш 30 с) |
| GET   | `/api/categories`  | шортлист в формате `data/nominees.json` сайта |
| GET   | `/api/results`     | итоги; `404` до публикации |
| POST  | `/api/vote`        | бюллетень: `Authorization: Bearer <initData>` (миниапп) или `X-Internal-Token` + `voterId` (бот). Коды: `201` / `400` / `401` / `403` (не идёт голосование) / `409` (уже голосовал) / `429` |
| POST  | `/api/applications`| заявка на номинирование: `{categoryId, name, link?, comment?}` |

Правила голосования (по спецификации):

- один бюллетень на `telegram_id` (повторный — `409`);
- в бюллетене обязательны **все** категории, где есть номинанты;
- `categoryId`/`nomineeId` проверяются по базе, дубликаты категорий — `400`;
- rate limit: 30 голосований/мин на IP, заявки — 5/мин;
- голоса анонимны: наружу отдаются только агрегаты.

### Служебное (cookie-сессия после `POST /api/admin/login`)

`GET /api/admin/overview`, `PUT /api/admin/state`, `GET/POST /api/admin/applications`,
`POST /api/admin/applications/:id/approve|reject`, `DELETE /api/admin/applications/:id`,
`POST/PUT/DELETE /api/admin/categories[/:id]`,
`POST/PUT/DELETE /api/admin/categories/:id/nominees[/:nid]`,
`PUT /api/admin/order`, `PUT /api/admin/categories/:id/order`,
`GET /api/admin/tallies`, `POST /api/admin/finalize`, `GET /api/admin/audit`,
`GET /api/admin/export`.

## Файлы данных (в `DATA_DIR`)

| Файл          | Назначение |
|---------------|------------|
| `db.json`     | состояние, категории, заявки, итоги (атомарная запись) |
| `votes.ndjson`| бюллетени, по одному в строке, только дописываются |
| `audit.ndjson`| журнал всех значимых действий |

Бэкап = скопировать каталог. Экспорт бюллетеней — кнопка во вкладке «Голоса».
