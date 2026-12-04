import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ensureCompressionProxy } from './recovery-registration.mjs';

async function homeFor(context) {
    const home = await mkdtemp(join(tmpdir(), 'magpie-bili-start-'));
    context.after(() => rm(home, { force: true, recursive: true }));
    return { home, env: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, 'config') } };
}

async function listen(handle) {
    const server = createServer(handle);
    await new Promise((accept) => server.listen(0, '127.0.0.1', accept));
    return {
        origin: 'http://127.0.0.1:' + server.address().port,
        close: () => new Promise((accept) => server.close(accept)),
    };
}

async function freeOrigin() {
    const listener = await listen();
    await listener.close();
    return listener.origin;
}

const ready = { ok: true, version: '0.1.218', instanceId: randomUUID(), pid: process.pid };
const unused = () => assert.fail('a shared or occupied listener must never resolve a bundled CLI');

test('复用已运行及启动中的共享代理，保留原进程', async (context) => {
    const directories = await homeFor(context);
    let probes = 0;
    const listener = await listen((request, response) => {
        assert.equal(request.url, '/__bili/health');
        probes++;
        response.writeHead(probes === 1 ? 503 : 200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(probes === 1 ? { ok: false, reason: 'starting' } : ready));
    });
    context.after(listener.close);
    const options = { ...directories, origin: listener.origin, resolveCli: unused, pollMs: 5 };
    const expected = { origin: listener.origin, started: false };
    assert.deepEqual(await ensureCompressionProxy(options), expected);
    assert.deepEqual(await ensureCompressionProxy(options), expected);
    assert.equal(probes, 3);
});

test('陌生监听器与 Bili 自报启动失败给出不同结果', async (context) => {
    const directories = await homeFor(context);
    let failure = false;
    const listener = await listen((_request, response) => {
        response.writeHead(failure ? 503 : 200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(failure ? { ok: false, bili: true, status: 'startup-failed' } : { ok: true }));
    });
    context.after(listener.close);
    const options = { ...directories, origin: listener.origin, resolveCli: unused };
    await assert.rejects(ensureCompressionProxy(options), { code: 'proxy_port_occupied' });
    failure = true;
    await assert.rejects(ensureCompressionProxy(options), { code: 'proxy_start_failed' });
});

test('不同监听配置阻止启动，明确的环境地址优先于命名配置', async (context) => {
    const { env, home } = await homeFor(context);
    const directory = join(env.XDG_CONFIG_HOME, 'billion-context');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'named.json'), '{"host":"0.0.0.0","port":777}');
    env.BILI_CONFIG_FILE = 'named';
    let probes = 0;
    const listener = await listen((_request, response) => {
        probes++;
        response.end(JSON.stringify(ready));
    });
    context.after(listener.close);
    const options = { env, home, origin: listener.origin, resolveCli: unused };
    await assert.rejects(ensureCompressionProxy(options), { code: 'proxy_address_mismatch' });
    assert.equal(probes, 0);

    env.ACP_HOST = 'localhost';
    env.ACP_PORT = new URL(listener.origin).port;
    assert.equal((await ensureCompressionProxy(options)).started, false);
    assert.equal(probes, 1);
});

test('配置文件错误或未找到指定命名配置会给出配置提示', async (context) => {
    const { env, home } = await homeFor(context);
    const directory = join(env.XDG_CONFIG_HOME, 'billion-context');
    const origin = await freeOrigin();
    env.BILI_CONFIG_FILE = 'missing';
    await assert.rejects(ensureCompressionProxy({ env, home, origin, resolveCli: unused }), {
        code: 'proxy_config_unreadable',
    });
    env.BILI_CONFIG_FILE = join(home, 'missing-explicit.json');
    await assert.rejects(ensureCompressionProxy({ env, home, origin, resolveCli: unused }), {
        code: 'proxy_config_unreadable',
    });
    env.BILI_CONFIG_FILE = 'missing';
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'missing.json'), '{"port": ');
    await assert.rejects(ensureCompressionProxy({ env, home, origin, resolveCli: unused }), {
        code: 'proxy_config_unreadable',
    });
});

test('等待外部实例完成启动有期限且始终不会另开进程', async (context) => {
    const directories = await homeFor(context);
    const listener = await listen((_request, response) => {
        response.writeHead(503);
        response.end(JSON.stringify({ ok: false, reason: 'starting' }));
    });
    context.after(listener.close);
    await assert.rejects(ensureCompressionProxy({
        ...directories, origin: listener.origin, timeoutMs: 200, pollMs: 12, resolveCli: unused,
    }), { code: 'proxy_start_failed' });
});

test('端口接受连接但没有健康响应时保留原监听进程', async (context) => {
    const directories = await homeFor(context);
    const listener = await listen(() => {});
    context.after(listener.close);
    await assert.rejects(ensureCompressionProxy({
        ...directories, origin: listener.origin, probeTimeoutMs: 120, timeoutMs: 600, resolveCli: unused,
    }), { code: 'proxy_port_occupied' });
});

test('空闲端口缺少固定版本依赖时返回依赖提示', async (context) => {
    const directories = await homeFor(context);
    const origin = await freeOrigin();
    let resolutions = 0;
    await assert.rejects(ensureCompressionProxy({
        ...directories, origin,
        resolveCli() {
            resolutions++;
            throw new Error('fixture: missing package');
        },
    }), { code: 'proxy_dependency_missing' });
    assert.equal(resolutions, 1);
});

test('Bun 无法运行依赖入口时报告启动失败并允许后续重试', { skip: !process.versions.bun }, async (context) => {
    const directories = await homeFor(context);
    const origin = await freeOrigin();
    const cli = join(directories.home, 'failed-cli.mjs');
    await writeFile(cli, 'process.exit(2);\n');
    const options = { ...directories, origin, resolveCli: () => cli, pollMs: 15, timeoutMs: 2500 };
    await assert.rejects(ensureCompressionProxy(options), { code: 'proxy_start_failed' });
    await assert.rejects(ensureCompressionProxy(options), { code: 'proxy_start_failed' });
});

test('启动超时仅终止本次创建的卡死进程，重试可重新启动', { skip: !process.versions.bun }, async (context) => {
    const { env, home } = await homeFor(context);
    const origin = await freeOrigin();
    const cli = join(home, 'hang.mjs');
    env.FIXTURE_RECORD = join(home, 'pids.txt');
    await writeFile(cli, [
        "import { appendFileSync } from 'node:fs';",
        "appendFileSync(process.env.FIXTURE_RECORD, process.pid + '\\n');",
        'setTimeout(() => process.exit(), 10_000);',
    ].join('\n'));
    const options = { env, home, origin, resolveCli: () => cli, timeoutMs: 850, pollMs: 25 };
    for (let attempt = 1; attempt <= 2; attempt++) {
        await assert.rejects(ensureCompressionProxy(options), { code: 'proxy_start_failed' });
        const pids = (await readFile(env.FIXTURE_RECORD, 'utf8')).trim().split('\n').map(Number);
        assert.equal(pids.length, attempt);
        assert.throws(() => process.kill(pids.at(-1), 0), { code: 'ESRCH' });
    }
});

test('并发启用只从宿主 Bun 启动一个独立子进程并核验其身份', { skip: !process.versions.bun }, async (context) => {
    const { env, home } = await homeFor(context);
    const origin = await freeOrigin();
    const secret = randomUUID();
    const cli = join(home, 'cli.mjs');
    const record = join(home, 'spawn.json');
    Object.assign(env, {
        FIXTURE_SECRET: secret, FIXTURE_RECORD: record, BILI_PARENT_PID: '1234567', BILI_LAUNCH_TOKEN: 'inherited',
        BILI_LAUNCHER_LANE: 'nested', BILI_UPGRADE_REPLACEMENT: '1',
    });
    await writeFile(cli, [
        "import { createServer } from 'node:http';",
        "import { writeFileSync } from 'node:fs';",
        "import { randomUUID } from 'node:crypto';",
        'const args = process.argv.slice(2);',
        'const env = process.env;',
        "writeFileSync(env.FIXTURE_RECORD, JSON.stringify({args, strict: env.BILI_STRICT_PORT,",
        "    advise: env.BILI_ADVISORY_CHECK, restart: env.ACP_AUTO_RESTART_ON_UPDATE,",
        "    parent: env.BILI_PARENT_PID, token: env.BILI_LAUNCH_TOKEN, lane: env.BILI_LAUNCHER_LANE,",
        "    upgrade: env.BILI_UPGRADE_REPLACEMENT}));",
        "const health = JSON.stringify({ok: true, version: '0.1.218', instanceId: randomUUID(), pid: process.pid});",
        'const server = createServer((request, response) => {',
        "    if (request.url === '/stop' && request.headers['x-fixture'] === env.FIXTURE_SECRET) {",
        '        response.end();',
        '        server.close();',
        '        return;',
        '    }',
        '    response.end(health);',
        '});',
        "server.listen(Number(args[args.indexOf('--port') + 1]), '127.0.0.1');",
        'setTimeout(() => process.exit(), 8000).unref();',
    ].join('\n'));
    context.after(() => fetch(origin + '/stop', { headers: { 'x-fixture': secret } }).catch(() => {}));
    let resolutions = 0;
    const options = {
        env, home, origin, pollMs: 15, timeoutMs: 5000,
        resolveCli() {
            resolutions++;
            return cli;
        },
    };

    const results = await Promise.all([ensureCompressionProxy(options), ensureCompressionProxy(options)]);
    assert.equal(resolutions, 1);
    assert.deepEqual(results, [{ origin, started: true }, { origin, started: true }]);
    assert.equal((await ensureCompressionProxy(options)).started, false);
    assert.deepEqual(JSON.parse(await readFile(record, 'utf8')), {
        args: ['--host', '127.0.0.1', '--port', new URL(origin).port, '--no-auto-update'],
        strict: '1', advise: '0', restart: '0',
    });
});
