'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { skillDir, temporaryDirectory, runEntrypoint, assertPublishedResult } = require('./test-helpers');

const runners = [
  { name: 'Node gifski', command: process.execPath, file: 'scripts/node/mov-to-gif-gifski.js', backend: 'gifski' },
  { name: 'Node gifsicle', command: process.execPath, file: 'scripts/node/mov-to-gif.js', backend: 'gifsicle' },
];
const cliDirectory = temporaryDirectory('real-cli-contract.');
const cliInput = path.join(cliDirectory, 'fixture.mkv');

test.after(() => fs.rmSync(cliDirectory, { recursive: true, force: true }));

function prepareRealCli(t, runner) {
  const preflight = runEntrypoint(runner.command, path.join(skillDir, runner.file), ['--preflight', '--json']);
  if (preflight.status !== 0) {
    const report = JSON.parse(preflight.stderr).error;
    t.skip(`environment not ready: ${report.condition}`);
    return false;
  }
  if (!fs.existsSync(cliInput)) {
    const generated = spawnSync('ffmpeg', [
      '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=6:duration=0.5',
      '-an', '-c:v', 'ffv1', cliInput,
    ], { encoding: 'utf8' });
    assert.equal(generated.status, 0, generated.stderr);
  }
  return true;
}

function expectedHelp(backend, basename) {
  const quality = backend === 'gifski' ? '  MIN_QUALITY    Minimum gifski quality (default: 1, maximum: 100)\n  MAX_QUALITY    Maximum gifski quality (default: 100, maximum: 100)\n' : '';
  const maxFpsMaximum = backend === 'gifski' ? 100 : 9007199254740991;
  return `Usage: ${basename} [OPTIONS] INPUT_VIDEO [OUTPUT.gif]\n\nOptions:\n  --preflight [INPUT_VIDEO]\n                  Check the environment and optional input, convert nothing, then exit\n  --json          Report readiness and errors as JSON\n  --help, -h      Print this message\n  --              Stop option parsing\n\nEnvironment:\n  MAX_BYTES       Strict byte ceiling (default: 256000, maximum: 9007199254740991)\n  GIF_SIZE        Square width and height (default: 128, maximum: 9007199254740991)\n  MIN_FPS         Minimum frame rate (default: 15, maximum: 9007199254740991)\n  MAX_FPS         Maximum frame rate (default: 24, maximum: ${maxFpsMaximum})\n  JOBS            Parallel work limit (default: logical CPUs minus 2, minimum 1, maximum: 9007199254740991)\n${quality}  KEEP_WORK       Keep the work directory when set to 1 (default: unset)\n\nAll positive integers have an exact-value ceiling of 9007199254740991.\n\nExit status:\n  0    Success or passed preflight\n  1    Conversion work started and failed\n  2    Work did not start\n  129  SIGHUP\n  130  SIGINT\n  143  SIGTERM\n`;
}

test('both Node entrypoints satisfy the exact help and exit-status contract for --help and -h', () => {
  for (const runner of runners) {
    const script = path.join(skillDir, runner.file);
    for (const flag of ['--help', '-h']) {
      const result = runEntrypoint(runner.command, script, [flag]);
      assert.equal(result.status, 0, `${runner.name}: ${result.stderr}`);
      assert.equal(result.stderr, '');
      assert.equal(result.stdout, expectedHelp(runner.backend, path.basename(script)));
    }
  }
});

test('both Node entrypoints reject missing conversion arguments and explicitly empty paths before preflight', () => {
  for (const runner of runners) {
    for (const args of [[], [''], ['--preflight', ''], ['--', 'input.mov', '']]) {
      const result = runEntrypoint(runner.command, path.join(skillDir, runner.file), ['--json', ...args], { PATH: '' });
      assert.equal(result.status, 2, runner.name);
      assert.equal(JSON.parse(result.stderr).error.code, 'usage_error');
      assert.equal(result.stdout, '');
    }
  }
});

test('both Node entrypoints reject malformed arguments before the Node version check', () => {
  const preload = path.join(cliDirectory, 'unsupported-node.cjs');
  fs.writeFileSync(preload, "Object.defineProperty(process.versions, 'node', { value: '23.9.0' });\n");
  for (const runner of runners) {
    const result = runEntrypoint(
      runner.command,
      path.join(skillDir, runner.file),
      ['--json', '--unknown'],
      { NODE_OPTIONS: `--require=${preload}` },
    );
    assert.equal(result.status, 2, `${runner.name}: ${result.stderr}`);
    assert.equal(JSON.parse(result.stderr).error.code, 'usage_error');
  }
});

test('both Node entrypoints accept the exact integer boundary and reject larger values before work', () => {
  const directory = temporaryDirectory('integer-boundary.');
  const input = path.join(directory, 'input.mp4');
  const missingTmp = path.join(directory, 'missing-tmp');
  const generated = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=2:duration=1', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', input], { encoding: 'utf8' });
  assert.equal(generated.status, 0, generated.stderr);
  try {
    for (const runner of runners) {
      const script = path.join(skillDir, runner.file);
      const accepted = runEntrypoint(runner.command, script, [input, path.join(directory, `${runner.name}.gif`)], {
        MAX_BYTES: '9007199254740991', TMPDIR: missingTmp,
      });
      assert.equal(accepted.status, 2, `${runner.name}: ${accepted.stderr}`);
      assert.equal(JSON.parse(runEntrypoint(runner.command, script, ['--json', input, path.join(directory, `${runner.name}.json.gif`)], {
        MAX_BYTES: '9007199254740991', TMPDIR: missingTmp,
      }).stderr).error.code, 'work_directory_unusable');
      for (const rejected of ['9007199254740992', '9007199254740993']) {
        const result = runEntrypoint(runner.command, script, ['--json', input, path.join(directory, `${runner.name}.${rejected}.gif`)], { MAX_BYTES: rejected, TMPDIR: missingTmp });
        assert.equal(result.status, 2, `${runner.name}: ${result.stderr}`);
        assert.equal(JSON.parse(result.stderr).error.code, 'config_invalid');
      }
    }
    assert.equal(fs.existsSync(missingTmp), false);
    assert.deepEqual(fs.readdirSync(directory), ['input.mp4']);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

for (const runner of runners.filter(candidate => candidate.backend === 'gifski')) {
  test(`${runner.name} publishes a complete stable JSON result`, { timeout: 120000 }, t => {
    if (!prepareRealCli(t, runner)) return;
    const output = path.join(cliDirectory, `${runner.backend}.gif`);
    const maxBytes = 1000000;
    const result = runEntrypoint(runner.command, path.join(skillDir, runner.file), ['--json', cliInput, output], {
      MAX_BYTES: String(maxBytes), GIF_SIZE: '64', MIN_FPS: '6', MAX_FPS: '6', JOBS: '2',
      ...(runner.backend === 'gifski' ? { MIN_QUALITY: '80', MAX_QUALITY: '80' } : {}),
    });
    assert.equal(result.status, 0, `${runner.name}: ${result.stderr}`);
    const payload = JSON.parse(result.stdout).result;
    assertPublishedResult(payload, runner.backend, cliInput, output, maxBytes);
  });
}

for (const runner of runners) test(`${runner.name} accepts dash-prefixed media and temporary paths`, t => {
  const { narrowSearch } = require('./test-helpers');
  const root = temporaryDirectory('dash-paths.');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const input = '-clip with spaces.mkv';
  const output = '-output dir/-result with spaces.gif';
  fs.mkdirSync(path.join(root, '-output dir'));
  fs.mkdirSync(path.join(root, '-tmp dir'));
  const generated = spawnSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=size=64x64:rate=6:duration=0.5','-c:v','ffv1', path.join(root, input)], { encoding:'utf8' });
  assert.equal(generated.status, 0, generated.stderr);
  const env = { ...process.env, TMPDIR: '-tmp dir', GIF_SIZE:'64', MIN_FPS:'6', MAX_FPS:'6', MIN_QUALITY:'50', MAX_QUALITY:'50', JOBS:'2' };
  const entry = path.join(skillDir, runner.file);
  const probe = spawnSync(process.execPath, [entry, '--preflight','--json','--',input], { cwd:root, env, encoding:'utf8' });
  assert.equal(probe.status, 0, probe.stderr);
  const result = spawnSync(process.execPath, ['--require',narrowSearch(root),entry,'--json','--',input,output], { cwd:root, env, encoding:'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout).result;
  assert.equal(payload.input, input);
  assert.equal(payload.output, output);
  assert.ok(fs.statSync(path.join(root, output)).size > 0);
  assert.deepEqual(fs.readdirSync(path.join(root, '-tmp dir')), []);
});
