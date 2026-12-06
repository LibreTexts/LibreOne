import {
  AllowNull,
  Column,
  CreatedAt,
  DataType,
  Model,
  PrimaryKey,
  Table,
  UpdatedAt,
} from 'sequelize-typescript';

export type PendingExternalProfile = {
  external_idp: string;
  first_name: string;
  last_name: string;
  avatar: string;
  ip_address: string | null;
};

/**
 * Verified IdP profile held (<= 30 min) until the user acknowledges policies.
 * Keyed by IdP `sub`, since CAS sends the interrupt check `username = sub`.
 */
@Table({
  indexes: [{ name: 'pending_external_provisions_expires_at', fields: ['expires_at'] }],
  timestamps: true,
  tableName: 'pending_external_provisions',
})
export class PendingExternalProvision extends Model {
  @PrimaryKey
  @Column(DataType.STRING)
  declare sub: string;

  @AllowNull(false)
  @Column(DataType.STRING)
  declare email: string;

  @AllowNull(false)
  @Column(DataType.JSON)
  declare profile: PendingExternalProfile;

  @AllowNull(false)
  @Column(DataType.CHAR(36))
  declare token_id: string;

  @AllowNull(false)
  @Column(DataType.DATE)
  declare expires_at: Date;

  @CreatedAt
  declare created_at: Date;

  @UpdatedAt
  declare updated_at: Date;
}
