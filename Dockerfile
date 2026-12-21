FROM --platform=$BUILDPLATFORM node:22-alpine AS web-builder

WORKDIR /frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

FROM metacubex/mihomo:latest AS mihomo-src

FROM python:3.12-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates tzdata curl \
    && rm -rf /var/lib/apt/lists/* \
    && pip install --no-cache-dir pyyaml

COPY --from=mihomo-src /mihomo /usr/local/bin/mihomo
RUN chmod +x /usr/local/bin/mihomo

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TZ=Asia/Shanghai \
    PX_HOST=0.0.0.0 \
    PX_PORT=11030 \
    PX_DATA_DIR=/data \
    PX_MIHOMO_DIR=/mihomo \
    PX_WEB_DIR=/app/web \
    PX_MANAGE_MIHOMO=1

WORKDIR /app

COPY app/ /app/app/
COPY --from=web-builder /web/ /app/web/

RUN mkdir -p /data /mihomo \
    && chmod -R a+rX /app \
    && chmod 777 /data /mihomo

EXPOSE 11030 7890

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:11030/api/health >/dev/null || exit 1

CMD ["python3", "-u", "/app/app/main.py"]
