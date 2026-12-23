# Example: Hello World

The smallest MasterController application: one route, one controller, one JSON response. Needs Node.js 22.12 or newer.

## Run it

From this folder:

```bash
npm install
node server.js
```

Then visit http://127.0.0.1:3456/ (`PORT=4000 node server.js` uses another port). You should see:

```json
{ "message": "Hello from MasterController v2.0 (ESM)!" }
```

`package.json` takes `mastercontroller` from the repository this example lies in (`file:../..`). In an app of your own, use
`npm install mastercontroller` instead.

## What this demonstrates

- **ES modules only**: `package.json` has `"type": "module"`, every file uses `import`/`export`.
- **One shared instance**: `import master from 'mastercontroller'` gives you the framework instance.
- **The order at startup**: `master.root` and `master.environmentType` first, then `setupServer()`, `await startMVC()`,
  `await start()`, `listen()`. `startMVC()` and `start()` are async because they import your files.
- **Controllers are loaded once**: `master.startMVC('app')` imports `app/routes.js` and everything in `app/controllers/` before the
  server accepts requests. An error in a controller file shows at startup, not at the first request.
- **No `__dirname`**: ES modules do not have it. `server.js` uses `dirname(fileURLToPath(import.meta.url))`; `import.meta.dirname` is
  the shorter form in Node.js 22.

## Files

- `server.js` — entry point
- `app/routes.js` — route definitions (loaded by `startMVC`)
- `app/controllers/api/helloController.js` — controller class
- `config/environments/env.development.json` — settings of the `development` environment, available as `master.env`. `server.js` does not use
  its `httpPort`: the port comes from `PORT`.
- `package.json` — `"type": "module"`, links the framework with `file:`

Next: the [main README](../../README.md), or an app without controllers in [Minimal APIs](../../docs/MINIMAL_APIS_AND_TESTING.md).
