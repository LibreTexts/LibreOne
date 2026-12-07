-- 0004_user_avatar_source.sql
-- Records where a user's avatar came from, so IdP sign-ins stop overwriting uploads.
--   idp:     refreshed from the external IdP on each sign-in
--   upload:  set by the user, only another upload or a reset changes it
--   default: the LibreTexts default avatar
--
-- Backfill: before this change only user uploads were stored on the avatars CDN
-- (URLs end in `/avatars/<uuid>.<ext>?v=<n>`), so those rows are uploads.
--
-- Mirrored in server/models/User.ts.

ALTER TABLE `users`
  ADD COLUMN `avatar_source` ENUM('idp', 'upload', 'default') NOT NULL DEFAULT 'default' AFTER `avatar`;

UPDATE `users` SET `avatar_source` = 'upload' WHERE `avatar` LIKE '%/avatars/%?v=%';

UPDATE `users` SET `avatar_source` = 'idp'
  WHERE `avatar_source` = 'default' AND `external_subject_id` IS NOT NULL;
