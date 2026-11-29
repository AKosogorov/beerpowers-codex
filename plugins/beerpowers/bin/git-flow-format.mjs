// Сохраняет отклонения от профиля и порядок слияния веток задачи.
export function formatFlow(task, kind = 'lean') {
  const trivial = kind === 'trivial';
  const changes = task.repos.filter(r => r.override || (!trivial && r.releaseMode && r.releaseMode !== 'плановый'));
  if (!changes.length && (trivial || !task.dependencies.length)) return null;
  const text = ['# Git-flow ' + task.code, ''];
  if (changes.length) {
    text.push('| Репозиторий | База | Выпуск |', '|---|---|---|');
    for (const r of changes) {
      const base = r.override ? '`' + r.base + '`' : '—';
      text.push('| ' + r.name + ' | ' + base + ' | ' + (r.releaseMode || '—') + ' |');
    }
    text.push('');
  }
  if (!trivial) {
    for (const r of changes) if (r.reason) text.push('`' + r.name + '` — ' + r.reason, '');
    if (task.dependencies.length) text.push('## Зависимости', '', ...task.dependencies.map(d => '- `' + d + '` — мержится раньше.'), '');
  }
  return text.join('\n');
}
