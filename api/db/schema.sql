-- The whole schema. Every statement is idempotent, so `npm run migrate` is
-- safe to re-run against a database that already has some or all of it.
--
-- All DATETIME(3) columns hold UTC; the API converts to and from ISO-8601
-- strings at the edge (src/infra/db.ts) and never relies on the server's
-- time_zone. DATE columns are London calendar dates (billing), stored as-is.

CREATE TABLE IF NOT EXISTS categories (
  id          VARCHAR(64)  NOT NULL,
  name        VARCHAR(200) NOT NULL,
  sort_order  INT          NOT NULL DEFAULT 0,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS venues (
  id                   VARCHAR(64)  NOT NULL,
  name                 VARCHAR(200) NOT NULL,
  address              VARCHAR(500) NULL,
  default_court_count  INT          NOT NULL DEFAULT 1,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- `email` is UNIQUE: that one constraint replaces Cosmos's separate emailIndex
-- container and its claim/takeover protocol. It is always stored lower-cased.
CREATE TABLE IF NOT EXISTS players (
  id           VARCHAR(64)  NOT NULL,
  email        VARCHAR(320) NOT NULL,
  name         VARCHAR(200) NOT NULL,
  phone        VARCHAR(50)  NULL,
  player_rank  INT          NULL,
  category_id  VARCHAR(64)  NULL,
  status       ENUM('PENDING','APPROVED','REJECTED','DEACTIVATED') NOT NULL,
  is_admin     TINYINT(1)   NOT NULL DEFAULT 0,
  created_at   DATETIME(3)  NOT NULL,
  approved_at  DATETIME(3)  NULL,
  approved_by  VARCHAR(64)  NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_players_email (email),
  KEY ix_players_category (category_id),
  CONSTRAINT fk_players_category FOREIGN KEY (category_id) REFERENCES categories (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- venue_name is a copy, as in the original design: a venue may be deleted
-- once it has no future slots, and its past slots must still read properly.
-- That is also why venue_id carries no foreign key.
CREATE TABLE IF NOT EXISTS slots (
  id               VARCHAR(128) NOT NULL,
  venue_id         VARCHAR(64)  NOT NULL,
  venue_name       VARCHAR(200) NOT NULL,
  starts_at        DATETIME(3)  NOT NULL,
  ends_at          DATETIME(3)  NOT NULL,
  court_count      INT          NOT NULL,
  max_per_court    INT          NOT NULL,
  min_per_court    INT          NOT NULL,
  status           ENUM('OPEN','ALLOCATED','UNDER_STRENGTH','CANCELLED','COMPLETED') NOT NULL,
  allocated_at     DATETIME(3)  NULL,
  courts_released  INT          NOT NULL DEFAULT 0,
  free             TINYINT(1)   NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  KEY ix_slots_starts (starts_at),
  KEY ix_slots_status_ends (status, ends_at),
  KEY ix_slots_venue (venue_id, ends_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One row per booking entry. `seq` keeps the entries in the order the domain
-- layer holds them (booking order), which allocation tie-breaks rely on. A
-- player may have several rows on one slot (withdrew, then re-booked).
CREATE TABLE IF NOT EXISTS bookings (
  slot_id       VARCHAR(128) NOT NULL,
  seq           INT          NOT NULL,
  player_id     VARCHAR(64)  NOT NULL,
  booked_at     DATETIME(3)  NOT NULL,
  status        ENUM('CONFIRMED','WAITLISTED','WITHDRAWN','REMOVED') NOT NULL,
  court         INT          NULL,
  pinned        TINYINT(1)   NOT NULL DEFAULT 0,
  withdrawn_at  DATETIME(3)  NULL,
  removed_by    VARCHAR(64)  NULL,
  held          TINYINT(1)   NOT NULL DEFAULT 0,
  PRIMARY KEY (slot_id, seq),
  KEY ix_bookings_player (player_id),
  CONSTRAINT fk_bookings_slot FOREIGN KEY (slot_id) REFERENCES slots (id) ON DELETE CASCADE,
  CONSTRAINT fk_bookings_player FOREIGN KEY (player_id) REFERENCES players (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Magic-link tokens, by SHA-256 of the raw token. Expired rows are ignored on
-- read and swept by the cron tick.
CREATE TABLE IF NOT EXISTS auth_tokens (
  id          CHAR(64)    NOT NULL,
  player_id   VARCHAR(64) NOT NULL,
  expires_at  DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  KEY ix_auth_tokens_expiry (expires_at),
  CONSTRAINT fk_auth_tokens_player FOREIGN KEY (player_id) REFERENCES players (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Sign-in link rate limiting: one row per (address hash, clock hour).
CREATE TABLE IF NOT EXISTS login_rate_limits (
  bucket      VARCHAR(100) NOT NULL,
  hits        INT          NOT NULL,
  expires_at  DATETIME(3)  NOT NULL,
  PRIMARY KEY (bucket),
  KEY ix_login_rate_limits_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS outbox (
  id          VARCHAR(64)  NOT NULL,
  to_address  VARCHAR(320) NOT NULL,
  template    VARCHAR(64)  NOT NULL,
  payload     JSON         NOT NULL,
  status      ENUM('PENDING','SENT','FAILED') NOT NULL,
  attempts    INT          NOT NULL DEFAULT 0,
  last_error  TEXT         NULL,
  created_at  DATETIME(3)  NOT NULL,
  PRIMARY KEY (id),
  KEY ix_outbox_dispatch (status, attempts, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Club-wide hourly rates. Saving rates locks the `rates` row in `settings`
-- so two admins' edits serialise and the overlap check always sees the truth.
CREATE TABLE IF NOT EXISTS settings (
  name        VARCHAR(64) NOT NULL,
  updated_by  VARCHAR(64) NULL,
  updated_at  DATETIME(3) NULL,
  PRIMARY KEY (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS rate_periods (
  id              VARCHAR(64)  NOT NULL,
  date_from       DATE         NOT NULL,
  date_to         DATE         NULL,
  pence_per_hour  INT          NOT NULL,
  note            VARCHAR(500) NOT NULL DEFAULT '',
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Items (charges or credits) and payments on a player's account. A bulk item's
-- id is `${batchId}_${playerId}`, so a resent submission collides on the
-- primary key instead of duplicating a charge.
CREATE TABLE IF NOT EXISTS account_lines (
  id            VARCHAR(160) NOT NULL,
  player_id     VARCHAR(64)  NOT NULL,
  kind          ENUM('ITEM','PAYMENT') NOT NULL,
  line_date     DATE         NOT NULL,
  amount_pence  INT          NOT NULL,
  label         VARCHAR(200) NULL,
  method        ENUM('CASH','BANK_TRANSFER','CARD','OTHER') NULL,
  note          TEXT         NOT NULL,
  batch_id      VARCHAR(80)  NULL,
  created_by    VARCHAR(64)  NOT NULL,
  created_at    DATETIME(3)  NOT NULL,
  updated_by    VARCHAR(64)  NULL,
  updated_at    DATETIME(3)  NULL,
  PRIMARY KEY (id),
  KEY ix_account_lines_player (player_id),
  CONSTRAINT fk_account_lines_player FOREIGN KEY (player_id) REFERENCES players (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Club-wide settings an admin changes under Admin → Settings, one row per
-- group (e.g. 'booking'), each a JSON object. A missing row means defaults.
CREATE TABLE IF NOT EXISTS app_settings (
  name        VARCHAR(64) NOT NULL,
  value       JSON        NOT NULL,
  updated_by  VARCHAR(64) NULL,
  updated_at  DATETIME(3) NULL,
  PRIMARY KEY (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A membership form waiting for its email address to be confirmed, as
-- submitted from /membership or the club website's copy of the form.
-- `details` holds the whole form as JSON. When the applicant clicks the
-- emailed link, a DEACTIVATED player and their member_details row are
-- created and this row is deleted. An UNVERIFIED row whose link has expired
-- is deleted by the cutoff tick. (The VERIFIED status and player_id column
-- are left from the first version, which kept the row after confirming.)
CREATE TABLE IF NOT EXISTS membership_applications (
  id                VARCHAR(64)  NOT NULL,
  email             VARCHAR(320) NOT NULL,
  name              VARCHAR(200) NOT NULL,
  details           JSON         NOT NULL,
  status            ENUM('UNVERIFIED','VERIFIED') NOT NULL,
  token_hash        CHAR(64)     NULL,
  token_expires_at  DATETIME(3)  NOT NULL,
  submitted_ip      VARCHAR(64)  NULL,
  created_at        DATETIME(3)  NOT NULL,
  verified_at       DATETIME(3)  NULL,
  player_id         VARCHAR(64)  NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_membership_token (token_hash),
  KEY ix_membership_email (email),
  KEY ix_membership_expiry (status, token_expires_at),
  KEY ix_membership_player (player_id),
  CONSTRAINT fk_membership_player FOREIGN KEY (player_id) REFERENCES players (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Captcha challenges already answered, so one solved challenge cannot be
-- replayed for a second submission. Swept by the cutoff tick once expired.
CREATE TABLE IF NOT EXISTS used_captchas (
  nonce       CHAR(32)     NOT NULL,
  expires_at  DATETIME(3)  NOT NULL,
  PRIMARY KEY (nonce),
  KEY ix_used_captchas_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A member's membership form, one column per field, from the moment they
-- confirm their email address. Kept apart from `players` because it holds
-- health details (special category data) that only admins may see; it goes
-- when the player does. Yes/no answers are 1/0.
CREATE TABLE IF NOT EXISTS member_details (
  player_id                      VARCHAR(64)   NOT NULL,
  first_name                     VARCHAR(100)  NOT NULL,
  last_name                      VARCHAR(100)  NOT NULL,
  mobile                         VARCHAR(20)   NOT NULL,
  home_phone                     VARCHAR(20)   NULL,
  date_of_birth                  DATE          NOT NULL,
  address                        VARCHAR(500)  NOT NULL,
  postcode                       VARCHAR(10)   NOT NULL,
  emergency_first_name           VARCHAR(100)  NOT NULL,
  emergency_last_name            VARCHAR(100)  NOT NULL,
  emergency_mobile               VARCHAR(20)   NOT NULL,
  emergency_home_phone           VARCHAR(20)   NULL,
  emergency_email                VARCHAR(254)  NULL,
  activity_restrictions          TINYINT(1)    NOT NULL,
  activity_restrictions_details  TEXT          NULL,
  medical_conditions             TINYINT(1)    NOT NULL,
  medical_conditions_details     TEXT          NULL,
  medication                     TEXT          NULL,
  allergies                      TINYINT(1)    NOT NULL,
  allergies_details              TEXT          NULL,
  consent_rules                  TINYINT(1)    NOT NULL,
  consent_privacy                TINYINT(1)    NOT NULL,
  consent_truthful               TINYINT(1)    NOT NULL,
  signature                      VARCHAR(200)  NOT NULL,
  submitted_at                   DATETIME(3)   NOT NULL,
  verified_at                    DATETIME(3)   NOT NULL,
  PRIMARY KEY (player_id),
  CONSTRAINT fk_member_details_player FOREIGN KEY (player_id) REFERENCES players (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
