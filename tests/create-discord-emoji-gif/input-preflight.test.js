'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '../..');
const SKILL_DIR = require('../helpers/plugin-paths').artifactPath('skills/create-discord-emoji-gif');
const RUNNER = { name: 'Node gifski', command: process.execPath, file: 'scripts/node/mov-to-gif-gifski.js' };
const suiteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-emoji-preflight.'));
const clips = {
  short: path.join(suiteDir, 'short.mp4'),
  exact: path.join(suiteDir, 'exact.mp4'),
  long: path.join(suiteDir, 'long.mp4'),
};

function runScript(runner, args, env = {}) {
  return spawnSync(runner.command, [path.join(SKILL_DIR, runner.file), ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    maxBuffer: 10 * 1024 * 1024,
  });
}

test.before(() => {
  for (const [name, duration] of [['short', '2.5'], ['exact', '3'], ['long', '3.5']]) {
    const result = spawnSync('ffmpeg', [
      '-v', 'error',
      '-f', 'lavfi',
      '-i', `testsrc2=size=96x64:rate=8:duration=${duration}`,
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      clips[name],
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
});

test.after(() => {
  fs.rmSync(suiteDir, { recursive: true, force: true });
});

test(`${RUNNER.name} environment-only preflight reports no warnings`, () => {
  const result = runScript(RUNNER, ['--preflight', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'ready');
  assert.deepEqual(report.warnings, []);
});

test(`${RUNNER.name} input preflight accepts clips at or below 3 seconds`, () => {
  for (const input of [clips.short, clips.exact]) {
    const result = runScript(RUNNER, ['--preflight', '--json', input]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).warnings, []);
  }
});

test(`${RUNNER.name} reports a missing input before missing dependencies`, () => {
  const result = runScript(RUNNER, [
    '--preflight', '--json', path.join(suiteDir, 'missing.mp4'),
  ], {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(JSON.parse(result.stderr).error.code, 'input_unusable');
});

test(`${RUNNER.name} long input preflight warns in plain and JSON modes without artifacts`, () => {
  const temporaryRoot = fs.mkdtempSync(path.join(suiteDir, 'node-gifski.preflight.'));
  try {
    let result = runScript(RUNNER, ['--preflight', clips.long], { TMPDIR: temporaryRoot });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^READY:/m);
    assert.match(result.stdout, /WARNING \[input_duration_long\]/);
    assert.match(result.stdout, /trim the clip to 3 seconds or less/);
    assert.deepEqual(fs.readdirSync(temporaryRoot), []);

    result = runScript(RUNNER, ['--preflight', '--json', clips.long], { TMPDIR: temporaryRoot });
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, 'ready');
    assert.equal(report.warnings.length, 1);
    assert.equal(report.warnings[0].code, 'input_duration_long');
    assert.match(report.warnings[0].recommendation, /3 seconds or less/);
    assert.deepEqual(fs.readdirSync(temporaryRoot), []);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test(`${RUNNER.name} normal runs warn before work-directory creation without changing status`, () => {
  const missingTmp = path.join(suiteDir, 'node-gifski.missing-tmp');
  const shortOutput = path.join(suiteDir, 'node-gifski.short.gif');
  const longOutput = path.join(suiteDir, 'node-gifski.long.gif');
  const shortResult = runScript(RUNNER, [clips.short, shortOutput], { TMPDIR: missingTmp });
  const longResult = runScript(RUNNER, [clips.long, longOutput], { TMPDIR: missingTmp });
  assert.equal(longResult.status, shortResult.status);
  assert.doesNotMatch(shortResult.stderr, /input_duration_long/);
  assert.match(longResult.stderr, /WARNING \[input_duration_long\]/);
  assert.match(longResult.stderr, /trim the clip to 3 seconds or less/);
  assert.equal(fs.existsSync(missingTmp), false);
});

test('one input metadata probe and one decode use absolute paths while diagnoses retain spelling', async () => {
  const shared = require(path.join(SKILL_DIR, 'scripts/node/shared'));
  const input = '-relative dir/-clip with spaces.mkv';
  const validated = { input, inputPath: path.resolve(input) };
  const calls = [];
  const manager = { runOwned: async (task, command, args) => {
    calls.push({ command, args });
    const stdout = command === 'ffprobe' ? JSON.stringify({ streams: [{ index: 1 }], format: { duration: '0.5' } }) : '';
    return { code: 0, signal: null, stderr: '', stdout };
  } };
  assert.deepEqual(await shared.inspectInput(manager, { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }, validated), []);
  assert.deepEqual(calls.map(call => call.command), ['ffprobe', 'ffmpeg']);
  assert.ok(calls[0].args.includes('stream=index:format=duration'));
  assert.ok(calls[0].args.includes('v:0'));
  assert.ok(calls[1].args.includes('0:v:0'));
  for (const { args } of calls) assert.ok(args.includes(path.resolve(input)));
  manager.runOwned = async () => ({ code:1, signal:null, stdout:'', stderr:'invalid input' });
  await assert.rejects(shared.inspectInput(manager,{ ffprobe:'ffprobe' },validated), error => {
    assert.equal(error.code,'input_unusable');
    assert.equal(error.task, 'input-stream');
    assert.equal(error.childExitCode, 1);
    assert.equal(error.stderr, 'invalid input');
    assert.ok(error.condition.endsWith(input));
    return true;
  });
});

test('malformed metadata, missing video and decode failures preserve child evidence', async () => {
  const shared = require(path.join(SKILL_DIR, 'scripts/node/shared'));
  const commands = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };
  const validated = { input: 'clip.mov', inputPath: path.resolve('clip.mov') };
  const streams = [{ index: 0 }];
  const format = { duration: '1' };
  const manager = stdout => ({
    async runOwned(task, command) {
      if (command === 'ffprobe') return { code: 0, signal: null, stderr: '', stdout };
      return { code: null, signal: 'SIGTERM', stderr: 'decode interrupted', stdout: '' };
    },
  });
  for (const report of ['{', 'null', {}, { streams: [], format }, { streams: [null], format }, { streams: [{ index: -1 }], format }, { streams: [...streams, ...streams], format }]) {
    const stdout = typeof report === 'string' ? report : JSON.stringify(report);
    await assert.rejects(shared.inspectInput(manager(stdout), commands, validated), {
      code: 'input_unusable', exitCode: 2, task: 'input-stream', childExitCode: 0, childSignal: null,
    });
  }
  const probe = manager(JSON.stringify({ streams, format }));
  await assert.rejects(shared.inspectInput(probe, commands, validated), {
    code: 'input_unusable', exitCode: 2, task: 'input-decode', childExitCode: null, childSignal: 'SIGTERM', stderr: 'decode interrupted',
  });
  for (const duration of [undefined, 1, '0', '-1', 'N/A', '9'.repeat(400)]) {
    const stdout = JSON.stringify({ streams, format: { duration } });
    const successful = { runOwned: async () => ({ code: 0, signal: null, stderr: '', stdout }) };
    await assert.rejects(shared.inspectInput(successful, commands, validated), {
      code: 'input_unusable', exitCode: 2, task: 'input-stream', childExitCode: 0, condition: /duration/,
    });
  }
});
