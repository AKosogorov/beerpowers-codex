import { markupLines } from './markdown-engine.mjs';

// В архиве класс встречается в строке списка или отдельным абзацем под заголовком.
export function preflightClass(text) {
  let underHeading = false;
  let result = null;
  for (const {content} of markupLines(text, {allowUnclosed:true})) {
    const line = content.trim().replace(/^[-*+]\s+/, '').replaceAll('**', '').replaceAll('`', '');
    if (!line) continue;
    const value = underHeading ? line : /^Класс(?: задачи)?\s*:\s*(.*)$/iu.exec(line)?.[1];
    const cls = /^(feature|lean|trivial|фича|тривиальная)(?=$|[\s.,;:()—-])/iu.exec(value ?? '')?.[1].toLowerCase();
    if (cls) result = cls === 'фича' ? 'feature' : cls === 'тривиальная' ? 'trivial' : cls;
    underHeading = /^#{1,6}\s+Класс\s*#*$/iu.test(line);
  }
  return result;
}
