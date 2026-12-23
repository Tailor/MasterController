# Hosted services, background work & host lifetime (v2.6.0)

ASP.NET Core's generic host for MasterController: hosted services start with the app and stop in reverse on shutdown, `BackgroundService` for long-running loops, a `PeriodicTimer`-style service with a DI scope per run, a background task queue, `IHostApplicationLifetime` events and graceful SIGTERM/SIGINT handling.

| ASP.NET Core | MasterController |
|---|---|
| `services.AddHostedService<T>()` | `master.addHostedService(Class \| instance, { name })` |
| `IHostedService.StartAsync/StopAsync` | `start(signal)` / `stop()` — started in registration order at `master.start()`, stopped in **reverse** |
| `BackgroundService.ExecuteAsync(token)` | `class Worker extends BackgroundService { async executeAsync(signal) {…} }` |
| `BackgroundServiceExceptionBehavior.StopHost` | default — an unhandled exception stops the host; `this.exceptionBehavior = 'ignore'` to opt out |
| `PeriodicTimer` loop + `CreateScope()` per run | `master.addPeriodicService('cleanup', 60_000, async (scope, signal) => { await scope.db.… })` |
| `IBackgroundTaskQueue` + queued hosted service | `master.backgroundQueue.enqueue(async (scope, signal) => …)` (`master.backgroundQueueConcurrency`, default 1) |
| `IHostApplicationLifetime` | `master.lifetime.onStarted / onStopping / onStopped`, `lifetime.stoppingSignal`, `lifetime.isStopping` |
| `HostOptions.ShutdownTimeout` (30 s) | `master.shutdownTimeoutMs` |
| `IHost.StopAsync` / SIGTERM | `await master.stop()`; `master.useGracefulShutdown()` installs SIGTERM/SIGINT → stop → exit |

```js
import master, { BackgroundService } from 'mastercontroller';

class OutboxDispatcher extends BackgroundService {
  async executeAsync(signal) {
    while (!signal.aborted) {
      await this.useScope(async (scope) => {                 // scoped MasterRecord context per batch (like EF's DbContext)
        const batch = await scope.db.Outbox.where('o => o.sentAt == $$', null).take(50).toList();
        for (const msg of batch) { await send(msg); msg.sentAt = new Date().toISOString(); }
        await scope.db.saveChanges();
      });
      await this.delay(2000, signal);                          // wakes immediately on shutdown
    }
  }
}

const server = master.setupServer('http');
master.addScoped('db', AppContext);
master.addHostedService(OutboxDispatcher);
master.addPeriodicService('session-cleanup', 15 * 60_000, async (scope) => { await scope.db.Session.where('s => s.expiresAt < $$', Date.now()).executeDelete(); }, { runOnStart: true });
master.lifetime.onStopping(() => console.log('draining…'));
master.useGracefulShutdown();                                  // SIGTERM/SIGINT -> master.stop() -> exit 0

await master.start(server);                                    // options validated, hosted services started (a failing start aborts the boot)
server.listen(3001);                                           // ApplicationStarted fires when listening

// anywhere in a request: do not await it, or the visitor waits until the job has ended
master.backgroundQueue.enqueue(async (scope) => { await scope.mailer.sendWelcome(userId); })
  .catch((err) => log.error('welcome mail failed', err));
```

(`AppContext`, `send`, `mailer` and `log` belong to the app. `log` is a [category logger](LOGGING.md): `master.createLogger('Mail')`.)

## The background queue

- `enqueue()` returns a promise with the job's result. It rejects with the job's error, so always add a `.catch()`.
- One job runs at a time. Set `master.backgroundQueueConcurrency` before the first use of `master.backgroundQueue` for more.
- At most 10,000 jobs wait. One more, and `enqueue()` throws.
- The queue is in memory only. A job that still waits when the app stops is not run, and its promise never settles. Keep work that
  must not be lost in a table, as `OutboxDispatcher` above does.

## Shutdown sequence

`master.stop()` (or SIGTERM with `useGracefulShutdown()`):

1. `lifetime.stoppingSignal` aborts, then the `onStopping` handlers run, one after another. Each is awaited.
2. `server.close()`: no new connections, idle keep-alive connections are closed, running requests may finish.
3. Hosted services `stop()` in reverse order. All of them together get `shutdownTimeoutMs` (30 seconds), counted from here.
4. The `onStopped` handlers.

`stop()` may be called more than once; it runs once.

**Step 2 has no time limit.** `shutdownTimeoutMs` covers step 3 only. A connection that stays open (server-sent events, a WebSocket,
a very slow request) keeps `stop()` waiting. End such connections yourself in `onStopping`; as a last resort close everything there:

```js
master.lifetime.onStopping(() => {
  setTimeout(() => master.server.closeAllConnections(), 20_000).unref();
});
```

**Behind a load balancer.** New connections are refused as soon as step 2 begins. To let the load balancer see the failing readiness
check first ([Health endpoints](VERSIONING_LOCALIZATION_HEALTH.md#health-endpoints-addhealthchecks--maphealthchecks)), wait in an
`onStopping` handler for longer than its check interval:

```js
if (process.env.NODE_ENV === 'production') master.lifetime.onStopping(() => new Promise((resolve) => setTimeout(resolve, 10_000)));
```

`master.useGracefulShutdown({ signals: ['SIGTERM', 'SIGINT'], exit: true, exitCode: 0 })` shows the defaults.

## Semantics worth knowing

- `start()` of a `BackgroundService` **does not await** `executeAsync` (ASP.NET behavior): the host keeps booting; honor `signal` to stop promptly.
- `addPeriodicService(name, everyMs, run, options)` logs a failing run and keeps going. Options: `runOnStart`, `jitterMs`, and
  `exceptionBehavior: 'stopHost'` to stop the host instead.
- Queue jobs get their own DI scope; a failing job never stops the host.
- A hosted service added after `start()` is started immediately.
