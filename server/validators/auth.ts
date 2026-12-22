import joi from 'joi';
import { emailValidator, passwordValidator, principalUsernameValidator, timeZoneValidator } from './shared';
import { CONSENT_LOCALES } from '../services/policies';

export const registerSchema = joi.object({
  email: emailValidator.required(),
  password: passwordValidator,
  first_name: joi.string().trim().min(1).max(100),
  last_name: joi.string().trim().min(1).max(100),
  user_type: joi.string().valid('student', 'instructor'),
  lang: joi.string().trim().min(2).max(35),
  time_zone: timeZoneValidator,
  mktg_email_opt_in: joi.boolean(),
  organization_id: joi.number().integer(),
  use_default_organization: joi.boolean(),
  accept_terms: joi.boolean().valid(true).required(),
  acknowledge_privacy: joi.boolean().valid(true).required(),
  locale: joi.string().valid(...CONSENT_LOCALES).default('en-us'),
});

export const checkEmailSchema = joi.object({
  email: emailValidator.required(),
});

export const acceptSSOConsentSchema = joi.object({
  token: joi.string().max(2048).required(),
  accept_terms: joi.boolean().valid(true).required(),
  acknowledge_privacy: joi.boolean().valid(true).required(),
  locale: joi.string().valid(...CONSENT_LOCALES).default('en-us'),
});

export const declineSSOConsentSchema = joi.object({
  token: joi.string().max(2048).required(),
});

export const externalProvisionUserSchema = joi.object({
  clientName: joi.string().required(),
  profileId: joi.string().required(),
  profileTypedId: joi.string().required(),
  principalId: joi.string().required(),
  profileAttributes: joi.object({
    at_hash: joi.string(),
    sub: joi.string(),
    email_verified: joi.boolean(),
    id_token: joi.string(),
    iss: joi.string(),
    given_name: joi.string(),
    picture: joi.string(),
    access_token: joi.string(),
    token_expiration_advance: joi.number(),
    aud: joi.array().items(joi.string()),
    azp: joi.string(),
    name: joi.string(),
    expiration: joi.number(),
    hd: joi.string(),
    exp: joi.string(),
    family_name: joi.string(),
    iat: joi.string(),
    email: joi.string(),
    preferred_username: joi.string(), // Microsoft AD may return this instead of email
  }).required().unknown(true),
  principalAttributes: joi.object({
    at_hash: joi.array().items(joi.string()),
    sub: joi.array().items(joi.string()),
    email_verified: joi.array().items(joi.boolean()),
    id_token: joi.array().items(joi.string()),
    iss: joi.array().items(joi.string()),
    given_name: joi.array().items(joi.string()),
    picture: joi.array().items(joi.string()),
    access_token: joi.array().items(joi.string()),
    token_expiration_advance: joi.array().items(joi.number()),
    aud: joi.array().items(joi.string()),
    azp: joi.array().items(joi.string()),
    name: joi.array().items(joi.string()),
    expiration: joi.array().items(joi.number()),
    hd: joi.array().items(joi.string()),
    exp: joi.array().items(joi.string()),
    family_name: joi.array().items(joi.string()),
    iat: joi.array().items(joi.string()),
    email: joi.array().items(joi.string()),
    preferred_username: joi.array().items(joi.string()), // Microsoft AD may return this instead of email
  }).required().unknown(true),
}).unknown(true);

export const autoProvisionUserSchema = joi.object({
  email: emailValidator.required(),
  first_name: joi.string().min(1).max(100).trim().required(),
  last_name: joi.string().min(1).max(100).trim().required(),
  user_type: joi.string().valid('student', 'instructor').required(),
  time_zone: timeZoneValidator.required(),
});

export const verifyEmailSchema = joi.object({
  email: emailValidator.required(),
  code: joi.number().integer().min(100000).max(999999).required(),
});

export const passwordLoginSchema = joi.object({
  email: emailValidator.required(),
  password: joi.string().max(1024).required(),
  service: joi.string().uri({ scheme: ['https', 'http'] }),
});

export const initLoginQuerySchema = joi.object({
  redirectURI: joi.string().uri({ relativeOnly: true }),
  redirectCASServiceURI: joi.string().uri(),
  casInitSSOSession: joi.boolean(),
  tryGateway: joi.boolean(),
});

export const completeLoginSchema = joi.object({
  ticket: joi.string(),
});

export const completeRegistrationSchema = joi.object({
  source: joi.string().valid('adapt-registration').optional(),
});

export const initResetPasswordSchema = joi.object({
  email: emailValidator.required(),
  redirectURI: joi.string().uri(),
});

export const resetPasswordSchema = joi.object({
  token: joi.string().length(64).required(),
  password: passwordValidator,
});

export const checkCASInterruptQuerySchema = joi.object({
  username: principalUsernameValidator.required(),
  registeredService: joi.string(),
  service: joi.string(),
}).unknown(true);
