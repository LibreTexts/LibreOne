import type { ApplicationType } from './applications';
import type { OrganizationIDParams } from './organizations';
import type { UserOrganizationAdminRole } from '../controllers/PermissionsController';

export type User = {
  uuid: string;
  external_subject_id: string;
  first_name: string;
  last_name: string;
  email: string;
  user_type?: string;
  time_zone: string;
  student_id: string;
  disabled: boolean;
  expired: boolean;
  registration_complete: boolean;
  legacy: boolean;
  external_idp: string;
  avatar: string;
  avatar_source: 'idp' | 'upload' | 'default';
  bio_url: string;
  verify_status: string;
  last_password_change: Date;
  lang: string;
  is_developer: boolean;
  mktg_email_opt_in?: boolean;
  created_at: Date;
  updated_at: Date;
};

export type UserUUIDParams = {
  uuid: string;
};

export type UserApplicationIDParams = UserUUIDParams & { applicationID: number };

export type UserLibraryIDParams = UserUUIDParams & { libraryID: string };

export type UserOrganizationIDParams = UserUUIDParams & OrganizationIDParams;

export type CreateUserApplicationBody = {
  application_id: number;
};

export type EmailChangeDirectRequestBody = {
  email: string;
  remove_external_auth: boolean;
};

export type CreateUserEmailChangeRequestBody = {
  email: string;
};

export type CreateUserOrganizationBody = {
  organization_id?: number;
  use_default_organization?: boolean;
};

export type CreateUserVerificationRequestBody = {
  bio_url?: string;
  addtl_info?: string;
  applications?: number[];
};

export type UserSortKey =
  | 'relevance'
  | 'first_name'
  | 'last_name'
  | 'email'
  | 'created_at'
  | 'last_access';

export type GetAllUsersQuery = {
  offset: number;
  limit: number;
  query?: string;
  admin_role?: string[];
  academy_online?: number[];
  sort?: UserSortKey;
  order?: 'asc' | 'desc';
};

export type GetAllUserApplicationsQuery = {
  type: ApplicationType;
};

export type UpdateUserBody = {
  first_name?: string;
  last_name?: string;
  bio_url?: string;
  user_type?: string;
  verify_status?: 'not_attempted' | 'denied' | 'verified';
  time_zone?: string;
  student_id?: string;
  lang?: string;
  mktg_email_opt_in?: boolean;
};

export type UpdateUserAcademyOnlineBody = {
  academy_online: number;
  academy_online_expires_in_days?: number;
}

export type UpdateUserEmailBody = {
  code: number;
  email: string;
};

export type UpdateUserOrganizationAdminRoleBody = {
  admin_role: UserOrganizationAdminRole;
};

export type UpdateUserPasswordBody = {
  old_password: string;
  new_password: string;
};

export type UpdateUserPasswordDirectBody = {
  new_password: string;
};

export type UpdateUserVerificationRequestBody = {
  bio_url?: string;
  addtl_info?: string;
};

export type ResolvePrincipalAttributesQuery = {
  username: string;
};

export type InstructorVerificationStatus = 
  'not_attempted' |
  'pending' |
  'needs_review' |
  'denied' |
  'verified';

  export type DisableUserBody = {
    disabled_reason: string;
  };


export type UserNoteIDParams = {
  noteID: string; 
};

export type UserNotesQuery = {
  page?: number;  
  limit?: number;  
};

export type UserNoteBody = {
  content: string; 
};
