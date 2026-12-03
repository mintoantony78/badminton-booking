import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { failed, post } from '../lib/api.js';

const MESSAGES = {
  missing: 'That link had no token in it. Ask for a new one.',
  expired: 'That link has expired or was already used. Ask for a new one.',
};

// The local demo writes mail to files instead of sending it, so it says where
// to look. A real site sends the email, and must not claim otherwise.
const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
const SENT_TEXT = 'If that address is registered, a sign-in link is on its way — check your email.'
  + (LOCAL ? ' In the local demo it is saved under api/.local/mail/ instead of being sent.' : '');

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
      setStatus({ cls: 'muted', text: SENT_TEXT });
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
      <p className="muted">Not a member yet? <Link to="/membership">Fill in the membership form</Link>.</p>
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
