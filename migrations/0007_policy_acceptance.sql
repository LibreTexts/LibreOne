-- 0004_policy_acceptance.sql
-- Privacy Policy / Terms of Service versions, acceptance evidence,
-- SSO consent holding area, change-notice send log, and evidence access log.
--
-- Append-only by design: the app never updates or deletes policy_acceptances,
-- policy_document_versions, policy_notice_templates or policy_admin_access_log.
-- policy_notifications only ever has `status` / `status_updated_at` updated.
-- policy_acceptances.user_id has no FK so evidence survives account deletion.
--
-- Mirrored in server/models/Policy*.ts, PendingExternalProvision.ts,
-- EmailEvent.ts and APIUserPermissionConfig.ts.

CREATE TABLE `policy_document_versions` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `document_type` ENUM('privacy_policy', 'terms_of_service') NOT NULL,
  `version_label` VARCHAR(255) NOT NULL,
  `published_at` DATETIME NOT NULL,
  `effective_at` DATETIME NOT NULL,
  `url` VARCHAR(255) NOT NULL,
  `content` LONGTEXT NOT NULL,
  `content_sha256` CHAR(64) NOT NULL,
  `requires_reacceptance` TINYINT(1) NOT NULL,
  `change_summary` TEXT NULL,
  `approval_reference` VARCHAR(255) NULL,
  `created_by` VARCHAR(255) NULL,
  `created_at` DATETIME NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `policy_document_versions_type_label_unique` (`document_type`, `version_label`),
  KEY `policy_document_versions_type_published` (`document_type`, `published_at`)
);

CREATE TABLE `policy_acceptances` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `user_id` VARCHAR(255) NULL,
  `document_version_id` BIGINT NOT NULL,
  `document_type` ENUM('privacy_policy', 'terms_of_service') NOT NULL,
  `content_sha256` CHAR(64) NOT NULL,
  `accepted_at` DATETIME NOT NULL,
  `method` ENUM('registration', 'reacceptance_prompt', 'early_acceptance', 'admin_import', 'institution', 'form_acknowledgement') NOT NULL,
  `source_service` VARCHAR(255) NOT NULL,
  `actor` ENUM('self', 'institution') NOT NULL,
  `consent_text_version` CHAR(64) NULL,
  `ip_address` VARCHAR(255) NULL,
  `user_agent` TEXT NULL,
  `form_id` VARCHAR(255) NULL,
  `related_ref` VARCHAR(255) NULL,
  `email` VARCHAR(255) NULL,
  `created_at` DATETIME NOT NULL,
  PRIMARY KEY (`id`),
  -- NULL user_id (form acknowledgements) is exempt from uniqueness in MySQL.
  -- actor is in the key so a self acceptance can follow an institution one for the same version.
  UNIQUE KEY `policy_acceptances_user_version_actor_unique` (`user_id`, `document_version_id`, `actor`),
  KEY `policy_acceptances_user_type_accepted` (`user_id`, `document_type`, `accepted_at`),
  KEY `policy_acceptances_accepted_at` (`accepted_at`),
  CONSTRAINT `policy_acceptances_version_fk` FOREIGN KEY (`document_version_id`) REFERENCES `policy_document_versions` (`id`)
);

CREATE TABLE `pending_external_provisions` (
  `sub` VARCHAR(255) NOT NULL,
  `email` VARCHAR(255) NOT NULL,
  `profile` JSON NOT NULL,
  `token_id` CHAR(36) NOT NULL,
  `expires_at` DATETIME NOT NULL,
  `created_at` DATETIME NOT NULL,
  `updated_at` DATETIME NOT NULL,
  PRIMARY KEY (`sub`),
  KEY `pending_external_provisions_expires_at` (`expires_at`)
);

CREATE TABLE `policy_notice_templates` (
  `template_version` CHAR(64) NOT NULL,
  `subject` VARCHAR(255) NOT NULL,
  `html` LONGTEXT NOT NULL,
  `created_at` DATETIME NOT NULL,
  PRIMARY KEY (`template_version`)
);

CREATE TABLE `policy_notifications` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `user_id` VARCHAR(255) NOT NULL,
  `release_key` VARCHAR(255) NOT NULL,
  `document_version_ids` JSON NOT NULL,
  `channel` ENUM('email', 'in_app') NOT NULL,
  `template_version` CHAR(64) NOT NULL,
  `sent_at` DATETIME NOT NULL,
  `provider_message_id` VARCHAR(255) NULL,
  `status` ENUM('sent', 'failed', 'suppressed', 'delivered', 'bounced') NOT NULL,
  `status_updated_at` DATETIME NULL,
  PRIMARY KEY (`id`),
  KEY `policy_notifications_release_user` (`release_key`, `user_id`),
  KEY `policy_notifications_provider_message_id` (`provider_message_id`),
  KEY `policy_notifications_sent_at` (`sent_at`)
);

CREATE TABLE `policy_admin_access_log` (
  `id` BIGINT NOT NULL AUTO_INCREMENT,
  `api_user_id` INT NOT NULL,
  `actor_user_uuid` VARCHAR(255) NULL,
  `endpoint` VARCHAR(255) NOT NULL,
  `params` JSON NULL,
  `created_at` DATETIME NOT NULL,
  PRIMARY KEY (`id`),
  KEY `policy_admin_access_log_created_at` (`created_at`)
);

ALTER TABLE `api_users_permissions_configs`
  ADD COLUMN `policies_read` TINYINT(1) NULL,
  ADD COLUMN `policies_write` TINYINT(1) NULL;
