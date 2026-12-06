import {
  AllowNull,
  AutoIncrement,
  Column,
  CreatedAt,
  DataType,
  Model,
  PrimaryKey,
  Table,
} from 'sequelize-typescript';

export type PolicyDocumentType = 'privacy_policy' | 'terms_of_service';
export const POLICY_DOCUMENT_TYPES: PolicyDocumentType[] = ['privacy_policy', 'terms_of_service'];

@Table({
  indexes: [
    {
      name: 'policy_document_versions_type_label_unique',
      unique: true,
      fields: ['document_type', 'version_label'],
    },
    { name: 'policy_document_versions_type_published', fields: ['document_type', 'published_at'] },
  ],
  timestamps: true,
  updatedAt: false,
  tableName: 'policy_document_versions',
})
export class PolicyDocumentVersion extends Model {
  @PrimaryKey
  @AutoIncrement
  @Column(DataType.BIGINT)
  declare id: number;

  @AllowNull(false)
  @Column(DataType.ENUM('privacy_policy', 'terms_of_service'))
  declare document_type: PolicyDocumentType;

  @AllowNull(false)
  @Column(DataType.STRING)
  declare version_label: string;

  @AllowNull(false)
  @Column(DataType.DATE)
  declare published_at: Date;

  @AllowNull(false)
  @Column(DataType.DATE)
  declare effective_at: Date;

  @AllowNull(false)
  @Column(DataType.STRING)
  declare url: string;

  @AllowNull(false)
  @Column(DataType.TEXT('long'))
  declare content: string;

  @AllowNull(false)
  @Column(DataType.CHAR(64))
  declare content_sha256: string;

  @AllowNull(false)
  @Column(DataType.BOOLEAN)
  declare requires_reacceptance: boolean;

  @Column(DataType.TEXT)
  declare change_summary: string | null;

  @Column(DataType.STRING)
  declare approval_reference: string | null;

  @Column(DataType.STRING)
  declare created_by: string | null;

  @CreatedAt
  declare created_at: Date;
}
