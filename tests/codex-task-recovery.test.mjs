import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const handler = fileURLToPath(new URL('../plugins/beerpowers/bin/workspace.pl', import.meta.url));
const journal = '.git/beerpowers-task-start-7.json';
const first = 'winter-route', second = 'dependent-form';

function fixture(t) {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'beerpowers-recovery-')));
  const root = path.join(temp, 'outer workspace');
  const repo = path.join(root, 'projects/api');
  fs.mkdirSync(repo,{recursive:true});
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(temp)),fs.realpathSync.native(os.tmpdir()));
    fs.rmSync(temp,{recursive:true,force:true,maxRetries:4});
  });
  const env = {...process.env, GIT_CONFIG_GLOBAL:path.join(temp,'empty.gitconfig'), GIT_CONFIG_NOSYSTEM:'1',
    GIT_ALLOW_PROTOCOL:'file', GIT_TERMINAL_PROMPT:'0', GIT_AUTHOR_NAME:'Fixture', GIT_COMMITTER_NAME:'Fixture',
    GIT_AUTHOR_EMAIL:'fixture@example.invalid', GIT_COMMITTER_EMAIL:'fixture@example.invalid',
    BEERPOWERS_NODE:process.execPath,
    BEERPOWERS_TESTS_JSON:JSON.stringify({api:{command:'git diff --check',source:'README.md',profile:'dev-default'}})};
  let perl = process.env.BEERPOWERS_PERL || 'perl';
  if (!process.env.BEERPOWERS_PERL && process.platform === 'win32') {
    perl = execFileSync('where.exe',['git.exe'],{encoding:'utf8'}).trim().split(/\r?\n/)
      .map(file=>path.resolve(path.dirname(file),'../usr/bin/perl.exe')).find(file=>fs.existsSync(file));
    assert.ok(perl,'Git for Windows Perl');
  }
  const git = (cwd,...args) => execFileSync('git',['-C',cwd,...args],{env,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  const call = (...args) => spawnSync(perl,[handler,...args],{cwd:root,env,encoding:'utf8',windowsHide:true,timeout:90000});
  const pass = (...args) => { const r=call(...args); assert.equal(r.status,0,r.stderr || r.error?.message); return r.stdout; };
  const reject = (pattern,...args) => { const r=call(...args); assert.notEqual(r.status,0); assert.match(r.stderr,pattern); };
  const put = (name,data) => {
    const file = path.join(root,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,data);
  };
  const read = name => fs.readFileSync(path.join(root,name),'utf8');
  const exists = name => fs.existsSync(path.join(root,name));
  git(root,'init','-qb','workspace');
  git(repo,'init','-qb','dev');
  put('projects/api/README.md','Run git diff --check.\n');
  git(repo,'add','README.md'); git(repo,'commit','-qm','seed');
  git(repo,'branch','main');
  git(repo,'switch','-qc','release/winter');
  put('projects/api/release.txt','Winter release.\n');
  git(repo,'add','release.txt'); git(repo,'commit','-qm','release only');
  const release = git(repo,'rev-parse','HEAD');
  git(repo,'switch','-q','dev');
  const origin = path.join(temp,'origin.git');
  git(repo,'clone','-q','--bare','.',origin);
  git(repo,'remote','add','origin',origin);
  pass('apply');
  put('.codex/bin/worktree-setup.mjs',[
    "import fs from 'node:fs';", "import path from 'node:path';",
    "const p = path.join(process.env.WORKSPACE_ROOT,'.git');",
    "fs.appendFileSync(path.join(p,'fixture-hooks.jsonl'), JSON.stringify(process.argv.slice(2)) + '\\n');",
    "if (fs.existsSync(path.join(p,'fixture-block-setup'))) process.exit(2);",
  ].join('\n'));
  git(root,'add','.'); git(root,'commit','-qm','configured');
  const prepare = (code, kind, markdown, ...args) => execFileSync(process.execPath,
    [path.join(path.dirname(handler),'task-integrations.mjs'),'prepare',code,kind,'--repo','api',...args],
    {cwd:root,env,input:markdown,encoding:'utf8'});
  return {root,repo,release,git,pass,reject,exists,read,put,prepare,head:git(root,'rev-parse','HEAD')};
}


test('resume reads archival evidence without a preflight or knowledge of earlier port journals', t => {
  const f = fixture(t);
  f.put('memory/tasks/' + first + '/review-report.md', '# Review\nAPPROVED\n');
  f.put(journal, 'obsolete');
  const before = f.git(f.root,'rev-parse','HEAD');
  const result = f.pass('task-start',first,'--preview');
  assert.match(result,/review-report\.md/);
  assert.equal(f.read(journal),'obsolete');
  assert.equal(f.exists('memory/tasks/' + first + '/preflight.md'),false);
  assert.equal(f.git(f.root,'rev-parse','HEAD'),before);
});
for (const kind of ['trivial','lean','feature']) {
  test(kind + ' creates the class-specific files on ordinary and release bases', t => {
    const f = fixture(t);
    f.put('unrelated.txt','staged for another task');
    f.git(f.root,'add','--','unrelated.txt');
    for (const [code,base] of [[first,''], [second,'@release/winter']]) {
      const before = f.git(f.root,'rev-parse','HEAD');
      const markdown = kind === 'trivial' ? '' : '# ' + code + '\n\n**Класс:** ' + kind +
        '. Одна форма.\n\n2026-11-20\n> Сохранить фокус.\n\nПриёмка: поле активно.\n';
      const prepared = JSON.parse(f.prepare(code + base,kind,markdown));
      assert.equal(f.git(f.root,'rev-parse','HEAD'),before);
      if (prepared.artifacts.length) {
        f.git(f.root,'add','--',...prepared.artifacts);
        f.git(f.root,'commit','--only','-m','docs: подготовить задачу','--',...prepared.artifacts);
      }
      const dir = 'memory/tasks/' + code;
      assert.equal(f.exists(dir + '/git-flow.md'), Boolean(base));
      assert.equal(f.exists(dir + '/preflight.md'), kind !== 'trivial');
      assert.equal(f.exists(dir + '/tracker'), false);
      if (markdown) assert.equal(f.read(dir + '/preflight.md'),markdown);
      if (base) assert.match(f.read(dir + '/git-flow.md'), /release\/winter/);
      if (kind === 'trivial' && !base) {
        assert(!f.exists(dir));
        assert.equal(f.git(f.root,'rev-parse','HEAD'),before);
      }
      assert.equal(f.git(f.root,'diff','--cached','--name-only'),'unrelated.txt');
      assert.equal(f.git(f.repo,'branch','--show-current'),code);
      f.git(f.repo,'switch','dev');
    }
  });
}

test('interrupted worktree setup leaves artifacts and checkout; resume preserves manual work', t => {
  const f = fixture(t), dir = 'memory/tasks/' + first;
  f.put('.git/fixture-block-setup','');
  assert.throws(() => f.prepare(first,'lean','# Initial decision\n','--worktree'), /setup/i);
  assert(f.exists('worktrees/' + first + '/api/.git'));
  f.put(dir + '/preflight.md','# Manual decision\n');
  const hookLog = f.read('.git/fixture-hooks.jsonl');
  f.prepare(first,'lean','','--worktree');
  assert.equal(f.read(dir + '/preflight.md'),'# Manual decision\n');
  assert.equal(f.read('.git/fixture-hooks.jsonl'),hookLog);
});
