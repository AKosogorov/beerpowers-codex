import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const bin = fileURLToPath(new URL('../plugins/beerpowers/bin/', import.meta.url));
const key = 'PROJECT-42';
const tests = Object.fromEntries(['api', 'web'].map(name => [name, { command: 'git diff --check', source: 'README.md' }]));

function perl() {
  if (process.platform !== 'win32') return 'perl';
  const candidates = execFileSync('where.exe', ['git.exe'], { encoding: 'utf8' }).trim().split(/\r?\n/);
  for (const candidate of candidates) {
    const file = path.resolve(path.dirname(candidate), '../usr/bin/perl.exe');
    if (fs.existsSync(file)) return file;
  }
  throw new Error('Git for Windows Perl missing');
}

function workspace(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'beerpowers-integrations-'));
  const root = path.join(temp, 'workspace with spaces');
  fs.mkdirSync(root);
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(temp)), fs.realpathSync(os.tmpdir()));
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(temp, 'empty.gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'example@example.invalid',
    GIT_COMMITTER_EMAIL: 'example@example.invalid', GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0',
    BEERPOWERS_NODE: process.execPath, BEERPOWERS_TESTS_JSON: JSON.stringify(tests) };
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env, stdio: ['ignore','pipe','pipe'] }).trim();
  const put = (rel, value) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');
  const run = (cmd, ...args) => exec(cmd, args, { cwd: root, env, encoding: 'utf8', timeout: 90000, windowsHide: true });
  const perlPath = perl();
  const route = (...args) => run(perlPath, path.join(bin, 'workspace.pl'), ...args);
  const node = (command, ...args) => run(process.execPath, path.join(bin, command + '.mjs'), ...args);
  git(root, 'init', '-qb', 'workspace');
  put('.codex/git-settings.json', JSON.stringify({ repos: { api: 'dev-default', web: 'main-default' } }));
  const heads = {};
  for (const [name, base] of [['api','dev'], ['web','main']]) {
    const repo = path.join(root, 'projects', name);
    put(`projects/${name}/README.md`, `# ${name}\n\nRun git diff --check.\n`);
    put(`projects/${name}/index.html`, '<button id="buy" style="width: 120px">Buy</button>\n');
    git(repo, 'init', '-qb', base);
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'seed ' + name);
    if (name === 'api') git(repo, 'branch', 'main');
    const bare = path.join(temp, name + '.git');
    git(repo, 'clone', '-q', '--bare', '.', bare);
    git(repo, 'remote', 'add', 'origin', bare);
    git(repo, 'fetch', '-q', 'origin');
    git(repo, 'remote', 'set-head', 'origin', base);
    heads[name] = git(repo, 'rev-parse', 'HEAD');
  }
  const prepare = (ref, kind, markdown, ...args) => {
    const run = exec(process.execPath, [path.join(bin,'task-integrations.mjs'), 'prepare', ref, kind, ...args],
      {cwd:root, env, encoding:'utf8', timeout:90000});
    run.child.stdin.end(markdown);
    return run;
  };
  return { temp, root, git, put, read, route, node, env, heads, prepare };
}

async function server(t, handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve,reject) => srv.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    srv.closeAllConnections();
    await new Promise(resolve => srv.close(resolve));
  });
  return 'http://127.0.0.1:' + srv.address().port;
}

test('new preview reads a project adapter without an on-disk snapshot', async t => {
  const {root, put, route, env} = workspace(t);
  const source = `
    const [action,key,comments] = process.argv.slice(2);
    if (action !== 'read' || comments !== '--comments') throw Error('Bad read arguments');
    console.log(JSON.stringify({key, statement:'Project tracker', comments:[]}));
  `;
  put('.codex/bin/acme-tracker.mjs',source);
  put('.codex/bin/second-tracker.mjs',source);
  await assert.rejects(route('task-start',key,'--preview'),/acme.*second/);
  env.BEERPOWERS_TRACKER_ADAPTER = 'acme';
  const result = JSON.parse((await route('task-start',key,'--preview')).stdout);
  assert.equal(result.tasks[0].tracker.statement,'Project tracker');
  assert(!fs.existsSync(path.join(root,'.codex/.cache/task-start')));
});

test('trivial tracker task reads comments and creates only the exceptional base table', async t => {
  const {root,git,put,read,route,prepare} = workspace(t);
  const api = path.join(root,'projects/api'), web = path.join(root,'projects/web');
  put('.codex/bin/project-tracker.mjs', `
    const [action,key,...args] = process.argv.slice(2);
    if (action !== 'read' || args.join(' ') !== '--comments') throw Error('Unexpected attachment save');
    console.log(JSON.stringify({key,statement:'Fix a typo',comments:[]}));
  `);
  await route('apply');
  git(root,'add','.'); git(root,'commit','-qm','configure');
  const before = git(root,'rev-parse','HEAD');
  const source = JSON.parse((await route('task-start',key)).stdout);
  assert.equal(source.tasks[0].tracker.statement,'Fix a typo');
  await prepare(key,'trivial','','--repo','web');
  assert(!fs.existsSync(path.join(root,'memory/tasks',key)));
  assert.equal(git(root,'rev-parse','HEAD'),before);
  git(web,'switch','main');
  git(api,'branch','release/autumn');
  git(api,'push','origin','release/autumn');
  const other = 'PROJECT-43';
  await prepare(other + '@release/autumn','trivial','','--repo','api','--repo','web');
  assert.deepEqual(fs.readdirSync(path.join(root,'memory/tasks',other)),['git-flow.md']);
  assert.match(read('memory/tasks/' + other + '/git-flow.md'),/release\/autumn/);
  assert.equal(git(api,'branch','--show-current'),other);
  assert.equal(git(web,'branch','--show-current'),other);
});

test('workspace.pl configures two repositories, previews and resumes the tracker task through the public route', async t => {
  const { root, git, put, read, route, node, env, heads, prepare } = workspace(t);
  const issue = { key, summary: 'Изменить карточку', description: 'Показать дату заказа.', status: { display: 'Открыта' } };
  let denied = false;
  let attachment = 'sample fixture';
  const requests = [];
  env.YANDEX_TRACKER_API_HOST = await server(t, (req, res) => {
    requests.push(req.method + ' ' + req.url);
    const route = new URL(req.url, 'http://localhost').pathname;
    const prefix = '/v2/issues/' + key;
    if (denied) { res.writeHead(403); res.end('{}'); return; }
    assert.equal(req.method, 'GET');
    assert.equal(req.headers.authorization, 'OAuth fixture');
    if (route === '/download/sample.txt') { res.end(attachment); return; }
    const payload = route === prefix ? issue : route === prefix + '/comments' ? [{ id: 1, text: 'Сохранить порядок строк.', createdBy: { display: 'Оператор' } }] :
      route === prefix + '/attachments' ? [{ id: '10', name: 'sample.txt', content: '/download/sample.txt' }] : null;
    res.writeHead(payload ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });

  await route('plan');
  assert(!fs.existsSync(path.join(root, 'memory')));
  await route('apply');
  await route('doctor');
  for (const name of Object.keys(tests)) assert.match(read('memory/commands/' + name + '.md'), /git diff --check/);
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'configured');
  const before = git(root, 'rev-parse', 'HEAD');
  const api = path.join(root, 'projects/api');
  const web = path.join(root, 'projects/web');
  const folder = 'memory/tasks/' + key;
  put('projects/api/local.txt', 'existing checkout state\n');
  denied = true;
  await assert.rejects(route('task-start', key, '--preview'), /403|unavailable/i);
  assert(!fs.existsSync(path.join(root, folder)));
  denied = false;
  const initial = await route('task-start', key, '--preview');
  assert(!fs.existsSync(path.join(root, folder)));
  assert.match(initial.stdout, /Сохранить порядок строк/);
  assert(!fs.existsSync(path.join(root,'.codex/.cache/task-start',key)));
  assert(!requests.some(request => request.includes('/attachments')));
  assert.equal(git(root, 'rev-parse', 'HEAD'), before);
  assert.equal(git(api, 'branch', '--show-current'), 'dev');
  assert.equal(git(web, 'branch', '--show-current'), 'main');

  const preflight = '# ' + key + '\n\nКласс: lean. Existing form.\n\nПостановка: tracker/task.md\n';
  const prepared = JSON.parse((await prepare(key, 'lean', preflight, '--repo', 'api', '--repo', 'web')).stdout);
  assert.equal(git(root,'rev-parse','HEAD'), before);
  git(root,'add','--',...prepared.artifacts);
  git(root,'commit','--only','-m','docs: подготовить изменение карточки','--',...prepared.artifacts);
  assert.equal(read('projects/api/local.txt'), 'existing checkout state\n');
  assert.equal(git(api, 'branch', '--show-current'), 'dev');
  assert.equal(git(web, 'branch', '--show-current'), key);
  const linked = path.join(root, 'worktrees', key, 'api');
  assert.equal(git(linked, 'branch', '--show-current'), key);
  assert(!fs.existsSync(path.join(root,folder,'checkouts.json')));
  for (const [name, base, checkout] of [['api','dev','worktrees/' + key + '/api'], ['web','main','projects/web']]) {
    const row = JSON.parse((await node('git-workspace','resolve',key,name)).stdout);
    assert.equal(read(folder + '/preflight.md'), preflight);
    assert.equal(row.base, base);
    assert.equal(row.baseSha, heads[name]);
    assert.equal(row.checkout, checkout);
    assert.equal(git(path.join(root, checkout), 'rev-parse', 'HEAD'), heads[name]);
  }
  const start = git(root, 'rev-parse', 'HEAD');
  assert.notEqual(start, before);
  const paths = git(root, 'diff', '--name-only', before, start).split(/\r?\n/);
  for (const name of ['preflight.md', 'tracker/task.md']) assert(paths.includes(folder + '/' + name), name);
  assert(!paths.some(p => p.includes('task-attachment')));
  assert.match(read(folder + '/preflight.md'), /Показать дату заказа|tracker\/task\.md/);
  assert.equal(read(folder + '/tracker/task-attachment/sample.txt'), 'sample fixture');
  const original = read(folder + '/tracker/task.md');
  const beforeResume = requests.length;
  await route('task-start', key);
  assert(requests.length > beforeResume, 'resume checks the current tracker state');
  assert.equal(git(root, 'rev-parse', 'HEAD'), start);
  assert.equal(read(folder + '/tracker/task.md'), original);

  attachment = 'new contents';
  await assert.rejects(route('task-start',key,'MISSING-43'), error => {
    assert.match(error.stderr,/MISSING-43.*404/);
    const [completed] = JSON.parse(error.stdout).tasks;
    assert.equal(completed.code,key);
    assert.ok(completed.tracker.changes.some(c => c.kind === 'attachment' && c.name === 'sample.txt'));
    return true;
  });
  assert.equal(read(folder + '/tracker/task-attachment/sample.txt'), attachment);
  issue.description += ' Добавить дату возврата.';
  const preview = await route('task-start', key, '--preview');
  assert.match(preview.stdout, /Добавить дату возврата|Описание/);
  assert.equal(read(folder + '/tracker/task.md'), original);
  assert.equal(git(root, 'rev-parse', 'HEAD'), start);
  await route('task-start', key);
  assert.equal(git(root,'rev-parse','HEAD'),start);
  git(root,'add','--',folder + '/tracker/task.md');
  git(root,'commit','--only','-m','docs: сохранить требование о дате возврата','--',folder + '/tracker/task.md');
  const changed = git(root, 'rev-parse', 'HEAD');
  assert.notEqual(changed, start);
  assert.match(git(root, 'show', 'HEAD:' + folder + '/tracker/task.md'), /Добавить дату возврата/);
  await route('task-start', key);
  assert.equal(git(root, 'rev-parse', 'HEAD'), changed);
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(git(linked, 'rev-parse', 'HEAD'), heads.api);
  assert.equal(git(web, 'rev-parse', 'HEAD'), heads.web);
  for (const [name,cwd] of [['api',linked],['web',web]]) {
    const file = name + '-date.txt';
    fs.writeFileSync(path.join(cwd,file),'2026-11-28\n');
    git(cwd,'add',file);
    git(cwd,'commit','-qm','date for ' + name);
    env.BEERPOWERS_REPO = name;
    const source = git(cwd,'rev-parse','HEAD');
    git(cwd,'diff','--check',heads[name],source);
    put(folder + '/repos/' + name + '/test-cases.md','Full run: ' + source + ' exit=0\n');
    const result = await route('review-diff',key,heads[name],source);
    assert(result.stdout.includes('Base: ' + heads[name]));
    assert(result.stdout.includes('Source: ' + source));
    const patch = /^Patch: (.+)$/m.exec(result.stdout)[1].trim();
    assert(fs.readFileSync(patch,'utf8').includes('+++ b/' + file));
    await assert.rejects(route('review-diff',key,heads[name === 'api' ? 'web' : 'api'],source),/Review base differs/);
  }
});

test('layout-check separates a label edit from a measured change to button width', async t => {
  const { root, git, put, read, node } = workspace(t);
  const checkout = path.join(root, 'projects/web');
  put('.codex/workspace.json', JSON.stringify({ schemaVersion: 1 }));
  git(checkout, 'switch', '-c', key);
  put('projects/web/index.html', '<button id="buy" style="width: 120px">Pay</button>\n');
  assert.match((await node('layout-check', key, 'web')).stdout, /^pass  index\.html$/m);
  const uri = await server(t, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(read('projects/web/index.html'));
  });
  put('scenario.json', JSON.stringify({ baseUrl: uri, scenarios: [{ name: 'width', viewport: 'desktop',
    steps: [{ goto: '/' }, { wait: { selector: '#buy' } }], state: { width: 'document.querySelector("#buy").getBoundingClientRect().width' } }] }));
  async function width(out) {
    await node('cdp-run', 'scenario.json', '--out', out);
    const row = JSON.parse(read(out).trim());
    assert.equal(row.ok, true);
    return row.state.width;
  }
  assert.equal(await width('before.jsonl'), 120);
  put('projects/web/index.html', '<button id="buy" style="width: 260px">Pay</button>\n');
  await assert.rejects(node('layout-check', key, 'web'), err => err.code === 1 && /^fail  index\.html.*style/m.test(err.stdout));
  assert.equal(await width('after.jsonl'), 260);
});

test('fresh hook runs the charter layout command from each active package path', async t => {
  const {temp,root,git,put,read,route,env} = workspace(t);
  // UI-команда нужна в реально сгенерированном уставе.
  env.BEERPOWERS_VIEWPORTS_JSON = JSON.stringify([{name:'desktop',width:1280,height:900,mobile:false}]);
  await route('apply');
  const charter = read('.codex/team-charter.md');
  const cmd = /\x60(node "\$packageRoot\/bin\/layout-check\.mjs" <КОД> <репо>…)\x60/.exec(charter)?.[1];
  assert.ok(cmd);
  git(path.join(root,'projects/web'),'switch','-qc',key);
  put('projects/web/label.txt','unit test\n');
  const windows = process.platform === 'win32';
  for (const version of ['1.0.0','1.0.1']) {
    const pkg = path.join(temp,"BeerPowers Bob's cache",version);
    fs.cpSync(path.resolve(bin,'..'),pkg,{recursive:true});
    const manifest = path.join(pkg,'.codex-plugin/plugin.json');
    fs.writeFileSync(manifest,JSON.stringify({...JSON.parse(fs.readFileSync(manifest,'utf8')),version}));
    const hook = execFileSync(perl(),[path.join(pkg,'hooks/dispatch.pl')],{
      cwd:root,env,encoding:'utf8',input:JSON.stringify({hook_event_name:'SessionStart',cwd:root}),
    });
    const ctx = JSON.parse(hook).hookSpecificOutput.additionalContext;
    const assignment = ctx.split('\n').find(line => line.startsWith(windows ? '$packageRoot = ' : 'packageRoot='));
    assert(assignment?.includes(version));
    const source = assignment + '\n' + cmd.replace('<КОД>',key).replace('<репо>…','web');
    const output = execFileSync(windows ? 'powershell.exe' : 'sh',
      windows ? ['-NoProfile','-NonInteractive','-Command',source + '\nexit $LASTEXITCODE'] : ['-c',source],
      {cwd:root,env,encoding:'utf8',windowsHide:true});
    assert.match(output,/projects\/web/);
    assert.equal(read('.codex/team-charter.md'),charter);
  }
});
