#!/usr/bin/env node
// Выбирает адаптер трекера, получает снимок постановки и направляет запросы записи.
// Tracker snapshots for BeerPowers. Run from the outer workspace.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fingerprints} from './lib/tracker-attachments.mjs';
import {read as readYandex} from './lib/yandex-tracker-read.mjs';
import {issueKey} from './lib/yandex-tracker-api.mjs';
import {branchName} from './lib/git-repositories.mjs';

import { showHelp } from './lib/cli-help.mjs';

showHelp('tracker.mjs adapters [read|write] | read|write OPERATION [ARGS...] | mr-comments KEY TASK MR_URL yes|no < description.md | preview|sync KEY', ['adapters', 'read', 'write', 'mr-comments', 'preview', 'sync']);

const root = fs.realpathSync('.');
const hash = data => createHash('sha256').update(data).digest('hex');

function checked(relative) {
  let base = root;
  for (const part of relative.split('/')) {
    if (!part || part === '.' || part === '..' || /[\\:]/.test(part)) throw new Error('Unsafe tracker path');
    base = path.join(base, part);
    const stat = fs.lstatSync(base, {throwIfNoEntry:false});
    if (stat && (stat.isSymbolicLink() || fs.realpathSync(base) !== base)) throw new Error('Unsafe tracker path: ' + relative);
  }
  return base;
}

// Намерение шага определяет тимлид по опубликованному MR. Заголовки внутри примеров кода
// не делят раздел, а вложенные подзаголовки и относительные ссылки сохраняются дословно.
function deploySection(description) {
  let start, fence;
  for (const line of description.matchAll(/[^\r\n]*(?:\r\n|\n|$)/g)) {
    const content = line[0].replace(/\r?\n$/, '');
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(content)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && content.trim() === marker) fence = undefined;
    } else if (marker) fence = marker;
    else if (/^#{1,2}[ \t]+/.test(content)) {
      if (start !== undefined) return description.slice(start, line.index).replace(/(?:\r?\n)+$/, '');
      if (/^##[ \t]+Для выкладки на стенд[ \t]*$/.test(content)) start = line.index;
    }
  }
  return start === undefined ? '' : description.slice(start).replace(/(?:\r?\n)+$/, '');
}

function mrComments(key, task, url, actions) {
  if (!issueKey.test(key) || !['yes','no'].includes(actions)) throw Error('Expected issue key and deploy actions yes|no');
  const mr = new URL(url);
  if (mr.protocol !== 'https:' || mr.username || mr.password || !/\/(?:-\/merge_requests|pull)\/\d+\/?$/.test(mr.pathname))
    throw Error('Expected the URL of the created MR or PR');
  const id = hash(JSON.stringify([key, mr.origin, mr.pathname.replace(/\/$/, '')]));
  const dir = 'memory/tasks/' + branchName(task, true);
  const name = task.split('/').at(-1) + '-qa.html';
  const qa = checked(dir + '/' + name);
  const comments = [];
  if (fs.statSync(qa,{throwIfNoEntry:false})?.isFile()) comments.push({
    kind:'qa', request:'mr-' + id + '-qa', text:`[Чеклист приёмки](${dir}/${name})`, attachment:dir + '/' + name
  });
  if (actions === 'yes') {
    const text = deploySection(fs.readFileSync(0,'utf8').replace(/^\uFEFF/, ''));
    if (!/^##[^\r\n]+\r?\n\s*\S/.test(text)) throw Error('Missing deployment actions in the published MR description');
    comments.push({kind:'deploy', request:'mr-' + id + '-deploy', text, verbatim:true});
  }
  return {comments};
}

function adapter(kind, selected = process.env.BEERPOWERS_TRACKER_ADAPTER) {
  const bin = checked('.codex/bin');
  const suffix = kind === 'write' ? '-tracker-write.mjs' : '-tracker.mjs';
  const files = fs.existsSync(bin) ? fs.readdirSync(bin,{withFileTypes:true}) : [];
  const candidates = files.filter(entry => entry.isFile() && entry.name.endsWith(suffix))
    .map(entry => entry.name.slice(0,-suffix.length)).filter(name => /^[a-z][a-z0-9-]*$/.test(name)).sort();
  if (!selected && candidates.length > 1) throw new Error('Choose a tracker adapter: ' + candidates.join(', '));
  const name = selected || candidates[0] || 'yandex';
  if (!candidates.includes(name) && name !== 'yandex') throw new Error('No ' + kind + ' adapter for ' + name);
  return {name,file:candidates.includes(name) ? checked('.codex/bin/' + name + suffix) : null};
}

function invoke(file, args) {
  const result = spawnSync(process.execPath,[file,...args],{encoding:'utf8',windowsHide:true,maxBuffer:32*1024*1024});
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) throw result.error || new Error('Project tracker adapter failed');
  return JSON.parse(result.stdout);
}

function savedStatement(file) {
  const stat = fs.lstatSync(file, {throwIfNoEntry:false});
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Expected a regular tracker statement: ' + file);
  return fs.readFileSync(file,'utf8').replace(/\r\n/g,'\n');
}

async function readIssue(provider,args) {
  return provider.file ? invoke(provider.file,['read',...args]) : readYandex(args,checked);
}

// Keep headings in the description as ordinary user text. Only the exported
// Tracker sections and metadata rows delimit semantic groups.
function fields(statement) {
  const entries = new Map();
  const occurrences = new Map();
  let field = 'Название';
  for (const line of statement.trimEnd().split('\n')) {
    if (line === '## Описание' || line === '## Связанные') { field = line.slice(3); continue; }
    if (/^## Комментарии — \d+$/.test(line)) { field = 'Комментарии'; continue; }
    const comment = /^### (.+ · (?:\d{4}-\d{2}-\d{2}|—))(?: · #\S+)?$/.exec(line);
    if (comment && (field === 'Комментарии' || field.startsWith('Комментарий '))) {
      const name = comment[1];
      const number = (occurrences.get(name) || 0) + 1;
      occurrences.set(name,number);
      field = 'Комментарий ' + name + (number > 1 ? ' (' + number + ')' : '');
      entries.set(field,'');
      continue;
    }
    const row = field === 'Название' && /^\| (.*?) \| (.*) \|$/.exec(line);
    if (row) { if (row[1] !== 'Поле') entries.set(row[1],row[2]); continue; }
    if (field === 'Название' && line === '|---|---|') continue;
    if (line || entries.has(field)) entries.set(field, (entries.get(field) || '') + line + '\n');
  }
  return new Map([...entries].map(([k,v]) => [k,v.trim()]));
}

function changesOf(before, after) {
  const changes = [];
  function compare(a,b,kind) {
    for (const name of new Set([...a.keys(),...b.keys()])) {
      if (a.get(name) === b.get(name)) continue;
      changes.push({kind,name,action:!a.has(name) ? 'added' : !b.has(name) ? 'removed' : 'changed',
        before:a.get(name) ?? null, after:b.get(name) ?? null});
    }
  }
  if (before.statement !== null) compare(fields(before.statement),fields(after.statement),'field');
  compare(new Map(before.files),new Map(after.files),'attachment');
  return changes;
}

function report(key,provider,before,after,output) {
  const changes = changesOf(before,after);
  const status = before.statement === null ? 'initial' : changes.length ? 'changed' : 'unchanged';
  return {key,status,changes,statement:after.statement,adapter:provider.name,path:output};
}

async function run(action,key) {
  if (!issueKey.test(key || '') || key.length > 150) throw new Error('Expected a PROJECT-NNN issue key');
  const provider = adapter('read');
  const task = 'memory/tasks/' + key;
  const saved = task + '/tracker';
  const statementPath = saved + '/task.md';
  const file = checked(statementPath);
  const args = [key,'--comments'];
  if (action === 'preview') {
    const {statement,comments} = await readIssue(provider,args);
    if (typeof statement !== 'string' || !statement.trim()) throw new Error('Project tracker adapter returned no statement');
    let output = null;
    if (fs.statSync(checked(task),{throwIfNoEntry:false})?.isDirectory()) {
      output = '.codex/.cache/task-start/' + key + '.md';
      const cache = checked(output);
      fs.mkdirSync(path.dirname(cache),{recursive:true});
      fs.writeFileSync(cache,statement);
    }
    const before = {statement:savedStatement(file),files:[]};
    return {...report(key,provider,before,{statement,files:[]},output),comments};
  }

  // Преждевременная пустая папка превратила бы неудачный первый старт в возобновление.
  let parent = path.dirname(file);
  while (!fs.existsSync(parent)) parent = path.dirname(parent);
  const stage = fs.mkdtempSync(path.join(parent,'.tracker-stage-'));
  const rel = name => path.relative(root,path.join(stage,name)).split(path.sep).join('/');
  try {
    await readIssue(provider,[...args,'--out',rel('task.md'),'--attachments',rel('task-attachment')]);
    const freshText = checked(rel('task.md'));
    const freshDir = checked(rel('task-attachment'));
    const statement = savedStatement(freshText);
    if (!statement?.trim() || !fs.lstatSync(freshDir,{throwIfNoEntry:false})?.isDirectory())
      throw new Error('Project tracker adapter did not save the statement and attachment directory');
    const files = await fingerprints(freshDir);
    const target = checked(saved + '/task-attachment');
    const before = {statement:savedStatement(file),files:await fingerprints(target)};
    const result = report(key,provider,before,{statement,files},statementPath);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    // Посторонние документы в tracker/ не входят в выгрузку.
    const previous = path.join(stage,'previous-attachments');
    const replaceFiles = !fs.existsSync(target) || result.changes.some(c => c.kind === 'attachment');
    if (replaceFiles && fs.existsSync(target)) fs.renameSync(target,previous);
    let installed = false;
    try {
      if (replaceFiles) { fs.renameSync(freshDir,target); installed = true; }
      if (statement !== before.statement) fs.renameSync(freshText,file);
    } catch (err) {
      if (installed) fs.renameSync(target,freshDir);
      if (fs.existsSync(previous)) fs.renameSync(previous,target);
      throw err;
    }
    return {...result,attachments:files.map(([name,sha256]) => ({name,sha256}))};
  } finally { fs.rmSync(stage,{recursive:true,force:true}); }
}

try {
  const [action,...args] = process.argv.slice(2);
  if (action === 'adapters' && args.length <= 1) {
    if (args.length && !['read','write'].includes(args[0])) throw new Error('Expected adapters [read|write]');
    console.log(JSON.stringify(adapter(args[0] ?? 'read').name));
  } else if (action === 'mr-comments' && args.length === 4) {
    console.log(JSON.stringify(mrComments(...args)));
  } else if (action === 'write' || action === 'read') {
    const provider = adapter(action);
    if (provider.file) console.log(JSON.stringify(invoke(provider.file,[action,...args])));
    else if (action === 'read') console.log(JSON.stringify(await readYandex(args, checked)));
    else {
      const {write} = await import('./lib/yandex-tracker-write.mjs');
      await write(args,checked);
    }
  } else {
    if (!['sync','preview'].includes(action) || args.length !== 1)
      throw new Error('Expected read|preview|sync KEY, adapters [read|write], or write OPERATION');
    console.log(JSON.stringify(await run(action,...args)));
  }
} catch(err) { console.error(err.message); process.exitCode = err.code === 'TRACKER_NOT_CONFIGURED' ? 2 : 1; }
