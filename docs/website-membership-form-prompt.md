# Task: add the membership registration form to the Titans Manchester website

You are working on the club's public website, **https://www.titansmanchester.co.uk**
(test copy: **https://test.titansmanchester.co.uk**). It is a React single-page
app built with Vite.

Add a **membership form page** (suggested route: `/membership`) that sends
applications to the club's court booking system at
**https://book.titansmanchester.co.uk**. Point the "Become a Titan" and
"Get in touch" / "Join" buttons at it.

The booking system does all the checking, storage, email verification and admin
approval. The website only shows the form, sends it, and reports the result.
**Do not use an iframe.** The page posts straight to the API described below.

A working plain-HTML reference implementation exists in the booking repo at
`public-site/membership-form.html`. Match its behaviour, but build it as proper
React components in the website's own design.

---

## 1. How the flow works

1. When the page loads, call `GET /api/membership/form` to get a captcha question
   (e.g. "3 + 1") and its token, plus the privacy policy link.
2. The applicant fills in the form and answers the sum.
3. `POST /api/membership/apply` with the form as JSON.
4. On success (HTTP 202), replace the form with a **"Check your email"** message.
   The booking system emails the applicant a confirmation link.
5. The link opens `https://book.titansmanchester.co.uk/membership/verify?token=…`,
   a page on the booking system. Nothing on the website is involved. Once
   confirmed, the applicant is sent a "thank you for registering, we will get
   back to you" email, and the club's admins review the application.

The website never handles the confirmation, sign-in or anything after step 4.

---

## 2. API

Base URL: `https://book.titansmanchester.co.uk`. Keep it in one constant or a
Vite env variable (e.g. `VITE_BOOKING_API=https://book.titansmanchester.co.uk`).

### `GET /api/membership/form`

```http
GET /api/membership/form
```

Response `200`:

```json
{
  "captcha": { "question": "3 + 1", "token": "<opaque string>" },
  "privacyPolicyUrl": "https://www.titansmanchester.co.uk/privacy"
}
```

- `privacyPolicyUrl` may be `null`. In that case link to the site's own `/privacy` page.
- A captcha token **expires after 10 minutes and works only once**. Fetch a new
  one after every failed submission, and when the page has been open a long time.

### `POST /api/membership/apply`

```http
POST /api/membership/apply
Content-Type: application/json
```

```json
{
  "applicant": {
    "firstName": "Asha",
    "lastName": "Patel",
    "mobile": "07700 900123",
    "homePhone": "",
    "email": "asha@example.com",
    "dateOfBirth": "1990-05-01",
    "address": "1 High Street\nManchester",
    "postcode": "M1 1AA"
  },
  "emergency": {
    "firstName": "Ravi",
    "lastName": "Patel",
    "mobile": "07700 900456",
    "homePhone": "",
    "email": ""
  },
  "health": {
    "activityRestrictions": "no",
    "activityRestrictionsDetails": "",
    "medicalConditions": "yes",
    "medicalConditionsDetails": "Asthma",
    "medication": "Inhaler",
    "allergies": "no",
    "allergiesDetails": ""
  },
  "consents": { "rules": true, "privacy": true, "truthful": true },
  "signature": "Asha Patel",
  "captchaToken": "<token from GET /api/membership/form>",
  "captchaAnswer": "4",
  "website": ""
}
```

Responses:

| Status | Body | Meaning / what to do |
|---|---|---|
| `202` | `{ "sent": true }` | Accepted. Show "Check your email" (see §5). |
| `400` | `{ "error": "…" }` | A field is wrong or the captcha answer was wrong or expired. Show `error` to the applicant, keep what they typed, and fetch a new captcha. |
| `403` | `{ "error": "…" }` | This website's address is not on the booking system's allow-list. A configuration problem, not the applicant's fault (see §7). |
| `415` | `{ "error": "…" }` | Not sent as JSON. A bug in the website code. |
| `429` | `{ "error": "…" }` | Too many forms from this network in the last hour. Show `error`. |
| `5xx` / network error | none | Show "Sorry, the form could not be sent. Please try again later." Keep what they typed. |

`error` messages are plain English written for the applicant, e.g.
`"membership is only available to anyone 18 or older"`. Show them with the first
letter capitalised. Only the first problem found is returned.

**A 202 does not mean a new application was created.** If the email address
already belongs to a member, the booking system emails them a reminder instead.
The response is identical on purpose, so the form cannot be used to find out
who is a member. Always show the same "Check your email" message.

---

## 3. Fields and rules

The server is the authority. Mirror these rules in the browser (`required`,
`maxLength`, `type`, `pattern`) so people see problems before sending.

| Field | Required | Rules |
|---|---|---|
| `applicant.firstName`, `applicant.lastName` | yes | max 100 chars |
| `applicant.mobile` | yes | phone: `^\+?[0-9 ()-]{7,20}$` |
| `applicant.homePhone` | no | phone pattern if given, else `""` |
| `applicant.email` | yes | valid email, max 254 |
| `applicant.dateOfBirth` | yes | `YYYY-MM-DD` (`<input type="date">` gives this). **Must be 18 or older today.** |
| `applicant.address` | yes | max 500, multi-line (textarea) |
| `applicant.postcode` | yes | `^[A-Za-z0-9 ]{2,10}$` |
| `emergency.firstName`, `emergency.lastName` | yes | max 100 |
| `emergency.mobile` | yes | phone pattern |
| `emergency.homePhone`, `emergency.email` | no | pattern if given, else `""` |
| `health.activityRestrictions` | yes | `"yes"` or `"no"` (radio buttons) |
| `health.activityRestrictionsDetails` | if "yes" | max 1000. Show the box only when "yes". |
| `health.medicalConditions` | yes | `"yes"` / `"no"` |
| `health.medicalConditionsDetails` | if "yes" | max 1000 |
| `health.medication` | no | max 1000 |
| `health.allergies` | yes | `"yes"` / `"no"` |
| `health.allergiesDetails` | if "yes" | max 1000 |
| `consents.rules`, `consents.privacy`, `consents.truthful` | yes | must be `true` (checkboxes) |
| `signature` | yes | the applicant's full name, max 200 |
| `captchaToken` | yes | from the GET call |
| `captchaAnswer` | yes | the sum, as a number or digit string |
| `website` | **must be `""`** | honeypot (see §6) |

Send every key shown in the example, using `""` for empty optional fields.

---

## 4. Page content

Use these sections, in this order, with this wording. It comes from the club's
official membership form.

**Heading:** Manchester Titans Sporting Club — membership form
**Intro:** Fields marked * are required. We will review your form and confirm your membership by email.

**Personal details:** First name\*, Last name\*, Mobile\*, Home phone, Email\*, Date of birth\*, Contact address\*, Postcode\*

**Emergency contact details:** First name\*, Last name\*, Mobile\*, Home phone, Email

**Health**
- Are there any activities in which you cannot participate?\* Yes / No. If yes: "Please give details"\*
- Are there any disabilities or medical conditions to be aware of?\* Yes / No. If yes: "Please give details"\*
- Details of medication required (e.g. pills, inhaler)
- Do you have any allergies?\* Yes / No. If yes: "Please give details"\*

**Membership rules and consent.** Show this numbered list in full:

1. Membership is available to anyone 18 years of age or older. You promise NOT to use to conduct any fraudulent activity or have more than one Membership at any time.
2. As a member of Manchester Titans Sports club, I understand the rules and responsibilities set by the club for its members and confirm that I will adhere to these whilst undertaking activities or representing the club. I understand that the club has the rights to initiate disciplinary procedure if found to be in violation.
3. I understand that Manchester Titans Sports club will ensure the welfare and safety of all its members and attempt to deliver all its activities in a safe and conducive environment. However, I understand it is my responsibility to maintain my own and other members safety whilst undertaking these activities or representing the club. I understand that the Club cannot be held accountable to any personal injury or accident caused during the activity.
4. I understand the membership fees of £25.00 and the yearly renewal fees of £10 are non-refundable.
5. I give consent to Manchester Titans Sports club taking of photographs, whilst undertaking activities and understand the club will take all possible steps to ensure these images are used solely for the purposes they are intended. If I ever become aware that these images are being used inappropriately, I should inform the Club Executive or Welfare Officer immediately.
6. I consent to my special category personal data provided to be shared with executive committee / coaches / coordinators for the purposes of the delivery of my safe participation in club activities. This data will not be shared or processed for any other purpose.
7. I give my consent that if an emergency medical situation arises, the organization / club may act for the administration of first aid and/or other medical treatment that in the opinion of a qualified medical practitioner may be necessary. I also understand that in such circumstances all reasonable steps will be taken.
8. **Complying with Applicable Laws.** As a Member I agree that I will not post or link to content or forward/copy any messages that contains illegal or indecent content, including defamatory, vilifying, or misleading and deceptive content on any of our Social Media Platform.
9. **Discrimination, Sexual Harassment, and Bullying.** The public in general, and Manchester Titans Sporting Club members, reflect a diverse set of customs, values, and points of view. So, I agree that I will not post or share any material that is offensive, harassing, discriminatory, embarrassing, intimidating, sexually explicit, bullying, hateful, racist, sexist, or otherwise inappropriate which is covered under EQUALITY ACT 2010.

☐ I have read, understood, and accepted the rules for membership.\* → `consents.rules`

**Cancellation policy:** You can cancel your membership with the club anytime by contacting the club admin team by email titansmanchester@gmail.com. However, any membership fee paid will be NON-REFUNDABLE.

**Privacy policy:** Please read our [Privacy Policy](privacyPolicyUrl) to understand how your information is used and shared.

☐ I have read, understood, and accepted the privacy policy for membership.\* → `consents.privacy`
☐ I confirm that the information given in this registration form is, to the best of my knowledge, true.\* → `consents.truthful`

**Sign and send**
- Full name (your signature)\* → `signature`
- Anti-spam check: what is {captcha.question}?\* → `captchaAnswer` (numeric input, `inputMode="numeric"`, max 2 digits)
- Button: **Send my membership form**. Disable it while sending, and until the captcha has loaded.

---

## 5. After sending

On `202`, replace the whole form with:

> **Check your email**
> We have sent a link to **{email}**. Open it to confirm your email address. Your form only reaches the club admin team once you do. The link expires in 24 hours.
> Nothing arrived? Check your spam folder, or fill in the form again.

Scroll to the top so it is seen.

---

## 6. Security requirements (must follow)

- **Do not send cookies or credentials.** Use `fetch(url, { credentials: 'omit', … })`.
  The API does not accept them, and cross-site access is granted without them.
- **Always send JSON** with `Content-Type: application/json`. Anything else gets a 415.
- **Honeypot:** include a text input named "website" that people cannot see,
  and send its value as `website`. Hide it off-screen, **not** with `display:none`
  (some bots skip hidden fields):
  ```css
  .hp { position: absolute; left: -10000px; width: 1px; height: 1px; overflow: hidden; }
  ```
  ```jsx
  <label className="hp" aria-hidden="true">
    Website <input type="text" tabIndex={-1} autoComplete="off" value={website} onChange={…} />
  </label>
  ```
  If it is filled in, the API pretends to accept the form and discards it.
- **Captcha:** treat the token as opaque. Never cache or reuse it. Fetch a new one
  after every failed submit.
- **Do not store the form anywhere on the website**: no localStorage, analytics
  events, logging, error-tracking payloads or third-party form services. It
  contains health information (special category data under UK GDPR). The only
  place it may go is the POST to the booking API.
- **Do not put form values in URLs** (no query strings, no GET submissions).
- **Do not render API messages as HTML.** Show `error` as text only (normal JSX does this).
- Only call the two endpoints above. Every other booking API route needs a
  signed-in member and refuses cross-site calls.

What the booking system already does (nothing for you to build): cross-site
access only from the club's own domains, rate limits, single-use captcha,
email verification, duplicate-member handling and admin approval.

---

## 7. Configuration and testing

The booking system only accepts posts from these addresses
(`MEMBERSHIP_ALLOWED_ORIGINS` on the booking server):

- `https://www.titansmanchester.co.uk`
- `https://titansmanchester.co.uk`
- `https://test.titansmanchester.co.uk`

**Local development** (`http://localhost:5173`) is not on that list, so calls to
the live booking API from a local dev server get a 403 or a CORS error. Either:

- test on `https://test.titansmanchester.co.uk`, or
- ask the booking-system admin to add `http://localhost:5173` to
  `MEMBERSHIP_ALLOWED_ORIGINS` temporarily, or
- run the booking system locally (`npm run demo` in its repo) with
  `MEMBERSHIP_ALLOWED_ORIGINS=http://localhost:5173` and point `VITE_BOOKING_API`
  at `http://localhost:4280`. Emails are then written to `api/.local/mail/`
  instead of being sent.

**Check before handing over (on the test site):**

- [ ] The captcha question shows on load, and the button is disabled until it does.
- [ ] Each Yes/No question shows its details box only for "Yes", and that box is then required.
- [ ] A date of birth under 18 is rejected with the server's message.
- [ ] A wrong captcha answer shows the error, keeps everything typed, and shows a new sum.
- [ ] A correct submission shows "Check your email", and the email arrives with a link to `book.titansmanchester.co.uk/membership/verify`.
- [ ] Opening that link and pressing **Confirm my email** shows "Email confirmed".
- [ ] DevTools → Network: the POST has `Content-Type: application/json`, no cookies, and no form data in the URL.
- [ ] The page works on a phone (single column, comfortable tap targets).
- [ ] The form is accessible: every input has a visible label, radio groups are grouped, errors are announced (`role="alert"`).

## 8. Minimal React sketch

```jsx
const API = import.meta.env.VITE_BOOKING_API ?? 'https://book.titansmanchester.co.uk';

async function loadForm() {
  const res = await fetch(`${API}/api/membership/form`, { credentials: 'omit' });
  if (!res.ok) throw new Error('The form could not be loaded. Please try again later.');
  return res.json(); // { captcha: { question, token }, privacyPolicyUrl }
}

async function sendApplication(body) {
  const res = await fetch(`${API}/api/membership/apply`, {
    method: 'POST',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (res.status === 202) return;
  const data = await res.json().catch(() => ({}));
  const message = data.error ?? 'Sorry, the form could not be sent. Please try again later.';
  throw new Error(message.charAt(0).toUpperCase() + message.slice(1));
}
```

On a thrown error: show the message, keep the form state, call `loadForm()`
again for a new captcha, and clear the captcha answer.
