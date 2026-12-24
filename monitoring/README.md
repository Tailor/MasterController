# Monitoring

How to see from outside whether an app works, how fast it answers and how much memory it needs.

- [Which part for what](#which-part-for-what)
- [Health checks](#health-checks)
- [Prometheus metrics](#prometheus-metrics)
- [Memory monitor](#memory-monitor)
- [Profiler](#profiler)
- [MasterCache and PerformanceMonitor](#mastercache-and-performancemonitor)
- [Environment variables](#environment-variables)
- [Log codes](#log-codes)
- [Troubleshooting](#troubleshooting)

**Nothing in this folder runs by itself.** The framework does not import these modules; each one does something only when your app imports it and, for the first two, adds its middleware. Everything needs
`"type": "module"` in your `package.json`, and import paths end in `.js`.

## Which part for what

| You want | Use |
|---|---|
| Probes of Kubernetes, Docker or a load balancer | `master.useHealthChecks()`, see [Health endpoints](../docs/VERSIONING_LOCALIZATION_HEALTH.md#health-endpoints-addhealthchecks--maphealthchecks) |
| Numbers over time, alerts | [`@prometheus-io/client` with a few lines of your own](#prometheus-metrics) |
| One line for each request, with status and duration | Built in, see [LOGGING.md](../docs/LOGGING.md) |
| Errors | [error/README.md](../error/README.md) |
| The time of one piece of code | [Profiler](#profiler) |
| A growing heap | [Memory monitor](#memory-monitor), then a heap snapshot |

## Health checks

For a new app use `master.useHealthChecks()`: it has separate answers for "the process lives" and "it can take requests", and notices a shutdown. `HealthCheck.js` is the older module with one address, `/_health`:

```javascript
import { HealthCheck, createDatabaseCheck, createRedisCheck } from 'mastercontroller/monitoring/HealthCheck.js';

const health = new HealthCheck({
    includeDetails: false,
    authorize: (ctx) => ctx.request.headers['x-health-key'] === process.env.HEALTH_KEY
});
health.addCheck('database', createDatabaseCheck(db));        // calls db.ping()
health.addCheck('redis', createRedisCheck(redis));           // calls redis.ping()
health.addCheck('queue', async () => ({ healthy: queue.length < 1000, details: { length: queue.length } }));

master.pipeline.use(health.middleware());
```

| Option | Default | Meaning |
|---|---|---|
| `endpoint` | `'/_health'` | |
| `includeDetails` | `true` | Adds `memory`, `cpu`, `system` and `checks` to the answer |
| `authorize` | none | `(ctx) => boolean`, or a promise of one; `false` answers `403`. |
| `timeout` | `5000` | Milliseconds for each check |
| `cacheTtl` | `5000` | The last answer is given again for so long. `0` turns that off. |
| `exposeVersion` | `false` | Adds the version of MasterController |

```json
{
    "status": "healthy",
    "uptime": 5231,
    "timestamp": "2026-12-23T14:00:00.000Z",
    "responseTime": 3
}
```

A check fails when it throws, takes too long, or returns `false` or `{ healthy: false }`.

`200` with `healthy`; `503` with `degraded` when a check fails, or when the memory that Node.js has reserved so far is 90 % full. The second reason says little: Node.js reserves more when it needs it. Do not use this address to
restart containers.

The module also exports `healthCheck`, a ready object with the default options; it leaves the details out when `NODE_ENV` is `production`. `createAPIHealthCheck(url)` asks another service. Use it with care: when that service fails,
your app is reported as failed.

## Prometheus metrics

`npm install @prometheus-io/client`, then:

```javascript
import client from '@prometheus-io/client';
import master from 'mastercontroller';

client.collectDefaultMetrics();                  // memory, CPU, event loop, garbage collection
const duration = new client.Histogram({
    name: 'http_request_duration_seconds',
    help: 'Time until the answer was sent',
    labelNames: ['method', 'route', 'status'],
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]
});

// After setupServer(), before every other middleware, SecurityEnforcement too
master.pipeline.use(async (ctx, next) => {
    const end = duration.startTimer({ method: ctx.request.method });
    ctx.response.once('finish', () => {
        end({ route: ctx.currentRoute?.routeDef?.path ?? 'none', status: ctx.response.statusCode });
    });
    await next();
});

master.pipeline.map('/_metrics', (metrics) => {
    metrics.run(async (ctx) => {
        if (ctx.request.headers.authorization !== `Bearer ${process.env.METRICS_KEY}`) {
            ctx.response.writeHead(403).end();
            return;
        }
        ctx.response.writeHead(200, { 'Content-Type': client.register.contentType });
        ctx.response.end(await client.register.metrics());
    });
});
```

The histogram contains the number of requests as well: `http_request_duration_seconds_count{method="GET",route="orders/:id",status="200"}`. The label is the route and not the address, so that `/orders/1` and `/orders/2` are one line; requests that no route
answers are `none`. Never use ids, addresses or names of people as labels: each new value is a new series in Prometheus.

Metrics of your own:

```javascript
const orders = new client.Counter({ name: 'orders_total', help: 'Orders', labelNames: ['payment'] });
orders.inc({ payment: 'card' });
```

The configuration of Prometheus and some alerts are in [DEPLOYMENT.md](../DEPLOYMENT.md#metrics).

### PrometheusExporter.js

This module of the package does the same with one line, also without `@prometheus-io/client`:

```javascript
import { PrometheusExporter } from 'mastercontroller/monitoring/PrometheusExporter.js';

const exporter = new PrometheusExporter({ authorize: (ctx) => ctx.request.headers.authorization === `Bearer ${process.env.METRICS_KEY}` });
await exporter.init();                           // uses @prometheus-io/client if it is installed
master.pipeline.use(exporter.middleware());      // serves /_metrics
```

It counts a request when its answer has been sent, with the status and the time of the answer. A client that left before there was an answer counts as `499`. Add it as the first middleware, or it does not see what an earlier one answers.

Counters and gauges of your own, with or without `@prometheus-io/client`:

```javascript
exporter.registerMetric('orders_total', 'counter', 'Orders', 0);        // name, type, help, first value
exporter.incrementCounter('orders_total', { payment: 'card' });         // labels are optional
exporter.registerMetric('queue_length', 'gauge', 'Jobs that wait', 0);
exporter.updateMetric('queue_length', 12);
```

They are written with the `prefix`: `mastercontroller_orders_total{payment="card"} 1`. Once a metric has a value with labels, the one without is not written. For a histogram use `@prometheus-io/client` as above.

Options: `endpoint` (`'/_metrics'`), `prefix` (`'mastercontroller_'`; without `@prometheus-io/client` the names that begin with `process_` do not have it), `collectDefaultMetrics` (`true`), `metricsMax` (5000 combinations), `authorize` (as in [Health checks](#health-checks)).

## Memory monitor

Takes the size of the heap at intervals and writes a warning when it is large or keeps growing:

```javascript
import { MasterMemoryMonitor } from 'mastercontroller/monitoring/MasterMemoryMonitor.js';

const memory = new MasterMemoryMonitor({ checkInterval: 60_000, leakThreshold: 100, alertThreshold: 400 });
memory.start();
master.lifetime.onStopping(() => memory.stop());        // its timer keeps the process alive otherwise
```

| Option | Default | Meaning |
|---|---|---|
| `checkInterval` | `30000` | Milliseconds |
| `alertThreshold` | `500` | MB of heap in use from which every check warns: `MC_MEMORY_HIGH` |
| `leakThreshold` | `50` | MB by which the newest five values may be above the oldest five of the last 100: `MC_MEMORY_LEAK_DETECTED` |

A cache that fills up after the start causes the second warning too: watch whether the growth stops. The warnings do not contain the numbers. `memory.printReport()` prints them to the console, and `memory.getCurrentUsage()` returns them as texts. To have them in the log
regularly:

```javascript
const log = master.createLogger('Memory');
setInterval(() => {
    const { heapUsed, rss } = process.memoryUsage();
    log.info('Heap {heapMb} MB, process {rssMb} MB', { heapMb: Math.round(heapUsed / 1e6), rssMb: Math.round(rss / 1e6) });
}, 60_000).unref();
```

To find what grows: start with `node --inspect=127.0.0.1:9229 server.js`, open `chrome://inspect`, take a heap snapshot, use the app, take a second one and compare them. Usual causes are a `Map` or array that is only added to, event listeners that are never removed, and
timers that are never cleared.

The ready object `memoryMonitor` of the module does nothing unless `MC_MEMORY_MONITOR=true` is set, and then still needs `memoryMonitor.start()`.

## Profiler

Measures parts of your code:

```javascript
import { MasterProfiler } from 'mastercontroller/monitoring/MasterProfiler.js';

const profiler = new MasterProfiler({ enabled: true });

profiler.mark('start');
await buildReport();
profiler.mark('end');
profiler.measure('report', 'start', 'end');              // milliseconds
```

Marks have no owner: two requests at once overwrite each other's `start`. In an action use `startRequest()`, which gives each call an object of its own:

```javascript
const run = profiler.startRequest('/reports/7', 'GET');
await buildReport();
profiler.endRequest(run);                                // run.duration; more than 1000 ms is a warning in the log

profiler.getSlowRequests(500);                           // the runs that took longer than 500 ms, of the last 1000
```

The profiler keeps two marks for every run and never removes them. Use it to look for something, not all the time; `profiler.reset()` empties it. For a complete picture of where the time goes, use `node --cpu-prof server.js`.

`startComponentRender()`, `endComponentRender()`, `getComponentMetrics()` and `getSlowComponents()` measure the rendering of components in the same way. A component over 100 ms counts as slow (`slowThreshold`), one over 500 ms gives a warning (`verySlowThreshold`).
`generateReport()` and `printReport()` sum everything up.

The ready object `profiler` is on when `NODE_ENV` is `development` or `MC_PROFILER_ENABLED=true` is set. With `NODE_ENV=development` it also prints a report every five minutes when there are components.

## MasterCache and PerformanceMonitor

Both were made for rendering components on the server, and nothing in the framework uses them now.

- `MasterCache.js` keeps rendered components, templates and manifests in memory. For data of your app use `master.cache`, for whole answers `master.outputCache`: [CACHING.md](../docs/CACHING.md).
  Its class `LRUCache` can be used alone: `new LRUCache({ maxSize: 100, ttl: 60_000 })` with `get`, `set`, `has`, `delete`, `clear` and `getStats`.
- `PerformanceMonitor.js` collects the times of components of one page: `monitor.startSession()`, `recordComponent(name, ms, file)`, `endSession()`. There is one session for the whole process, so it is only for a developer alone at a machine.

## Environment variables

They count only for the ready objects of the modules, not for objects that you create with `new`.

| Variable | Effect |
|---|---|
| `MC_MEMORY_MONITOR=true` | Allows `memoryMonitor.start()` |
| `MC_PROFILER_ENABLED=true` | Turns `profiler` on |
| `MC_SLOW_THRESHOLD`, `MC_VERY_SLOW_THRESHOLD` | Milliseconds for `profiler`, `100` and `500` |
| `MC_PERF_MONITOR=true` | Turns `monitor` of `PerformanceMonitor.js` on |
| `MC_CACHE_ENABLED=true` | Turns `cache` of `MasterCache.js` on; it is always on with `NODE_ENV=production` |

## Log codes

| Code | Meaning |
|---|---|
| `MC_MEMORY_HIGH`, `MC_MEMORY_LEAK_DETECTED` | [Memory monitor](#memory-monitor) |
| `MC_PERF_SLOW_REQUEST`, `MC_PERF_VERY_SLOW_COMPONENT` | [Profiler](#profiler) |
| `MC_HEALTH_MEMORY_HIGH` | The reserved memory is 90 % full, see [Health checks](#health-checks) |
| `MC_HEALTH_UNAUTHENTICATED`, `MC_METRICS_UNAUTHENTICATED` | The address is open to everybody: set `authorize` |
| `MC_PROMETHEUS_SIMPLE_MODE` | `@prometheus-io/client` is not installed |

## Troubleshooting

**`/_health` or `/_metrics` answers `404`.** The middleware was not added, or only after `master.start()`.

**The address answers `308` or `426` in production.** `SecurityEnforcement` stands before it and wants HTTPS. Add health checks and metrics first, as in [DEPLOYMENT.md](../DEPLOYMENT.md#serverjs).

**Prometheus shows the target as down.** Ask the address yourself with the same header: `curl -i -H "Authorization: Bearer $METRICS_KEY" http://10.0.1.10:3000/_metrics`. Prometheus sends it when `authorization: { credentials: … }` is in its configuration.

**The numbers jump between requests.** Several processes answer in turn. Prometheus must ask each one directly.

**The process does not end.** A memory monitor is running: call `stop()`, or stop the app with `master.useGracefulShutdown()`.
