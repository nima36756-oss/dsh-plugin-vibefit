import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const read = (file) => fs.readFileSync(path.join(packageDir, file), 'utf8');

test('package.json exposes the plugin manifest contract', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.ok(pkg.name, 'name exists');
  assert.ok(pkg.version, 'version exists');
  assert.ok(pkg.type, 'type exists');
  assert.ok(pkg.main, 'main exists');
  assert.ok(pkg.exports?.['.'], 'exports["."] exists');
  assert.ok(pkg.exports?.['./client'], 'exports["./client"] exists');
  assert.deepEqual(pkg.dsh?.client, {
    platform: 'web',
    immediately: true,
    inject: [
      '@deepseek-ai/dsh-client-ui-layout',
      '@deepseek-ai/dsh-client-ui-session',
    ],
  });
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(pkg.engines?.dsh, '>=0.2.2-rc.3');
  assert.equal(pkg.engines?.node, '^22.19.0 || >=24.0.0');
  const files = pkg.files;
  assert.ok(Array.isArray(files), 'files is an array');
  for (const entry of [
    'index.js',
    'client.js',
    'lib',
    'data',
    'assets/audio',
    'cordis.patch.yml',
    'locale',
    'icon.svg',
    'README.md',
    'LICENSE',
    'docs',
  ]) {
    assert.ok(files.includes(entry), `files includes "${entry}"`);
  }
  assert.ok(!files.includes('tests'), 'files excludes "tests"');
  assert.equal(pkg.scripts?.test, 'node --test tests/');
  assert.ok(pkg.devDependencies?.react, 'devDependencies has react');
  assert.ok(pkg.devDependencies?.['react-dom'], 'devDependencies has react-dom');
});

test('cordis.patch.yml declares exactly one insert with id and name', () => {
  const patch = read('cordis.patch.yml');
  const lines = patch.split('\n').map((line) => line.trim()).filter(Boolean);
  const insertLines = lines.filter((line) => line === '- insert:');
  assert.equal(insertLines.length, 1, 'exactly one insert stanza');
  assert.ok(lines.includes('- id: dsh-plugin-vibefit'), 'insert entry has id');
  assert.ok(lines.includes('name: dsh-plugin-vibefit'), 'insert entry has name');
});

test('entry skeletons: client.js is ESM-free classic script, index.js exports inject/apply', () => {
  const client = read('client.js');
  assert.ok(!client.includes('export '), 'client.js contains no ESM export keyword');
  assert.ok(client.includes('window.__ModuleLoader__.load'), 'client.js loads through __ModuleLoader__');
  const host = read('index.js');
  assert.ok(host.includes('export function apply'), 'index.js exports apply');
  assert.ok(host.includes('export const inject'), 'index.js exports inject');
});
