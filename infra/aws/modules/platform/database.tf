# Aurora PostgreSQL. Storage is copied across three availability zones by Aurora itself; the instances below are
# the computers that read and write it. Backups are continuous: any second in the retention window can be restored
# (into a new cluster, never over the live one).

resource "aws_db_subnet_group" "main" {
  name        = local.name
  description = "Database subnets, no internet route"
  subnet_ids  = aws_subnet.database[*].id
}

# Read replicas in the same cluster share these settings.
resource "aws_rds_cluster_parameter_group" "main" {
  #checkov:skip=CKV2_AWS_27:Statement logging would write the role passwords set by scripts/migrate.mjs to the logs. pgaudit records schema changes instead
  name        = "${local.name}-pg16"
  family      = "aurora-postgresql16"
  description = "TLS required; schema changes and connections logged"

  # Refuse unencrypted connections.
  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }

  # Never log full statement text: scripts/migrate.mjs sets role passwords with ALTER ROLE.
  parameter {
    name  = "log_statement"
    value = "none"
  }

  parameter {
    name  = "log_connections"
    value = "1"
  }

  parameter {
    name  = "log_disconnections"
    value = "1"
  }

  parameter {
    name         = "shared_preload_libraries"
    value        = "pg_stat_statements,pgaudit"
    apply_method = "pending-reboot"
  }

  # "ddl" covers CREATE/ALTER/DROP of tables, functions and policies. The "role" class is left out on purpose:
  # it includes the ALTER ROLE statements that carry passwords.
  parameter {
    name  = "pgaudit.log"
    value = "ddl"
  }
}

resource "aws_rds_cluster" "main" {
  #checkov:skip=CKV_AWS_139:On in staging and production. Off in dev only, which holds synthetic data and must be easy to tear down
  #checkov:skip=CKV2_AWS_27:Statement logging would write role passwords to the logs. See the parameter group above
  #checkov:skip=CKV2_AWS_8:Point-in-time recovery is on in every environment; the backup vault below is added where monthly_snapshots is true
  cluster_identifier = local.name
  engine             = "aurora-postgresql"
  engine_mode        = "provisioned" # Serverless v2 instances run in this mode
  engine_version     = var.database_engine_version
  database_name      = local.database_name

  # The owner is used by migrations only. RDS generates and rotates the password; Terraform never sees it.
  master_username                     = "ltowner"
  manage_master_user_password         = true
  master_user_secret_kms_key_id       = aws_kms_key.this["data"].key_id
  iam_database_authentication_enabled = true

  storage_encrypted = true
  kms_key_id        = aws_kms_key.this["data"].arn

  db_subnet_group_name            = aws_db_subnet_group.main.name
  vpc_security_group_ids          = [aws_security_group.database.id]
  db_cluster_parameter_group_name = aws_rds_cluster_parameter_group.main.name

  serverlessv2_scaling_configuration {
    min_capacity             = var.database_min_acu
    max_capacity             = var.database_max_acu
    seconds_until_auto_pause = var.database_min_acu == 0 ? 1800 : null
  }

  backup_retention_period      = var.backup_retention_days
  preferred_backup_window      = "07:00-08:00"
  preferred_maintenance_window = "sun:08:30-sun:09:30"
  copy_tags_to_snapshot        = true

  deletion_protection       = var.deletion_protection
  skip_final_snapshot       = !var.deletion_protection
  final_snapshot_identifier = "${local.name}-final"

  enabled_cloudwatch_logs_exports = ["postgresql"]

  depends_on = [aws_cloudwatch_log_group.this]
}

# The writer, plus a standby that takes over if the writer fails. Either one can be the writer at any moment.
resource "aws_rds_cluster_instance" "main" {
  count = var.database_standby ? 2 : 1

  identifier         = "${local.name}-${count.index}"
  cluster_identifier = aws_rds_cluster.main.id
  engine             = aws_rds_cluster.main.engine
  engine_version     = aws_rds_cluster.main.engine_version
  instance_class     = "db.serverless"
  availability_zone  = local.azs[count.index]
  promotion_tier     = 0

  publicly_accessible             = false
  auto_minor_version_upgrade      = true
  performance_insights_enabled    = true
  performance_insights_kms_key_id = aws_kms_key.this["data"].arn
  monitoring_interval             = 60
  monitoring_role_arn             = aws_iam_role.database_monitoring.arn
  copy_tags_to_snapshot           = true
}

# A read-only instance for reports, so a heavy query cannot slow down the app. The application does not use it yet.
resource "aws_rds_cluster_instance" "analytics" {
  count = var.analytics_replica ? 1 : 0

  identifier         = "${local.name}-analytics"
  cluster_identifier = aws_rds_cluster.main.id
  engine             = aws_rds_cluster.main.engine
  engine_version     = aws_rds_cluster.main.engine_version
  instance_class     = "db.serverless"
  availability_zone  = local.azs[length(local.azs) - 1]
  promotion_tier     = 15 # last choice in a failover

  publicly_accessible             = false
  auto_minor_version_upgrade      = true
  performance_insights_enabled    = true
  performance_insights_kms_key_id = aws_kms_key.this["data"].arn
  monitoring_interval             = 60
  monitoring_role_arn             = aws_iam_role.database_monitoring.arn
  copy_tags_to_snapshot           = true

  # Aurora makes the first instance created the writer, so this one must come after.
  depends_on = [aws_rds_cluster_instance.main]
}

# A stable address that always points at the analytics instance.
resource "aws_rds_cluster_endpoint" "analytics" {
  count = var.analytics_replica ? 1 : 0

  cluster_identifier          = aws_rds_cluster.main.id
  cluster_endpoint_identifier = "${local.name}-analytics"
  custom_endpoint_type        = "READER"
  static_members              = [aws_rds_cluster_instance.analytics[0].id]
}

# ---------------------------------------------------------------- monthly snapshots, kept a year
# Aurora's own window stops at 35 days. The vault lock refuses to delete a snapshot early or keep it past the limit.
resource "aws_backup_vault" "monthly" {
  count = var.monthly_snapshots ? 1 : 0

  name        = "${local.name}-monthly"
  kms_key_arn = aws_kms_key.this["data"].arn
}

# Without changeable_for_days this is governance mode: an administrator with the right permission can still remove it.
resource "aws_backup_vault_lock_configuration" "monthly" {
  count = var.monthly_snapshots ? 1 : 0

  backup_vault_name  = aws_backup_vault.monthly[0].name
  min_retention_days = 365
  max_retention_days = 400
}

resource "aws_backup_plan" "monthly" {
  count = var.monthly_snapshots ? 1 : 0

  name = "${local.name}-monthly"

  rule {
    rule_name         = "monthly"
    target_vault_name = aws_backup_vault.monthly[0].name
    schedule          = "cron(0 9 1 * ? *)"
    start_window      = 60
    completion_window = 480

    lifecycle {
      delete_after = 365
    }
  }
}

resource "aws_backup_selection" "database" {
  count = var.monthly_snapshots ? 1 : 0

  name         = "database"
  plan_id      = aws_backup_plan.monthly[0].id
  iam_role_arn = aws_iam_role.backup[0].arn
  resources    = [aws_rds_cluster.main.arn]
}
