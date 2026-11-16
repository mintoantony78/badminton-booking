import { useState } from 'react';
import { Labelled } from '../components/Icon.jsx';
import { Statement } from '../components/Statement.jsx';
import { balanceWords } from '../lib/money.js';

export function AccountPage() {
  const [balance, setBalance] = useState('');
  return (
    <div className="panel">
      <h2 className="h-icon"><Labelled icon="clock">Your account</Labelled></h2>
      <p className="balance-line">{balance}</p>
      <p className="muted">
        The sessions you played, at the hourly rate on the day, plus any items, less what you have paid.
      </p>
      <Statement
        url={(query) => `/me/account${query}`}
        onTotals={(answer) => setBalance(balanceWords(answer.balancePence))}
      />
    </div>
  );
}
