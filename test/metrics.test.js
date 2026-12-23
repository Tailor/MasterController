/**
 * 2.15.0: metrics of the app's own, added with registerMetric() of the PrometheusExporter.
 *
 *  - they are in the answer with prom-client as well
 *  - labels are written as Prometheus reads them, each set of labels once
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './helpers.js';
import { PrometheusExporter } from '../monitoring/PrometheusExporter.js';

for (const promClient of [false, true]) {
    test(`registerMetric() ${promClient ? 'with' : 'without'} prom-client`, async () => {
        const metrics = new PrometheusExporter({ prefix: 'shop_', authorize: () => true });
        if (promClient) assert.equal(await metrics.init(), true, 'prom-client is an optional dependency of this repository');

        metrics.registerMetric('queue_length', 'gauge', 'Jobs that wait', 3);
        metrics.registerMetric('orders_total', 'counter', 'Orders', 0);
        metrics.incrementCounter('orders_total', { payment: 'card', country: 'de' });
        metrics.incrementCounter('orders_total', { country: 'de', payment: 'card' });
        metrics.updateMetric('orders_total', 7, { payment: 'say "cash"\\\nplease', country: 'at' });
        metrics.registerMetric('stock', 'gauge', 'Stock\nby place', 12, { place: 'north' });
        metrics.updateMetric('stock', 4, { place: 'south' });

        const { client } = await boot((m) => { m.pipeline.use(metrics.middleware()); });
        const { status, text } = await client.get('/_metrics');
        await client.close();
        assert.equal(status, 200);

        const lines = text.split('\n');
        const about = (name) => lines.filter((line) => line.includes(`shop_${name}`));
        assert.deepEqual(about('queue_length'), ['# HELP shop_queue_length Jobs that wait', '# TYPE shop_queue_length gauge', 'shop_queue_length 3']);
        assert.deepEqual(about('orders_total'), [
            '# HELP shop_orders_total Orders',
            '# TYPE shop_orders_total counter',
            'shop_orders_total{country="de",payment="card"} 2',
            'shop_orders_total{country="at",payment="say \\"cash\\"\\\\\\nplease"} 7',
        ]);
        assert.deepEqual(about('stock'), [
            '# HELP shop_stock Stock\\nby place',
            '# TYPE shop_stock gauge',
            'shop_stock{place="north"} 12',
            'shop_stock{place="south"} 4',
        ]);
        assert.ok(text.endsWith('\n'), 'Prometheus wants a line break at the end');
        assert.ok(about(promClient ? 'process_cpu_seconds_total' : 'http_requests').length || text.includes('http_requests_total'), 'the metrics of the exporter are still there');
    });
}
