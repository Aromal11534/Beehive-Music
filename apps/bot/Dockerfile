FROM node:22-alpine AS builder

WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-alpine

RUN apk add --no-cache python3 py3-pip \
    && pip install --no-cache-dir --break-system-packages "yt-dlp[default]" \
    && mkdir -p /cache/audio

WORKDIR /app
COPY package*.json ./
RUN npm ci --production
COPY --from=builder /app/dist ./dist

CMD ["node", "dist/index.js"]
