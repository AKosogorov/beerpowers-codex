// Выделяет результаты проекта в общем Markdown-отчёте, сохраняя байты для проверки SHA-256.
import { readFileSync } from 'node:fs';

export function projectSections(bytes) {
  const sections = [];
  let offset = 0, lineNumber = 0, fence;
  while (offset < bytes.length) {
    const lf = bytes.indexOf(10, offset);
    const end = lf < 0 ? bytes.length : lf + 1;
    const line = bytes.toString('utf8', offset, end).replace(/^\uFEFF|\r?\n$/g, '');
    lineNumber++;
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined;
    } else if (marker) fence = marker;
    else {
      const heading = /^## Проект ([^\s/\\]+)[ \t]*$/.exec(line);
      if (heading) {
        if (sections.some(section => section.repo === heading[1])) throw Error('Duplicate project section: ' + heading[1]);
        if (sections.length) sections.at(-1).end = offset;
        sections.push({repo:heading[1], headingLine:lineNumber, start:end, end:bytes.length});
      }
    }
    offset = end;
  }
  return sections.map(({repo, headingLine, start, end}) => ({repo, headingLine, bytes:bytes.subarray(start, end)}));
}

export function projectReport(bytes, repo) {
  const report = projectSections(bytes).find(section => section.repo === repo);
  if (!report) throw Error('Missing project section: ' + repo);
  return report.bytes;
}

if (import.meta.main) {
  const [file, repo, mode] = process.argv.slice(2);
  try {
    const bytes = readFileSync(file);
    const report = mode === '--if-present' ? projectSections(bytes).find(section => section.repo === repo)?.bytes : projectReport(bytes, repo);
    if (report) process.stdout.write(report);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
