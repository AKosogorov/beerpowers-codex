// Управляет Git-базами задач, инвентарём репозиториев и жизненным циклом рабочих деревьев.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cleanupTaskCode, cleanupInventory } from './lib/cleanup-paths.mjs';
import { quoteCommandArgument, runProjectHook as invokeHook } from './lib/project-worktree-hooks.mjs';
import { root, safe, fail, git, branchName, discover, remoteState, profileDetails, proposeProfile, taskData,
  worktrees, checkedOut, taskCheckout, taskProducts, localSha, resolveLocal, mergeEvidence, fetchBranch } from './lib/git-repositories.mjs';

import { showHelp } from './lib/cli-help.mjs';

const usage = `git-workspace.mjs setup|doctor|profiles
git-workspace.mjs resolve TASK REPO
git-workspace.mjs task-checkout TASK [REPO]
git-workspace.mjs merged TASK [--repo REPO]
git-workspace.mjs task-plan|task-start TASK[@RELEASE] [--repo REPO]... [--base REPO=BRANCH] [--reason REPO=TEXT] [--release-mode REPO=MODE] [--depends-on TASK] [--worktree] [--copy-env] [--no-deps] [-- HOOK_ARGS...]
git-workspace.mjs worktrees-clear [TASK...] [--force] [--apply --confirm HASH]`;

function parse(command, args) {
  const options = { codes: [], repo: [], flags: [], dependencies: [], bases: new Map(), reasons: new Map(), releaseModes: new Map() };
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { if (literal) options.flags.push(arg); literal = true; }
    else if (arg === '--copy-env') options.copyEnv = true;
    else if (arg === '--no-deps') options.noDeps = true;
    else if (literal) options.flags.push(arg);
    else if (arg === '--worktree') options.worktree = true;
    else if (arg === '--resume') options.resume = true;
    else if (arg === '--depends-on' && args[i + 1]) options.dependencies.push(branchName(args[++i], true));
    else if (['--base', '--reason', '--release-mode'].includes(arg)) {
      const value = args[++i] ?? '';
      const match = /^([^=]+)=(.+)$/.exec(value);
      if (!match) fail('Expected REPO=value after ' + arg);
      const map = { '--base': options.bases, '--reason': options.reasons, '--release-mode': options.releaseModes }[arg];
      if (map.has(match[1])) fail('Repeated ' + arg + ' for ' + match[1]);
      map.set(match[1], match[2]);
    }
    else if (arg === '--force' && command === 'worktrees-clear') options.force = true;
    else if (arg === '--workspace-clean' && command === 'worktrees-clear') options.workspaceClean = true;
    else if (arg === '--refresh-evidence' && command === 'worktrees-clear') options.refreshEvidence = true;
    else if (arg === '--apply') options.apply = true;
    else if (arg === '--confirm' && args[i + 1]) options.confirm = args[++i];
    else if (arg === '--repo' && args[i + 1]) options.repo.push(args[++i]);
    else if (arg.startsWith('-')) fail('Unknown flag: ' + arg);
    else options.codes.push(arg);
  }
  return options;
}

const repoByName = (repos, name) => repos.find(r => r.name === name) || fail('Unknown product: ' + name);
const envFiles = ['.env', '.env.testing', '.env.local'];
function installDependencies(checkout) {
  const jobs = [];
  const target = safe(checkout);
  if (fs.existsSync(safe(checkout + '/pnpm-lock.yaml'))) jobs.push(['pnpm', '--dir', target, 'install', '--frozen-lockfile']);
  else if (fs.existsSync(safe(checkout + '/package-lock.json'))) jobs.push(['npm', '--prefix', target, 'ci']);
  if (fs.existsSync(safe(checkout + '/composer.lock'))) jobs.push(['composer', 'install', '--working-dir=' + target, '--no-interaction']);
  const results = [];
  for (const [program, ...argv] of jobs) {
    // В cmd.exe путь поступает через переменную в кавычках, отдельно от текста команды.
    const windows = process.platform === 'win32';
    const command = [program, ...argv].map(v => v.includes(target) ? quoteCommandArgument(v) : v).join(' ');
    if (windows && spawnSync('where.exe', [program], { windowsHide: true, stdio: 'ignore' }).status !== 0) {
      results.push({ program, status: 'missing', checkout, command }); continue;
    }
    const shellArgs = argv.map(v => v.includes(target) ? '"' + v.replace(target, '%BEERPOWERS_DEPENDENCY_DIR%') + '"' : v);
    const p = spawnSync(windows ? 'cmd.exe' : program, windows ? ['/d', '/v:off', '/c', program, ...shellArgs] : argv,
      { cwd: root, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: windows,
        env: { ...process.env, BEERPOWERS_DEPENDENCY_DIR: target } });
    if (p.error?.code === 'ENOENT') results.push({ program, status: 'missing', checkout, command });
    else if (p.status !== 0) fail('Установка зависимостей не удалась. Дерево сохранено. Повтори в ' + checkout + ': ' + command);
    else results.push({ program, status: 'installed' });
  }
  if (!jobs.some(([program]) => program !== 'composer') && fs.existsSync(safe(checkout + '/package.json')))
    results.push({ status: 'no-lockfile', checkout, message: 'У package.json нет lock-файла. Установи зависимости проекта вручную.' });
  return results;
}
function prepare(record, code, fresh, options) {
  if (record.checkout === record.path) {
    if (options.flags.length || options.copyEnv || options.noDeps) record.flagsUnused = true;
    return;
  }
  if (!fresh && !options.copyEnv) {
    if (!options.resume) fail('Каталог уже есть: ' + record.checkout + '. Файлы окружения можно дополнить с --copy-env.', 2);
    if (options.flags.length || options.noDeps) record.flagsUnused = true;
    return;
  }
  record.environment = {};
  for (const name of envFiles) {
    const source = safe(record.path + '/' + name);
    if (!fs.existsSync(source)) continue;
    if (!fs.statSync(source).isFile()) fail('Invalid environment file: ' + name);
    record.environment[name] = 'available';
    if (options.copyEnv) {
      const dest = safe(record.checkout + '/' + name);
      if (!fresh && fs.existsSync(dest)) record.environment[name] = 'already present';
      else { fs.copyFileSync(source, dest, fresh ? 0 : fs.constants.COPYFILE_EXCL); record.environment[name] = 'copied'; }
    }
  }
  if (!fresh) {
    if (Object.values(record.environment).includes('copied'))
      record.setupCommand = invokeHook('setup', code, record.name, record.checkout, { flags: options.flags, commandOnly: true });
    if (options.flags.length) record.flagsUnused = true;
    return;
  }
  record.installs = options.noDeps ? [] : installDependencies(record.checkout);
  record.setup = invokeHook('setup', code, record.name, record.checkout, options);
  if ((!record.setup || record.setup.status === 'not-executable') && options.flags.length) record.flagsUnused = true;
}

function projectFree(repo, state, base, projectedBranch) {
  const abs = safe(repo.path);
  const branch = projectedBranch ?? git(abs, ['branch', '--show-current']);
  return [state.defaultBranch, base].includes(branch) && !git(abs, ['status', '--short']);
}
function selected(repos, names) {
  if (!Array.isArray(names) || !names.length || new Set(names).size !== names.length) fail('Expected distinct product names');
  return names.map(name => repoByName(repos, name));
}
function plan(repos, options) {
  if (!options.codes.length) fail('Expected at least one task');
  const tasks = [];
  const remote = new Map();
  const checkoutBranches = new Map();
  const seenCodes = new Set();
  for (const token of options.codes) {
    const [code, release, ...extra] = token.split('@');
    branchName(code, true);
    if (release !== undefined) branchName(release);
    if (extra.length || seenCodes.has(code.toLowerCase())) fail('Invalid or repeated task: ' + token);
    seenCodes.add(code.toLowerCase());
    const data = taskData(code);
    const dependencies = options.dependencies.length ? options.dependencies : data.dependencies;
    if (!Array.isArray(dependencies)) fail('Expected dependencies array');
    for (const d of dependencies) { branchName(d, true); if (d === code) fail('Task depends on itself: ' + code); }
    let names = options.repo;
    if (!names.length && fs.existsSync(safe(data.dir))) names = taskProducts(repos, code, data).map(r => r.name);
    if (!names?.length && repos.length !== 1) fail('Select task products with --repo');
    if (!names?.length) names = [repos[0].name];
    for (const name of [...options.bases.keys(), ...options.reasons.keys(), ...options.releaseModes.keys()])
      if (!names.includes(name)) fail('Product not selected: ' + name);
    const task = { code, dependencies, repos: [] };
    const products = selected(repos, names);
    for (const repo of products) {
      if (!remote.has(repo.name) || (release && remote.get(repo.name).cached))
        remote.set(repo.name, remoteState(repo, { allowCached: !release }));
    }
    if (release && !products.some(repo => remote.get(repo.name).heads.has(release)))
      fail('Release branch missing: ' + release + '. Уточни, в каком из выбранных репозиториев завести её на origin.');
    for (const repo of products) {
      const state = remote.get(repo.name);
      const details = profileDetails(repo, state);
      const explicitBase = options.bases.get(repo.name);
      const explicit = explicitBase && branchName(explicitBase);
      const releaseBase = release && state.heads.has(release) ? release : null;
      if (explicit && releaseBase && explicit !== releaseBase) fail('Conflicting bases in ' + repo.name);
      const saved = data.saved.repos?.find(r => r.name === repo.name);
      const pinned = data.pins.get(repo.name) ?? data.pins.get(undefined) ?? saved?.baseSha;
      const existing = taskCheckout(repo, code, saved, pinned);
      const savedBase = data.rows.get(repo.name)?.base || saved?.base;
      const chosen = explicit || releaseBase;
      if (savedBase && chosen && savedBase !== chosen) fail('Base differs from git-flow.md for ' + repo.name);
      const base = savedBase || chosen || (repo.profile === 'custom' ? null : details.defaultBranch);
      if (!base && !(options.resume && existing)) fail((repo.profile === 'custom' ? 'custom requires explicit base for ' :
        'Не удалось установить базу для ') + repo.name);
      if ([base, details.defaultBranch, 'master', 'main'].some(b => b?.toLowerCase() === code.toLowerCase())) {
        fail('Task collides with protected branch or base: ' + code);
      }
      const previous = tasks.flatMap(t => t.repos.map(r => ({ code: t.code, repo: r })))
        .find(t => t.code === base && t.repo.name === repo.name);
      const baseTip = base && (state.heads.get(base) || localSha(repo, 'refs/heads/' + base) || previous?.repo.branchSha || previous?.repo.baseSha);
      const localTask = localSha(repo, 'refs/heads/' + code);
      if (existing === repo.path && options.worktree && !options.resume) fail('Task branch already in product checkout: ' + repo.path);
      const taskTree = 'worktrees/' + code + '/' + repo.name;
      const free = projectFree(repo, state, base, checkoutBranches.get(repo.name));
      const checkout = existing || (options.worktree || !free ? taskTree : repo.path);
      // worktree-add выкладывает локальную ветку; без неё заводит новую от выбранной базы.
      const remoteTask = checkout === repo.path && state.heads.get(code);
      const branchSha = localTask || remoteTask || null;
      if (!baseTip && !branchSha) fail('Missing base ' + base + ' in ' + repo.name, 2);
      const baseSha = pinned ?? (branchSha ? (baseTip && git(safe(repo.path), ['merge-base', branchSha, baseTip], true)) : baseTip);
      if (checkout === repo.path) checkoutBranches.set(repo.name, code);
      else if (code.includes('/') && !(existing && options.resume && !options.copyEnv))
        fail('Для worktree код задачи должен быть одним именем каталога: ' + code, 2);
      else if (!existing && fs.existsSync(safe(checkout))) {
        if (!options.copyEnv) fail('Каталог уже есть: ' + checkout + '. Файлы окружения можно дополнить с --copy-env.', 2);
        if (!fs.statSync(safe(checkout + '/.git'), {throwIfNoEntry:false})?.isFile())
          fail('В каталоге нет файла .git рабочего дерева: ' + checkout, 2);
      }
      if (!localTask && !existing) {
        const refs = git(safe(repo.path), ['for-each-ref', '--format=%(refname:strip=2)', 'refs/heads/']).split('\n');
        for (const other of [...refs, ...state.heads.keys(), ...tasks.filter(t => t.repos.some(r => r.name === repo.name)).map(t => t.code)]) {
          if (other === code) continue;
          const l = other.toLowerCase(), r = code.toLowerCase();
          if (l === r || l.startsWith(r + '/') || r.startsWith(l + '/')) fail('Conflicting task ref: ' + other);
        }
      }
      const override = Boolean(base && (repo.profile === 'custom' || base !== details.defaultBranch));
      const reason = options.reasons.get(repo.name) ??
        (!base ? 'Исходная база неизвестна' : savedBase ? 'База сохранена в материалах задачи' : releaseBase ? 'Релизная ветка указана при старте' :
          dependencies.includes(base) ? 'Нужна реализация задачи ' + base :
          explicit ? 'База выбрана для ' + repo.name : state.cached ? 'Сервер недоступен, использована локальная origin/HEAD' :
          'Ветка по умолчанию профиля ' + repo.profile);
      task.repos.push({ ...repo, ...details, checkout, base, baseSha, baseTip, target: base, reason,
        releaseMode: options.releaseModes.get(repo.name) ??
          data.rows.get(repo.name)?.releaseMode ?? (repo.profile === 'dev-default' ? 'плановый' : null),
        existing: Boolean(existing), branchSha,
        baseOnOrigin: !state.cached && state.heads.has(base), taskOnOrigin: !state.cached && Boolean(remoteTask),
        override });
    }
    tasks.push(task);
  }
  return tasks;
}
function start(task, options) {
  for (const r of task.repos) {
    const abs = safe(r.path);
    const code = task.code;
    const existing = checkedOut(r, code);
    if (!existing && r.checkout !== r.path && options.copyEnv && fs.existsSync(safe(r.checkout))) {
      if (!fs.statSync(safe(r.checkout + '/.git'), {throwIfNoEntry:false})?.isFile())
        fail('В каталоге нет файла .git рабочего дерева: ' + r.checkout, 2);
      r.environmentOnly = true;
      prepare(r, code, false, options);
      continue;
    }
    if (!existing) {
      const localTask = localSha(r, 'refs/heads/' + code);
      if (!localTask && r.baseOnOrigin && fetchBranch(r, r.base) !== r.baseTip) fail('Base moved; replan ' + code);
      if (!localTask && r.taskOnOrigin && fetchBranch(r, code) !== r.branchSha) fail('Remote task changed; replan ' + code);
      const startSha = r.branchSha || r.baseSha;
      if (r.checkout === r.path) {
        if (!projectFree(r, r, r.base)) fail('Product became busy: ' + r.name);
        git(abs, localTask ? ['checkout', '--no-overwrite-ignore', code] :
          ['checkout', '--no-overwrite-ignore', '--no-track', '-b', code, startSha]);
      } else {
        fs.mkdirSync(path.dirname(safe(r.checkout)), { recursive: true });
        git(abs, localTask ? ['worktree', 'add', safe(r.checkout), code] :
          ['worktree', 'add', '--no-track', '-b', code, safe(r.checkout), startSha]);
      }
    }
    if (checkedOut(r, code) !== r.checkout) fail('Task checkout changed: ' + r.checkout);
    prepare(r, code, !existing, options);
  }
}
function merged(repo, code, state) {
  const head = localSha(repo, 'refs/heads/' + code);
  if (!head) return null;
  const data = taskData(code);
  const base = data.rows.get(repo.name)?.base ?? data.saved.repos?.find(r => r.name === repo.name)?.base;
  for (const target of new Set([base, state.defaultBranch])) {
    if (!target || target === code || !state.heads.has(target)) continue;
    const sha = fetchBranch(repo, target);
    const by = mergeEvidence(repo, head, sha);
    if (by) return { name: repo.name, branch: code, head, target, targetSha: sha, merged: true, by };
  }
  return { name: repo.name, branch: code, head, target: base || state.defaultBranch, merged: false, by: null };
}
function cleanupStatus(checkout) {
  const cwd = safe(checkout);
  const entries = git(cwd, ['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=all', '--ignore-submodules=none']);
  const blocked = [], ignoredDerived = [], retainedEnv = [];
  for (const entry of entries.split('\0').filter(Boolean)) {
    // Only Git's exact whole-directory ignore is eligible. Mixed tracked and
    // ignored subpaths, links, and independently checked-out roots stay blocked.
    const dependency = /^!! (node_modules|vendor)\/$/.exec(entry)?.[1];
    if (dependency) {
      const rel = checkout + '/' + dependency;
      const dir = path.join(cwd, dependency);
      const stat = fs.lstatSync(dir, { bigint: true });
      if (stat.isDirectory() && !fs.existsSync(path.join(dir, '.git')) && !git(cwd, ['ls-files', '-z', '--', dependency])) {
        const children = fs.readdirSync(dir).sort();
        const inventory = createHash('sha256').update(JSON.stringify([String(stat.dev), String(stat.ino), String(stat.mtimeNs), children])).digest('hex');
        ignoredDerived.push({ path: rel, topLevelEntries: children.length, inventory });
        continue;
      }
    }
    blocked.push(entry);
    if (envFiles.includes(entry.slice(3))) retainedEnv.push(checkout + '/' + entry.slice(3));
  }
  const result = { status: blocked.join('\n'), ignoredDerived };
  if (retainedEnv.length) {
    result.retainedEnv = retainedEnv;
    result.reason = 'Environment files retained; copy approval does not establish unchanged content or authorize removal';
  }
  return result;
}
function scopedHead(repo, entry) {
  const checkout = safe(entry.checkout);
  if (!fs.lstatSync(safe(entry.checkout + '/.git'), { throwIfNoEntry: false })?.isFile() ||
      git(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir']) !==
      git(safe(repo.path), ['rev-parse', '--path-format=absolute', '--git-common-dir']) ||
      (git(checkout, ['symbolic-ref', '-q', '--short', 'HEAD'], true) ?? undefined) !== entry.branch) {
    fail('Unexpected checkout: ' + entry.checkout);
  }
  return git(checkout, ['rev-parse', '--verify', 'HEAD^{commit}']);
}
function scopedEvidence(repo, entry, code, options) {
  const head = scopedHead(repo, entry);
  const stand = /^chore-(.+)-rebuild$/.exec(code)?.[1];
  const data = stand ? null : taskData(code, { legacy: true });
  const base = stand ?? data.rows.get(repo.name)?.base ?? data.saved.repos?.find(r => r.name === repo.name)?.base;
  let state, remoteError;
  try { state = remoteState(repo); }
  catch (error) {
    if (!options.force || !entry.branch) throw error;
    remoteError = error.message;
  }
  const targets = stand ? [stand] : [base, state?.defaultBranch];
  const result = { name: repo.name, head, target: base ?? state?.defaultBranch, merged: false, by: null };
  const unavailable = new Set();
  function targetObject(target) {
    const sha = state?.heads.get(target);
    if (!sha) return;
    if (!localSha(repo, sha) && options.refreshEvidence) {
      // Receive objects only. Do not update remote-tracking refs or FETCH_HEAD.
      git(safe(repo.path), ['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance',
        '--refmap=', 'origin', 'refs/heads/' + branchName(target)]);
    }
    if (localSha(repo, sha) === sha) return sha;
    unavailable.add('origin/' + target);
  }
  for (const target of new Set(targets)) {
    const targetSha = targetObject(target);
    if (!targetSha) continue;
    const by = mergeEvidence(repo, head, targetSha);
    if (by && (!stand || by === 'ancestor')) {
      Object.assign(result, { target, targetSha, merged: true, by });
      break;
    }
  }
  if (options.force && entry.branch) {
    const against = [entry.branch, result.target, state?.defaultBranch].find(target => state?.heads.has(target));
    const upstream = targetObject(against);
    if (upstream) {
      result.unpublishedAgainst = 'origin/' + against;
      result.unpublished = git(safe(repo.path), ['rev-list', head, '^' + upstream]).split('\n').filter(Boolean);
    } else {
      result.unpublishedReason = remoteError || 'Нет доступной вершины origin для проверки неопубликованных коммитов';
    }
  }
  if (!result.merged) {
    if (!entry.branch && options.force) result.reason = 'Detached HEAD: сначала сохрани вершину в локальной ветке';
    else if (unavailable.size) result.reason = 'Нет локальных объектов для ' + [...unavailable].join(', ') + '; получи их через git fetch origin';
    else if (stand) result.reason = 'Вершина не отправлена в origin/' + stand;
  }
  return result;
}
function clear(repos, options) {
  const candidates = [];
  const seen = new Set();
  if (options.workspaceClean && options.codes.length !== 1) fail('Expected one task checkout path');
  if (options.refreshEvidence && !options.workspaceClean) fail('Invalid cleanup evidence refresh');
  const codes = options.codes.map(c => {
    if (!options.workspaceClean) return branchName(c, true);
    if (!cleanupTaskCode(c)) fail('Invalid task path: ' + c);
    return c;
  });
  const scope = options.workspaceClean ? codes[0] : null;
  for (const repo of repos) {
    let state;
    for (const entry of worktrees(repo)) {
      if (!entry.checkout.startsWith('worktrees/')) continue;
      const standTask = /^worktrees\/(chore-[^/]+-rebuild)\/[^/]+$/.exec(entry.checkout)?.[1];
      const code = standTask ?? entry.branch;
      seen.add(entry.checkout);
      if (scope ? entry.checkout !== 'worktrees/' + scope + '/' + repo.name : codes.length && !codes.includes(code)) continue;
      if (!scope && (!code || entry.checkout !== 'worktrees/' + branchName(code, true) + '/' + repo.name)) {
        candidates.push({ ...entry, eligible: false, reason: 'unexpected worktree layout' }); continue;
      }
      if (entry.locked || !fs.existsSync(safe(entry.checkout))) {
        candidates.push({ ...entry, eligible: false, reason: 'locked or missing worktree' }); continue;
      }
      if (!scope && !standTask && checkedOut(repo, code) !== entry.checkout) fail('Unexpected checkout: ' + code);
      if (!scope) state ??= remoteState(repo);
      const evidence = scope || standTask ? scopedEvidence(repo, entry, scope ?? standTask, options) : merged(repo, code, state);
      if (scope) cleanupInventory(safe(entry.checkout), entry.checkout, { gitFile: true });
      const stateOfFiles = cleanupStatus(entry.checkout);
      const result = { ...entry, ...evidence, ...stateOfFiles,
        eligible: (evidence.merged || Boolean(options.force && entry.branch && (scope || !standTask))) && !stateOfFiles.status };
      if (standTask) result.standTask = standTask;
      if (options.force && !scope) {
        // The branch itself always survives removal. Report commits absent from
        // its advertised remote branch, falling back to its nearest remote target.
        const against = state.heads.has(code) ? code :
          (state.heads.has(evidence.target) ? evidence.target : state.defaultBranch);
        const upstream = fetchBranch(repo, against);
        result.unpublishedAgainst = 'origin/' + against;
        result.unpublished = git(safe(repo.path), ['rev-list', evidence.head, '^' + upstream]).split('\n').filter(Boolean);
      }
      candidates.push(result);
    }
  }
  // Unregistered directories have no Git evidence; expose them without deleting files.
  const treeRoot = safe('worktrees');
  function inspect(rel) {
    for (const item of fs.readdirSync(safe(rel), { withFileTypes: true })) {
      const next = rel + '/' + item.name;
      if (seen.has(next)) continue;
      if (!item.isDirectory() || item.isSymbolicLink()) continue;
      const code = rel.slice('worktrees/'.length);
      if (repos.some(r => r.name === item.name) && code) {
        if (!codes.length || codes.includes(code)) candidates.push({ checkout: next, eligible: false, reason: 'unregistered directory' });
      } else if (!fs.existsSync(safe(next + '/.git'))) inspect(next);
    }
  }
  if (!scope && fs.existsSync(treeRoot)) inspect('worktrees');
  candidates.sort((a, b) => a.checkout.localeCompare(b.checkout));
  const hash = createHash('sha256').update(JSON.stringify([root, candidates, options.flags, Boolean(options.force)])).digest('hex');
  const removed = [];
  if (options.apply) {
    if (hash !== options.confirm) fail('Confirmation missing or cleanup plan changed; review worktrees-clear again');
    if (scope && candidates.some(r => !r.eligible)) fail('A checkout blocks workspace-clean for ' + scope);
    const eligible = candidates.filter(r => r.eligible);
    function verify(r, afterTeardown) {
      const repo = repoByName(repos, r.name);
      if (afterTeardown && (!options.force || !r.branch || (r.standTask && !scope))) {
        const latest = scope || r.standTask ? scopedEvidence(repo, r, scope ?? r.standTask, options) : merged(repo, r.branch, remoteState(repo));
        if (!latest?.merged || latest.target !== r.target || latest.targetSha !== r.targetSha) {
          fail('Merge evidence changed during cleanup: ' + r.checkout);
        }
      }
      if (scope) cleanupInventory(safe(r.checkout), r.checkout, { gitFile: true });
      const now = cleanupStatus(r.checkout);
      // Teardown can remove a directory it owns. Any remaining directory
      // must still have the top-level inventory shown in the approved plan.
      const known = new Map(r.ignoredDerived.map(d => [d.path, d.inventory]));
      const changed = scope || r.standTask ? scopedHead(repo, r) !== r.head :
        checkedOut(repo, r.branch) !== r.checkout || localSha(repo, 'refs/heads/' + r.branch) !== r.head;
      if (changed || now.status || (!afterTeardown && now.ignoredDerived.length !== known.size) ||
          now.ignoredDerived.some(d => known.get(d.path) !== d.inventory)) {
        fail('Cleanup candidate changed: ' + r.checkout);
      }
    }
    if (scope) {
      for (const r of eligible) verify(r, false);
      for (const r of eligible) invokeHook('teardown', scope, r.name, r.checkout, options);
      for (const r of eligible) verify(r, true);
    }
    for (const r of eligible) {
      const repo = repoByName(repos, r.name);
      if (!scope) {
        verify(r, false);
        invokeHook('teardown', r.standTask ?? r.branch, repo.name, r.checkout, options);
        verify(r, true);
      }
      git(safe(repo.path), ['worktree', 'remove', safe(r.checkout)]);
      if (fs.existsSync(safe(r.checkout))) fail('Git left checkout directory: ' + r.checkout);
      const parent = path.dirname(safe(r.checkout));
      if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
      removed.push(r.checkout);
    }
  }
  return { candidates, planHash: hash, removed };
}
export function runTaskStart(args, beforeStart) {
  const options = parse('task-start', args);
  const tasks = plan(discover(), options);
  for (const task of tasks) {
    beforeStart?.(task);
    start(task, options);
  }
  return {tasks};
}
function main([command, ...args]) {
  if (command === 'task-start') return runTaskStart(args);
  const options = parse(command, args);
  const repos = discover();
  if (command === 'setup' || command === 'doctor') return { repos };
  if (command === 'profiles') return { repos: repos.map(proposeProfile) };
  if (command === 'resolve' && options.codes.length === 2) return resolveLocal(repoByName(repos, options.codes[1]), options.codes[0]);
  if (command === 'task-checkout' && [1,2].includes(options.codes.length)) {
    const [code, selected] = options.codes;
    const scope = taskProducts(repos, code);
    const name = selected || (scope.length === 1 && scope[0].name);
    if (!name || !scope.some(r => r.name === name)) fail('Choose BEERPOWERS_REPO for ' + code);
    const repo = repoByName(repos, name);
    const { checkout, baseSha } = resolveLocal(repo, code, { requireBase: false });
    return {name, checkout, multi:scope.length > 1, baseSha};
  }
  if (command === 'merged' && options.codes.length === 1) {
    const code = branchName(options.codes[0], true);
    const involved = options.repo.length ? selected(repos, options.repo) : taskProducts(repos, code);
    const rows = [];
    for (const r of involved) if (localSha(r, 'refs/heads/' + code)) rows.push(merged(r, code, remoteState(r)));
    return { code, merged: rows.length > 0 && rows.every(r => r.merged) && rows.length === involved.length, repos: rows };
  }
  if (command === 'worktrees-clear') return clear(options.repo.length ? selected(repos, options.repo) : repos, options);
  if (command === 'task-plan') return {tasks:plan(repos, options)};
  fail('Unknown or incomplete Git command: ' + command);
}
if (process.argv[1] && path.relative(process.argv[1], fileURLToPath(import.meta.url)) === '') {
  showHelp(usage, ['setup', 'doctor', 'profiles', 'resolve', 'task-checkout', 'merged', 'task-plan', 'task-start', 'worktrees-clear']);
  try { process.stdout.write(JSON.stringify(main(process.argv.slice(2))) + '\n'); }
  catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = error.exitCode || 1; }
}
