import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const options = read('bin/codex-hud').match(/^HUD_PASSTHROUGH_ENV_VARS=\(\n([\s\S]*?)^\)/m);
assert.ok(options);
const settings = read('docs/CONFIGURATION.md');
for (const name of options[1].trim().split(/\s+/)) {
  assert.ok(settings.includes('| `' + name + '` |'), 'Missing environment variable ' + name);
}

for (const file of ['README.md', 'README.zh.md', 'README.ja.md', 'README.ko.md',
  'docs/CONFIGURATION.md', 'docs/TROUBLESHOOTING.md', 'docs/DEVELOPMENT.md', 'docs/RUNTIME.md']) {
  const text = read(file);
  assert.equal(text.split('```').length % 2, 1, file + ': unclosed code fence');
  for (const [, link] of text.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
    if (/^[a-z]+:/i.test(link)) continue;
    assert.ok(fs.existsSync(path.resolve(root, path.dirname(file), link)), file + ' links to ' + link);
  }
}
console.log('test-user-docs: PASS');
