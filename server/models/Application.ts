import {
  AllowNull,
  BelongsToMany,
  Column,
  CreatedAt,
  DataType,
  Default,
  Index,
  Model,
  Table,
  UpdatedAt,
} from 'sequelize-typescript';
import { AccessRequest } from './AccessRequest';
import { AccessRequestApplication } from './AccessRequestApplication';
import type { ApplicationLaunchpadVisibility, ApplicationType } from '../types/applications';
import { User } from './User';
import { UserApplication } from './UserApplication';

@Table({
  timestamps: true,
  tableName: 'applications',
})
export class Application extends Model {
  @Index({ name: 'name', unique: true })
  @AllowNull(false)
  @Column(DataType.STRING)
  declare name: string;

  // A unique, URL-friendly identifier for the application.
  @Index({ name: 'slug', unique: true })
  @AllowNull(false)
  @Column(DataType.STRING)
  declare slug: string;

  @AllowNull(false)
  @Column(DataType.ENUM('standalone', 'library'))
  declare app_type: ApplicationType;

  @AllowNull(false)
  @Column(DataType.STRING)
  declare main_url: string;

  // Launchpad link for signed-out visitors, falls back to main_url.
  @Column(DataType.STRING)
  declare anon_url: string | null;

  // Starts a fresh sign-in at the app, used to resume after an interrupt. Falls back to main_url.
  @Column(DataType.STRING)
  declare login_url: string | null;

  @AllowNull(false)
  @Column(DataType.STRING)
  declare cas_service_url: string;

  /** User groups that can access the application by default */
  @AllowNull(false)
  @Column(DataType.ENUM('all', 'instructors', 'verified_instructors', 'none'))
  declare default_access: 'all' | 'instructors' | 'verified_instructors' | 'none';

  @AllowNull(false)
  @Column(DataType.STRING)
  declare icon: string;

  @Column(DataType.STRING)
  declare preview_image: string;

  @AllowNull(false)
  @Column(DataType.STRING)
  declare description: string;

  @AllowNull(false)
  @Column(DataType.STRING)
  declare primary_color: string;

  @Default('all')
  @Column(DataType.ENUM('none', 'students', 'instructors', 'verified_instructors', 'all'))
  declare launchpad_visibility: ApplicationLaunchpadVisibility;

  /** Hide record from Applications API results */
  @AllowNull(false)
  @Column(DataType.BOOLEAN)
  declare hide_from_apps_api: boolean;

  /** Hide record from Users API application results */
  @AllowNull(false)
  @Column(DataType.BOOLEAN)
  declare hide_from_user_apps_api: boolean;

  /** Include in list of "default" libraries for instructors */
  @AllowNull(false)
  @Column(DataType.BOOLEAN)
  declare is_default_library: boolean;

  /** Is integrated with LibreOne CAS */
  @AllowNull(false)
  @Column(DataType.BOOLEAN)
  declare supports_cas: boolean;

  /** Service identifier for library authentication **/
  @Column(DataType.INTEGER)
  declare auth_service_id: number;

  /** The (primary) Stripe product ID of the app license that grants access to offer to users
   *  This is for UI/convenience only, it doesn't have any effect on app license enforcement itself.
   */
  @Column(DataType.STRING)
  declare stripe_id: string;

  @Default(false)
  @Column(DataType.BOOLEAN)
  declare requires_license: boolean;

  @BelongsToMany(() => AccessRequest, () => AccessRequestApplication)
  access_requests?: Array<AccessRequest & { AccessRequestApplication: AccessRequestApplication }>;

  @BelongsToMany(() => User, () => UserApplication)
  users?: Array<User & { UserApplication: UserApplication }>;

  @CreatedAt
  declare created_at: Date;

  @UpdatedAt
  declare updated_at: Date;
}
