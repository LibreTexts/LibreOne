import { IncomingHttpHeaders } from 'http';
import { Arrayify } from './misc';
import type { ConsentLocale } from '../services/policies';

export type TokenAuthenticationVerificationResult = {
  expired: boolean;
  sessionInvalid: boolean;
  isAuthenticated: boolean;
  userUUID: string | null;
};

export type SSOConsentBody = {
  token: string;
  locale: ConsentLocale;
};

export type RegisterBody = {
  email: string;
  password: string;
  first_name?: string;
  last_name?: string;
  user_type?: 'student' | 'instructor';
  lang?: string;
  time_zone?: string;
  mktg_email_opt_in?: boolean;
  organization_id?: number;
  use_default_organization?: boolean;
  accept_terms: true;
  acknowledge_privacy: true;
  locale: ConsentLocale;
};

export type CheckEmailBody = {
  email: string;
};

export type VerifyEmailBody = {
  email: string;
  code: number;
};

export type CreateUserFromExternalIdPBody = {
  profileAttributes: CreateUserFromExternalIdPBodyProfileAttributes;
  clientName: string;
  profileId: string;
  profileTypedId: string;
  principalId: string;
  principalAttributes: CreateUserFromExternalIdPBodyPrincipalAttributes;
};

export type CreateUserFromExternalIdPBodyProfileAttributes = {
  at_hash?: string;
  sub?: string;
  email_verified?: boolean;
  id_token?: string;
  iss?: string;
  given_name?: string;
  picture?: string;
  access_token?: string;
  token_expiration_advance?: number;
  aud?: string[];
  azp?: string;
  name?: string;
  expiration?: number;
  hd?: string;
  exp?: string | number;
  family_name?: string;
  iat?: string | number;
  email?: string;
  preferred_username?: string;
};

export type CreateUserFromExternalIdPBodyPrincipalAttributes = Arrayify<CreateUserFromExternalIdPBodyProfileAttributes>;

export type CheckCASInterruptQuery = {
  registeredService: string;
  username: string;
};

export type PasswordLoginBody = {
  email: string;
  password: string;
  service?: string;
};

export type InitLoginQuery = {
  redirectURI?: string;
  redirectCASServiceURI?: string;
  casInitSSOSession?: boolean;
  tryGateway?: boolean;
};

export type CompleteLoginQuery = {
  ticket: string;
};

export type completeRegistrationBody = {
  source?: 'adapt-registration';
};

export type InitResetPasswordBody = {
  email: string;
  redirectURI?: string;
};

export type ResetPasswordBody = {
  token: string;
  password: string;
};

export type AutoProvisionUserBody = {
  email: string;
  first_name: string;
  last_name: string;
  user_type: 'student' | 'instructor';
  time_zone: string;
};

export type BackChannelSLOBody = {
  logoutRequest?: string;
};

export type BackChannelSLOQuery = {
  logoutRequest?: string;
};