import { useCallback, useEffect, useState } from 'react';
import { Link, Route, Routes, useSearchParams } from 'react-router';
import { failed, get, post } from '../lib/api.js';
import { CANCELLATION_POLICY, CLUB_EMAIL, CLUB_NAME, HEALTH_QUESTIONS, RULES } from '../lib/membershipRules.js';
import { FormField, Message } from '../components/common.jsx';

const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);

const EMPTY_CONTACT = { firstName: '', lastName: '', mobile: '', homePhone: '', email: '' };
const EMPTY = {
  applicant: { ...EMPTY_CONTACT, dateOfBirth: '', address: '', postcode: '' },
  emergency: { ...EMPTY_CONTACT },
  health: {
    activityRestrictions: '', activityRestrictionsDetails: '',
    medicalConditions: '', medicalConditionsDetails: '',
    medication: '', allergies: '', allergiesDetails: '',
  },
  consents: { rules: false, privacy: false, truthful: false },
  signature: '',
};

function ContactFields({ value, onChange, required, withEmailRequired }) {
  const field = (key, label, type = 'text', req = required, extra = {}) => (
    <FormField label={`${label}${req ? ' *' : ''}`}>
      <input type={type} required={req} value={value[key]} maxLength={type === 'email' ? 254 : 100}
        onChange={(e) => onChange({ ...value, [key]: e.target.value })} {...extra} />
    </FormField>
  );
  return (
    <div className="form-grid">
      {field('firstName', 'First name', 'text', true, { autoComplete: required ? 'given-name' : 'off' })}
      {field('lastName', 'Last name', 'text', true, { autoComplete: required ? 'family-name' : 'off' })}
      {field('mobile', 'Mobile', 'tel', true)}
      {field('homePhone', 'Home phone', 'tel', false)}
      {field('email', 'Email', 'email', withEmailRequired)}
    </div>
  );
}

function YesNo({ name, value, onChange }) {
  return (
    <div className="yes-no" role="radiogroup">
      {['yes', 'no'].map((answer) => (
        <label key={answer} className="form-check">
          <input type="radio" name={name} value={answer} required checked={value === answer}
            onChange={() => onChange(answer)} />
          <span>{answer === 'yes' ? 'Yes' : 'No'}</span>
        </label>
      ))}
    </div>
  );
}

function MembershipForm() {
  const [form, setForm] = useState(EMPTY);
  const [captcha, setCaptcha] = useState(null);
  const [privacyUrl, setPrivacyUrl] = useState(null);
  const [answer, setAnswer] = useState('');
  const [website, setWebsite] = useState(''); // honeypot: people never see it
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const [sentTo, setSentTo] = useState(null);

  const loadForm = useCallback(() => {
    setAnswer('');
    get('/membership/form').then(
      (data) => { setCaptcha(data.captcha); setPrivacyUrl(data.privacyPolicyUrl); },
      (e) => setMessage({ cls: 'error', text: failed(e) }),
    );
  }, []);
  useEffect(loadForm, [loadForm]);

  const set = (section) => (value) => setForm((f) => ({ ...f, [section]: value }));
  const setHealth = (key, value) => setForm((f) => ({ ...f, health: { ...f.health, [key]: value } }));
  const setConsent = (key, value) => setForm((f) => ({ ...f, consents: { ...f.consents, [key]: value } }));

  const submit = async (event) => {
    event.preventDefault();
    setMessage(null);
    setBusy(true);
    try {
      await post('/membership/apply', { ...form, website, captchaToken: captcha?.token, captchaAnswer: answer });
      setSentTo(form.applicant.email);
    } catch (e) {
      setMessage({ cls: 'error', text: failed(e) });
      loadForm(); // every challenge is single-use, so any failure needs a new one
    } finally {
      setBusy(false);
    }
  };

  if (sentTo) {
    return (
      <section className="card">
        <h2>Check your email</h2>
        <p>
          {`We have sent a link to ${sentTo}. Open it to confirm your email address — `}
          your form only reaches the club admin team once you do. The link expires in 24 hours.
        </p>
        {LOCAL && <p className="muted">In the local demo the email is saved under api/.local/mail/ instead of being sent.</p>}
        <p className="muted">Nothing arrived? Check your spam folder, or fill in the form again.</p>
      </section>
    );
  }

  const today = new Date().toISOString().slice(0, 10);
  return (
    <form onSubmit={submit} className="membership">
      <section className="card">
        <h2>{`${CLUB_NAME} — membership form`}</h2>
        <p className="muted">Fields marked * are required. We will review your form and confirm your membership by email.</p>
      </section>

      <section className="card">
        <h3>Personal details</h3>
        <ContactFields value={form.applicant} onChange={set('applicant')} required withEmailRequired />
        <div className="form-grid">
          <FormField label="Date of birth *">
            <input type="date" required max={today} value={form.applicant.dateOfBirth} autoComplete="bday"
              onChange={(e) => set('applicant')({ ...form.applicant, dateOfBirth: e.target.value })} />
          </FormField>
          <FormField label="Postcode *">
            <input type="text" required maxLength={10} value={form.applicant.postcode} autoComplete="postal-code"
              onChange={(e) => set('applicant')({ ...form.applicant, postcode: e.target.value })} />
          </FormField>
        </div>
        <FormField label="Contact address *">
          <textarea required rows={3} maxLength={500} value={form.applicant.address} autoComplete="street-address"
            onChange={(e) => set('applicant')({ ...form.applicant, address: e.target.value })} />
        </FormField>
      </section>

      <section className="card">
        <h3>Emergency contact details</h3>
        <ContactFields value={form.emergency} onChange={set('emergency')} required={false} withEmailRequired={false} />
      </section>

      <section className="card">
        <h3>Health</h3>
        {HEALTH_QUESTIONS.map(([key, detailsKey, question]) => (
          <div key={key} className="health-question">
            <p>{question} *</p>
            <YesNo name={key} value={form.health[key]} onChange={(v) => setHealth(key, v)} />
            {form.health[key] === 'yes' && (
              <FormField label="Please give details *">
                <textarea required rows={2} maxLength={1000} value={form.health[detailsKey]}
                  onChange={(e) => setHealth(detailsKey, e.target.value)} />
              </FormField>
            )}
          </div>
        ))}
        <FormField label="Details of medication required (e.g. pills, inhaler)">
          <textarea rows={2} maxLength={1000} value={form.health.medication}
            onChange={(e) => setHealth('medication', e.target.value)} />
        </FormField>
      </section>

      <section className="card">
        <h3>Membership rules and consent</h3>
        <ol className="rules">
          {RULES.map((rule) => (Array.isArray(rule)
            ? <li key={rule[0]}><strong>{rule[0]}</strong><br />{rule[1]}</li>
            : <li key={rule}>{rule}</li>))}
        </ol>
        <label className="form-check consent">
          <input type="checkbox" required checked={form.consents.rules} onChange={(e) => setConsent('rules', e.target.checked)} />
          <span>I have read, understood, and accepted the rules for membership. *</span>
        </label>

        <h3>Cancellation policy</h3>
        <p className="muted">{CANCELLATION_POLICY}</p>

        <h3>Privacy policy</h3>
        <p className="muted">
          Please read our {privacyUrl
            ? <a href={privacyUrl} target="_blank" rel="noopener noreferrer">Privacy Policy</a>
            : <>Privacy Policy (ask us at <a href={`mailto:${CLUB_EMAIL}`}>{CLUB_EMAIL}</a>)</>}
          {' '}to understand how your information is used and shared.
        </p>
        <label className="form-check consent">
          <input type="checkbox" required checked={form.consents.privacy} onChange={(e) => setConsent('privacy', e.target.checked)} />
          <span>I have read, understood, and accepted the privacy policy for membership. *</span>
        </label>
        <label className="form-check consent">
          <input type="checkbox" required checked={form.consents.truthful} onChange={(e) => setConsent('truthful', e.target.checked)} />
          <span>I confirm that the information given in this registration form is, to the best of my knowledge, true. *</span>
        </label>
      </section>

      <section className="card">
        <h3>Sign and send</h3>
        <div className="form-grid">
          <FormField label="Full name (your signature) *">
            <input type="text" required maxLength={200} value={form.signature} autoComplete="name"
              onChange={(e) => setForm((f) => ({ ...f, signature: e.target.value }))} />
          </FormField>
          <FormField label={captcha ? `Anti-spam check: what is ${captcha.question}? *` : 'Anti-spam check *'}>
            <input type="text" inputMode="numeric" required maxLength={2} value={answer}
              onChange={(e) => setAnswer(e.target.value.replace(/\D/g, ''))} />
          </FormField>
          {/* The honeypot. Hidden from people and from screen readers. */}
          <label className="hp" aria-hidden="true">
            Website <input type="text" tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} />
          </label>
        </div>
        <button type="submit" disabled={busy || !captcha}>{busy ? 'Sending…' : 'Send my membership form'}</button>
        <Message value={message} />
      </section>
    </form>
  );
}

function VerifyEmail() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const [state, setState] = useState({ kind: 'ready' });

  // A button, not an automatic request on load: mail scanners open links in
  // emails, and must not be able to confirm an address on someone's behalf.
  const confirm = async () => {
    setState({ kind: 'busy' });
    try {
      const { status } = await post('/membership/verify', { token });
      setState({ kind: status });
    } catch (e) {
      setState({ kind: 'error', text: failed(e) });
    }
  };

  if (state.kind === 'verified') {
    return (
      <section className="card">
        <h2>Email confirmed — thank you</h2>
        <p>Your membership form is now with the club admin team. We will confirm your membership by email.</p>
        <p className="muted">Once you are approved you can <Link to="/sign-in">sign in</Link> with this email address to book courts.</p>
      </section>
    );
  }
  if (state.kind === 'already-registered') {
    return (
      <section className="card">
        <h2>You are already registered</h2>
        <p>This email address already belongs to a member. <Link to="/sign-in">Sign in</Link> instead.</p>
      </section>
    );
  }
  return (
    <section className="card">
      <h2>Confirm your email address</h2>
      {token
        ? <button type="button" onClick={confirm} disabled={state.kind === 'busy'}>Confirm my email</button>
        : <p className="error">This link has no token in it — open the link from your email again.</p>}
      {state.kind === 'error' && (
        <p className="error">{state.text}. <Link to="/membership">Fill in the form again</Link> to get a new link.</p>
      )}
    </section>
  );
}

/** Reachable signed in or not; `?embed=1` drops the app header for an iframe on the club's website. */
export function MembershipRoutes() {
  return (
    <Routes>
      <Route path="/membership/verify" element={<VerifyEmail />} />
      <Route path="*" element={<MembershipForm />} />
    </Routes>
  );
}
