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

@Table({
  indexes: [{ name: 'policy_admin_access_log_created_at', fields: ['created_at'] }],
  timestamps: true,
  updatedAt: false,
  tableName: 'policy_admin_access_log',
})
export class PolicyAdminAccessLog extends Model {
  @PrimaryKey
  @AutoIncrement
  @Column(DataType.BIGINT)
  declare id: number;

  @AllowNull(false)
  @Column(DataType.INTEGER)
  declare api_user_id: number;

  @Column(DataType.STRING)
  declare actor_user_uuid: string | null;

  @AllowNull(false)
  @Column(DataType.STRING)
  declare endpoint: string;

  @Column(DataType.JSON)
  declare params: Record<string, unknown> | null;

  @CreatedAt
  declare created_at: Date;
}
