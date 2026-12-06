import { Op } from 'sequelize';
import { setTimeout as sleep } from 'timers/promises';
import { emailTemplates } from '@server/emails/templates';
import type { SendEmailParams, SendEmailResult } from '@server/controllers/MailController';
import { PolicyDocumentVersion } from '@server/models/PolicyDocumentVersion';
import { PolicyNoticeTemplate } from '@server/models/PolicyNoticeTemplate';
import { PolicyNotification, type PolicyNotificationStatus } from '@server/models/PolicyNotification';
import { User } from '@server/models/User';
import { PolicyValidationError, sha256 } from './policies';

export type NoticeMailer = { sendWithResult(params: SendEmailParams): Promise<SendEmailResult> };

export type SendReleaseNoticeParams = {
  versionIds: number[];
  mailer: NoticeMailer;
  batchSize?: number;
  delayMs?: number;
  now?: Date;
  log?: (msg: string) => void;
};

type SendStatus = Extract<PolicyNotificationStatus, 'sent' | 'failed' | 'suppressed'>;
export type SendReleaseNoticeResult = Record<SendStatus | 'skipped', number>;

const DOCUMENT_NAMES = { privacy_policy: 'Privacy Policy', terms_of_service: 'Terms of Service' } as const;

export const releaseKeyFor = (versionIds: number[]) => [...new Set(versionIds)].sort((a, b) => a - b).join(',');

async function loadRelease(versionIds: number[], now: Date): Promise<PolicyDocumentVersion[]> {
  const ids = [...new Set(versionIds)];
  const versions = await PolicyDocumentVersion.findAll({ where: { id: { [Op.in]: ids } }, order: [['document_type', 'ASC']] });
  if (versions.length !== ids.length) {
    throw new PolicyValidationError('Unknown policy version in release');
  }
  if (versions.some((v) => !v.requires_reacceptance)) {
    throw new PolicyValidationError('Non-material versions are published silently; no notice is sent');
  }
  if (versions.some((v) => v.published_at.getTime() > now.getTime())) {
    throw new PolicyValidationError('Release is not published yet');
  }
  const earliestEffective = Math.min(...versions.map((v) => v.effective_at.getTime()));
  if (earliestEffective <= now.getTime()) {
    throw new PolicyValidationError('Release is already in effect; the notice must go out before effective_at');
  }
  return versions;
}

export async function renderReleaseNotice(versions: PolicyDocumentVersion[]) {
  const earliest = versions.reduce((a, b) => (a.effective_at <= b.effective_at ? a : b));
  const { subject, htmlContent } = emailTemplates.policyChangeNotice({
    effectiveDate: earliest.effective_at.toLocaleDateString('en-US', {
      year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
    }),
    documents: versions.map((v) => ({ name: DOCUMENT_NAMES[v.document_type], url: v.url, summary: v.change_summary })),
  });
  const templateVersion = sha256(`${subject}\n${htmlContent}`);
  await PolicyNoticeTemplate.findOrCreate({
    where: { template_version: templateVersion },
    defaults: { template_version: templateVersion, subject, html: htmlContent },
  });
  return { subject, htmlContent, templateVersion };
}

/**
 * Emails every active account holder about a material release, once. Resumable: users with a
 * finished entry for the same release key are skipped, so a re-run never double-sends.
 * NOTE: single runner assumed; a crash between send and ledger write can resend one email.
 * Claim (release_key, user_id) before sending if this must ever run concurrently.
 */
export async function sendReleaseNotice(params: SendReleaseNoticeParams): Promise<SendReleaseNoticeResult> {
  const now = params.now ?? new Date();
  const batchSize = params.batchSize ?? 10;
  const delayMs = params.delayMs ?? 1000;
  const log = params.log ?? (() => {});

  const versions = await loadRelease(params.versionIds, now);
  const releaseKey = releaseKeyFor(params.versionIds);
  const documentVersionIds = versions.map((v) => v.id);
  const { subject, htmlContent, templateVersion } = await renderReleaseNotice(versions);

  const result: SendReleaseNoticeResult = { sent: 0, failed: 0, suppressed: 0, skipped: 0 };
  let afterUUID = '';
  for (;;) {
    const users = await User.findAll({
      attributes: ['uuid', 'email'],
      where: { disabled: false, expired: false, email: { [Op.ne]: null }, uuid: { [Op.gt]: afterUUID } },
      order: [['uuid', 'ASC']],
      limit: batchSize,
    });
    if (users.length === 0) break;
    afterUUID = users[users.length - 1].uuid;

    const done = new Set((await PolicyNotification.findAll({
      attributes: ['user_id'],
      // Anything but a failed send counts as handled on a resumed run.
      where: { release_key: releaseKey, user_id: { [Op.in]: users.map((u) => u.uuid) }, status: { [Op.ne]: 'failed' } },
    })).map((n) => n.user_id));

    for (const user of users) {
      if (done.has(user.uuid)) {
        result.skipped += 1;
        continue;
      }
      let status: SendStatus = 'failed';
      let messageId: string | null = null;
      try {
        const sent = await params.mailer.sendWithResult({
          destination: { to: [user.email] },
          subject,
          htmlContent,
          kind: 'transactional',
        });
        messageId = sent.messageId;
        status = sent.suppressed ? 'suppressed' : (sent.ok ? 'sent' : 'failed');
      } catch (e) {
        log(`Send to ${user.uuid} failed: ${e instanceof Error ? e.message : e}`);
      }
      await PolicyNotification.create({
        user_id: user.uuid,
        release_key: releaseKey,
        document_version_ids: documentVersionIds,
        channel: 'email',
        template_version: templateVersion,
        sent_at: new Date(),
        provider_message_id: messageId,
        status,
      });
      result[status] += 1;
    }
    log(`Processed through ${afterUUID}: ${JSON.stringify(result)}`);
    if (users.length < batchSize) break;
    if (delayMs > 0) await sleep(delayMs);
  }
  return result;
}
