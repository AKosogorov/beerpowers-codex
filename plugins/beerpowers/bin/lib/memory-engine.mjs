// Переносит только именованные секции общей памяти. Файлы и текст вне них принадлежат проекту.
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { migrationHistory } from './block-migrations.mjs';
import { assertBlockVersion, assertNoRemovedBlocks, blockConflict, blocks } from './markdown-engine.mjs';
import { workspacePath } from './ui-workspace.mjs';

export function refreshMemory(text, template, path, previous, migration) {
  const found = blocks(text, path);
  if (!found.size) return text;
  const canonical = blocks(template.replaceAll('\r\n', '\n'), path);
  const prior = blocks((previous ?? '').replaceAll('\r\n', '\n'), path);
  // Содержимое этих секций прежних выпусков обновляет update.mjs.
  for (const name of ['entry', 'codex-memory']) {
    canonical.delete(name);
    prior.delete(name);
  }

  assertNoRemovedBlocks(path, found, canonical, prior, migration);
  for (const old of [...found.values()].reverse()) {
    const next = canonical.get(old.name);
    if (!next || old.text.replaceAll('\r\n', '\n') === next.text) continue;
    if (!assertBlockVersion(path, old, next, prior.get(old.name), migration)) continue;
    const nl = old.text.includes('\r\n') ? '\r\n' : '\n';
    text = text.slice(0, old.start) + next.text.replaceAll('\n', nl) + text.slice(old.end);
  }

  // Общий индекс старого Codex мог содержать один codex-memory; прочие разделы там проектные.
  if (![...canonical.keys()].some(name => found.has(name))) return text;
  for (const [name, next] of canonical) {
    if (found.has(name)) continue;
    if (path === 'memory/MEMORY.md' && name === 'memory-intro' && found.has('codex-memory') && found.has('memory-layout')) {
      const offset = blocks(text, path).get('codex-memory').start;
      const nl = text.includes('\r\n') ? '\r\n' : '\n';
      text = text.slice(0, offset) + next.text.replaceAll('\n', nl) + nl + nl + text.slice(offset);
      continue;
    }
    blockConflict(path, name, 'место добавления блока требует записи миграции', null, next, migration);
  }
  return text;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { documents, check, previous, from, to } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const changes = {};
  const migration = from ? {history:migrationHistory(from, to), conflicts:[]} : null;
  for (const [path, text] of Object.entries(documents)) {
    if (check) {
      blocks(text, path);
      continue;
    }
    const template = readFileSync(new URL('../../templates/' + path, import.meta.url), 'utf8');
    const old = previous && workspacePath(previous, 'templates/' + path);
    const updated = refreshMemory(text, template, path, old && existsSync(old) ? readFileSync(old, 'utf8') : null, migration);
    if (text !== updated) changes[path] = updated;
  }
  process.stdout.write(JSON.stringify({changes, conflicts:migration?.conflicts ?? []}));
}
