# The app as a container: built with Node, served as static files by nginx (unprivileged, port 8080).
#
#   docker build -t paper-world .
#   docker run --rm -p 8080:8080 paper-world      # http://localhost:8080 (the app), /debug.html, /world.html
#
# The camera only works in a secure context: on localhost, or behind HTTPS (put a TLS-terminating proxy in
# front of it when it is served from anywhere else).

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json vite.config.ts index.html debug.html world.html ./
COPY scripts ./scripts
COPY src ./src
# (_headers is for Cloudflare Pages; nginx sets its own)
RUN npm run build && rm -f dist/_headers

FROM nginxinc/nginx-unprivileged:1.27-alpine
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s CMD wget -q --spider http://127.0.0.1:8080/healthz || exit 1
