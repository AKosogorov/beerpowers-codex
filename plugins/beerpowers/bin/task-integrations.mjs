// Читает источники постановки и готовит выбранные тимлидом продукты из внешнего workspace.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { branchName, git, root, safe } from './lib/git-repositories.mjs';
import { runTaskStart } from './git-workspace.mjs';
import { formatFlow } from './git-flow-format.mjs';
import { showHelp } from './lib/cli-help.mjs';

showHelp('task-integrations.mjs task-start TASK[@BASE]... [--preview] [--worktree] [-- HOOK_ARGS...]\n' +
  'task-integrations.mjs prepare TASK[@BASE] trivial|lean|feature --repo NAME... [Git options] < preflight.md',
  ['task-start', 'prepare']);

const trackerKey = /^[A-Z][A-Z0-9_]*-[0-9]+$/;
function adapter(name, args) {
  const script = fileURLToPath(new URL('./' + name + '.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (name === 'tracker' && result.status === 2) return null;
  if (result.status !== 0) throw Error(result.stderr.trim() || name + ' failed');
  return JSON.parse(result.stdout);
}

function taskRef(value) {
  const [code, base, ...extra] = value.split('@');
  branchName(code, true);
  if (base !== undefined) branchName(base);
  if (extra.length) throw Error('Invalid task reference: ' + value);
  return {code, base};
}

function parseRequest(args) {
  const tasks = [], flags = [], notes = [];
  let hookArgs = [], afterTaskFlags = false;
  for (const [i, arg] of args.entries()) {
    if (arg === '--') { hookArgs = args.slice(i + 1); break; }
    if (['--preview', '--worktree', '--copy-env', '--no-deps'].includes(arg)) {
      flags.push(arg);
      if (tasks.length) afterTaskFlags = true;
    } else if (arg.startsWith('--')) {
      throw Error('Unknown task-start option: ' + arg);
    } else if (tasks.length && (notes.length || /\s|[^\x20-\x7e]/u.test(arg) ||
        (afterTaskFlags && !arg.includes('@') && !trackerKey.test(arg)))) {
      notes.push(arg);
    } else {
      const task = taskRef(arg);
      if (tasks.some(t => {
        const a = t.code.toLowerCase(), b = task.code.toLowerCase();
        return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
      })) throw Error('Repeated or nested task: ' + task.code);
      tasks.push(task);
    }
  }
  if (!tasks.length) throw Error('Expected a task code or descriptive name');
  return {tasks, flags, hookArgs, clarification: notes.join(' ')};
}

function taskDir(code) {
  let dir = 'memory/tasks';
  for (const part of code.split('/')) {
    if (fs.existsSync(safe(dir)) && fs.readdirSync(safe(dir)).some(s => s !== part && s.toLowerCase() === part.toLowerCase()))
      throw Error('Case collision: ' + dir + '/' + part);
    dir += '/' + part;
  }
  return dir;
}

function inspectTask(task, preview) {
  const dir = taskDir(task.code);
  const existing = fs.statSync(safe(dir), {throwIfNoEntry:false})?.isDirectory() ?? false;
  Object.assign(task, {dir, existing});
  if (existing) task.materials = fs.readdirSync(safe(dir)).sort();
  if (trackerKey.test(task.code)) {
    const action = preview ? 'preview' : existing ? 'sync' : 'read';
    task.tracker = adapter('tracker', [action, task.code, ...(action === 'read' ? ['--comments'] : [])]);
    if (!task.tracker) task.source = 'Запросить у пользователя текст задачи и комментарии.';
    if (action === 'sync' && task.tracker)
      task.diff = git(root, ['diff', 'HEAD', '--', dir + '/tracker/task.md']);
  } else {
    const preflight = dir + '/preflight.md';
    if (fs.existsSync(safe(preflight))) task.statement = fs.readFileSync(safe(preflight), 'utf8');
    task.source = existing ? 'Прочитать материалы задачи и уточнить, что изменилось.' :
      'Постановка пользователя или полный пункт memory/tech-debt/tech-debt.md';
  }
}

function inspect(request) {
  const preview = request.flags.includes('--preview');
  const completed = [];
  for (const task of request.tasks) {
    try {
      inspectTask(task, preview);
      completed.push(task);
    } catch (error) {
      if (completed.length) console.log(JSON.stringify({...request, tasks:completed}, null, 2));
      throw Error(task.code + ': ' + error.message);
    }
  }
  return request;
}

function createFile(file, content) {
  fs.mkdirSync(path.dirname(safe(file)), {recursive:true});
  fs.writeFileSync(safe(file), content, {flag:'wx'});
}

// Решения о классе, продуктах и объёме принимает тимлид по постановке.
// На возврате он сопоставляет свежую выгрузку с работой и сам формулирует коммит.
function prepare([ref, kind, ...options]) {
  const {code} = taskRef(ref ?? '');
  if (!['lean', 'feature', 'trivial'].includes(kind)) throw Error('Expected task class');
  const dir = taskDir(code);
  const existing = fs.existsSync(safe(dir));
  const preflight = dir + '/preflight.md';
  const flow = dir + '/git-flow.md';
  const args = [ref, ...(existing ? ['--resume'] : []), ...options];
  const paths = [];
  let tracker;
  const markdown = process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '');
  if (!existing && kind !== 'trivial' && !markdown.trim()) throw Error('Expected the task preflight on stdin');
  const needsSnapshot = !existing || (markdown.trim() && !fs.existsSync(safe(preflight)) &&
    !fs.existsSync(safe(dir + '/tracker/task.md')));
  const result = runTaskStart(args, plan => {
    if (kind !== 'trivial' && needsSnapshot && trackerKey.test(code)) {
      tracker = adapter('tracker', ['sync', code]);
      if (tracker) paths.push(dir + '/tracker/task.md');
    }
    if (kind !== 'trivial' && markdown.trim() && !fs.existsSync(safe(preflight))) {
      createFile(preflight, markdown);
      paths.push(preflight);
    }
    const body = formatFlow(plan, kind);
    if (body && !fs.existsSync(safe(flow))) {
      createFile(flow, body);
      paths.push(flow);
    }
  });
  return {...result, artifacts:paths, tracker};
}

try {
  if (!fs.existsSync(safe('.git')) || git(root, ['rev-parse','--show-prefix']))
    throw Error('Open the outer Git workspace');
  const [mode, ...args] = process.argv.slice(2);
  let result;
  if (mode === 'task-start') result = inspect(parseRequest(args));
  else if (mode === 'prepare') result = prepare(args);
  else throw Error('Expected task-start or prepare');
  console.log(JSON.stringify(result, null, 2));
} catch (error) { console.error(error.message); process.exitCode = 1; }
