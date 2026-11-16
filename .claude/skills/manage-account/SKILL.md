---
name: manage-account
description: Create a new admin/player account or update an existing one (promote to admin, change rank/category, approve/deactivate) directly against the deployed Badminton Booking Cosmos DB — no email round-trip or admin browser session needed.
---

Use this whenever the user wants to add or change a member account on the
**deployed** site (`https://orange-sky-096f16a03.3.azurestaticapps.net`) —
e.g. "make X an admin", "add player Y at rank 12 in Advanced", "deactivate
Z". It writes straight to Cosmos DB via `api/scripts/manage-account.ts`,
so it works even though there's no admin session or working email flow to
go through the normal UI/API path.

## 1. Get an Azure session

Check first:

```
az account show
```

If that fails, log in. This project uses a service principal
(`badminton-booking-deploy`) scoped to Contributor on the `BadmintonBooking`
resource group — ask the user for its App ID / tenant ID / client secret if
you don't already have them in this conversation, then:

```
az login --service-principal -u <appId> -p <secret> --tenant <tenantId>
```

(On Windows, `az` may need `$env:Path += ";C:\Program Files\Microsoft SDKs\Azure\CLI2\wbin"`
first if it's not already resolvable.)

## 2. Fetch the Cosmos key WITHOUT printing it

Never run `az cosmosdb keys list` in a way that echoes the key to the
transcript (the auto-mode classifier blocks this, and it's a live database
credential regardless). Capture it straight into an env var and never
`Write-Output`/`echo` it:

```powershell
$key = az cosmosdb keys list --name badminton-booking-cosmos --resource-group BadmintonBooking --query "primaryMasterKey" -o tsv
$env:COSMOS_ENDPOINT = "https://badminton-booking-cosmos.documents.azure.com:443/"
$env:COSMOS_KEY = $key
```

## 3. Run the script

From `api/`, with the env vars from step 2 set in the same shell/session:

```
npx tsx scripts/manage-account.ts --email <email> --name "<name>" --role admin|player [--rank N] [--category <name>] [--phone <phone>] [--status APPROVED|PENDING|REJECTED|DEACTIVATED]
```

Behavior:
- **New email** → creates the account, `APPROVED` immediately (skips the
  normal pending-approval queue — that's the point of this tool).
  `--name` is required. A `player` role also requires `--rank` and
  `--category`; an `admin` doesn't (mirrors how a bootstrap admin arrives
  with `rank: null, categoryId: null`, though you can still pass them if
  the admin should also be able to book slots).
- **Existing email** → updates only the fields passed; everything else is
  left as-is. So `--role admin` alone promotes an existing player without
  restating their rank/category, and `--status DEACTIVATED` alone
  deactivates them.
- `--category` matches by name, case-insensitively, against the `categories`
  container (seeded values: `Advanced`, `Intermediate`, `Beginner`). It
  errors out if the name doesn't match anything — don't guess a category id.

## Examples

```
# New admin, no playing rank needed
npx tsx scripts/manage-account.ts --email newadmin@example.com --name "New Admin" --role admin

# New player
npx tsx scripts/manage-account.ts --email player@example.com --name "New Player" --role player --rank 22 --category Intermediate

# Promote an existing player to admin (rank/category untouched)
npx tsx scripts/manage-account.ts --email player@example.com --role admin

# Change an existing member's rank/category
npx tsx scripts/manage-account.ts --email player@example.com --rank 5 --category Advanced

# Deactivate someone
npx tsx scripts/manage-account.ts --email player@example.com --status DEACTIVATED
```

## Notes

- This talks to whatever `COSMOS_ENDPOINT`/`COSMOS_KEY` are set to in the
  current shell — pointing them at the local emulator's values instead
  (see `api/.env`) makes this same script work against local dev data too.
- After creating/promoting an account, the person still needs a way to sign
  in. If SMTP is working on the deployment, `POST /api/auth/request-link`
  with their email sends a real magic link. If not, mint one directly (see
  the pattern used earlier in this project's history: generate a
  `crypto.randomBytes(32).toString('base64url')` token, store
  `{ id: sha256(token), playerId, ttl: 900 }` in the `authTokens` container,
  and hand the user
  `<PUBLIC_BASE_URL>/api/auth/callback?token=<raw>`) — don't leave a
  throwaway minting script behind in the repo afterward.
- Do not commit real member emails, ranks, or any Cosmos key into the repo.
  This skill's script takes everything as CLI args / env vars, never
  hardcoded values.
