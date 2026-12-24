/** The configuration and the options when values change, come from the environment or belong to a list. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { logged } from './helpers.js';
import { ConfigurationRoot, OptionsManager } from '../MasterConfiguration.js';
import { validate as validateModel } from '../security/MasterModelBinding.js';

const inMemory = (data) => new ConfigurationRoot().addInMemory(data).build();

test('options are valid again when the configuration is, and onChange() hears of it', async () => {
    const configuration = inMemory({ Smtp: { port: 25 } });
    const options = new OptionsManager(configuration, validateModel);
    options.configure('Smtp', { schema: { port: { type: 'integer', max: 100 } } });
    const heard = [];
    options.onChange('Smtp', (value) => heard.push(value.port));
    await options.validateAll();
    configuration.set('Smtp:port', 5000);
    await sleep(5);
    assert.throws(() => options.get('Smtp'));
    configuration.set('Smtp:port', 30);
    await sleep(5);
    assert.equal(options.get('Smtp').port, 30);
    assert.equal(options.all().Smtp.port, 30);
    assert.deepEqual(heard, [30]);
});

test('a slow check of an old value does not win over the new one', async () => {
    const configuration = inMemory({ Api: { url: 'a' } });
    const options = new OptionsManager(configuration);
    options.configure('Api', { validate: async (value) => { await sleep(value.url === 'slow' ? 40 : 1); } });
    const heard = [];
    options.onChange('Api', (value) => heard.push(value.url));
    await options.validateAll();
    configuration.set('Api:url', 'slow');
    const asked = options.getAsync('Api');
    configuration.set('Api:url', 'new');
    await sleep(80);
    assert.equal(options.get('Api').url, 'new');
    assert.equal((await asked).url, 'new', 'who asked before the change gets what is true now');
    assert.deepEqual(heard, ['new']);
});

test('a number of the environment that begins with 0 stays the text that it is', () => {
    const read = (value) => ConfigurationRoot.fromEnvironment({ A__B: value }).A.B;
    assert.equal(read('01234'), '01234');
    assert.equal(read('007'), '007');
    for (const [text, value] of [['42', 42], ['0', 0], ['0.5', 0.5], ['-3', -3], ['1.50', 1.5], ['true', true]]) assert.equal(read(text), value);
    assert.equal(ConfigurationRoot.fromArgv(['--a:b=0800']).a.b, '0800');
});

test('one element of a list can be replaced, and read', () => {
    const configuration = inMemory({ Cors: { origins: ['https://a.example', 'https://b.example'] }, Servers: [{ host: 'one', port: 1 }] });
    configuration.addInMemory(ConfigurationRoot.fromEnvironment({ Cors__Origins__1: 'https://c.example', Cors__origins__2: 'https://d.example', Servers__0__Host: 'two' })).build();
    assert.deepEqual(configuration.get('Cors:origins'), ['https://a.example', 'https://c.example', 'https://d.example']);
    assert.equal(configuration.get('Cors:origins:0'), 'https://a.example');
    assert.equal(configuration.get('Cors:origins:7', 'none'), 'none');
    assert.equal(configuration.get('Cors:origins:length', 'none'), 'none');
    assert.deepEqual(configuration.get('Servers'), [{ host: 'two', port: 1 }]);
    assert.equal(configuration.get('Servers:0:host'), 'two');
    configuration.set('Cors:origins', ['https://only.example']);
    assert.deepEqual(configuration.get('Cors:origins'), ['https://only.example']);
});

test('a file that an editor of Windows has saved is read', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-config-'));
    try {
        fs.writeFileSync(path.join(folder, 'settings.json'), '\uFEFF{ "Smtp": { "host": "mail" } }');
        logged.length = 0;
        assert.equal(new ConfigurationRoot({ root: folder }).addJsonFile('settings.json').build().get('Smtp:host'), 'mail');
        assert.deepEqual(logged.filter((entry) => entry.code === 'MC_CONFIG_SOURCE_FAILED'), []);
    } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});
