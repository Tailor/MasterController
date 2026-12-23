# Environment file and TLS reference

Settings of one environment are in `config/environments/env.<environment>.json`, for example `env.production.json`. The name is
`master.environmentType`. The file is read once and is available as `master.env`; it is also one of the sources of
[`master.configuration`](CONFIGURATION.md). It must be plain JSON: a comment in it makes the whole file unreadable, and `master.env` is then empty.

## `server`

```json
{
  "server": {
    "httpPort": 3000,
    "httpsPort": 443,
    "hostname": "www.example.com",
    "requestTimeout": 60000
  }
}
```

| Key | Used by |
|---|---|
| `httpPort`, `hostname`, `requestTimeout` | `master.serverSettings(master.env.server)`, which sets the socket timeout (milliseconds) and calls `listen()`. Without that call nothing reads them. |
| `hostname`, `httpsPort` | The redirect to HTTPS of [SecurityEnforcement](../security/README.md#securityenforcement): `hostname` is then the public name of the site. |
| `tls` | `master.setupServer('https')` called without credentials. |

`hostname` has two meanings here: the address to listen on, and the public name for redirects. An app that needs both calls
`server.listen(port, address)` itself.

## `server.tls`

```json
{
  "server": {
    "tls": {
      "minVersion": "TLSv1.2",
      "alpnProtocols": ["http/1.1"],
      "hsts": true,
      "hstsMaxAge": 31536000,
      "default": {
        "keyPath": "/etc/ssl/site/key.pem",
        "certPath": "/etc/ssl/site/fullchain.pem"
      },
      "sni": {
        "api.example.com": {
          "keyPath": "/etc/ssl/api/key.pem",
          "certPath": "/etc/ssl/api/fullchain.pem"
        }
      }
    }
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `default` | — | The certificate for a host name that is not under `sni`. |
| `sni` | — | More certificates by host name. The name must match exactly; `*.example.com` is not a pattern here. |
| `minVersion` | `TLSv1.3` | `TLSv1.2` also lets older clients in. |
| `ciphers` | Mozilla's "Intermediate" list | OpenSSL cipher list. |
| `honorCipherOrder` | `true` | The server's order of ciphers counts. |
| `alpnProtocols` | `["h2", "http/1.1"]` | The protocols offered to the client. **Set it to `["http/1.1"]`**, see below. |
| `hsts` | `false` | Send `Strict-Transport-Security`. Only requests that came over TLS get it. |
| `hstsMaxAge` | `31536000` (1 year) | Seconds. |
| `hstsIncludeSubDomains` | `true` | |
| `hstsPreload` | `false` | |

A certificate (`default` or an entry of `sni`) has either `keyPath` and `certPath`, or `pfxPath`. Optional: `caPath` for the chain and
`passphrase` for an encrypted key. All paths are read when the server starts; use absolute paths.

### Set `alpnProtocols`

The server speaks HTTP/1.1 only. With the default list it also offers `h2`, a browser chooses that, and the connection fails. So always set
`"alpnProtocols": ["http/1.1"]`. When you pass credentials yourself, the key is called `ALPNProtocols`:

```js
import fs from 'node:fs';
import master from 'mastercontroller';

const server = master.setupServer('https', {
  key: fs.readFileSync('/etc/ssl/site/key.pem'),
  cert: fs.readFileSync('/etc/ssl/site/fullchain.pem'),
  ALPNProtocols: ['http/1.1'],
});
```

HTTP/2 needs a proxy such as Nginx or Caddy in front, see [DEPLOYMENT.md](../DEPLOYMENT.md#nginx).

## Behaviour

- `setupServer('https')` without credentials reads `server.tls`. The key and certificate files are checked every 5 seconds; a renewed
  certificate is used for new connections without a restart.
- `setupServer('https', credentials)` uses those, and `server.tls` is ignored. Then nothing is watched, and HSTS comes from
  `master.enableHSTS({ maxAge, includeSubDomains, preload })`.
- `await master.start(server)` and `server.listen(443)` follow as with HTTP.

`master.startHttpToHttpsRedirect(80, '0.0.0.0', ['www.example.com'])` starts a second server that answers every request with `308` to the same
address on HTTPS. The list of host names is required; another host gets `400`.

## Tips

- Keep private keys readable only by the user that runs the process.
- Behind a proxy that ends TLS, use `setupServer('http')` and set
  [`master.trustedProxies`](../README.md#2-reverse-proxy-headers--no-longer-trusted-by-default), or the app takes every request for plain HTTP.
- A port below 1024 needs root or, on Linux, `CAP_NET_BIND_SERVICE`. A proxy, or a high port such as 8443, avoids that.
