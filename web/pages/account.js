import { el } from '/app.js';
import { icon } from '/icons.js';
import { balanceWords } from '/money.js';
import { statementView } from '/pages/statement.js';

export async function accountPage() {
  const balance = el('p', { class: 'balance-line' }, '');
  const view = statementView({
    url: (query) => `/me/account${query}`,
    onTotals: (answer) => { balance.textContent = balanceWords(answer.balancePence); },
  });
  await view.load();

  return el('div', { class: 'panel' },
    el('h2', { class: 'h-icon' }, icon('clock'), el('span', {}, 'Your account')),
    balance,
    el('p', { class: 'muted' },
      'The sessions you played, at the hourly rate on the day, plus any items, less what you have paid.'),
    ...view.nodes);
}
