FROM node:24-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY server.js index.js utils.js ./
COPY lib/ ./lib/
COPY data/ ./data/
COPY index.html app.js events.js style.css ./

RUN mkdir -p /app/data && chown -R node:node /app/data

USER node

ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
