import {
  AllowNull,
  AutoIncrement,
  Column,
  DataType,
  Model,
  PrimaryKey,
  Table,
} from 'sequelize-typescript';

export type PolicyNotificationStatus = 'sent' | 'failed' | 'suppressed' | 'delivered' | 'bounced';

@Table({
  indexes: [
    { name: 'policy_notifications_release_user', fields: ['release_key', 'user_id'] },
    { name: 'policy_notifications_provider_message_id', fields: ['provider_message_id'] },
    { name: 'policy_notifications_sent_at', fields: ['sent_at'] },
  ],
  timestamps: false,
  tableName: 'policy_notifications',
})
export class PolicyNotification extends Model {
  @PrimaryKey
  @AutoIncrement
  @Column(DataType.BIGINT)
  declare id: number;

  @AllowNull(false)
  @Column(DataType.STRING)
  declare user_id: string;

  @AllowNull(false)
  @Column(DataType.STRING)
  declare release_key: string;

  @AllowNull(false)
  @Column(DataType.JSON)
  declare document_version_ids: number[];

  @AllowNull(false)
  @Column(DataType.ENUM('email', 'in_app'))
  declare channel: 'email' | 'in_app';

  @AllowNull(false)
  @Column(DataType.CHAR(64))
  declare template_version: string;

  @AllowNull(false)
  @Column(DataType.DATE)
  declare sent_at: Date;

  @Column(DataType.STRING)
  declare provider_message_id: string | null;

  @AllowNull(false)
  @Column(DataType.ENUM('sent', 'failed', 'suppressed', 'delivered', 'bounced'))
  declare status: PolicyNotificationStatus;

  @Column(DataType.DATE)
  declare status_updated_at: Date | null;
}
