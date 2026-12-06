import joi from 'joi';
import { POLICY_DOCUMENT_TYPES } from '@server/models/PolicyDocumentVersion';

export const policyVersionsQuerySchema = joi.object({
  type: joi.string().valid(...POLICY_DOCUMENT_TYPES).required(),
});

const isoDay = joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((v: string, helpers) => {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v) ? v : helpers.error('any.invalid');
});

// Both ends are whole UTC days, inclusive.
export const evidenceRangeQuerySchema = joi.object({
  from: isoDay.required(),
  to: isoDay.required(),
});

export const policyUserParamsSchema = joi.object({
  uuid: joi.string().uuid().required(),
});

// calling Service passes end user's IP and user agent; time is stamped here.
export const formAcknowledgementSchema = joi.object({
  acknowledged: joi.boolean().valid(true).required(),
  form_id: joi.string().max(100).required(),
  source_service: joi.string().max(100).required(),
  related_ref: joi.string().max(255).allow(null),
  email: joi.string().email().max(255).required(),
  ip_address: joi.string().ip().allow(null),
  user_agent: joi.string().max(512).allow(null),
}).options({ stripUnknown: true });

export const acceptPoliciesSchema = joi.object({
  document_version_ids: joi.array().items(joi.number().integer().positive()).min(1).max(10).unique().required(),
}).options({ stripUnknown: true });
