export function* markupLines(text, {allowUnclosed = false} = {}) {
  let fence;
  for (const line of text.matchAll(/^[^\r\n]+/gm)) {
    const content = line[0].replace(/^\uFEFF/, '');
    const mark = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(content);
    if (fence) {
      if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = null;
    } else if (mark) fence = mark[1];
    else yield {content, start:line.index + line[0].length - content.length, end:line.index + line[0].length};
  }
  if (fence && !allowUnclosed) throw Error('Unclosed Markdown code fence around the migration target');
}

export function blocks(text, path) {
  const found = new Map();
  let open;
  for (const {content, start, end} of markupLines(text)) {
    if (!/^\s*<!--\s*\/?beerpowers:engine\b/.test(content)) continue;
    const begin = /^<!-- beerpowers:engine ([a-zA-Z0-9-]+)(?: if=([\w-]+:[\w.-]+))? -->$/.exec(content);
    if (begin && !open && !found.has(begin[1])) {
      open = { name: begin[1], condition:begin[2], start };
    } else if (content === '<!-- /beerpowers:engine -->' && open) {
      found.set(open.name, { ...open, end, text: text.slice(open.start, end) });
      open = null;
    } else throw Error('Ambiguous engine marker in ' + path + ': ' + content);
  }
  if (open) throw Error('Unclosed engine block ' + open.name + ': ' + path);
  return found;
}

// Сравниваем только текст между найденными по имени границами, с учётом CRLF.
export function assertBlockVersion(file, found, current, prior) {
  const text = found.text.replaceAll('\r\n', '\n');
  if ([current, prior].some(block => block && block.text.replaceAll('\r\n', '\n') === text)) return;
  throw Error('Conflict ' + file + ' [' + found.name + ']: изменён управляемый блок\n' +
    'В проекте:\n' + found.text + '\nВ шаблоне:\n' + current.text);
}

export function assertNoRemovedBlocks(file, existing, expected, prior) {
  for (const [name, block] of existing) {
    if (!expected.has(name) && prior?.has(name)) {
      throw Error('Conflict ' + file + ' [' + name + ']: блок удалён из шаблона без записи миграции.\nВ проекте:\n' + block.text);
    }
  }
}
