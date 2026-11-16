---
name: manage-account
description: Create a new admin/player account or update an existing one (promote to admin, change rank/category, approve/deactivate) directly in the Badminton Booking MySQL database — no email round-trip or admin browser session needed.
---

Use this whenever the user wants to add or change a member account directly
— e.g. "make X an admin", "add player Y at rank 12 in Advanced", "deactivate
Z". It writes straight to MySQL via `api/scripts/manage-account.ts`, so it
works even when there's no admin session or working email flow.

## 1. Point at the right database

The script reads the same connection settings as the server: `DATABASE_URL`,
or `MYSQL_HOST` / `MYSQL_PORT` / `MYSQL_DATABASE` / `MYSQL_USER` /
`MYSQL_PASSWORD`. `npm run manage-account` loads them from `api/.env` (the
local database). For a deployed database, set them in the shell instead and
call the script with `npx tsx` — never echo a production password into the
transcript, and never commit one.

## 2. Run the script

From `api/`:

```
npm run manage-account -- --email <email> --name "<name>" --role admin|player [--rank N] [--category <name>] [--phone <phone>] [--status APPROVED|PENDING|REJECTED|DEACTIVATED]
```

Behavior:
- **New email** → creates the account, `APPROVED` immediately (skips the
  normal pending-approval queue — that's the point of this tool).
  `--name` is required. A `player` role also requires `--rank` and
  `--category`; an `admin` doesn't.
- **Existing email** → updates only the fields passed; everything else is
  left as-is. So `--role admin` alone promotes an existing player, and
  `--status DEACTIVATED` alone deactivates them.
- `--category` matches by name, case-insensitively, against the `categories`
  table (seeded values: `Advanced`, `Intermediate`, `Beginner`). It errors out
  if the name doesn't match anything — don't guess a category id.

## Examples

```
npm run manage-account -- --email newadmin@example.com --name "New Admin" --role admin
npm run manage-account -- --email player@example.com --name "New Player" --role player --rank 22 --category Intermediate
npm run manage-account -- --email player@example.com --role admin
npm run manage-account -- --email player@example.com --status DEACTIVATED
```

## Notes

- After creating an account, the person still needs to sign in: with mail
  configured, `POST /api/auth/request-link` sends a real magic link. For a
  demo, setting `DEV_AUTH_KEY` enables
  `/api/auth/dev-login?email=<address>&key=<key>` — never on production.
- Do not commit real member emails, ranks or database credentials.
