'use strict';

// The test runtime never loads the editor file, so this checks that anypush.html matches
// the runtime: type names, templates, help, credentials and the ids of every field.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const pkg = require('../package.json');

const dir = path.join(__dirname, '..', 'anypush');
const html = fs.readFileSync(path.join(dir, 'anypush.html'), 'utf8');

function registration(type) {
  const start = html.indexOf(`RED.nodes.registerType('${type}',`);
  assert.notEqual(start, -1, `registerType('${type}') is missing`);
  return html.slice(start, html.indexOf('</script>', start));
}

function template(type) {
  const match = new RegExp(
    `<script type="text/html" data-template-name="${type}">([\\s\\S]*?)</script>`,
  ).exec(html);
  assert.ok(match, `edit template for ${type} is missing`);
  return match[1];
}

function defaultsOf(block) {
  const defaults = /defaults:\s*{([\s\S]*?)\n    },/.exec(block);
  assert.ok(defaults, 'defaults block not found');
  return [...defaults[1].matchAll(/^\s{6}(\w+):/gm)].map((m) => m[1]);
}

describe('anypush.html', function () {
  it('is the file package.json points the runtime at', function () {
    assert.equal(pkg['node-red'].nodes.anypush, 'anypush/anypush.js');
    assert.ok(fs.existsSync(path.join(dir, 'anypush.js')));
    assert.equal(pkg['node-red'].version, '>=3.0.0');
    assert.ok(pkg.keywords.includes('node-red'));
    assert.deepEqual(pkg.dependencies, undefined);
  });

  it('defines the config node with the address as a password credential', function () {
    const block = registration('anypush-channel');
    assert.match(block, /category: 'config'/);
    assert.match(block, /credentials: {\s*address: { type: 'password' },?\s*}/);
    assert.deepEqual(defaultsOf(block), ['name']);
    const form = template('anypush-channel');
    assert.match(form, /id="node-config-input-name"/);
    assert.match(form, /<input\s+type="password"\s+id="node-config-input-address"/);
    assert.match(html, /data-help-name="anypush-channel"/);
  });

  it('defines the anypush node in the network category with an input for every property', function () {
    const block = registration('anypush');
    assert.match(block, /category: 'network'/);
    assert.match(block, /channel: { value: '', type: 'anypush-channel', required: true }/);
    const form = template('anypush');
    const properties = defaultsOf(block);
    assert.deepEqual(properties, [
      'name',
      'channel',
      'mode',
      'title',
      'priority',
      'url',
      'ring',
      'image',
      'choices',
      'reply',
      'defaultAnswer',
      'expires',
      'wait',
    ]);
    for (const property of properties) {
      assert.match(form, new RegExp(`id="node-input-${property}"`), `no input for ${property}`);
    }
    assert.match(html, /data-help-name="anypush"/);
  });

  it('offers exactly the modes and priorities the runtime knows', function () {
    const form = template('anypush');
    const values = (id) =>
      [...new RegExp(`<select id="${id}">([\\s\\S]*?)</select>`).exec(form)[1].matchAll(/value="(\w+)"/g)].map(
        (m) => m[1],
      );
    assert.deepEqual(values('node-input-mode'), ['message', 'ask', 'answer', 'status']);
    assert.deepEqual(values('node-input-priority'), ['low', 'normal', 'high']);
  });

  it('uses an icon that ships with the package', function () {
    const icon = /icon: '([^']+)'/.exec(registration('anypush'))[1];
    assert.ok(fs.existsSync(path.join(dir, 'icons', icon)), `${icon} is missing`);
  });
});
