import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { failed, post } from '../lib/api.js';

const MESSAGES = {
  missing: 'That link had no token in it. Ask for a new one.',
  expired: 'That link has expired or was already used. Ask for a new one.',
};

export function SignInPage() {
  const [params] = useSearchParams();
  const error = params.get('error');
  const [email, setEmail] = useState('');
  const [status, setStatus] = useState(
    error ? { cls: 'error', text: MESSAGES[error] ?? 'Sign-in failed.' } : { cls: 'muted', text: '' },
  );

  const submit = async (event) => {
    event.preventDefault();
    try {
      await post('/auth/request-link', { email });
      setStatus({
        cls: 'muted',
        text: 'If that address is registered, a sign-in link is on its way. '
          + 'In this demo it is printed in the API terminal and saved under api/.local/mail/.',
      });
    } catch (e) {
      setStatus({ cls: 'error', text: failed(e) });
    }
  };

  return (
    <div className="card">
      <h2>Sign in</h2>
      <form onSubmit={submit}>
        <input type="email" required placeholder="you@example.com" value={email}
          onChange={(event) => setEmail(event.target.value)} />
        {' '}
        <button type="submit">Email me a link</button>
      </form>
      <p className={status.cls}>{status.text}</p>
    </div>
  );
}

const STATUS_TEXT = {
  PENDING: 'Your registration is awaiting admin approval. You will be able to book once an admin approves you and sets your rank.',
  REJECTED: 'Your registration was not approved. Contact a club admin if you think that is a mistake.',
  DEACTIVATED: 'Your account has been deactivated. Contact a club admin.',
};

export function StatusPage({ me }) {
  return (
    <div className="card">
      <h2>{`Hello, ${me.name}`}</h2>
      <p>{STATUS_TEXT[me.status] ?? `Your account status is ${me.status}.`}</p>
      <p><Link to="/account">See your account and payments</Link></p>
    </div>
  );
}
