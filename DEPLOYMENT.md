# Production deployment

1. [What production needs](#what-production-needs)
2. [server.js](#serverjs)
3. [Environment variables](#environment-variables)
4. [Log files](#log-files)
5. [Docker](#docker)
6. [Several processes](#several-processes)
7. [Nginx](#nginx)
8. [HAProxy](#haproxy)
9. [Kubernetes](#kubernetes)
10. [Metrics](#metrics)
11. [Memory](#memory)
12. [Troubleshooting](#troubleshooting)
13. [Checklist](#checklist)

The configurations of Docker, Nginx, HAProxy and Kubernetes are starting points: replace names, addresses and limits with yours.

## What production needs

- **Node.js 22.12 or newer**, in a version that still gets security updates.
- **A server in front that ends TLS**: Nginx, HAProxy, a cloud load balancer or a Kubernetes ingress. It gives you HTTP/2, which MasterController does not speak, and rate limits
  that hold for all processes. A small app can also serve HTTPS itself, see the [TLS reference](docs/environment-tls-reference.md).
- **A database**, if your app has one.
- **Redis** only if several processes share a cache, see [Several processes](#several-processes).

## server.js

```javascript
import master from 'mastercontroller';
import SecurityEnforcement from 'mastercontroller/security/SecurityEnforcement.js';

master.root = import.meta.dirname;
master.environmentType = process.env.NODE_ENV || 'development';

// The addresses the proxy connects from: single addresses or networks
master.trustedProxies = (process.env.TRUSTED_PROXIES || '127.0.0.1,::1').split(',');

// Must be longer than the time the proxy keeps an idle connection to the app (Nginx: 60 seconds)
master.serverKeepAliveTimeout = 65_000;

const server = master.setupServer('http');

// Health checks first: they come over plain HTTP and must not be redirected to HTTPS.
// The middleware for metrics belongs here too.
master.useHealthChecks({
    includeDetails: false,
    checks: {
        // database: { check: () => master.useScope((scope) => scope.db.ping()), tags: ['ready'] }
    }
});

master.timeout.init({ globalTimeout: 30_000 });
master.pipeline.use(master.timeout.middleware());

master.session.init({ secure: master.environmentType === 'production', sameSite: 'lax', regenerateInterval: Infinity });
master.pipeline.use(SecurityEnforcement.middleware(SecurityEnforcement.init({ sanitizeInputs: false })));

// Endings of the files in public/ and their types. Without this list they answer 500.
master.router.addMimeList({
    html: 'text/html; charset=utf-8',
    css: 'text/css; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    json: 'application/json',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    ico: 'image/x-icon',
    woff2: 'font/woff2'
});

// SIGTERM: finish the running requests, stop the background services, then exit
master.useGracefulShutdown();
if (master.environmentType === 'production') {
    // Give the load balancer time to notice that the app is leaving
    master.lifetime.onStopping(() => new Promise((resolve) => setTimeout(resolve, 5_000)));
}
master.lifetime.onStopping(() => {
    // A connection that never ends would keep the process alive
    setTimeout(() => server.closeAllConnections(), 15_000).unref();
});

await master.startMVC('app');
await master.start(server);
server.listen(process.env.PORT || 3000, process.env.HOST || '127.0.0.1');
```

What these lines are for: [Security quick start](docs/SECURITY-QUICKSTART.md), [Timeouts](docs/timeout-and-error-handling.md),
[Health endpoints](docs/VERSIONING_LOCALIZATION_HEALTH.md#health-endpoints-addhealthchecks--maphealthchecks), [Shutdown](docs/HOSTED_SERVICES.md#shutdown-sequence).

`master.trustedProxies` decides whether `X-Forwarded-For` and `X-Forwarded-Proto` are believed. Without it the app sees every request as plain HTTP from the proxy,
and `SecurityEnforcement` redirects to HTTPS without end. Never name a network from which visitors connect directly: they could then pretend any address.

The name for the redirect to HTTPS comes from `config/environments/env.production.json`:

```json
{
    "server": {
        "hostname": "www.example.com",
        "httpsPort": 443
    }
}
```

## Environment variables

The framework reads these:

| Variable | Effect |
|---|---|
| `NODE_ENV=production` | Error pages without details, JSON log lines, `config/environments/env.production.json` if your code sets `master.environmentType` from it, as above. |
| `MC_LOG_FILE` | Path of the [log file](#log-files). |
| `MC_LOG_SAMPLE_RATE` | Share of the framework's own log lines to keep, `0` to `1`. |
| `MASTER_USER_SECRETS_ID`, `MASTER_USER_SECRETS_PATH` | Secrets for development, see [CONFIGURATION.md](docs/CONFIGURATION.md#secrets-workflow). |
| `Section__Key` | Overrides `Section:Key` of [`master.configuration`](docs/CONFIGURATION.md), for example `Database__Host=db.internal`. |

Never set `master=development` in production: with it the error pages may show stack traces.

`PORT`, `HOST` and `TRUSTED_PROXIES` are read by the `server.js` above. Everything else is up to your app. Keep secrets out of the repository and out of the image; give them to the
process as environment variables, or from the secret store of your platform. `openssl rand -base64 48` makes a good one.

## Log files

The app writes to the console and, for the framework's own lines, also to `log/mastercontroller.log` in the folder it was started in. The file is replaced at 10 MB and
five old ones are kept. The user that runs the process must be able to write there, or every line adds `File logging failed` to the console. In a container, put the file into a folder that this
user owns. More in [LOGGING.md](docs/LOGGING.md).

## Docker

`Dockerfile`:

```dockerfile
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .
RUN mkdir -p log && chown node:node log
USER node

ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/health/live').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "server.js"]
```

- Start `node` directly, not `npm start`: npm does not always pass `SIGTERM` on, and the app would then be killed instead of stopped.
- `HOST=0.0.0.0` is needed inside a container. Do not publish port 3000 to the internet, only the proxy's ports.

`.dockerignore`:

```
node_modules
log
.git
.env*
test
```

`docker-compose.yml`, with Nginx in front:

```yaml
services:
  app:
    build: .
    restart: unless-stopped
    expose: ["3000"]
    stop_grace_period: 30s
    environment:
      TRUSTED_PROXIES: 172.28.0.0/16
      AUTH_COOKIE_SECRET: ${AUTH_COOKIE_SECRET:?set it in .env}
    networks: [web]

  nginx:
    image: nginx:stable-alpine
    restart: unless-stopped
    ports: ["80:80", "443:443"]
    volumes:
      - ./nginx.conf:/etc/nginx/nginx.conf:ro
      - ./certs:/etc/nginx/certs:ro
    depends_on:
      app:
        condition: service_healthy
    networks: [web]

networks:
  web:
    ipam:
      config:
        - subnet: 172.28.0.0/16
```

`AUTH_COOKIE_SECRET` is an example of a secret of your app, used in the next section. `stop_grace_period` must be longer than the shutdown of `server.js`.

```bash
docker compose up -d --build
docker compose logs -f app
docker compose down
```

## Several processes

These parts of the framework keep their data in the memory of one process:

| Part | What happens with two processes | What to do |
|---|---|---|
| `master.session` | A visitor who reaches the other process has no session. | Send each visitor always to the same process ("sticky"), or keep only the sign-in, in a signed cookie, as below. |
| CSRF tokens | A token of one process is unknown to the other. | They belong to sessions: sticky as well. |
| `pipelineRateLimit` | Each process counts for itself. | Limit in the proxy. |
| Output cache and `master.cache` | Each process has its own copy; removing an entry removes it in one only. | Give them Redis, see [CACHING.md](docs/CACHING.md). |
| Background services and queues | Each process runs all of them. | Run them in one process only, for example with a start setting of your own. |
| Socket.IO | A message reaches only the visitors of one process. | Sticky connections and a Socket.IO adapter. |

A restart empties all of them too: visitors with `master.session` are signed out by every deployment.

Sign-ins do not need the session. The cookie scheme keeps them in the cookie itself, so every process with the same secret accepts it:

```javascript
master.auth.addCookie('cookie', { secret: process.env.AUTH_COOKIE_SECRET });
```

See [AUTHENTICATION.md](docs/AUTHENTICATION.md#cookie-options). The package contains `RedisSessionStore`, `RedisRateLimiter` and `RedisCSRFStore`, but in 2.13.2 they cannot take the place of the
parts above: see [security/README.md](security/README.md#redis-adapters).

## Nginx

One app on the same machine. Copy the parts you need:

```nginx
events {}

http {
    include /etc/nginx/mime.types;

    # "upgrade" for WebSockets, otherwise an empty header so that connections to the app are used again
    map $http_upgrade $connection_header {
        default upgrade;
        ''      '';
    }

    limit_req_zone $binary_remote_addr zone=site:10m  rate=50r/s;
    limit_req_zone $binary_remote_addr zone=login:10m rate=10r/m;
    limit_req_status 429;

    upstream app {
        ip_hash;                       # the same visitor always reaches the same process; remove it if you do not use sessions
        server 127.0.0.1:3000;         # in docker compose: app:3000
        # server 127.0.0.1:3001;
        keepalive 32;
    }

    server {
        listen 80;
        server_name www.example.com;
        return 308 https://$host$request_uri;
    }

    server {
        listen 443 ssl;
        http2 on;                      # before Nginx 1.25.1: "listen 443 ssl http2;"
        server_name www.example.com;

        ssl_certificate     /etc/nginx/certs/fullchain.pem;
        ssl_certificate_key /etc/nginx/certs/privkey.pem;
        ssl_protocols       TLSv1.2 TLSv1.3;

        add_header Strict-Transport-Security "max-age=31536000" always;

        client_max_body_size 50m;      # not smaller than the largest upload the app takes

        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Forwarded-For   $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade           $http_upgrade;
        proxy_set_header Connection        $connection_header;
        proxy_read_timeout 60s;        # longer than the app's own limit, or the visitor gets Nginx's 504

        location / {
            limit_req zone=site burst=100 nodelay;
            proxy_pass http://app;
        }

        location = /login {
            limit_req zone=login burst=5 nodelay;
            proxy_pass http://app;
        }

        # Not for visitors
        location /health   { deny all; }
        location /_metrics { deny all; }
    }
}
```

- `X-Forwarded-For $remote_addr` replaces what the visitor sent. If another proxy or a CDN stands before Nginx, set up `real_ip_header` and `set_real_ip_from` as well, or the limits count the CDN as one visitor.
- The app sets `X-Frame-Options` and the other headers itself (`SecurityEnforcement`). Do not add them here a second time.
- For server-sent events add `proxy_buffering off;` to their location, or answer with the header `X-Accel-Buffering: no`.
- Compress either here (`gzip on;`) or in the app (`master.useResponseCompression()`), not in both.

`nginx -t` checks the file.

## HAProxy

```haproxy
defaults
    mode http
    option httplog
    log stdout format raw local0
    timeout connect 5s
    timeout client  60s
    timeout server  60s
    timeout tunnel  1h

frontend web
    bind :80
    bind :443 ssl crt /etc/haproxy/certs/www.example.com.pem alpn h2,http/1.1
    http-request redirect scheme https code 308 unless { ssl_fc }

    # At most 100 requests in 10 seconds for one address
    stick-table type ipv6 size 100k expire 30s store http_req_rate(10s)
    http-request track-sc0 src
    http-request deny deny_status 429 if { sc_http_req_rate(0) gt 100 }

    http-request deny if { path_beg /health /_metrics }

    http-request set-header X-Forwarded-Proto https
    http-request set-header X-Forwarded-For %[src]
    http-response set-header Strict-Transport-Security "max-age=31536000"
    default_backend app

backend app
    balance leastconn
    cookie SRV insert indirect nocache httponly secure     # the same visitor always reaches the same process
    option httpchk GET /health/ready
    server app1 10.0.1.10:3000 check inter 2s fall 2 rise 2 cookie app1
    server app2 10.0.1.11:3000 check inter 2s fall 2 rise 2 cookie app2
```

`inter 2s fall 2` takes a leaving app out after four seconds; `server.js` waits five. `haproxy -c -f haproxy.cfg` checks the file.

## Kubernetes

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  replicas: 3
  strategy:
    rollingUpdate: { maxSurge: 1, maxUnavailable: 0 }
  selector:
    matchLabels: { app: web }
  template:
    metadata:
      labels: { app: web }
    spec:
      terminationGracePeriodSeconds: 40
      containers:
        - name: web
          image: registry.example.com/web:1.0.0
          ports:
            - { name: http, containerPort: 3000 }
          env:
            - { name: TRUSTED_PROXIES, value: "10.244.0.0/16" }
            - name: AUTH_COOKIE_SECRET
              valueFrom:
                secretKeyRef: { name: web-secrets, key: auth-cookie-secret }
          resources:
            requests: { cpu: 250m, memory: 256Mi }
            limits: { memory: 512Mi }
          startupProbe:
            httpGet: { path: /health/live, port: http }
            periodSeconds: 2
            failureThreshold: 30
          livenessProbe:
            httpGet: { path: /health/live, port: http }
            periodSeconds: 10
            timeoutSeconds: 3
          readinessProbe:
            httpGet: { path: /health/ready, port: http }
            periodSeconds: 2
            timeoutSeconds: 2
            failureThreshold: 2
---
apiVersion: v1
kind: Service
metadata:
  name: web
spec:
  selector: { app: web }
  ports:
    - { name: http, port: 80, targetPort: http }
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web
spec:
  tls:
    - hosts: [www.example.com]
      secretName: web-tls
  rules:
    - host: www.example.com
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service: { name: web, port: { name: http } }
```

- **Two different probes.** `/health/live` answers `200` as long as the process works; a failure restarts the container. `/health/ready` runs the checks tagged `ready`; a failure only takes the
  pod out of the service. Do not put the database into the liveness probe: its outage would restart every pod.
- `TRUSTED_PROXIES` is the network of the ingress controller's pods, here the pod network.
- With `master.session`, turn on sticky sessions in your ingress controller. A service with `sessionAffinity: ClientIP` does not help: it sees the controller's address.
- `terminationGracePeriodSeconds` must be longer than the shutdown of `server.js`.

```bash
kubectl apply -f web.yaml
kubectl rollout status deployment/web
kubectl logs -f deployment/web
kubectl rollout undo deployment/web
```

## Metrics

[monitoring/README.md](monitoring/README.md#prometheus-metrics) shows how to serve metrics for Prometheus. A scrape configuration:

```yaml
scrape_configs:
  - job_name: web
    metrics_path: /_metrics
    authorization:
      credentials_file: /etc/prometheus/web-metrics-key      # the value of METRICS_KEY
    static_configs:
      - targets: ["10.0.1.10:3000", "10.0.1.11:3000"]
```

Prometheus must ask each process directly, not through the load balancer. With the example of that guide, these rules watch errors and slow answers:

```yaml
groups:
  - name: web
    rules:
      - alert: ManyErrors
        expr: |
          sum(rate(http_request_duration_seconds_count{status=~"5.."}[5m]))
            / sum(rate(http_request_duration_seconds_count[5m])) > 0.05
        for: 5m
      - alert: SlowAnswers
        expr: histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m]))) > 1
        for: 5m
      - alert: AppDown
        expr: up{job="web"} == 0
        for: 1m
```

## Memory

Node.js decides on its heap limit from the memory it sees. In a container, set it to about three quarters of the container's limit; buffers and the rest need room too:

```bash
NODE_OPTIONS=--max-old-space-size=384      # for a container with 512 MB
```

One Node.js process uses about one CPU core for your code. To use more, start more processes, and read [Several processes](#several-processes) first.

## Troubleshooting

**Endless redirects.** The proxy's address is not in `master.trustedProxies`, or the proxy does not send `X-Forwarded-Proto`.

**`426 Upgrade Required`.** `SecurityEnforcement` wants HTTPS but does not know the name of the site: `hostname` is missing in `env.production.json`, or is `localhost`.

**`502` now and then, without anything in the app's log.** The app closed an idle connection at the moment the proxy used it again. `master.serverKeepAliveTimeout` must be longer than the proxy's time, and set before `setupServer()`.

**`502` all the time.** Does the app answer? `curl -i http://127.0.0.1:3000/health/live` on its machine. In a container, is `HOST` set to `0.0.0.0`?

**`500` for every file in `public/`.** `master.router.addMimeList()` is missing.

**Visitors are signed out at random.** Several processes without sticky sessions, or the app restarts, see [Several processes](#several-processes). Or `regenerateInterval` is not `Infinity`, see
[Security quick start](docs/SECURITY-QUICKSTART.md#common-problems).

**The app does not stop, and is killed after the grace time.** An open connection keeps it: server-sent events, WebSockets. See `closeAllConnections()` in [server.js](#serverjs).

**Memory keeps growing.** `node --inspect=127.0.0.1:9229 server.js` and compare two heap snapshots in Chrome's DevTools. The [memory monitor](monitoring/README.md#memory-monitor) logs the growth.

## Checklist

- [ ] `NODE_ENV=production`, and `master.environmentType` follows it
- [ ] The app is not reachable around the proxy: it listens on `127.0.0.1` or in a private network
- [ ] `master.trustedProxies` names the proxy and nothing else
- [ ] The [security checklist](docs/SECURITY-QUICKSTART.md#checklist)
- [ ] Health checks and metrics are not reachable from outside
- [ ] The proxy's timeouts are longer than the app's
- [ ] `SIGTERM` stops the app before the platform kills it
- [ ] The user that runs the process may write the log file and nothing else in the app's folder
- [ ] `npm audit` is part of every build
