import { post } from '/api.js';
import { el } from '/app.js';

const MESSAGES = {
  missing: 'That link had no token in it. Ask for a new one.',
  expired: 'That link has expired or was already used. Ask for a new one.',
};

export function signInPage() {
  const error = new URLSearchParams(location.search).get('error');
  const status = el('p', { class: 'muted' }, error ? MESSAGES[error] ?? 'Sign-in failed.' : '');
  if (error) status.className = 'error';

  const input = el('input', { type: 'email', required: 'required', placeholder: 'you@example.com' });

  const form = el('form', {
    onsubmit: async (event) => {
      event.preventDefault();
      await post('/auth/request-link', { email: input.value });
      status.className = 'muted';
      status.textContent = 'If that address is registered, a sign-in link is on its way. In this demo it is printed in the API terminal and saved under .local/mail/.';
    },
  }, input, ' ', el('button', { type: 'submit' }, 'Email me a link'));

  return el('div', { class: 'card' }, el('h2', {}, 'Sign in'), form, status);
}

export function statusPage(me) {
  const text = {
    PENDING: 'Your registration is awaiting admin approval. You will be able to book once an admin approves you and sets your rank.',
    REJECTED: 'Your registration was not approved. Contact a club admin if you think that is a mistake.',
    DEACTIVATED: 'Your account has been deactivated. Contact a club admin.',
  }[me.status] ?? `Your account status is ${me.status}.`;

  return el('div', { class: 'card' }, el('h2', {}, `Hello, ${me.name}`), el('p', {}, text),
    el('p', {}, el('a', { href: '/account' }, 'See your account and payments')));
}
