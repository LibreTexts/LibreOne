import { createHash } from 'crypto';
import _ from 'lodash';
import { Op, Transaction } from 'sequelize';
import enUSMessages from '@locales/en-us.json';
import esMXMessages from '@locales/es-mx.json';
import { PolicyAcceptance, type PolicyAcceptanceActor, type PolicyAcceptanceMethod } from '@server/models/PolicyAcceptance';
import {
  POLICY_DOCUMENT_TYPES,
  PolicyDocumentVersion,
  type PolicyDocumentType,
} from '@server/models/PolicyDocumentVersion';
import { User } from '@server/models/User';

export type PolicyStatus = 'current' | 'pending' | 'required';

export type PublicPolicyVersion = {
  id: number;
  document_type: PolicyDocumentType;
  version_label: string;
  url: string;
  published_at: Date;
  effective_at: Date;
  requires_reacceptance: boolean;
  change_summary: string | null;
};

export type PolicyTypeStatus = {
  document_type: PolicyDocumentType;
  status: PolicyStatus;
  current_version: PublicPolicyVersion | null;
  required_version: PublicPolicyVersion | null;
  pending_version: PublicPolicyVersion | null;
};

export type PublishVersionParams = {
  documentType: PolicyDocumentType;
  versionLabel: string;
  content: string;
  url: string;
  publishedAt: Date;
  effectiveAt: Date;
  requiresReacceptance: boolean;
  changeSummary?: string | null;
  approvalReference?: string | null;
  createdBy?: string | null;
};

export type RecordAcceptancesParams = {
  userId: string | null;
  versionIds: number[];
  method: PolicyAcceptanceMethod;
  actor: PolicyAcceptanceActor;
  sourceService: string;
  consentTextVersion?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  formId?: string | null;
  relatedRef?: string | null;
  email?: string | null;
  transaction?: Transaction;
  now?: Date;
};

export class PolicyValidationError extends Error {}

const PUBLIC_VERSION_ATTRIBUTES = [
  'id',
  'document_type',
  'version_label',
  'url',
  'published_at',
  'effective_at',
  'requires_reacceptance',
  'change_summary',
];

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const CONSENT_MESSAGES = { 'en-us': enUSMessages, 'es-mx': esMXMessages };
export type ConsentLocale = keyof typeof CONSENT_MESSAGES;
export const CONSENT_LOCALES = Object.keys(CONSENT_MESSAGES) as ConsentLocale[];

/** Identifies the exact consent wording shown, including the link labels inside it. */
export function consentTextVersion(locale: ConsentLocale = 'en-us'): string {
  const m = CONSENT_MESSAGES[locale] ?? CONSENT_MESSAGES['en-us'];
  return sha256(JSON.stringify([
    m.register.accept_terms,
    m.common.tos,
    m.register.acknowledge_privacy,
    m.common.privpolicy,
  ]));
}

export function toPublicVersion(v: PolicyDocumentVersion): PublicPolicyVersion {
  return _.pick(v.get({ plain: true }), PUBLIC_VERSION_ATTRIBUTES) as PublicPolicyVersion;
}

export async function publishVersion(params: PublishVersionParams): Promise<PolicyDocumentVersion> {
  if (params.effectiveAt.getTime() < params.publishedAt.getTime()) {
    throw new PolicyValidationError('effective_at must not be earlier than published_at');
  }
  versionCache = null;
  return PolicyDocumentVersion.create({
    document_type: params.documentType,
    version_label: params.versionLabel,
    content: params.content,
    content_sha256: sha256(params.content),
    url: params.url,
    published_at: params.publishedAt,
    effective_at: params.effectiveAt,
    requires_reacceptance: params.requiresReacceptance,
    change_summary: params.changeSummary ?? null,
    approval_reference: params.approvalReference ?? null,
    created_by: params.createdBy ?? null,
  });
}

/**
 * Read on every gated request. Bindings are still computed per call against `now`, so the cache
 * never delays an effective date; only a publish from another process (the CLI) lags.
 * If publish lag ever matters, use per-process TTL and shared cache.
 */
const VERSION_CACHE_MS = process.env.NODE_ENV === 'test' ? 0 : 60_000;
let versionCache: { expires: number; versions: Promise<PolicyDocumentVersion[]> } | null = null;

// Monotonic so a wall-clock jump (or a faked Date in tests) cannot pin a stale cache.
function loadVersions(): Promise<PolicyDocumentVersion[]> {
  if (!versionCache || versionCache.expires <= performance.now()) {
    const versions = PolicyDocumentVersion.findAll({
      attributes: PUBLIC_VERSION_ATTRIBUTES,
      order: [['published_at', 'DESC'], ['id', 'DESC']],
    });
    versionCache = { expires: performance.now() + VERSION_CACHE_MS, versions };
    versions.catch(() => { versionCache = null; });
  }
  return versionCache.versions;
}

type BindingSet = {
  /** Binds new registrations: latest published. */
  current: PolicyDocumentVersion | null;
  /** Binds existing users: latest material version already in effect. */
  required: PolicyDocumentVersion | null;
  /** Latest material version published but not yet in effect. */
  pending: PolicyDocumentVersion | null;
};

function pickBindings(versions: PolicyDocumentVersion[], type: PolicyDocumentType, now: Date): BindingSet {
  const t = now.getTime();
  const published = versions.filter((v) => v.document_type === type && v.published_at.getTime() <= t);
  const effectiveMaterial = published
    .filter((v) => v.requires_reacceptance && v.effective_at.getTime() <= t)
    .sort((a, b) => b.effective_at.getTime() - a.effective_at.getTime() || b.id - a.id);
  return {
    current: published[0] ?? null,
    required: effectiveMaterial[0] ?? null,
    pending: published.find((v) => v.requires_reacceptance && v.effective_at.getTime() > t) ?? null,
  };
}

export async function getBindingVersions(now = new Date()): Promise<Record<PolicyDocumentType, BindingSet>> {
  const versions = await loadVersions();
  return Object.fromEntries(
    POLICY_DOCUMENT_TYPES.map((type) => [type, pickBindings(versions, type, now)]),
  ) as Record<PolicyDocumentType, BindingSet>;
}

/** Version ids binding new registrations, one per type. */
export async function getRegistrationVersionIds(now = new Date()): Promise<number[]> {
  const bindings = await getBindingVersions(now);
  return POLICY_DOCUMENT_TYPES.map((type) => {
    const v = bindings[type].current;
    if (!v) {
      throw new Error(`No published ${type} version`);
    }
    return v.id;
  });
}

export async function getVersionHistory(type: PolicyDocumentType): Promise<PublicPolicyVersion[]> {
  const versions = await loadVersions();
  return versions.filter((v) => v.document_type === type).map(toPublicVersion);
}

type StatusAcceptance = Pick<PolicyAcceptance, 'document_version_id' | 'document_type' | 'actor'>;

export async function getPolicyStatus(userId: string, now = new Date()): Promise<PolicyTypeStatus[]> {
  const [versions, acceptances] = await Promise.all([
    loadVersions(),
    PolicyAcceptance.findAll({
      attributes: ['document_version_id', 'document_type', 'actor'],
      where: { user_id: userId },
    }),
  ]);
  return computePolicyStatus(versions, acceptances, now);
}

function computePolicyStatus(
  versions: PolicyDocumentVersion[],
  acceptances: StatusAcceptance[],
  now: Date,
): PolicyTypeStatus[] {
  const byId = new Map(versions.map((v) => [v.id, v]));

  return POLICY_DOCUMENT_TYPES.map((type) => {
    const { current, required, pending } = pickBindings(versions, type, now);
    const forType = acceptances.filter((a) => a.document_type === type);
    const selfAccepted = forType
      .filter((a) => a.actor === 'self')
      .map((a) => byId.get(a.document_version_id))
      .filter((v): v is PolicyDocumentVersion => !!v);
    // Accepting a version also covers every earlier-published version of the same type.
    const covers = (target: PolicyDocumentVersion) => selfAccepted
      .some((v) => v.published_at.getTime() >= target.published_at.getTime());

    const result = (status: PolicyStatus, requiredVersion: PolicyDocumentVersion | null): PolicyTypeStatus => ({
      document_type: type,
      status,
      current_version: current ? toPublicVersion(current) : null,
      required_version: requiredVersion ? toPublicVersion(requiredVersion) : null,
      pending_version: pending ? toPublicVersion(pending) : null,
    });

    const institutionOnly = forType.length > 0 && selfAccepted.length === 0;
    if (institutionOnly && current) {
      return result('required', current);
    }
    if (required && !covers(required)) {
      return result('required', required);
    }
    if (pending && !covers(pending)) {
      return result('pending', null);
    }
    return result('current', null);
  });
}

export function hasRequiredPolicies(statuses: PolicyTypeStatus[]): boolean {
  return statuses.some((s) => s.status === 'required');
}

export type PolicyCoverage = {
  document_type: PolicyDocumentType;
  current_version: PublicPolicyVersion | null;
  required_version: PublicPolicyVersion | null;
  pending_version: PublicPolicyVersion | null;
} & Record<PolicyStatus | 'total', number>;

/** Status counts across active users, per document type. Batched so memory stays flat. */
export async function getPolicyCoverage(now = new Date(), batchSize = 1000): Promise<PolicyCoverage[]> {
  const versions = await loadVersions();
  const coverage = POLICY_DOCUMENT_TYPES.map((type): PolicyCoverage => {
    const { current, required, pending } = pickBindings(versions, type, now);
    return {
      document_type: type,
      current_version: current ? toPublicVersion(current) : null,
      required_version: required ? toPublicVersion(required) : null,
      pending_version: pending ? toPublicVersion(pending) : null,
      current: 0,
      pending: 0,
      required: 0,
      total: 0,
    };
  });

  let afterUUID = '';
  for (;;) {
    const users = await User.findAll({
      attributes: ['uuid'],
      where: { disabled: false, expired: false, uuid: { [Op.gt]: afterUUID } },
      order: [['uuid', 'ASC']],
      limit: batchSize,
    });
    if (users.length === 0) break;
    afterUUID = users[users.length - 1].uuid;
    const acceptances = await PolicyAcceptance.findAll({
      attributes: ['user_id', 'document_version_id', 'document_type', 'actor'],
      where: { user_id: { [Op.in]: users.map((u) => u.uuid) } },
    });
    const byUser = _.groupBy(acceptances, 'user_id');
    users.forEach((u) => {
      computePolicyStatus(versions, byUser[u.uuid] ?? [], now).forEach((s, i) => {
        coverage[i][s.status] += 1;
        coverage[i].total += 1;
      });
    });
    if (users.length < batchSize) break;
  }
  return coverage;
}

/**
 * Inserts one acceptance per version. Idempotent per (user_id, version, actor) via the unique key;
 * form acknowledgements (null user_id) are never deduplicated.
 */
export async function recordAcceptances(params: RecordAcceptancesParams): Promise<void> {
  const now = params.now ?? new Date();
  const ids = [...new Set(params.versionIds)];
  if (ids.length === 0) {
    throw new PolicyValidationError('No policy versions given');
  }
  const versions = await PolicyDocumentVersion.findAll({
    attributes: ['id', 'document_type', 'content_sha256'],
    where: { id: { [Op.in]: ids }, published_at: { [Op.lte]: now } },
    transaction: params.transaction,
  });
  if (versions.length !== ids.length) {
    throw new PolicyValidationError('Unknown or unpublished policy version');
  }

  await PolicyAcceptance.bulkCreate(versions.map((v) => ({
    user_id: params.userId,
    document_version_id: v.id,
    document_type: v.document_type,
    content_sha256: v.content_sha256,
    accepted_at: now,
    method: params.method,
    source_service: params.sourceService,
    actor: params.actor,
    consent_text_version: params.consentTextVersion ?? null,
    ip_address: params.ipAddress ?? null,
    user_agent: params.userAgent ?? null,
    form_id: params.formId ?? null,
    related_ref: params.relatedRef ?? null,
    email: params.email ?? null,
  })), { ignoreDuplicates: true, transaction: params.transaction });
}
