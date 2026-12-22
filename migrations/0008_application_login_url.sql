-- 0008_application_login_url.sql
-- Adds an optional URL that starts a fresh sign-in at the application (e.g. Conductor's
-- /api/v1/auth/login). Interrupts that leave CAS mid-sign-in (policy reacceptance) send users
-- here to restart it on their existing CAS session. NULL falls back to `main_url`.
--
-- Mirrored in server/models/Application.ts.

ALTER TABLE `applications`
  ADD COLUMN `login_url` VARCHAR(255) NULL AFTER `anon_url`;
