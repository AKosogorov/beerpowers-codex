import test from 'node:test';
import { migrationHistory } from '../plugins/beerpowers/bin/lib/block-migrations.mjs';
import { blocks } from '../plugins/beerpowers/bin/lib/markdown-engine.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const checker = fileURLToPath(new URL('../.github/scripts/check_migrations.mjs', import.meta.url));
const source = fileURLToPath(new URL('../plugins/beerpowers/', import.meta.url));
const registry = 'reference/migrations.md';
const section = '`entry`';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'beerpowers-migrations-'));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const pkg = join(cwd, 'plugins', 'beerpowers');
  for (const file of ['.codex-plugin/plugin.json', registry, 'templates/AGENTS.md',
    'templates/charter/team-charter.md', 'templates/charter/team-lead.md', 'templates/memory/MEMORY.md',
    'templates/memory/project/safety-rules.md', 'templates/memory/issues/known-issues.md',
    'templates/memory/project/glossary.md', 'bin/memory-template.mjs', 'bin/workspace.pl']) {
    const destination = join(pkg, file);
    mkdirSync(dirname(destination), {recursive: true});
    cpSync(join(source, file), destination, {recursive: true});
  }
  const version = JSON.parse(readFileSync(join(pkg, '.codex-plugin/plugin.json'), 'utf8')).version;
  const put = (file, text) => {
    mkdirSync(dirname(join(pkg, file)), {recursive: true});
    writeFileSync(join(pkg, file), text);
  };
  const append = (file, text) => put(file, readFileSync(join(pkg, file), 'utf8') + text);
  const replace = (file, before, after) => {
    const text = readFileSync(join(pkg, file), 'utf8');
    assert.ok(text.includes(before), file);
    put(file, text.replace(before, after));
  };
  const register = body => {
    const existing = readFileSync(join(pkg, registry), 'utf8').split(new RegExp(`^## ${version.replaceAll('.', '\\.')}\\s*$`, 'm'))[0];
    put(registry, existing + `\n## ${version}\n\n${body}\n`);
  };
  const git = (...args) => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=' + join(cwd, 'unused-hooks'), ...args],
      {cwd, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q');
  git('add', 'plugins');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
  const run = (...args) => spawnSync(process.execPath, [checker, ...args], {cwd, encoding: 'utf8'});
  return {put, append, replace, register, run};
}

test('requires an explicit available Git base', t => {
  const f = fixture(t);
  assert.match(f.run().stderr, /--base/);
  const result = f.run('--base', 'missing-reference');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing-reference/);
});

test('new templates and changed managed blocks require a new entry under the package version', t => {
  const f = fixture(t);
  const oldEntry = readFileSync(join(source, 'templates/AGENTS.md'), 'utf8').match(/<!-- beerpowers:engine entry -->[\s\S]*?<!-- \/beerpowers:engine -->/)[0];
  f.put('templates/roles/presets/new-role.md', 'New role\n');
  assert.match(f.run('--base', 'HEAD').stderr, /new-role\.md/);
  f.put('templates/AGENTS.md', '<!-- beerpowers:engine entry -->\nNew managed text\n<!-- /beerpowers:engine -->\n');
  assert.match(f.run('--base', 'HEAD').stderr, /Добавьте или обновите запись/);
  f.register('Добавлен шаблон роли.');
  const incomplete = f.run('--base', 'HEAD');
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /блок `entry`/);
  f.register('Добавлен шаблон роли и обновлён блок ' + section + '.');
  assert.match(f.run('--base', 'HEAD').stderr, /не восстанавливает прежний блок/);
  f.register('Обновлён блок ' + section + '.\n\n```markdown previous=AGENTS.md\n' + oldEntry + '\n```');
  const result = f.run('--base', 'HEAD');
  assert.equal(result.status, 0, result.stderr);
});

test('project prose outside a managed block can change independently', t => {
  const f = fixture(t);
  f.append('templates/charter/team-charter.md', '\nДобро пожаловать в проект.\n');
  f.append('templates/memory/MEMORY.md', '\nПроектный текст.\n');
  const result = f.run('--base', 'HEAD');
  assert.equal(result.status, 0, result.stderr);
});

test('deleting both safety boundaries from the template is detected even when the body survives', t => {
  const f = fixture(t), path = 'templates/memory/project/safety-rules.md';
  f.replace(path, '<!-- beerpowers:engine never-generic -->', '');
  f.replace(path, '<!-- /beerpowers:engine -->', '');
  assert.match(f.run('--base', 'HEAD').stderr, /missing engine block never-generic/);
});

test('changing managed generation names its emitted block', t => {
  const f = fixture(t);
  f.put('bin/memory-template.mjs', 'Output changed\n');
  f.register('Изменён генератор индекса.');
  assert.match(f.run('--base', 'HEAD').stderr, /блок `codex-memory`/);
  f.register('Изменён генератор блока `codex-memory`.');
  const result = f.run('--base', 'HEAD');
  assert.equal(result.status, 0, result.stderr);
});

test('shared setup file creation requires a migration naming the seeded blocks', t => {
  const f = fixture(t);
  f.replace('bin/workspace.pl', 'push @changes, [$path, undef, $initial];',
    'push @changes, [$path, undef, $initial . "\\nAdded by setup\\n"];');
  const missing = f.run('--base', 'HEAD');
  assert.equal(missing.status, 1, missing.stdout);
  assert.match(missing.stderr, /bin\/workspace\.pl/);
  assert.match(missing.stderr, /Добавьте или обновите запись/);
  f.register('Изменено начальное содержимое файлов с блоками `codex-team` и `codex-lead`.');
  const incomplete = f.run('--base', 'HEAD');
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /блок `codex-memory`/);
  f.register('Изменено начальное содержимое файлов с блоками `codex-team`, `codex-lead` и `codex-memory`.');
  const result = f.run('--base', 'HEAD');
  assert.equal(result.status, 0, result.stderr);
});

test('the cold-cache registry covers each changed block of the 0.12.1 release', () => {
  const version = JSON.parse(readFileSync(join(source, '.codex-plugin/plugin.json'), 'utf8')).version;
  const history = migrationHistory('0.12.1', version);
  for (const [file, expected] of Object.entries({
    'team-charter': {'git-roles':'**База для диффа** закреплена', 'task-artifacts':'исходный Base-SHA каждого репозитория'},
    'team-lead': {'task-class':'минимальную правку вносит тимлид', 'effort-questions':'проверенный `Base-SHA` из',
      git:'Базу полного диффа получи из `Base-SHA` preflight.'},
  })) {
    const path = '.codex/' + file + '.md';
    const current = blocks(readFileSync(join(source, 'templates/charter', file + '.md'), 'utf8').replaceAll('\r\n', '\n'), path);
    for (const [name, oldLine] of Object.entries(expected)) {
      assert.ok(history(path, name, current.get(name).text)?.includes(oldLine), file + '#' + name);
    }
  }
});

test('registry reverses successive transitions and rejects ambiguous lines', () => {
  const path = 'memory/MEMORY.md', name = 'memory-intro';
  const entry = (version, before, after) => '## ' + version + '\n\n```diff previous=' + path + '#' + name +
    '\n-' + before + '\n+' + after + '\n```\n';
  const registry = entry('0.2.0', 'first', 'second') + entry('0.3.0', 'second', 'third');
  const history = migrationHistory('0.1.0', '0.3.0', registry);
  assert.equal(history(path, name, 'other\nthird\nend'), 'other\nfirst\nend');
  assert.throws(() => history(path, name, 'third\nthird'), /Неоднозначная замена/);
  assert.equal(history(path, 'local', 'third'), null);
  const incomplete = '<!-- beerpowers:diff-base 0.1.0 -->\n' + registry;
  assert.equal(migrationHistory('0.0.9', '0.3.0', incomplete)(path, name, 'third'), null);
});
