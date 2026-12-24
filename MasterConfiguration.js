/**
 * MasterConfiguration — layered configuration + Options pattern, modeled on
 * ASP.NET Core's IConfiguration / IOptions<T> / IHostEnvironment.
 *
 *   ASP.NET Core                                     MasterController
 *   appsettings.json + appsettings.{Env}.json        config/appsettings.json + config/appsettings.{env}.json
 *   (existing) env.{env}.json                        config/environments/env.{env}.json  (kept — contexts/connections)
 *   user-secrets (outside the repo)                  ~/.master/usersecrets/<id>/secrets.json  (master.userSecretsId / MASTER_USER_SECRETS_ID)
 *   environment variables  A__B -> A:B               same (`__` = ':'), optional prefix filter
 *   command line --A:B=value                         same
 *   IConfiguration["Section:Key"]                    master.configuration.get('Section:Key', default)
 *   GetSection / Bind                                master.configuration.getSection('Section') / bind('Section', defaults)
 *   GetConnectionString("Default")                   master.configuration.getConnectionString('Default')
 *   IOptions<T> + ValidateDataAnnotations + ValidateOnStart
 *                                                    master.options.configure('Smtp', { schema, defaults, validate }) -> validated at master.start()
 *   IOptionsMonitor<T>.OnChange                      master.options.onChange('Smtp', cb)  (file reloadOnChange)
 *   IHostEnvironment.IsDevelopment()                 master.environment.isDevelopment / isProduction / name
 *
 * Precedence (later wins): appsettings.json < appsettings.{env}.json < env.{env}.json
 *                          < user secrets < environment variables < command line < in-memory overrides.
 * Keys are case-insensitive, ':' separated (like ASP.NET).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { logger } from './error/MasterErrorLogger.js';

// How often to look at the files with reloadOnChange
const WATCH_INTERVAL_MS = 250;

/** Differs when a file has changed, was taken away or is another one. */
function stateOf(file) {
    const stats = fs.statSync(file, { throwIfNoEntry: false });
    return stats ? [stats.mtimeMs, stats.size, stats.ino].join() : 'missing';
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isIndex = (key) => /^(0|[1-9]\d{0,5})$/.test(key);

/** `Cors__Origins__1=…` is about one element of a list: { 1: '…' } on ['a', 'b'] */
const isPartOfList = (list, v) => Array.isArray(list) && isPlainObject(v) && Object.keys(v).length > 0 && Object.keys(v).every(isIndex);
function mergeList(list, parts) {
    const out = [...list];
    for (const [index, v] of Object.entries(parts)) out[index] = mergeValue(out[index], v);
    return out;
}
function mergeValue(a, b) {
    if (isPartOfList(a, b)) return mergeList(a, b);
    return isPlainObject(a) && isPlainObject(b) ? deepMerge(a, b) : b;
}

/** Deep-merge b into a (objects merged, everything else replaced). */
function deepMerge(a, b) {
    const out = isPlainObject(a) ? { ...a } : {};
    for (const [k, v] of Object.entries(b || {})) {
        const existingKey = Object.keys(out).find(x => x.toLowerCase() === k.toLowerCase()) ?? k;
        out[existingKey] = mergeValue(out[existingKey], v);
    }
    return out;
}

/** Set a ':'-separated key into a nested object (case-insensitive on existing levels). */
function setPath(obj, key, value) {
    const parts = String(key).split(':').filter(Boolean);
    let cur = obj;
    for (let i = 0; i < parts.length; i++) {
        const raw = parts[i];
        const existing = Object.keys(cur).find(x => x.toLowerCase() === raw.toLowerCase());
        const name = existing ?? raw;
        if (i === parts.length - 1) { cur[name] = value; return; }
        if (!isPlainObject(cur[name])) cur[name] = {};
        cur = cur[name];
    }
}

/** Read a ':'-separated key from a nested object (case-insensitive). */
function getPath(obj, key) {
    if (key === undefined || key === null || key === '') return obj;
    const parts = String(key).split(':').filter(Boolean);
    let cur = obj;
    for (const raw of parts) {
        if (Array.isArray(cur) && isIndex(raw)) { cur = cur[raw]; continue; }
        if (!isPlainObject(cur)) return undefined;
        const existing = Object.keys(cur).find(x => x.toLowerCase() === raw.toLowerCase());
        if (existing === undefined) return undefined;
        cur = cur[existing];
    }
    return cur;
}

/**
 * Coerce "true"/"false"/numbers from env vars / command line (strings stay strings otherwise).
 * "01234" is no number: it is a postcode, a phone number or a password, and would lose its zero.
 */
function coerceScalar(v) {
    if (typeof v !== 'string') return v;
    const t = v.trim();
    if (/^(true|false)$/i.test(t)) return t.toLowerCase() === 'true';
    if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(t) && t.length < 16) return Number(t);
    return v;
}

export class ConfigurationRoot {
    /**
     * @param {{root?:string, environment?:string, userSecretsId?:string, envPrefix?:string, argv?:string[], reloadOnChange?:boolean}} [opts]
     */
    constructor(opts = {}) {
        this._opts = { ...opts };
        this._sources = [];          // { name, kind, path?, load: (good) => object, good? } (good: what it loaded last)
        this._data = {};
        this._listeners = new Set();
        this._watchers = [];
        this._built = false;
        this._overrides = {};
    }

    // ---- source builders (AddJsonFile / AddEnvironmentVariables / ...) ----

    addJsonFile(file, { optional = true, reloadOnChange = false } = {}) {
        const abs = path.isAbsolute(file) ? file : path.join(this._opts.root || process.cwd(), file);
        this._sources.push({ name: path.basename(abs), kind: 'json', path: abs, optional, reloadOnChange, load: (good) => this._readJson(abs, optional, good) });
        return this;
    }
    addUserSecrets(id) {
        const secretsId = id || this._opts.userSecretsId || process.env.MASTER_USER_SECRETS_ID;
        if (!secretsId) return this;
        const file = ConfigurationRoot.userSecretsPath(secretsId);
        this._sources.push({ name: `usersecrets:${secretsId}`, kind: 'secrets', path: file, optional: true, load: (good) => this._readJson(file, true, good) });
        return this;
    }
    /** Env vars: `A__B=1` -> A:B; with a prefix only `PREFIX_A__B` are read (prefix stripped). */
    addEnvironmentVariables(prefix) {
        this._sources.push({ name: prefix ? `env:${prefix}` : 'env', kind: 'env', load: () => ConfigurationRoot.fromEnvironment(process.env, prefix) });
        return this;
    }
    /** Command line: --A:B=value, --A:B value, --a-b=value (dashes -> ':' only when '--' form contains ':') */
    addCommandLine(argv) {
        this._sources.push({ name: 'argv', kind: 'argv', load: () => ConfigurationRoot.fromArgv(argv || this._opts.argv || process.argv.slice(2)) });
        return this;
    }
    addInMemory(obj, name = 'memory') {
        const data = obj && typeof obj === 'object' ? obj : {};
        this._sources.push({ name, kind: 'memory', load: () => data });
        return this;
    }

    /** The default ASP.NET-like layering for an app root + environment. */
    addDefaults() {
        const env = this._opts.environment || process.env.NODE_ENV || 'development';
        this.addJsonFile(path.join('config', 'appsettings.json'), { optional: true, reloadOnChange: !!this._opts.reloadOnChange });
        this.addJsonFile(path.join('config', `appsettings.${env}.json`), { optional: true, reloadOnChange: !!this._opts.reloadOnChange });
        this.addJsonFile(path.join('config', 'environments', `env.${env}.json`), { optional: true, reloadOnChange: !!this._opts.reloadOnChange });
        this.addUserSecrets();
        this.addEnvironmentVariables(this._opts.envPrefix);
        this.addCommandLine();
        return this;
    }

    /** (Re)load every source in order. Safe to call again (e.g. after root/environment change). */
    build() {
        let data = {};
        // Before anything is read: what changes after this is seen by the next look
        for (const src of this._sources.filter((one) => one.path && one.reloadOnChange)) {
            src.state = stateOf(src.path);
            src.seen ||= src.state !== 'missing';
        }
        for (const src of this._sources) {
            let part;
            try { part = src.good = src.load(src.good) || {}; }
            catch (err) {
                if (src.optional === false) {
                    if (this._built) this._installWatchers();   // the one that failed is another file by now, or none
                    throw err;
                }
                // An optional file may be missing. One that is there and cannot be read is a mistake: say so.
                logger.error({
                    code: 'MC_CONFIG_SOURCE_FAILED',
                    message: `${err.message}. ${src.good ? 'Its last good values stay in use.' : 'None of its values are used.'}`,
                    context: { source: src.name, path: src.path }
                });
                part = src.good || {};
            }
            data = deepMerge(data, part);
        }
        data = deepMerge(data, this._overrides);
        this._data = data;
        this._built = true;
        this._installWatchers();
        return this;
    }

    // ---- reading ----

    get(key, defaultValue) {
        if (!this._built) this.build();
        const v = getPath(this._data, key);
        return v === undefined ? defaultValue : v;
    }
    has(key) { return this.get(key) !== undefined; }
    getSection(key) { const v = this.get(key); return isPlainObject(v) ? v : (v === undefined ? {} : v); }
    /** ASP.NET GetConnectionString: ConnectionStrings:<name> */
    getConnectionString(name) { return this.get(`ConnectionStrings:${name}`); }
    /** Bind a section over defaults (ASP.NET Bind/Get<T>): returns a merged plain object. */
    bind(key, defaults = {}) { return deepMerge(defaults, this.getSection(key)); }
    /** Runtime override (highest precedence). Triggers change notifications. */
    set(key, value) { setPath(this._overrides, key, value); this.build(); this._notify(key); return this; }
    toJSON() { if (!this._built) this.build(); return this._data; }
    get sources() { return this._sources.map(s => ({ name: s.name, kind: s.kind, path: s.path })); }

    /** Re-read files/env and notify listeners (IOptionsMonitor-style). */
    reload() { this.build(); this._notify(null); return this; }
    onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); }
    _notify(key) { for (const fn of [...this._listeners]) { try { fn(this, key); } catch (_) { /* listener error */ } } }

    _installWatchers() {
        for (const w of this._watchers) { try { w.close(); } catch (_) { /* ignore */ } }
        this._watchers = [];
        const changed = () => {
            try { this.reload(); }
            catch (err) {   // a file with `optional: false`: everything stays as it was
                logger.error({ code: 'MC_CONFIG_SOURCE_FAILED', message: `${err.message}. The last good configuration stays in use.` });
            }
        };
        const watched = this._sources.filter((src) => src.kind === 'json' && src.reloadOnChange && src.seen);
        if (!watched.length) return;
        // Not with fs.watch(): it says nothing of a change that comes before it has begun, and is blind on some disks
        const timer = setInterval(() => { if (watched.some((src) => stateOf(src.path) !== src.state)) changed(); }, WATCH_INTERVAL_MS);
        timer.unref();
        this._watchers.push({ close: () => clearInterval(timer) });
    }
    close() { for (const w of this._watchers) { try { w.close(); } catch (_) { /* ignore */ } } this._watchers = []; }

    _readJson(file, optional, good) {
        // An editor or a deployment may remove or empty a file before it writes it again: that takes no values away
        const hadValues = good && Object.keys(good).length > 0;
        if (!fs.existsSync(file)) {
            if (hadValues || !optional) throw new Error(`Configuration file not found: ${file}`);
            return {};
        }
        const text = fs.readFileSync(file, 'utf8').trim();   // also the byte order mark, which JSON.parse() refuses
        if (!text) {
            if (hadValues) throw new Error(`Configuration file ${file} is empty`);
            return {};
        }
        try { return JSON.parse(text); } catch (err) { throw new Error(`Configuration file ${file} is not valid JSON: ${err.message}`, { cause: err }); }
    }

    static fromEnvironment(env, prefix) {
        const out = {};
        for (const [rawKey, value] of Object.entries(env || {})) {
            let key = rawKey;
            if (prefix) { if (!key.startsWith(prefix)) continue; key = key.slice(prefix.length); }
            if (!key.includes('__')) continue;             // only hierarchical keys (A__B) are configuration
            setPath(out, key.split('__').filter(Boolean).join(':'), coerceScalar(value));
        }
        return out;
    }
    static fromArgv(argv) {
        const out = {};
        const args = Array.isArray(argv) ? argv : [];
        for (let i = 0; i < args.length; i++) {
            const a = args[i];
            if (typeof a !== 'string' || !a.startsWith('--')) continue;
            let body = a.slice(2), value;
            const eq = body.indexOf('=');
            if (eq >= 0) { value = body.slice(eq + 1); body = body.slice(0, eq); }
            else if (i + 1 < args.length && !String(args[i + 1]).startsWith('--')) { value = args[++i]; }
            else value = 'true';
            if (!body) continue;
            setPath(out, body.replace(/__/g, ':'), coerceScalar(value));
        }
        return out;
    }
    static userSecretsPath(id) {
        const base = process.env.MASTER_USER_SECRETS_PATH || path.join(os.homedir(), '.master', 'usersecrets');
        return path.join(base, String(id).replace(/[^A-Za-z0-9._-]/g, '_'), 'secrets.json');
    }
}

// ---------------------------------------------------------------------------
// Options pattern (IOptions<T> / IOptionsMonitor<T> / ValidateOnStart)
// ---------------------------------------------------------------------------

export class OptionsManager {
    /**
     * @param {ConfigurationRoot} configuration
     * @param {(data:Object, schema:Object)=>Promise<{valid:boolean,value:Object,errors:Object}>} [validateFn] the 2.4.0 validation engine
     */
    constructor(configuration, validateFn) {
        this._configuration = configuration;
        this._validate = validateFn || null;
        this._defs = new Map();       // name -> { section, schema, defaults, validate, postConfigure }
        this._values = new Map();
        this._used = new Set();       // names that somebody has asked for: they are checked again after a change
        this._version = 0;            // counts the changes of the configuration
        this._listeners = new Map();  // name -> Set(cb)
        if (configuration && typeof configuration.onChange === 'function') {
            configuration.onChange(() => { this._invalidateAll(); });
        }
    }

    /**
     * Register an options type (ASP.NET services.Configure<T>(config.GetSection(...)) + Validate...).
     * @param {string} name       options name, also the default configuration section
     * @param {{section?:string, schema?:Object, defaults?:Object, validate?:(value)=>string|string[]|boolean|Promise, postConfigure?:(value)=>Object}} [def]
     */
    configure(name, def = {}) {
        if (!name || typeof name !== 'string') throw new TypeError('options.configure(name, definition) requires a name');
        this._defs.set(name, { section: def.section || name, schema: def.schema || null, defaults: def.defaults || {}, validate: def.validate || null, postConfigure: def.postConfigure || null });
        this._values.delete(name);
        return this;
    }

    /** Current validated value (throws if invalid — like IOptions<T>.Value with ValidateOnStart). */
    async getAsync(name) {
        if (this._values.has(name)) return this._values.get(name);
        const def = this._defs.get(name);
        if (!def) throw new Error(`options: '${name}' is not configured (call master.options.configure('${name}', {...}))`);
        this._used.add(name);
        const version = this._version;
        const read = () => (this._configuration ? this._configuration.bind(def.section, def.defaults) : { ...def.defaults });
        // What was read before a change of these options is not their value any more
        const isOutdated = () => this._defs.get(name) !== def || (version !== this._version && !isDeepStrictEqual(read(), before));
        const before = read();
        let value = read();
        const errors = [];
        if (def.schema && this._validate) {
            const r = await this._validate(value, def.schema, { allowUnknown: true });
            if (!r.valid) for (const [f, msgs] of Object.entries(r.errors)) errors.push(...msgs.map(m => `${f}: ${m}`));
            else value = { ...value, ...r.value };
        }
        if (typeof def.validate === 'function') {
            const r = await def.validate(value);
            if (r === false) errors.push(`${name} options are invalid`);
            else if (typeof r === 'string' && r) errors.push(r);
            else if (Array.isArray(r)) errors.push(...r.filter(Boolean));
        }
        if (isOutdated()) return this.getAsync(name);
        if (errors.length) {
            const err = new Error(`Options validation failed for '${name}':\n  - ${errors.join('\n  - ')}`);
            err.code = 'MC_OPTIONS_INVALID'; err.options = name; err.errors = errors;
            throw err;
        }
        if (typeof def.postConfigure === 'function') value = (await def.postConfigure(value)) || value;
        if (isOutdated()) return this.getAsync(name);
        Object.freeze(value);
        this._values.set(name, value);
        return value;
    }
    /** Synchronous read of an already-validated value (after start()); throws if not yet validated. */
    get(name) {
        if (!this._values.has(name)) {
            if (!this._defs.has(name)) throw new Error(`options: '${name}' is not configured`);
            throw new Error(`options '${name}' have not been validated yet — await master.options.getAsync('${name}') or call master.start() first`);
        }
        return this._values.get(name);
    }
    has(name) { return this._defs.has(name); }
    get names() { return [...this._defs.keys()]; }
    /** All validated values as { name: value } — injected on controllers as this.options. */
    all() { const o = {}; for (const [k, v] of this._values) o[k] = v; return o; }
    /** ValidateOnStart: validate every registered options type; throws an aggregate error. */
    async validateAll() {
        const failures = [];
        for (const name of this._defs.keys()) {
            try { await this.getAsync(name); } catch (err) { failures.push(err.message); }
        }
        if (failures.length) {
            const err = new Error(`Options validation failed at startup:\n${failures.join('\n')}`);
            err.code = 'MC_OPTIONS_INVALID'; err.failures = failures;
            throw err;
        }
        return this.all();
    }
    /** IOptionsMonitor.OnChange: called with the new value after a configuration reload. */
    onChange(name, cb) { if (!this._listeners.has(name)) this._listeners.set(name, new Set()); this._listeners.get(name).add(cb); return () => this._listeners.get(name).delete(cb); }
    _invalidateAll() {
        const version = ++this._version;
        this._values.clear();
        // Also those that were invalid until now: with this change they may be right again
        for (const name of this._used) {
            this.getAsync(name).then((v) => {
                if (version !== this._version) return;     // there was another change, which tells the listeners itself
                for (const cb of this._listeners.get(name) || []) { try { cb(v, name); } catch (_) { /* ignore */ } }
            }).catch(() => { /* surfaces on next get */ });
        }
    }
}

/** IHostEnvironment */
export function hostEnvironment(name) {
    const env = String(name || process.env.NODE_ENV || 'development');
    return Object.freeze({
        name: env,
        isDevelopment: env === 'development',
        isStaging: env === 'staging',
        isProduction: env === 'production',
        isTest: env === 'test',
        is(n) { return env === n; },
    });
}

export default ConfigurationRoot;
