-- 0005_normalize_email_case.sql
-- Canonicalizes stored email addresses and pins the collation of every email column.
--
-- The application now writes addresses in one canonical form (trim, Unicode NFC,
-- lowercase) via normalizeEmail() in email.ts, enforced at the boundary by
-- emailValidator in server/validators/shared.ts and again by the @BeforeValidate hooks
-- on User, EmailVerification, and EmailEvent. This file brings existing rows in line
-- and makes the database enforce the same policy.
--
-- Diacritics are preserved on purpose: jose@x.com and josé@x.com are distinct
-- addresses, so the target collation is case-insensitive but ACCENT-SENSITIVE.
--
-- RUN THIS FILE IN PASSES, WITH A HUMAN BETWEEN THEM. Do not pipe it in whole with the
-- generic command in migrations/README.md: the SELECTs below do not stop execution.

-- ---------------------------------------------------------------------------
-- PASS 0 - survey. Record the answers before changing anything.
-- ---------------------------------------------------------------------------

-- utf8mb4_0900_as_ci in PASS 3 requires MySQL 8.0 or newer. If VERSION() is below 8.0,
-- STOP: do not run PASS 3, and keep the existing collation. There is no safe 5.7
-- substitute (see PASS 3).
SELECT VERSION();

-- What the columns are today. A *_ci collation here means no case-variant duplicates
-- can already exist, so PASS 1 returning zero rows is confirmation rather than luck.
SHOW FULL COLUMNS FROM `users` LIKE 'email';
SHOW FULL COLUMNS FROM `email_verifications` LIKE 'email';
SHOW FULL COLUMNS FROM `email_events` LIKE 'email';

-- Addresses holding characters outside ASCII. Expected to be zero or near it. MySQL
-- cannot apply Unicode NFC, so any rows listed here are normalized by the model hook
-- the next time the record is written; note the count and move on.
SELECT `uuid`, `email` FROM `users` WHERE `email` <> CONVERT(`email` USING ASCII);

-- Addresses with surrounding whitespace. These never match the application's trimmed
-- lookups, so the user cannot reset a password and is blocked at the CAS interrupt
-- check. PASS 2 strips spaces; any row listed here whose whitespace is a tab or newline
-- must be fixed by hand, since MySQL's TRIM() removes spaces only.
SELECT `uuid`, `email` FROM `users` WHERE `email` REGEXP '^[[:space:]]|[[:space:]]$';

-- ---------------------------------------------------------------------------
-- PASS 1 - collision detection. If this returns ANY rows, STOP.
-- ---------------------------------------------------------------------------
-- Two accounts differing only by case or surrounding spaces cannot both survive the
-- backfill, and the unique index on users.email will reject the UPDATE. Resolve each
-- pair by hand: decide which account is real, then migrate or disable the other. Do not
-- automate it, because the wrong choice locks a real person out of their account.
--
-- Grouping deliberately uses the column's CURRENT collation: that is the collation the
-- unique index enforces, so it is exactly what the PASS 2 UPDATE can collide on.

SELECT LOWER(TRIM(`email`)) AS normalized, COUNT(*) AS n, GROUP_CONCAT(`uuid`) AS uuids
FROM `users`
GROUP BY normalized
HAVING n > 1;

-- Useful when triaging a collision: which of the pair has been used most recently.
-- SELECT uuid, email, last_access, created_at, disabled
-- FROM users WHERE LOWER(TRIM(email)) = '<normalized address from above>';

-- ---------------------------------------------------------------------------
-- PASS 2 - backfill. Only once PASS 1 returns zero rows.
-- ---------------------------------------------------------------------------
-- email_verifications has no unique index on email and its rows expire after 24 hours.
-- email_events has a unique (ses_message_id, event_type, email) index, but under a *_ci
-- collation (confirmed in PASS 0) it already treats case variants as equal, so they
-- cannot coexist and lowercasing cannot create duplicates. The SNS handler has also
-- always lowercased before writing. If PASS 0 showed a *_bin or *_cs collation, STOP and
-- run the PASS 1 query against email_events grouped by those three columns first.

UPDATE `users`               SET `email` = LOWER(TRIM(`email`)) WHERE `email` <> BINARY LOWER(TRIM(`email`));
UPDATE `email_verifications` SET `email` = LOWER(TRIM(`email`)) WHERE `email` <> BINARY LOWER(TRIM(`email`));
UPDATE `email_events`        SET `email` = LOWER(TRIM(`email`)) WHERE `email` <> BINARY LOWER(TRIM(`email`));

-- Confirm. All three must return 0.
SELECT COUNT(*) FROM `users`               WHERE `email` <> BINARY LOWER(TRIM(`email`));
SELECT COUNT(*) FROM `email_verifications` WHERE `email` <> BINARY LOWER(TRIM(`email`));
SELECT COUNT(*) FROM `email_events`        WHERE `email` <> BINARY LOWER(TRIM(`email`));

-- ---------------------------------------------------------------------------
-- PASS 3 - collation. Only once PASS 2 reports zero on all three counts.
-- ---------------------------------------------------------------------------
-- utf8mb4_0900_as_ci is accent-sensitive and case-insensitive, which is exactly the
-- application policy. Do NOT substitute any other collation:
--   - utf8mb4_bin (or any *_cs) is case-sensitive. Apereo CAS checks passwords by
--     querying users.email directly with the address exactly as typed, so a user who
--     types John@Uni.edu would match no row and be locked out.
--   - utf8mb4_unicode_ci and utf8mb4_general_ci are accent-INSENSITIVE and would
--     collapse jose@x.com and josé@x.com into one address.
--
-- LOCKING: changing the collation of an indexed column forces a full table copy
-- (ALGORITHM=COPY). Reads continue, but every write to the table waits until the copy
-- finishes. The CAS interrupt check writes users.last_access on every login, so SSO
-- logins hang for the duration of the users rebuild. Run this pass in a low-traffic
-- maintenance window, and time it against a staging copy of production first.

ALTER TABLE `users`
  MODIFY `email` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci NOT NULL;

ALTER TABLE `email_verifications`
  MODIFY `email` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci NOT NULL;

ALTER TABLE `email_events`
  MODIFY `email` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci NOT NULL;

-- Note on the test database: connectDatabase() builds it with sync({ alter: true })
-- from the model decorators, which do not declare these collations on purpose (see the
-- exception in migrations/README.md). Tests must therefore assert application-level
-- normalization rather than lean on the database folding case for them.
