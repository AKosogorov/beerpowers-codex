import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { formatFlow } from '../plugins/beerpowers/bin/git-flow-format.mjs';

const cli = fileURLToPath(new URL('../plugins/beerpowers/bin/git-workspace.mjs', import.meta.url));

test('Git product flow, busy checkout, local bare origins, confirmed cleanup', t => {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-product-')));
  const root = path.join(temp, 'work space');
  // Only this test's freshly created directory is disposable.
  t.after(() => fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(temp, 'empty-config'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'f@example.invalid',
    GIT_COMMITTER_EMAIL: 'f@example.invalid', GIT_ALLOW_PROTOCOL: 'file' };
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr); return r.stdout.trimEnd();
  };
  const put = (rel, text) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const run = (args, expected = true) => {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env });
    if (!expected) { assert.notEqual(r.status, 0); return r.stderr; }
    assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout);
  };
  put('.gitignore', '/projects/\n/worktrees/\n');
  git(root, 'init', '-q', '-b', 'main');
  const products = { api: 'dev', web: 'main', old: 'trunk', docs: 'main', jobs: 'main', files: 'main', assets: 'main' };
  for (const [name, base] of Object.entries(products)) {
    const rel = 'projects/' + name, repo = path.join(root, rel);
    put(rel + '/.gitignore', '.env\n.env.local\n.env.testing\n');
    git(repo, 'init', '-q', '-b', base);
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'seed');
    if (name === 'api') {
      git(repo, 'branch', 'main');
      git(repo, 'branch', 'release/nov');
    }
    const bare = path.join(temp, name + '.git');
    git(repo, 'clone', '-q', '--bare', '.', bare);
    git(repo, 'remote', 'add', 'origin', bare);
  }
  put('.codex/git-settings.json', JSON.stringify({ repos: { api: 'dev-default', web: 'main-default', old: 'custom' } }));
  const setups = run(['setup']).repos;
  assert.equal(setups.length, 7);
  assert.deepEqual(run(['doctor']).repos, setups);
  assert.deepEqual(Object.fromEntries(run(['profiles']).repos.map(r => [r.name, r.proposal])),
    { api: 'dev-default', old: 'custom', web: 'main-default', docs: 'main-default', jobs: 'main-default', files: 'main-default', assets: 'main-default' });
  assert.match(run(['task-plan', 'PRJ-1', '--repo', 'old'], false), /custom requires explicit base/);
  const custom = run(['task-plan', 'PRJ-100', '--repo', 'old', '--base', 'old=trunk']).tasks[0];
  assert.equal(custom.repos[0].base, 'trunk');
  assert.match(formatFlow(custom), /\| old \| `trunk`/);
  const flags = ['--worktree', '--', '--no-deps', '--database', 'name with spaces', '$literal'];
  const first = ['PRJ-1@release/nov', '--repo', 'api', '--repo', 'web', ...flags];
  const second = ['PRJ-2', '--repo', 'api', '--base', 'api=PRJ-1', '--depends-on', 'PRJ-1', ...flags];
  const preview = run(['task-plan', ...first]).tasks;
  assert.equal(preview[0].repos[0].base, 'release/nov');
  assert.equal(preview[0].repos[0].release, 'main');
  assert.equal(preview[0].repos[1].base, 'main');

  assert.equal(fs.existsSync(path.join(root, 'worktrees')), false);
  put('.git/beerpowers-products.lock', 'остаток предыдущей версии');
  assert.equal(fs.existsSync(path.join(root, 'memory/tasks/PRJ-1')), false);
  put('projects/api/.env', 'synthetic\n');
  put('projects/api/.env.testing', 'synthetic testing\n');
  put('projects/api/.env.local', 'synthetic local\n');
  put('.codex/bin/worktree-setup.mjs', "import fs from 'node:fs'; import path from 'node:path'; fs.writeFileSync(path.join(process.env.WORKSPACE_ROOT, 'seen.json'), JSON.stringify(process.argv.slice(2)));");
  run(['task-start', ...first]);
  const [dependent] = run(['task-start', ...second]).tasks;
  const r = dependent.repos[0];
  const tree = path.join(root, r.checkout), api = path.join(root, 'projects/api');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'seen.json'), 'utf8')), ['PRJ-2', 'api', tree, '--database', 'name with spaces', '$literal']);
  assert.equal(r.environment['.env'], 'available');
  assert.equal(fs.existsSync(path.join(tree, '.env')), false);
  assert.equal(git(api, 'branch', '--show-current'), 'dev');
  assert.equal(git(tree, 'branch', '--show-current'), 'PRJ-2');
  assert.equal(fs.existsSync(path.join(root, 'memory/tasks')), false);
  put('memory/tasks/PRJ-2/git-flow.md', formatFlow(dependent, 'lean'));
  assert.match(fs.readFileSync(path.join(root, 'memory/tasks/PRJ-2/git-flow.md'), 'utf8'), /## Зависимости/);
  assert.equal(run(['resolve', 'PRJ-2', 'api']).checkout, r.checkout);
  assert.match(run(['task-start', 'PRJ-2', '--repo', 'api'], false), /Каталог уже есть/);
  fs.unlinkSync(path.join(root, 'seen.json'));
  const copy = run(['task-start', 'PRJ-2', '--repo', 'api', '--', '--copy-env']);
  assert.equal(copy.tasks[0].repos[0].environment['.env'], 'copied');
  assert.equal(copy.tasks[0].repos[0].environment['.env.local'], 'copied');
  assert.equal(copy.tasks[0].repos[0].environment['.env.testing'], 'copied');
  assert.equal(fs.existsSync(path.join(root, 'seen.json')), false);
  fs.writeFileSync(path.join(tree, '.env'), 'existing');
  run(['task-start', 'PRJ-2', '--repo', 'api', '--copy-env']);
  assert.equal(fs.readFileSync(path.join(tree, '.env'), 'utf8'), 'existing');
  assert.equal(run(['worktrees-clear', 'PRJ-2']).candidates[0].eligible, false);
  for (const f of ['.env', '.env.testing', '.env.local']) fs.unlinkSync(path.join(tree, f));
  fs.writeFileSync(path.join(tree, 'unique'), 'fix\n');
  git(tree, 'add', 'unique'); git(tree, 'commit', '-qm', 'work');
  assert.equal(run(['merged', 'PRJ-2']).merged, false);
  assert.equal(run(['worktrees-clear', 'PRJ-2']).candidates[0].eligible, false);
  const force = run(['worktrees-clear', 'PRJ-2', '--force']);
  assert.equal(force.candidates[0].eligible, true);
  assert.deepEqual(force.candidates[0].unpublished, [git(tree, 'rev-parse', 'HEAD')]);
  assert.match(run(['worktrees-clear', 'PRJ-2', '--apply', '--confirm', force.planHash], false), /plan changed/);
  // Cherry-pick onto another parent; merge proof must come from patch equivalence.
  git(api, 'switch', 'dev');
  fs.writeFileSync(path.join(api, 'next'), 'next\n');
  git(api, 'add', 'next'); git(api, 'commit', '-qm', 'advance');
  git(api, 'cherry-pick', git(tree, 'rev-parse', 'HEAD'));
  git(api, 'push', '-q', 'origin', 'dev');
  assert.equal(run(['merged', 'PRJ-2']).repos[0].by, 'patch');
  const dry = run(['worktrees-clear', 'PRJ-2']);
  assert.equal(dry.candidates[0].eligible, true);
  assert.match(run(['worktrees-clear', 'PRJ-2', '--apply'], false), /Confirmation/);
  fs.writeFileSync(path.join(tree, 'unfinished'), 'dirty');
  assert.match(run(['worktrees-clear', 'PRJ-2', '--apply', '--confirm', dry.planHash], false), /plan changed/);
  fs.unlinkSync(path.join(tree, 'unfinished'));
  put('.codex/bin/worktree-teardown.mjs', 'process.exit(2)');
  assert.match(run(['worktrees-clear', 'PRJ-2', '--apply', '--confirm', dry.planHash], false), /teardown.*failed/);
  fs.unlinkSync(path.join(root, '.codex/bin/worktree-teardown.mjs'));
  assert.deepEqual(run(['worktrees-clear', 'PRJ-2', '--apply', '--confirm', dry.planHash]).removed, [r.checkout]);
  assert.equal(fs.existsSync(tree), false);
  git(api, 'rev-parse', '--verify', 'refs/heads/PRJ-2');
  const forced = run(['task-start', 'PRJ-3', '--repo', 'api', '--worktree']).tasks[0].repos[0];
  assert.equal(forced.checkout, 'worktrees/PRJ-3/api');
  assert.equal(git(api, 'branch', '--show-current'), 'dev');
  put('memory/tasks/PRJ-3/checkouts.json', JSON.stringify({ repos: [forced] }));
  git(api, 'commit', '--allow-empty', '-qm', 'advance default after task checkout');
  git(api, 'push', '-q', 'origin', 'dev');
  assert.notEqual(git(api, 'rev-parse', 'refs/remotes/origin/dev'), forced.baseSha);
  assert.equal(run(['resolve', 'PRJ-3', 'api']).baseSha, forced.baseSha, 'review resolves recorded task base');
  fs.unlinkSync(path.join(root,'memory/tasks/PRJ-3/checkouts.json'));
  put('memory/tasks/PRJ-3/preflight.md', 'Base-SHA api: ' + forced.baseSha + '\n');
  assert.equal(run(['resolve', 'PRJ-3', 'api']).baseSha, forced.baseSha, 'current preflight pins the same base');
  assert.equal(run(['task-plan', 'PRJ-3']).tasks[0].repos[0].baseSha, forced.baseSha, 're-entry cannot move the review base');
  put('projects/api/unfinished', 'preserve\n');
  const busy = run(['task-start', 'PRJ-4', '--repo', 'api']).tasks[0].repos[0];
  assert.equal(busy.checkout, 'worktrees/PRJ-4/api');
  assert.equal(git(api, 'branch', '--show-current'), 'dev');
  assert.match(run(['task-plan', 'PRJ-5@absent', '--repo', 'api'], false), /Release branch missing/);
  assert.deepEqual(run(['merged', 'PRJ-404']), { code: 'PRJ-404', merged: false, repos: [] });
  put('worktrees/PRJ-404/api/notes.txt', 'preserve');
  const orphan = run(['worktrees-clear', 'PRJ-404']);
  assert.equal(orphan.candidates[0].reason, 'unregistered directory');
  assert.deepEqual(run(['worktrees-clear', 'PRJ-404', '--apply', '--confirm', orphan.planHash]).removed, []);
  put('memory/tasks/PRJ-3/checkouts.json', JSON.stringify({ repos: [{ name: 'api' }, { name: 'web' }] }));
  assert.equal(run(['merged', 'PRJ-3']).merged, false, 'missing product branch prevents closure');
  put('.codex/bin/worktree-setup.mjs', 'process.exit(2)');
  assert.match(run(['task-start', 'PRJ-6', '--repo', 'api', '--worktree'], false), /setup.*failed[\s\S]*WORKSPACE_ROOT[\s\S]*worktree-setup.mjs/);
  assert.match(run(['task-start', 'PRJ-6', '--repo', 'api'], false), /Каталог уже есть/);
  assert.equal(run(['task-start', 'PRJ-6', '--resume', '--repo', 'api']).tasks[0].repos[0].existing, true);
  fs.unlinkSync(path.join(root, '.codex/bin/worktree-setup.mjs'));
  put('.codex/bin/worktree-setup', '#!/bin/bash\nprintf "%s\\n" "$1" "$2" "$4" > setup-args.txt\n');
  fs.chmodSync(path.join(root, '.codex/bin/worktree-setup'), 0o755);
  assert.equal(run(['task-start', 'PRJ-7', '--repo', 'api', '--', 'two words']).tasks[0].repos[0].setup,
    '.codex/bin/worktree-setup', 'fresh checkout invokes executable project hook using Git Bash on Windows');
  assert.equal(fs.readFileSync(path.join(root, 'setup-args.txt'), 'utf8').replaceAll('\r\n', '\n'), 'PRJ-7\napi\ntwo words\n');
  assert.match(run(['task-start', 'fix/header-scroll', '--repo', 'api', '--worktree'], false), /одним именем каталога/);
  const web = path.join(root, 'projects/web');
  git(web, 'switch', '-qc', 'REDESIGN-4');
  git(web, 'commit', '--allow-empty', '-qm', 'parent contract');
  git(web, 'push', '-q', 'origin', 'REDESIGN-4');
  const originalBase = git(web, 'rev-parse', 'HEAD');
  const [onBase] = run(['task-start', 'fix/header-scroll', '--repo', 'web', '--base', 'web=REDESIGN-4',
    '--depends-on', 'REDESIGN-4', '--reason', 'web=Использует новый контракт', '--', '--port']).tasks;
  assert.equal(onBase.repos[0].checkout, 'projects/web', 'clean chosen base can host the task');
  assert.equal(onBase.repos[0].flagsUnused, true);
  git(web, 'commit', '--allow-empty', '-qm', 'implement');
  assert.notEqual(git(web, 'rev-parse', 'HEAD'), originalBase);
  put('memory/tasks/fix/header-scroll/git-flow.md',
    '# Git-flow\n\n| Репозиторий | База | Выпуск |\n|---|---|---|\n| web | `REDESIGN-4` | — |\n\n' +
    '## Зависимости\n- Поверх ветки `REDESIGN-4` в `web`, эпик REDESIGN-3. MR в `REDESIGN-4`, не в `main`. В `docs` этой ветки нет.\n' +
    'Парная фронтовая — `WEB-2`, стартует после выкладки этой задачи на стенд. См. эпик `EPIC-12`.\n');
  assert.equal(run(['resolve', 'fix/header-scroll', 'web']).baseSha, originalBase);
  assert.equal(run(['task-checkout', 'fix/header-scroll']).baseSha, originalBase);
  const archive = run(['task-plan', 'fix/header-scroll']).tasks[0];
  assert.deepEqual(archive.dependencies, ['REDESIGN-4']);
  assert.equal(archive.repos[0].baseSha, originalBase);
  assert.match(formatFlow(onBase, 'lean'), /Использует новый контракт/);
  assert.doesNotMatch(formatFlow(onBase, 'trivial'), /## Зависимости/);
  const regular = run(['task-plan', 'NEXT-1', '--repo', 'api']).tasks[0];
  assert.equal(formatFlow(regular), null);
  const urgent = run(['task-plan', 'NEXT-1', '--repo', 'api', '--release-mode', 'api=срочно']).tasks[0];
  assert.match(formatFlow(urgent), /\| api \| — \| срочно \|/);
  assert.equal(formatFlow(urgent, 'trivial'), null);
  const cross = run(['task-start', 'NEXT-2@REDESIGN-4', '--repo', 'web', '--repo', 'docs']).tasks[0];
  assert.deepEqual(cross.repos.map(r => [r.checkout, r.base]), [['worktrees/NEXT-2/web', 'REDESIGN-4'], ['projects/docs', 'main']]);
  assert.equal(run(['task-checkout', 'NEXT-2', 'docs']).multi, true);
  const docs = path.join(root, 'projects/docs');
  git(docs, 'update-ref', '--no-deref', '-d', 'refs/remotes/origin/HEAD');
  assert.equal(run(['resolve', 'NEXT-2', 'docs']).base, 'main', 'server default works without local origin/HEAD');
  git(docs, 'remote', 'set-url', 'origin', path.join(temp, 'offline.git'));
  const resumed = run(['task-start', 'NEXT-2', '--repo', 'docs', '--resume']).tasks[0].repos[0];
  assert.equal(resumed.checkout, 'projects/docs');
  assert.equal(resumed.base, null, 'unavailable origin and absent cached default do not invent a historical base');
  assert.equal(resumed.baseSha, null);
  git(docs, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  assert.equal(run(['resolve', 'NEXT-2', 'docs']).baseSha, git(docs, 'rev-parse', 'refs/remotes/origin/main'));

  // Сбой менеджера зависимостей не уничтожает дерево и не запускает проектный хук.
  const jobs = path.join(root, 'projects/jobs');
  fs.writeFileSync(path.join(jobs, 'package-lock.json'), '{}\n');
  git(jobs, 'add', 'package-lock.json'); git(jobs, 'commit', '-qm', 'add fixture lockfile'); git(jobs, 'push', '-q', 'origin', 'main');
  const manager = process.platform === 'win32' ? 'fake-bin/npm.cmd' : 'fake-bin/npm';
  put(manager, process.platform === 'win32' ? '@echo off\nexit /b 2\n' : '#!/bin/sh\nexit 2\n');
  fs.chmodSync(path.join(root, manager), 0o755);
  const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH');
  env[pathKey] = path.join(root, 'fake-bin') + path.delimiter + env[pathKey];
  const failed = run(['task-start', 'DEPS-1', '--repo', 'jobs', '--worktree'], false);
  assert.match(failed, /worktrees\/DEPS-1\/jobs: npm --prefix .+ ci/);
  assert.equal(git(path.join(root, 'worktrees/DEPS-1/jobs'), 'branch', '--show-current'), 'DEPS-1');
  assert.deepEqual(run(['task-start', 'DEPS-2', '--repo', 'jobs', '--worktree', '--no-deps']).tasks[0].repos[0].installs, []);
});

test('confirmed cleanup inventories ignored dependency trees and protects user files', t => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bp-dependency-cleanup-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(temp)), fs.realpathSync(os.tmpdir()));
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = path.join(temp, 'outer'), repo = path.join(root, 'projects', 'api');
  const origin = path.join(temp, 'origin.git');
  const env = { ...process.env, GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(temp, 'empty'),
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'f@example.invalid', GIT_COMMITTER_EMAIL: 'f@example.invalid' };
  const git = (cwd, ...args) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr); return r.stdout.trimEnd();
  };
  const run = (args, success = true) => {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8' });
    if (!success) { assert.notEqual(r.status, 0); return r.stderr; }
    assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout);
  };
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(root, '.codex/bin'), { recursive: true });
  fs.writeFileSync(path.join(root, '.codex/bin/worktree-setup.mjs'), [
    "import fs from 'node:fs'; import path from 'node:path';",
    "for (const name of ['node_modules', 'vendor']) {",
    "  const dir = path.join(process.argv[4], name); fs.mkdirSync(dir);",
    "  fs.writeFileSync(path.join(dir, 'synthetic-dependency'), 'fixture');",
    "}",
  ].join('\n'));
  git(root, 'init', '-q', '-b', 'outer');
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, '.gitignore'), '/node_modules/\n/vendor/\n/.env\n/notes.local\n');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'original\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'synthetic');
  git(repo, 'clone', '-q', '--bare', '.', origin); git(repo, 'remote', 'add', 'origin', origin);
  const checkout = run(['task-start', 'QA-1', '--worktree']).tasks[0].repos[0].checkout;
  const tree = path.join(root, checkout);
  const plan = () => run(['worktrees-clear', 'QA-1']);
  const first = plan();
  assert.equal(first.candidates[0].eligible, true);
  assert.deepEqual(first.candidates[0].ignoredDerived.map(d => [d.path, d.topLevelEntries]), [
    [checkout + '/node_modules', 1], [checkout + '/vendor', 1],
  ]);
  fs.writeFileSync(path.join(tree, 'node_modules/another-entry'), 'fixture');
  assert.match(run(['worktrees-clear', 'QA-1', '--apply', '--confirm', first.planHash], false), /plan changed/);
  for (const name of ['notes.local', 'untracked.md', '.env']) {
    fs.writeFileSync(path.join(tree, name), 'synthetic placeholder');
    const blocked = run(['worktrees-clear', '--force']).candidates[0];
    assert.equal(blocked.eligible, false, name);
    assert(blocked.status.includes(name));
    if (name === '.env') assert.deepEqual(blocked.retainedEnv, [checkout + '/.env']);
    fs.unlinkSync(path.join(tree, name));
  }
  fs.writeFileSync(path.join(tree, 'tracked.txt'), 'manual\n');
  assert.equal(plan().candidates[0].eligible, false);
  git(tree, 'restore', 'tracked.txt');
  // A project teardown may remove its own dependencies. User files introduced
  // by teardown must still stop the final Git removal.
  const hook = path.join(root, '.codex/bin/worktree-teardown.mjs');
  fs.writeFileSync(hook, "import fs from 'node:fs'; import path from 'node:path'; fs.writeFileSync(path.join(process.argv[4], 'keep.txt'), 'manual');");
  assert.match(run(['worktrees-clear', 'QA-1', '--apply', '--confirm', plan().planHash], false), /candidate changed/);
  assert(fs.existsSync(path.join(tree, 'keep.txt')));
  fs.unlinkSync(path.join(tree, 'keep.txt'));
  fs.writeFileSync(hook, "import fs from 'node:fs'; import path from 'node:path'; const dir = path.join(process.argv[4], 'vendor'); fs.unlinkSync(path.join(dir, 'synthetic-dependency')); fs.rmdirSync(dir);");
  assert.deepEqual(run(['worktrees-clear', 'QA-1', '--apply', '--confirm', plan().planHash]).removed, [checkout]);
  assert.equal(fs.existsSync(tree), false);
  git(repo, 'rev-parse', '--verify', 'refs/heads/QA-1');
  const next = run(['task-start', 'QA-2', '--worktree']).tasks[0].repos[0].checkout;
  const nextDir = path.join(root, next);
  fs.writeFileSync(path.join(nextDir, 'tracked.txt'), 'pending\n');
  git(nextDir, 'commit', '-qam', 'unpublished');
  assert.equal(run(['worktrees-clear']).candidates[0].eligible, false);
  const forced = run(['worktrees-clear', '--force']);
  assert.equal(forced.candidates[0].unpublished.length, 1);
  assert.deepEqual(run(['worktrees-clear', '--force', '--apply', '--confirm', forced.planHash]).removed, [next]);
  git(repo, 'rev-parse', '--verify', 'refs/heads/QA-2');
});

test('worktree-add Claude и Codex одинаково готовят независимые деревья', {
  skip: !process.env.BEERPOWERS_CLAUDE_SOURCE && 'задай путь к исходному checkout Claude',
}, t => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bp-compare-trees-'));
  t.after(() => fs.rmSync(temp, {recursive:true, force:true, maxRetries:3}));
  const upstream = path.resolve(process.env.BEERPOWERS_CLAUDE_SOURCE, 'plugins/beerpowers/templates/bin/worktree-add');
  const env = {...process.env, GIT_ALLOW_PROTOCOL:'file', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:path.join(temp, 'empty'),
    GIT_AUTHOR_NAME:'Fixture', GIT_COMMITTER_NAME:'Fixture', GIT_AUTHOR_EMAIL:'f@example.invalid', GIT_COMMITTER_EMAIL:'f@example.invalid'};
  const bash = process.platform === 'win32'
    ? path.resolve(spawnSync('git', ['--exec-path'], {encoding:'utf8'}).stdout.trim(), '../../../bin/bash.exe') : 'bash';
  function exercise(host) {
    const root = path.join(temp, host + ' workspace');
    const repo = path.join(root, 'projects/web'), bin = path.join(root, 'managers');
    const projectBin = path.join(root, host === 'Claude' ? '.claude/bin' : '.codex/bin');
    for (const dir of [repo, bin, projectBin]) fs.mkdirSync(dir, {recursive:true});
    const cfg = {...env, WORKSPACE_ROOT:root};
    const pathKey = Object.keys(cfg).find(k => k.toUpperCase() === 'PATH');
    cfg[pathKey] = bin + path.delimiter + cfg[pathKey];
    const exec = (program, args) => spawnSync(program, args, {cwd:root, env:cfg, encoding:'utf8', windowsHide:true});
    const git = (cwd, ...args) => {
      const out = exec('git', ['-C', cwd, ...args]);
      assert.equal(out.status, 0, out.stderr); return out.stdout.trimEnd();
    };
    git(root, 'init', '-qb', 'outer');
    git(repo, 'init', '-qb', 'main');
    fs.writeFileSync(path.join(repo, 'package-lock.json'), '{}');
    fs.writeFileSync(path.join(repo, 'composer.lock'), '{}');
    fs.writeFileSync(path.join(repo, '.gitignore'), '.env*\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'seed');
    const origin = path.join(root, 'origin.git');
    git(repo, 'clone', '--bare', '-q', '.', origin); git(repo, 'remote', 'add', 'origin', origin); git(repo, 'fetch', '-q', 'origin');
    const shim = path.join(root, 'shim.mjs');
    fs.writeFileSync(shim, [
      "import fs from 'node:fs'; import path from 'node:path';",
      "const [name, ...args] = process.argv.slice(2), root = process.env.WORKSPACE_ROOT;",
      "const target = name === 'hook' ? args[2] : name === 'composer' ? args[1].slice('--working-dir='.length) : args[1];",
      "const relative = path.relative(root, target).split(path.sep).join('/');",
      "const event = [name, args.map(v => v.replace(target, relative)), fs.existsSync(path.join(target,'.env'))];",
      "fs.appendFileSync(path.join(root,'events.jsonl'), JSON.stringify(event) + '\\n');",
      "if (fs.existsSync(path.join(root, 'fail-' + name))) process.exit(7);",
    ].join('\n'));
    for (const name of ['npm', 'pnpm', 'composer']) {
      const stub = path.join(bin, name);
      fs.writeFileSync(stub, '#!/bin/sh\nnode "$WORKSPACE_ROOT/shim.mjs" ' + name + ' "$@"\n', {mode:0o755});
      if (process.platform === 'win32') fs.writeFileSync(stub + '.cmd', '@echo off\r\nnode "%WORKSPACE_ROOT%\\shim.mjs" ' + name + ' %*\r\n');
    }
    fs.writeFileSync(path.join(projectBin, 'worktree-setup'), '#!/bin/sh\nnode "$WORKSPACE_ROOT/shim.mjs" hook "$@"\n', {mode:0o755});
    const run = (task, ...flags) => {
      const out = host === 'Claude' ? exec(bash, [upstream, 'web', task, ...flags]) :
        exec(process.execPath, [cli, 'task-start', task, '--repo', 'web', '--worktree', ...flags]);
      return {status:out.status, msg:out.stdout + out.stderr};
    };
    const tree = task => path.join(root, 'worktrees', task, 'web');
    const success = out => assert.equal(out.status, 0, out.msg);
    const failed = out => assert.equal(out.status, 2, out.msg);
    fs.writeFileSync(path.join(repo, '.env'), 'fixture');
    fs.writeFileSync(path.join(repo, '.env.local'), 'fixture local');
    fs.writeFileSync(path.join(repo, '.env.testing'), 'fixture testing');
    success(run('TASK-1', '--copy-env', '--', '--database', 'two words'));
    assert.equal(git(tree('TASK-1'), 'branch', '--show-current'), 'TASK-1');
    failed(run('TASK-1'));
    fs.writeFileSync(path.join(tree('TASK-1'), '.env.local'), 'manual');
    fs.unlinkSync(path.join(tree('TASK-1'), '.env.testing'));
    success(run('TASK-1', '--copy-env'));
    assert.equal(fs.readFileSync(path.join(tree('TASK-1'), '.env.local'), 'utf8'), 'manual');
    assert.equal(fs.readFileSync(path.join(tree('TASK-1'), '.env.testing'), 'utf8'), 'fixture testing');
    failed(run('fix/nested'));
    assert.equal(fs.existsSync(tree('fix/nested')), false);
    fs.mkdirSync(tree('OCCUPIED'), {recursive:true});
    failed(run('OCCUPIED')); failed(run('OCCUPIED', '--copy-env'));
    git(repo, 'switch', '-qc', 'EXISTING', 'main');
    git(repo, 'commit', '--allow-empty', '-qm', 'existing task work');
    git(repo, 'push', '-q', 'origin', 'EXISTING:refs/heads/REMOTEONLY');
    git(repo, 'switch', '-q', 'main');
    success(run('EXISTING', '--', '--no-deps', '--flag'));
    assert.equal(git(tree('EXISTING'), 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'EXISTING'));
    assert.equal(fs.existsSync(path.join(tree('EXISTING'), '.env')), false);
    success(run('REMOTEONLY', '--no-deps'));
    assert.equal(git(tree('REMOTEONLY'), 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'main'));
    fs.writeFileSync(path.join(root, 'fail-npm'), '');
    const installFailure = run('INSTALL');
    assert.equal(installFailure.status, 1, installFailure.msg); assert.match(installFailure.msg, /npm --prefix/);
    assert.equal(git(tree('INSTALL'), 'branch', '--show-current'), 'INSTALL');
    fs.unlinkSync(path.join(root, 'fail-npm'));
    fs.writeFileSync(path.join(root, 'fail-hook'), '');
    const hookFailure = run('HOOK', '--no-deps', '--', '--flag');
    assert.equal(hookFailure.status, 1, hookFailure.msg); assert.match(hookFailure.msg, /worktree-setup/);
    assert.equal(git(tree('HOOK'), 'branch', '--show-current'), 'HOOK');
    fs.unlinkSync(path.join(root, 'fail-hook'));
    fs.unlinkSync(path.join(bin, 'composer'));
    if (process.platform === 'win32') fs.unlinkSync(path.join(bin, 'composer.cmd'));
    if (exec(bash, ['-c', 'command -v composer']).status !== 0) {
      const missing = run('MISSING');
      success(missing);
      assert.match(missing.msg, /composer (?:в PATH нет|install)|"program":"composer","status":"missing"/);
    }
    fs.unlinkSync(path.join(repo, 'composer.lock'));
    fs.writeFileSync(path.join(repo, 'pnpm-lock.yaml'), '');
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'pnpm fixture'); git(repo, 'push', '-q', 'origin', 'main');
    success(run('PNPM', '--copy-env'));
    git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    git(repo, 'remote', 'set-url', 'origin', path.join(root, 'offline.git'));
    success(run('OFFLINE', '--no-deps'));
    assert.equal(git(tree('OFFLINE'), 'rev-parse', 'HEAD'), git(repo, 'rev-parse', 'origin/main'));
    return fs.readFileSync(path.join(root, 'events.jsonl'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  }
  const original = exercise('Claude');
  assert.deepEqual(original.slice(0, 7).map(event => event[0]), ['npm', 'composer', 'hook', 'hook', 'hook', 'npm', 'hook']);
  assert.deepEqual(exercise('Codex'), original);
});
