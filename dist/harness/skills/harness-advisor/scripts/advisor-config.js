#!/usr/bin/env node
'use strict';
Object.defineProperty(exports, "__esModule", { value: true });
exports.EFFORTS = exports.BUILTIN = exports.FAMILIES = void 0;
exports.configPath = configPath;
exports.emptyConfig = emptyConfig;
exports.validateConfig = validateConfig;
exports.resolve = resolve;
exports.parseArguments = parseArguments;
exports.applyOperation = applyOperation;
exports.serialize = serialize;
exports.main = main;
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const config_store_js_1 = require("../../../shared/node/config-store.js");
exports.FAMILIES = ['luna', 'terra', 'sol', 'astra', 'haiku', 'sonnet', 'opus', 'fable'];
exports.BUILTIN = {
    codex: { luna: 'astra', terra: 'astra', sol: 'astra', astra: 'astra' },
    claude: { haiku: 'opus', sonnet: 'opus', opus: 'opus', fable: 'fable' },
};
exports.EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function member(values, value) { return typeof value === 'string' && values.some(item => item === value); }
function isHost(value) { return value === 'codex' || value === 'claude'; }
function details(error) {
    const value = record(error) ? error : {};
    return { code: typeof value.code === 'string' ? value.code : undefined, condition: typeof value.condition === 'string' ? value.condition : undefined, message: typeof value.message === 'string' ? value.message : undefined, remedy: typeof value.remedy === 'string' ? value.remedy : undefined };
}
const COMMANDS = {
    show: [], resolve: ['host', 'primary', 'advisor', 'reasoning-effort'],
    'set-default': ['host', 'advisor', 'reasoning-effort'], 'clear-default': ['host'],
    'set-route': ['host', 'primary', 'advisor', 'reasoning-effort'], 'remove-route': ['host', 'primary'],
};
const quote = (value) => `'${value.replace(/'/g, "'\\''")}'`;
const HELP = `node ${quote(__filename)} --help`;
const USAGE = `Usage: advisor-config.js COMMAND [OPTIONS]
show
resolve --host codex|claude --primary FAMILY [--advisor FAMILY] [--reasoning-effort LEVEL]
set-default --host HOST --advisor FAMILY [--reasoning-effort LEVEL]
clear-default --host HOST
set-route --host HOST --primary FAMILY --advisor FAMILY [--reasoning-effort LEVEL]
remove-route --host HOST --primary FAMILY
Every command accepts --help (-h), --json, --preflight. Missing config uses built-ins.
--json prints one line: {"status":"ready",...} for --preflight, {"result":{...}} otherwise.
resolve concerns Harness routing only, never Claude native detection.
Families: ${exports.FAMILIES.join(', ')}. Exact model IDs are invocation details.
Exit: 0 success, 2 cannot start, 1 write failed.`;
function fail(code, condition, remedy = HELP) { throw Object.assign(new Error(condition), { code, condition, remedy }); }
function configPath(home = os.homedir()) { return path.join(home, '.harness-plugin/harness-advisor/config.json'); }
function emptyConfig() { return { schema_version: 1, defaults: [], routes: [] }; }
function validateEntry(entry, route, code = 'config_invalid') {
    if (!record(entry) || !isHost(entry.host) ||
        !member(exports.FAMILIES, entry.advisor) || (route && !member(exports.FAMILIES, entry.primary)) ||
        (entry.reasoning_effort !== undefined && !member(exports.EFFORTS, entry.reasoning_effort))) {
        fail(code, 'Expected supported host, semantic model families, and a supported reasoning_effort');
    }
    const keys = ['host', 'advisor', 'reasoning_effort', ...(route ? ['primary'] : [])];
    if (Object.keys(entry).some(key => !keys.includes(key)))
        fail(code, 'Unsupported routing entry field');
}
function assertConfig(config) {
    if (!record(config) || config.schema_version !== 1)
        fail('config_version_unsupported', 'Advisor config requires schema_version 1');
    if (!Array.isArray(config.defaults) || !Array.isArray(config.routes) ||
        Object.keys(config).some(key => !['schema_version', 'defaults', 'routes'].includes(key)))
        fail('config_invalid', 'Expected schema_version, defaults[], routes[]');
    for (const [key, route] of [['defaults', false], ['routes', true]]) {
        const seen = new Set();
        const entries = key === 'defaults' ? config.defaults : config.routes;
        for (const entry of entries) {
            validateEntry(entry, route);
            const id = `${entry.host}:${route ? entry.primary : ''}`;
            if (seen.has(id))
                fail('config_invalid', `Duplicate ${key} entry: ${id}`);
            seen.add(id);
        }
    }
}
function validateConfig(config) {
    assertConfig(config);
    return config;
}
function readConfig(file) {
    try {
        return validateConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
    }
    catch (error) {
        const diagnostic = details(error);
        if (diagnostic.code === 'ENOENT')
            return emptyConfig();
        if (diagnostic.condition && record(error)) {
            error.condition = diagnostic.condition + ` in ${file}`;
            throw error;
        }
        fail('config_read_failed', `Cannot read Advisor config ${file}: ${diagnostic.message}`, `\${EDITOR:-vi} ${quote(file)}`);
    }
}
function resolve(config, host, primary, advisor, effort) {
    assertConfig(config);
    if (!isHost(host) || !member(exports.FAMILIES, primary) ||
        (advisor !== undefined && !member(exports.FAMILIES, advisor)) || (effort !== undefined && !member(exports.EFFORTS, effort)))
        fail('usage_error', 'Invalid host, primary, advisor, or reasoning effort');
    let selected;
    let source;
    if (advisor) {
        selected = { advisor, reasoning_effort: effort };
        source = 'explicit-user';
    }
    else if ((selected = config.routes.find(r => r.host === host && r.primary === primary)))
        source = 'user-route';
    else if ((selected = config.defaults.find(r => r.host === host)))
        source = 'user-default';
    else if (Object.hasOwn(exports.BUILTIN[host], primary)) {
        selected = { advisor: exports.BUILTIN[host][primary] };
        source = 'built-in';
    }
    else
        fail('route_unresolved', `No Harness route for ${host}:${primary}`, `node ${quote(__filename)} set-default --host ${host} --advisor ${host === 'codex' ? 'astra' : 'opus'}`);
    return { host, primaryFamily: primary, advisorFamily: selected.advisor,
        reasoningEffort: effort ?? selected.reasoning_effort ?? 'high', routeSource: source,
        consultationMode: primary === selected.advisor ? 'fresh-review' : 'escalation' };
}
function parseArguments(argv) {
    const options = {};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '-h') {
            options.help = true;
            continue;
        }
        if (['--help', '--json', '--preflight'].includes(arg)) {
            options[arg.slice(2)] = true;
            continue;
        }
        if (!arg.startsWith('--')) {
            if (options.command || !Object.hasOwn(COMMANDS, arg))
                fail('usage_error', `Unknown command or argument: ${arg}`);
            options.command = arg;
            continue;
        }
        const key = arg.slice(2);
        if (!['host', 'primary', 'advisor', 'reasoning-effort'].includes(key) || Object.hasOwn(options, key))
            fail('usage_error', `Unknown or duplicate argument: ${arg}`);
        const value = argv[++i];
        if (!value || value.startsWith('--'))
            fail('usage_error', `${arg} requires a value`);
        options[key] = value;
    }
    if (options.help)
        return { ...options, help: true };
    validateOptions(options);
    return options;
}
function validateOptions(options) {
    if (!options.command)
        fail('usage_error', 'A command is required');
    const command = options.command;
    if (!isCommand(command))
        fail('usage_error', 'A command is required');
    for (const key of Object.keys(options))
        if (!['command', 'json', 'preflight'].includes(key) && !acceptedFields(command).includes(key))
            fail('usage_error', `--${key} is not accepted by ${options.command}`);
    for (const key of acceptedFields(command)) {
        if (key === 'reasoning-effort' || (options.command === 'resolve' && key === 'advisor'))
            continue;
        if (!options[key])
            fail('usage_error', `--${key} is required`);
    }
    if ((options.host && !isHost(options.host)) ||
        ['primary', 'advisor'].some(key => options[key] && !member(exports.FAMILIES, options[key])) ||
        (options['reasoning-effort'] && !member(exports.EFFORTS, options['reasoning-effort'])))
        fail('usage_error', 'Unsupported host, family, or reasoning effort');
}
function isCommand(value) { return typeof value === 'string' && Object.hasOwn(COMMANDS, value); }
function acceptedFields(command) { return COMMANDS[command]; }
function applyOperation(config, options) {
    const next = structuredClone(config);
    if (options.command === 'set-route' || options.command === 'remove-route') {
        const matches = (entry) => entry.host === options.host && entry.primary === options.primary;
        const old = next.routes.find(matches);
        next.routes = next.routes.filter(entry => !matches(entry));
        if (options.command === 'set-route') {
            const effort = options['reasoning-effort'] ?? old?.reasoning_effort;
            next.routes.push({ host: options.host, primary: options.primary, advisor: options.advisor, ...(effort ? { reasoning_effort: effort } : {}) });
        }
    }
    else {
        const matches = (entry) => entry.host === options.host;
        const old = next.defaults.find(matches);
        next.defaults = next.defaults.filter(entry => !matches(entry));
        if (options.command === 'set-default') {
            const effort = options['reasoning-effort'] ?? old?.reasoning_effort;
            next.defaults.push({ host: options.host, advisor: options.advisor, ...(effort ? { reasoning_effort: effort } : {}) });
        }
    }
    return validateConfig(next);
}
function canonicalConfig(config) {
    const byKey = (a, b) => `${a.host}:${a.primary ?? ''}`.localeCompare(`${b.host}:${b.primary ?? ''}`, 'en');
    const fields = ({ advisor, reasoning_effort }) => reasoning_effort === undefined ? { advisor } : { advisor, reasoning_effort };
    return {
        schema_version: config.schema_version,
        defaults: config.defaults.map(entry => ({ host: entry.host, ...fields(entry) })).sort(byKey),
        routes: config.routes.map(entry => ({ host: entry.host, primary: entry.primary, ...fields(entry) })).sort(byKey),
    };
}
function encode(config) { return `${JSON.stringify(config, null, 2)}\n`; }
function serialize(config) { return encode(canonicalConfig(config)); }
function mutateConfig(file, options, startWrite) {
    const lock = `${file}.lock`;
    const release = options.preflight ? undefined : (0, config_store_js_1.acquireDirectoryLock)(lock, {
        busyCode: 'config_busy', failedCode: 'config_lock_failed', cleanupCode: 'config_lock_cleanup_failed',
        acquisitionRecovery: `Ensure ${quote(path.dirname(file))} can be created and is a writable directory, then retry.`,
        recovery: `After confirming no advisor-config mutation is running, run: rmdir ${quote(lock)}`,
        error: (code, condition, remedy) => Object.assign(new Error(condition), { code, condition, remedy }),
    });
    let saved = false;
    let operationFailure;
    try {
        const config = readConfig(file);
        const next = canonicalConfig(applyOperation(config, options));
        const text = encode(next);
        const changed = serialize(config) !== text;
        if (changed && !options.preflight) {
            startWrite();
            try {
                (0, config_store_js_1.writeJsonAtomic)(file, text, { mode: 0o600 });
            }
            catch (failure) {
                fail('config_write_failed', details(failure).message ?? String(failure));
            }
            saved = true;
        }
        return { changed, config: changed ? next : config };
    }
    catch (failure) {
        operationFailure = failure;
        throw failure;
    }
    finally {
        release?.(saved, operationFailure);
    }
}
function main(argv) {
    const json = argv.includes('--json');
    let writing = false;
    try {
        const options = parseArguments(argv);
        if (options.help) {
            process.stdout.write(json ? `${JSON.stringify({ result: { usage: USAGE } })}\n` : `${USAGE}\n`);
            return 0;
        }
        if (Number(process.versions.node.split('.')[0]) < 24)
            fail('node_version_unsupported', 'Node.js 24.0.0 or newer is required', 'nvm install 24');
        const file = configPath();
        let report;
        if (options.command === 'show')
            report = { config: readConfig(file) };
        else if (options.command === 'resolve')
            report = resolve(readConfig(file), options.host, options.primary, options.advisor, options['reasoning-effort']);
        else
            report = mutateConfig(file, options, () => { writing = true; });
        const details = { configPath: file, ...report };
        const output = options.preflight ? { status: 'ready', ...details } : { result: details };
        process.stdout.write(json ? `${JSON.stringify(output)}\n` : `Report:\n${JSON.stringify(output, null, 2)}\n`);
        return 0;
    }
    catch (error) {
        const errorDetails = details(error);
        const diagnosis = { code: errorDetails.condition ? errorDetails.code : writing ? 'config_write_failed' : 'config_read_failed', condition: errorDetails.condition || errorDetails.message, remedy: errorDetails.remedy || HELP };
        process.stderr.write(json ? `${JSON.stringify({ error: diagnosis })}\n` : `ERROR [${diagnosis.code}]: ${diagnosis.condition}\nRemedy: ${diagnosis.remedy}\n`);
        return writing ? 1 : 2;
    }
}
if (require.main === module)
    process.exitCode = main(process.argv.slice(2));
