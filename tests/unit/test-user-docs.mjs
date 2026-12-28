import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const options = read('src/observer/settings.ts').match(/^const keys = \[([\s\S]*?)\] as const;/m);
assert.ok(options);
const settings = read('docs/CONFIGURATION.md');
const names = [...options[1].matchAll(/'([A-Z_]+)'/g)].map(match => match[1]);
assert.ok(names.includes('CODEX_HOME') && names.includes('CHOKIDAR_USEPOLLING'));
for (const name of names) {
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
