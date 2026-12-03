# Бэкенд «Деградач · 2026» — образ для Bothost.
# Жёстко закрепляет рантайм (Node.js 20) и точку входа (server.js),
# чтобы автодетект платформы не выбрал свой шаблон.

FROM node:20-alpine

# контейнеру не нужны права рута
WORKDIR /app

# исходники (data/ в .gitignore — каталог данных создаётся при старте)
COPY package.json server.js seed.json ./
COPY lib ./lib
COPY admin ./admin
COPY vote ./vote

# данные переживают деплой: Bothost сохраняет /app/data между обновлениями
RUN mkdir -p /app/data

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0

# зависимостей нет — npm install не нужен

EXPOSE 3000

HEALTHCHECK --interval=60s --timeout=5s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "server.js"]
