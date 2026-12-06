import {
  AllowNull,
  AutoIncrement,
  BelongsTo,
  Column,
  CreatedAt,
  DataType,
  ForeignKey,
  Model,
  PrimaryKey,
  Table,
} from 'sequelize-typescript';
import { type PolicyDocumentType, PolicyDocumentVersion } from './PolicyDocumentVersion';

export type PolicyAcceptanceMethod =
  | 'registration'
  | 'reacceptance_prompt'
  | 'early_acceptance'
  | 'admin_import'
  | 'institution'
  | 'form_acknowledgement';

export type PolicyAcceptanceActor = 'self' | 'institution';

// user_id deliberately has no FK to users: evidence must survive account deletion.
@Table({
  indexes: [
    {
      name: 'policy_acceptances_user_version_actor_unique',
      unique: true,
      fields: ['user_id', 'document_version_id', 'actor'],
    },
    {
      name: 'policy_acceptances_user_type_accepted',
      fields: ['user_id', 'document_type', 'accepted_at'],
    },
    { name: 'policy_acceptances_accepted_at', fields: ['accepted_at'] },
  ],
  timestamps: true,
  updatedAt: false,
  tableName: 'policy_acceptances',
})
export class PolicyAcceptance extends Model {
  @PrimaryKey
  @AutoIncrement
  @Column(DataType.BIGINT)
  declare id: number;

  @Column(DataType.STRING)
  declare user_id: string | null;

  @ForeignKey(() => PolicyDocumentVersion)
  @AllowNull(false)
  @Column(DataType.BIGINT)
  declare document_version_id: number;

  @AllowNull(false)
  @Column(DataType.ENUM('privacy_policy', 'terms_of_service'))
  declare document_type: PolicyDocumentType;

  @AllowNull(false)
  @Column(DataType.CHAR(64))
  declare content_sha256: string;

  @AllowNull(false)
  @Column(DataType.DATE)
  declare accepted_at: Date;

  @AllowNull(false)
  @Column(DataType.ENUM(
    'registration',
    'reacceptance_prompt',
    'early_acceptance',
    'admin_import',
    'institution',
    'form_acknowledgement',
  ))
  declare method: PolicyAcceptanceMethod;

  @AllowNull(false)
  @Column(DataType.STRING)
  declare source_service: string;

  @AllowNull(false)
  @Column(DataType.ENUM('self', 'institution'))
  declare actor: PolicyAcceptanceActor;

  @Column(DataType.CHAR(64))
  declare consent_text_version: string | null;

  @Column(DataType.STRING)
  declare ip_address: string | null;

  @Column(DataType.TEXT)
  declare user_agent: string | null;

  @Column(DataType.STRING)
  declare form_id: string | null;

  @Column(DataType.STRING)
  declare related_ref: string | null;

  @Column(DataType.STRING)
  declare email: string | null;

  @BelongsTo(() => PolicyDocumentVersion, { foreignKey: 'document_version_id' })
  document_version?: PolicyDocumentVersion;

  @CreatedAt
  declare created_at: Date;
}
