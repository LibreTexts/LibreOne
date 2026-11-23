-- 0004_event_subscriber_admin_role_and_license_flags.sql
-- Adds event subscriber opt-in flags for:
--   `user_organization:admin_role_updated` (new)
--   `user_app_license:updated` (emitted since #154, but the model never declared the
--   column, so no subscriber ever received it)
--
-- EventSubscriberController.getEventSubscribers selects every column declared on the
-- model. If either column is missing, that query fails and NO event reaches ANY
-- subscriber. Apply this before deploying the matching model change.
--
-- Nullable with no default, matching the existing flag columns. NULL is not `true`,
-- so existing subscribers stay opted out until someone enables the flag.
--
-- Each ADD is guarded because `user_app_license_updated` may already exist on some
-- environments, and MySQL has no ADD COLUMN IF NOT EXISTS. Safe to re-run.
--
-- Mirrored in server/models/EventSubscriberEventConfig.ts.

SET @sql = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'event_subscriber_event_configs'
      AND COLUMN_NAME = 'user_app_license_updated') = 0,
  'ALTER TABLE `event_subscriber_event_configs` ADD COLUMN `user_app_license_updated` TINYINT(1) NULL',
  'DO 0'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql = IF(
  (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'event_subscriber_event_configs'
      AND COLUMN_NAME = 'user_organization_admin_role_updated') = 0,
  'ALTER TABLE `event_subscriber_event_configs` ADD COLUMN `user_organization_admin_role_updated` TINYINT(1) NULL',
  'DO 0'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
