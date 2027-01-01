# Reviewed multi-architecture Node 22/Alpine 3.25 index; upgrade affected BusyBox packages.
FROM node:22-alpine3.25@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
RUN apk upgrade --no-cache busybox busybox-binsh \
    && for package in busybox busybox-binsh; do \
      version="$(apk info -v | sed -n "s/^$package-\\([0-9][^ ]*\\)$/\\1/p" | head -n 1)"; \
      test -n "$version" && test "$(apk version -t "$version" 1.38.0-r13)" != '<' || exit 1; \
    done
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js ./server.js
COPY public ./public
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "server.js"]
