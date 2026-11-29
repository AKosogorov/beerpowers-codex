import { readFileSync } from 'node:fs';
import { blocks } from './markdown-engine.mjs';

export function compareVersion(left, right) {
  const a = left.split('.').map(BigInt), b = right.split('.').map(BigInt);
  const different = a.findIndex((v, i) => v !== b[i]);
  return different < 0 ? 0 : Math.sign(Number(a[different] - b[different]));
}

// Читаем переходы от целевого шаблона к исходному. Каждая замена привязана
// к файлу и маркеру и должна однозначно находиться на границах строк.
export function migrationHistory(from, to, registry = readFileSync(new URL('../../reference/migrations.md', import.meta.url), 'utf8')) {
  const sections = registry.replaceAll('\r\n', '\n').split(/^## (\d+\.\d+\.\d+)[ \t]*\n/gm);
  // До начала проверенной истории реестр содержит только отдельные полные образцы.
  const base = /^<!-- beerpowers:diff-base (\d+\.\d+\.\d+) -->$/m.exec(sections[0])?.[1];
  const useDiffs = !base || compareVersion(from, base) >= 0;
  const entries = [];
  for (let i = 1; i < sections.length; i += 2) {
    const version = sections[i];
    if (compareVersion(version, from) > 0 && compareVersion(version, to) <= 0) {
      entries.push({version, body:sections[i+1]});
    }
  }
  const records = new Map();
  function record(key, edit) {
    if (!records.has(key)) records.set(key, []);
    records.get(key).push(edit);
  }
  for (const {body} of entries.sort((a,b) => compareVersion(b.version, a.version))) {
    for (const [,format, path, content] of body.matchAll(/^```(markdown|diff) previous=(\S+)\n([\s\S]*?)^```[ \t]*$/gm)) {
      if (format === 'markdown') {
        for (const [name, block] of blocks(content, path)) record(path + '#' + name, {text:block.text});
      } else if (useDiffs) {
        const match = /^((?:-[^\n]*\n)+)((?:\+[^\n]*\n)+)$/.exec(content);
        if (!match || !path.includes('#')) throw Error('Неверная замена в реестре миграций: ' + path);
        const lines = group => group.slice(0,-1).split('\n').map(line => line.slice(1)).join('\n');
        record(path, {before:lines(match[1]), after:lines(match[2])});
      }
    }
  }
  return (path, name, current) => {
    const key = path + '#' + name;
    if (!records.has(key)) return null;
    let text = current;
    for (const edit of records.get(key)) {
      if ('text' in edit) { text = edit.text; continue; }
      const marked = '\n' + text + '\n', needle = '\n' + edit.after + '\n';
      const offset = marked.indexOf(needle);
      if (offset < 0 || offset !== marked.lastIndexOf(needle)) throw Error('Неоднозначная замена в реестре миграций: ' + key);
      text = text.slice(0,offset) + edit.before + text.slice(offset + edit.after.length);
    }
    return text;
  };
}
