FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY server ./server
COPY public ./public
COPY config ./config

RUN addgroup -S -g 1001 appgroup && adduser -S -u 1001 -G appgroup appuser && \
    mkdir -p /data && \
    chown -R appuser:appgroup /app /data
USER appuser

ENV NODE_ENV=production
ENV PORT=8080
ENV FORCE_HTTP=true
# Saved photos land here. In Cloud Run this path is a mounted GCS bucket; the
# image only provides the mount point and its ownership. The uid/gid above are
# pinned because the deploy passes them to gcsfuse as mount options — a
# gcsfuse mount is root-owned by default and would be read-only to appuser.
ENV DATA_DIR=/data
EXPOSE 8080

CMD ["node", "server/index.js"]
