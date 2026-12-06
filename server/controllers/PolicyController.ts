import type { Request, Response } from 'express';
import { Op } from 'sequelize';
import errors from '@server/errors';
import { PolicyAcceptance } from '@server/models/PolicyAcceptance';
import { PolicyAdminAccessLog } from '@server/models/PolicyAdminAccessLog';
import type { PolicyDocumentType } from '@server/models/PolicyDocumentVersion';
import { POLICY_DOCUMENT_TYPES } from '@server/models/PolicyDocumentVersion';
import { PolicyNotification } from '@server/models/PolicyNotification';
import {
  getBindingVersions,
  getPolicyCoverage,
  getPolicyStatus,
  getVersionHistory,
  PolicyValidationError,
  recordAcceptances,
  toPublicVersion,
} from '@server/services/policies';

type EvidenceRange = { from: string; to: string };
type FormAcknowledgementBody = {
  form_id: string;
  source_service: string;
  related_ref?: string | null;
  email: string;
  ip_address?: string | null;
  user_agent?: string | null;
};

const ACCEPTANCE_COLUMNS = [
  'id', 'user_id', 'document_version_id', 'document_type', 'content_sha256', 'accepted_at', 'method',
  'source_service', 'actor', 'consent_text_version', 'ip_address', 'user_agent', 'form_id', 'related_ref', 'email',
];
const NOTIFICATION_COLUMNS = [
  'id', 'user_id', 'release_key', 'document_version_ids', 'channel', 'template_version', 'sent_at',
  'provider_message_id', 'status', 'status_updated_at',
];

export class PolicyController {
  public async getMyPolicyStatus(req: Request, res: Response): Promise<Response> {
    const data = await getPolicyStatus(req.userUUID!);
    return res.status(200).json({ data });
  }

  public async acceptMyPolicies(req: Request, res: Response): Promise<Response> {
    const { document_version_ids } = req.body as { document_version_ids: number[] };
    const statuses = await getPolicyStatus(req.userUUID!);
    const pendingIds = statuses.map((s) => s.pending_version?.id).filter((id) => id !== undefined);
    const isEarly = document_version_ids.some((id) => pendingIds.includes(id));
    try {
      await recordAcceptances({
        userId: req.userUUID!,
        versionIds: document_version_ids,
        method: isEarly ? 'early_acceptance' : 'reacceptance_prompt',
        actor: 'self',
        sourceService: 'libreone',
        ipAddress: req.ip ?? null,
        userAgent: req.get('user-agent') ?? null,
      });
    } catch (e) {
      if (e instanceof PolicyValidationError) {
        return errors.badRequest(res, e.message);
      }
      throw e;
    }
    const data = await getPolicyStatus(req.userUUID!);
    return res.status(200).json({ data });
  }

  public async getCurrentPolicies(_req: Request, res: Response): Promise<Response> {
    const bindings = await getBindingVersions();
    const data = POLICY_DOCUMENT_TYPES.map((type) => {
      const { current, pending } = bindings[type];
      return {
        document_type: type,
        current: current ? toPublicVersion(current) : null,
        pending: pending ? toPublicVersion(pending) : null,
      };
    });
    return res.status(200).json({ data });
  }

  public async getPolicyVersions(req: Request, res: Response): Promise<Response> {
    const { type } = req.query as { type: PolicyDocumentType };
    const data = await getVersionHistory(type);
    return res.status(200).json({ data });
  }

  public async getCoverage(req: Request, res: Response): Promise<Response> {
    await this.logAdminAccess(req);
    return res.status(200).json({ data: await getPolicyCoverage() });
  }

  public async getUserAcceptances(req: Request, res: Response): Promise<Response> {
    await this.logAdminAccess(req);
    const data = await PolicyAcceptance.findAll({
      where: { user_id: req.params.uuid },
      order: [['accepted_at', 'DESC'], ['id', 'DESC']],
    });
    return res.status(200).json({ data });
  }

  public async exportAcceptances(req: Request, res: Response): Promise<Response> {
    await this.logAdminAccess(req);
    const rows = await PolicyAcceptance.findAll({
      where: { accepted_at: this.dayRange(req.query as EvidenceRange) },
      order: [['accepted_at', 'ASC'], ['id', 'ASC']],
      raw: true,
    });
    return this.sendCSV(res, 'policy-acceptances.csv', ACCEPTANCE_COLUMNS, rows);
  }

  public async exportNotifications(req: Request, res: Response): Promise<Response> {
    await this.logAdminAccess(req);
    const rows = await PolicyNotification.findAll({
      where: { sent_at: this.dayRange(req.query as EvidenceRange) },
      order: [['sent_at', 'ASC'], ['id', 'ASC']],
      raw: true,
    });
    return this.sendCSV(res, 'policy-notifications.csv', NOTIFICATION_COLUMNS, rows);
  }

  public async recordFormAcknowledgement(req: Request, res: Response): Promise<Response> {
    const body = req.body as FormAcknowledgementBody;
    const bindings = await getBindingVersions();
    const privacy = bindings.privacy_policy.current;
    if (!privacy) {
      return errors.badRequest(res, 'No published Privacy Policy');
    }
    await recordAcceptances({
      userId: null,
      versionIds: [privacy.id],
      method: 'form_acknowledgement',
      actor: 'self',
      sourceService: body.source_service,
      formId: body.form_id,
      relatedRef: body.related_ref ?? null,
      email: body.email,
      ipAddress: body.ip_address ?? null,
      userAgent: body.user_agent ?? null,
    });
    return res.status(201).json({ data: { document_version_id: privacy.id } });
  }

  private async logAdminAccess(req: Request): Promise<void> {
    await PolicyAdminAccessLog.create({
      api_user_id: req.apiUserID,
      actor_user_uuid: (req.headers['x-user-id'] as string | undefined) ?? null,
      endpoint: `${req.method} ${req.baseUrl}${req.route?.path ?? req.path}`,
      params: { ...req.params, ...(req.query as Record<string, unknown>) },
    });
  }

  private dayRange({ from, to }: EvidenceRange) {
    const end = new Date(`${to}T00:00:00Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    return { [Op.gte]: new Date(`${from}T00:00:00Z`), [Op.lt]: end };
  }

  private csvCell(value: unknown): string {
    if (value === null || value === undefined) return '';
    let s = value instanceof Date ? value.toISOString() : typeof value === 'object' ? JSON.stringify(value) : String(value);
    // Neutralize spreadsheet formulas in user-supplied fields (emails, user agents).
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  private sendCSV(res: Response, filename: string, columns: string[], rows: object[]): Response {
    const lines = [columns.join(','), ...rows.map((r) => columns.map((c) => this.csvCell(r[c])).join(','))];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.status(200).send(`${lines.join('\r\n')}\r\n`);
  }
}
