import { isDeepStrictEqual } from 'node:util';

export const MAGPIE_ORIGIN = 'http://127.0.0.1:3425';
export const BILI_ORIGIN = 'http://127.0.0.1:8787';
export const FIXED_PREFIX = 'http://127.0.0.1:3489/magpie';
const LOGIN = { key: 'openai_base_url', section: 'top-level', suffix: '/backend-api/codex' };
const PROVIDER = { key: 'base_url', section: 'model_providers.magpie', suffix: '/v1' };
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class RouteError extends Error {
    constructor(code, reason, field) {
        super(code);
        this.code = code;
        this.reason = reason;
        this.field = field;
    }
}

function conflict(reason, field) {
    return new RouteError('route_conflict', reason, field);
}

function parse(text) {
    return Bun.TOML.parse(text.replace(/^\uFEFF/, ''));
}

function isTable(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

function fieldOf(route) {
    return route.section === 'top-level' ? route.key : route.section + '.' + route.key;
}

function address(route, mode, prefix) {
    if (mode === 'fixed') {
        return prefix + route.suffix;
    }
    const direct = MAGPIE_ORIGIN + route.suffix;
    return mode === 'connected' ? BILI_ORIGIN + '/bili/' + direct : direct;
}

function routeFor(definition, value, prefix) {
    const { key, section } = definition;
    if (value === undefined) {
        return { key, section, mode: 'missing' };
    }
    for (const mode of ['direct', 'connected', 'fixed']) {
        if (value === address(definition, mode, prefix)) {
            return { key, section, route: value, mode };
        }
    }
    throw conflict('route_custom_address', fieldOf(definition));
}

export function analyzeRouteDocument(bytes, prefix) {
    let text;
    let document;
    try {
        text = bytes === null ? '' : UTF8.decode(bytes);
        document = parse(text);
    } catch {
        throw conflict('route_toml_invalid', 'config.toml');
    }

    if (Object.hasOwn(document, 'profile')) {
        throw conflict('route_active_profile', 'profile');
    }
    const active = document.model_provider;
    if (active !== undefined && active !== 'openai' && active !== 'magpie') {
        throw conflict('route_third_party_provider', 'model_provider');
    }
    const providers = document.model_providers;
    if (providers !== undefined && !isTable(providers)) {
        throw conflict('route_unsupported_layout', 'model_providers');
    }
    if (active !== 'magpie' && providers && Object.hasOwn(providers, 'openai')) {
        throw conflict('route_unsupported_layout', 'model_providers.openai');
    }

    const routes = [routeFor(LOGIN, document.openai_base_url, prefix)];
    const missing = bytes === null ? ['config.toml'] : [];
    if (routes[0].mode === 'missing') {
        missing.push(LOGIN.key);
    }

    const provider = providers?.magpie;
    if (provider !== undefined && !isTable(provider)) {
        throw conflict('route_unsupported_layout', PROVIDER.section);
    }
    if (provider || active === 'magpie') {
        const route = routeFor(PROVIDER, provider?.base_url, prefix);
        routes.push(route);
        if (route.mode === 'missing') {
            missing.push(provider ? fieldOf(PROVIDER) : PROVIDER.section);
        }
    }
    return { bytes, text, document, routes, missing };
}

// Every candidate must parse to exactly the intended document. Occurrences inside comments,
// multiline strings, other providers and profiles therefore cannot be mistaken for a route value.
function applyCandidate(original, expected, candidates, field) {
    for (const { index, length = 0, replacement } of candidates) {
        const next = original.slice(0, index) + replacement + original.slice(index + length);
        try {
            if (isDeepStrictEqual(parse(next), expected)) {
                return next;
            }
        } catch {
            // A valid TOML layout may express a table implicitly, inline or with dotted keys.
        }
    }
    throw conflict('route_unsupported_layout', field);
}

function* replaceValue(text, from, replacement) {
    for (let index = text.indexOf(from); index >= 0; index = text.indexOf(from, index + from.length)) {
        yield { index, length: from.length, replacement };
    }
}

function* insertProvider(text, value, create, eol) {
    const line = 'base_url = "' + value + '"';
    const definitions = [
        'name = "magpie"', line, 'wire_api = "responses"', 'experimental_bearer_token = "magpie"',
        'http_headers = { "x-openai-actor-authorization" = "magpie" }',
    ];
    const fields = create ? definitions : [line];
    const separation = text.length && !text.endsWith('\n') ? eol : '';

    // An absent or implicit table can be declared at EOF without touching existing sections.
    yield { index: text.length, replacement: separation + '[model_providers.magpie]' + eol + fields.join(eol) + eol };
    const header = /^[ \t]*\[[ \t]*(?:model_providers|"model_providers"|'model_providers')[ \t]*\.[ \t]*(?:magpie|"magpie"|'magpie')[ \t]*\][ \t]*(?:#[^\r\n]*)?(?=\r?$)/gm;
    for (const match of text.matchAll(header)) {
        yield { index: match.index + match[0].length, replacement: eol + line };
    }

    // A table previously defined with dotted keys can accept another dotted assignment at the top.
    const top = text.startsWith('\uFEFF') ? 1 : 0;
    yield { index: top, replacement: fields.map((field) => PROVIDER.section + '.' + field).join(eol) + eol };
    // Inline TOML tables are sealed. Extend the existing inline literal locally.
    const literal = create ? 'magpie = { ' + fields.join(', ') + ' }' : line;
    for (const match of text.matchAll(/\{/g)) {
        const index = match.index + 1;
        const empty = /^[ \t\r\n]*\}/.test(text.slice(index));
        yield { index, replacement: ' ' + literal + (empty ? ' ' : ', ') };
    }
}

export function editRouteDocument(before, target, prefix) {
    const expected = parse(before.text);
    const eol = before.text.includes('\r\n') ? '\r\n' : '\n';
    let next = before.text;
    for (const route of before.routes) {
        if (route.mode === target) {
            continue;
        }
        const definition = route.section === LOGIN.section ? LOGIN : PROVIDER;
        const value = address(definition, target, prefix);
        const create = definition === PROVIDER && !expected.model_providers?.magpie;
        let candidates;
        if (definition === LOGIN) {
            expected.openai_base_url = value;
        } else if (create) {
            expected.model_providers ??= {};
            // Magpie 0.1.5538 codexProviderTable and gateway.Token for its local default gateway.
            expected.model_providers.magpie = {
                name: 'magpie', base_url: value, wire_api: 'responses', experimental_bearer_token: 'magpie',
                http_headers: { 'x-openai-actor-authorization': 'magpie' },
            };
        } else {
            expected.model_providers.magpie.base_url = value;
        }

        if (route.mode !== 'missing') {
            candidates = replaceValue(next, route.route, value);
        } else if (definition === LOGIN) {
            candidates = [{
                index: next.startsWith('\uFEFF') ? 1 : 0,
                replacement: 'openai_base_url = "' + value + '"' + eol,
            }];
        } else {
            candidates = insertProvider(next, value, create, eol);
        }
        next = applyCandidate(next, expected, candidates, fieldOf(route));
    }
    return Buffer.from(next, 'utf8');
}
