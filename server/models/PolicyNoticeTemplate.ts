import {
  AllowNull,
  Column,
  CreatedAt,
  DataType,
  Model,
  PrimaryKey,
  Table,
} from 'sequelize-typescript';

@Table({
  timestamps: true,
  updatedAt: false,
  tableName: 'policy_notice_templates',
})
export class PolicyNoticeTemplate extends Model {
  @PrimaryKey
  @Column(DataType.CHAR(64))
  declare template_version: string;

  @AllowNull(false)
  @Column(DataType.STRING)
  declare subject: string;

  @AllowNull(false)
  @Column(DataType.TEXT('long'))
  declare html: string;

  @CreatedAt
  declare created_at: Date;
}
