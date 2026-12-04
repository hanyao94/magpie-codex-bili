import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPanelController } from './panel-controller.mjs';
import { createFixedState } from './fixed-state.mjs';
import { createRouteConfig, FIXED_PREFIX, MAGPIE_ORIGIN } from './route-config.mjs';

const login = '/backend-api/codex';
const fixedLogin = FIXED_PREFIX + login;
const localLogin = MAGPIE_ORIGIN + login;
const provider = 'model_providers.magpie';
const offlineFetch = async () => new Response(null, { status: 404 });

async function fixture(t, original) {
    const home = await mkdtemp(join(tmpdir(), 'bili-first-install-'));
    const configDir = join(home, '.codex');
    const configFile = join(configDir, 'config.toml');
    const env = { CODEX_HOME: configDir, LOCALAPPDATA: join(home, 'local') };
    const backups = join(env.LOCALAPPDATA, 'CodexBiliMagpieRoute', 'backups');
    const directories = { env, home, platform: 'win32' };
    const live = { billionContext: false, magpie: true, fullPath: false };
    const health = async () => ({ ...live });
    const bili = { async sessionsForCheckpoint() { return []; } };
    const state = await createFixedState({ directories, bili, fetcher: offlineFetch, health });
    const control = { starts: 0, checks: 0, logins: [] };
    if (original !== undefined) {
        await mkdir(configDir, { recursive: true });
        await writeFile(configFile, original);
    }
    t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const controller = createPanelController({
        ...directories, bili, fetcher: offlineFetch, health, fixedRouter: { state },
        async setLogin(enable) {
            control.logins.push(enable);
            await control.register?.(enable);
        },
        async prepareProxy() {
            control.checks++;
            await control.prepare?.();
            if (!live.billionContext) {
                control.starts++;
                live.billionContext = true;
                live.fullPath = true;
            }
        },
    });
    return { home, configDir, configFile, backups, directories, control, state, live,
        config: createRouteConfig({ ...directories, fetcher: offlineFetch }),
        read: () => controller.request('/api/status'),
        click: (generation) => controller.request('/api/connect', 'POST', undefined, generation),
        direct: () => controller.request('/api/disconnect', 'POST'),
        undo: () => controller.request('/api/rollback', 'POST'),
    };
}

test('one click from an absent home writes only a login route, shares concurrent clicks and restores absence', async (t) => {
    const f = await fixture(t);
    const before = await f.read();
    assert.deepEqual(before.migration.missing, ['config.toml', 'openai_base_url']);
    assert.equal(before.migration.state, 'available');
    assert.equal(before.migration.canEnable, true);
    await assert.rejects(readdir(f.configDir), { code: 'ENOENT' });
    await assert.rejects(readdir(f.backups), { code: 'ENOENT' });
    assert.equal(f.control.checks, 0);

    const [first, second] = await Promise.all([f.click(0), f.click(0)]);
    assert.deepEqual(first, second);
    assert.equal(first.gateway.generation, 1);
    assert.equal(first.gateway.activeMode, null);
    assert.equal(f.control.checks, 1);
    assert.equal(f.control.starts, 1);
    assert.deepEqual(f.control.logins, [true]);
    assert.deepEqual(Bun.TOML.parse(await readFile(f.configFile, 'utf8')), { openai_base_url: fixedLogin });
    const receipt = JSON.parse(await readFile(join(f.backups, 'fixed-entry.json')));
    assert.equal(receipt.existed, false);
    assert.equal(receipt.before, null);
    assert.equal(receipt.file, null);
    assert.match(receipt.after, /^[a-f0-9]{64}$/);

    const installed = await f.read();
    assert.equal(installed.routes.length, 1);
    assert.equal(installed.migration.canRollback, true);
    await assert.rejects(f.click(0), { code: 'gateway_generation_changed' });
    assert.equal(f.control.checks, 1);
    assert.equal((await f.click(1)).changed, false);
    assert.equal(f.control.starts, 1);
    assert.deepEqual(await readdir(f.backups), ['fixed-entry.json']);
    await f.direct();
    assert.equal((await f.undo()).changed, true);
    assert.equal((await f.undo()).changed, false);
    await assert.rejects(readFile(f.configFile), { code: 'ENOENT' });
});

test('only applicable routes are changed across official, partial, inline, dotted and explicit provider layouts', async (t) => {
    const note = '# example ' + localLogin;
    const quoted = '[ "model_providers" . \'magpie\' ]   # selected table';
    const cases = [
        [note + '\r\nmodel = "existing"\r\n', null],
        ['\uFEFF' + note + '\r\nopenai_base_url = "' + localLogin + '" # live\r\n[projects.test]\r\ntrusted = true\r\n', null],
        ['[model_providers.magpie]\nbase_url = "' + MAGPIE_ORIGIN + '/v1"\n', 'existing'],
        ['model_provider = "magpie"\n' + quoted + '\r\nname = "custom" # keep\r\n', 'existing'],
        ['model_provider = "magpie"\nmodel_providers.magpie.name = "custom"\n', 'existing'],
        ['model_provider = "magpie"\nmodel_providers = { magpie = { name = "custom" } }\n', 'existing'],
        ['model_provider = "magpie"\nmodel = "chosen"\n[projects.test]\ntrusted = true\n', 'official'],
        ['model_provider = "magpie"\nmodel_providers = { other = { name = "keep" } }\n', 'official'],
        ['profile_notes = """\n' + quoted + '\nbase_url = \'' + MAGPIE_ORIGIN + '/v1\'\n"""\n'
            + quoted + '\nexperimental_bearer_token = "fixture-existing"\n', 'existing'],
    ];
    for (const [source, kind] of cases) {
        const f = await fixture(t, source);
        await f.click(0);
        const changed = await readFile(f.configFile, 'utf8');
        const parsed = Bun.TOML.parse(changed.replace(/^\uFEFF/, ''));
        const previous = Bun.TOML.parse(source.replace(/^\uFEFF/, ''));
        assert.equal(parsed.openai_base_url, fixedLogin);
        assert.equal(parsed.model, previous.model);
        assert.equal(parsed.model_provider, previous.model_provider);
        assert.deepEqual(parsed.projects, previous.projects);
        assert.equal(parsed.profile_notes, previous.profile_notes);
        const table = parsed.model_providers?.magpie;
        if (kind === 'official') {
            assert.deepEqual(table, { name: 'magpie', wire_api: 'responses', base_url: FIXED_PREFIX + '/v1',
                experimental_bearer_token: 'magpie', http_headers: { 'x-openai-actor-authorization': 'magpie' } });
        } else if (kind === 'existing') {
            assert.deepEqual(table, { ...previous.model_providers.magpie, base_url: FIXED_PREFIX + '/v1' });
        } else {
            assert.equal(table, undefined);
        }
        if (source.includes(note)) {
            assert.ok(changed.includes(note));
        }
        if (source.startsWith('\uFEFF')) {
            assert.equal(changed[0], '\uFEFF');
        }
        const backups = await readdir(f.backups);
        assert.equal(backups.length, 2);
        assert.equal((await f.click(1)).changed, false);
        assert.deepEqual(await readdir(f.backups), backups);
        await f.direct();
        await f.undo();
        assert.deepEqual(await readFile(f.configFile), Buffer.from(source));
    }
});

test('blocked configurations identify a safe field and leave each input byte and proxy untouched', async (t) => {
    const hidden = 'private-fixture';
    for (const [source, reason, field, profileFile] of [
        ['openai_base_url = "https://user:' + hidden + '@example.invalid/key"\n', 'route_custom_address', 'openai_base_url'],
        ['[model_providers.magpie]\nbase_url="https://example.invalid/' + hidden + '"', 'route_custom_address', provider + '.base_url'],
        ['model_provider = "' + hidden + '"', 'route_third_party_provider', 'model_provider'],
        ['profile = "' + hidden + '"', 'route_active_profile', 'profile'],
        ['model = "keep"\n', 'route_active_profile', 'magpie.config.toml', true],
        ['broken = [' + hidden, 'route_toml_invalid', 'config.toml'],
        [Buffer.from([0xff, 0x66]), 'route_toml_invalid', 'config.toml'],
    ]) {
        const f = await fixture(t, source);
        if (profileFile) {
            await writeFile(join(f.configDir, 'magpie.config.toml'), 'model_provider = "magpie"');
        }
        const status = await f.read();
        assert.equal(status.migration.state, 'conflict');
        assert.equal(status.migration.canEnable, false);
        assert.equal(status.migration.reason, reason);
        assert.equal(status.migration.field, field);
        assert.equal(JSON.stringify(status).includes(hidden), false);
        await assert.rejects(f.click(0), { code: 'route_conflict' });
        assert.deepEqual(await readFile(f.configFile), Buffer.from(source));
        await assert.rejects(readdir(f.backups), { code: 'ENOENT' });
        assert.equal(f.control.checks, 0);
        assert.deepEqual(f.control.logins, []);
    }
});

test('an editor during preparation or registration wins, mode and generation are restored, and retry succeeds', async (t) => {
    for (const stage of ['prepare', 'register']) {
        const f = await fixture(t, 'model = "before"\n');
        const edited = 'model = "edited-concurrently"\n';
        f.control[stage] = async (enable) => {
            if (enable !== false) {
                await writeFile(f.configFile, edited);
            }
        };
        await assert.rejects(f.click(0), { code: 'route_conflict' });
        assert.equal(await readFile(f.configFile, 'utf8'), edited);
        assert.equal(f.state.status().mode, 'direct');
        assert.equal(f.state.status().generation, 0);
        assert.deepEqual(f.control.logins, stage === 'prepare' ? [] : [true, false]);
        await assert.rejects(readdir(f.backups), { code: 'ENOENT' });
        f.control[stage] = undefined;
        assert.equal((await f.click(0)).gateway.generation, 1);
        await f.direct();
        await f.undo();
        assert.equal(await readFile(f.configFile, 'utf8'), edited);
    }
});

test('blocked storage and an unavailable forwarding chain retain the original and allow retry', async (t) => {
    const f = await fixture(t, '');
    await mkdir(join(f.backups, '..'), { recursive: true });
    await writeFile(f.backups, 'occupied by fixture');
    await assert.rejects(f.click(0), { code: 'route_write_failed' });
    assert.equal(f.state.status().generation, 0);
    assert.equal(await readFile(f.configFile, 'utf8'), '');
    await rm(f.backups);
    f.live.fullPath = false;
    await assert.rejects(f.click(0), { code: 'chain_unavailable' });
    assert.equal(f.state.status().generation, 0);
    f.live.fullPath = true;
    await f.click(0);
    f.live.billionContext = false;
    f.live.fullPath = false;
    const recovered = await f.click(1);
    assert.equal(recovered.changed, false);
    assert.equal(recovered.gateway.generation, 1);
    assert.equal(f.control.starts, 2);
    await f.direct();
    const adopted = await readFile(f.configFile);
    await writeFile(f.configFile, Buffer.concat([adopted, Buffer.from('# after install\n')]));
    await assert.rejects(f.undo(), { code: 'route_conflict' });
    assert.equal((await f.read()).migration.canRollback, false);
});

test('missing explicit Magpie definition defers to native account wiring and keeps credentials private', async (t) => {
    const source = 'model_provider = "magpie"\nmodel = "existing"\n';
    const credentials = 'private-fixture-auth';
    const f = await fixture(t, source);
    assert.equal((await f.read()).migration.canEnable, true);
    const loginFile = join(f.configDir, 'auth.json');
    await writeFile(loginFile, credentials);
    const blocked = await f.read();
    assert.equal(blocked.migration.reason, 'route_auth_confirmation_required');
    assert.equal(blocked.migration.field, 'model_providers.magpie.requires_openai_auth');
    assert.equal(JSON.stringify(blocked).includes(credentials), false);
    await assert.rejects(f.click(0), { code: 'route_conflict' });
    assert.equal(await readFile(f.configFile, 'utf8'), source);
    assert.equal(f.control.checks, 0);
    await assert.rejects(readdir(f.backups), { code: 'ENOENT' });

    const nativeTable = '[model_providers.magpie]\nrequires_openai_auth = true\n'
        + 'experimental_bearer_token = "private-fixture-token"\n'
        + 'env_key = "MAGPIE_CALLER_KEY"\nhttp_headers = { "x-openai-actor-authorization" = "magpie" }\n'
        + 'env_http_headers = { "X-Client" = "MY_HEADER" }\n'
        + '[model_providers.magpie.capabilities]\nsupports_images = true\n';
    await writeFile(f.configFile, source + nativeTable);
    assert.equal((await f.read()).migration.canEnable, true);
    await f.click(0);
    assert.ok((await readFile(f.configFile, 'utf8')).includes(nativeTable.trimEnd().replace(
        '[model_providers.magpie]', '[model_providers.magpie]\nbase_url = "' + FIXED_PREFIX + '/v1"')));
    const installed = await f.read();
    assert.equal(JSON.stringify(installed).includes('private-fixture'), false);
    assert.equal(await readFile(loginFile, 'utf8'), credentials);
    await f.direct();
    await f.undo();
    assert.equal(await readFile(f.configFile, 'utf8'), source + nativeTable);

    const appeared = await fixture(t, source);
    appeared.control.prepare = () => writeFile(join(appeared.configDir, 'auth.json'), credentials);
    await assert.rejects(appeared.click(0), { code: 'route_conflict' });
    assert.equal(appeared.state.status().generation, 0);
    assert.deepEqual(appeared.control.logins, []);
    assert.equal(await readFile(appeared.configFile, 'utf8'), source);
});

test('explicit login selection and credential store determine when native Magpie must define its missing table', async (t) => {
    const active = 'model_provider = "magpie"\n';
    for (const setting of ['forced_login_method = "chatgpt"', 'forced_login_method = "API"',
        'cli_auth_credentials_store = "auto"', 'cli_auth_credentials_store = "keyring"',
        'cli_auth_credentials_store = "ephemeral"', 'forced_login_method = "api"\ncli_auth_credentials_store = "unknown"']) {
        const f = await fixture(t, active + setting + '\n');
        assert.equal((await f.read()).migration.reason, 'route_auth_confirmation_required');
        await assert.rejects(f.click(0), { code: 'route_conflict' });
        assert.equal(f.control.checks, 0);
    }
    const explicitApi = active + 'forced_login_method = "api"\n';
    const f = await fixture(t, explicitApi);
    const auth = join(f.configDir, 'auth.json');
    await writeFile(auth, 'existing account fixture');
    await f.click(0);
    const config = Bun.TOML.parse(await readFile(f.configFile, 'utf8'));
    assert.equal(config.forced_login_method, 'api');
    assert.equal(config.model_providers.magpie.requires_openai_auth, undefined);
    assert.equal(await readFile(auth, 'utf8'), 'existing account fixture');

    for (const authLine of ['', 'requires_openai_auth = true\n', 'requires_openai_auth = false\n']) {
        const initial = active + '[model_providers.magpie]\n' + authLine + 'base_url = "' + MAGPIE_ORIGIN + '/v1"\n';
        const existing = await fixture(t, initial);
        await writeFile(join(existing.configDir, 'auth.json'), 'owned by Magpie');
        await existing.click(0);
        const value = await readFile(existing.configFile, 'utf8');
        assert.ok(value.endsWith(initial.replace(MAGPIE_ORIGIN + '/v1', FIXED_PREFIX + '/v1')));
    }
});
