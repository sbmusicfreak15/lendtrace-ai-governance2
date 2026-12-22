# One role per job, each with only what that job needs. No role here can delete evidence or change permissions, and
# only the migration's start-up role can read the database owner password.

data "aws_iam_policy_document" "assume" {
  for_each = {
    tasks     = "ecs-tasks.amazonaws.com"
    scheduler = "scheduler.amazonaws.com"
    flow_logs = "vpc-flow-logs.amazonaws.com"
  }

  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = [each.value]
    }

    # Stops the service being tricked into using this role on behalf of another account.
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

# ---------------------------------------------------------------- container start-up (pull image, fetch secrets, open log stream)
# "runtime" starts the web service and the scheduled jobs. "migrate" starts the migration.
locals {
  execution_secrets = {
    runtime = [aws_secretsmanager_secret.master_key.arn]
    migrate = [aws_secretsmanager_secret.master_key.arn, local.database_owner_secret_arn]
  }
}

resource "aws_iam_role" "execution" {
  for_each = local.execution_secrets

  name               = "${local.name}-start-${each.key}"
  description        = "Starts ${each.key} containers: pulls the image, reads its secrets, writes logs"
  assume_role_policy = data.aws_iam_policy_document.assume["tasks"].json
}

data "aws_iam_policy_document" "execution" {
  #checkov:skip=CKV_AWS_356:ecr:GetAuthorizationToken does not support resource-level permissions
  for_each = local.execution_secrets

  statement {
    sid       = "RegistrySignIn"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid       = "PullImage"
    actions   = ["ecr:BatchCheckLayerAvailability", "ecr:GetDownloadUrlForLayer", "ecr:BatchGetImage"]
    resources = [aws_ecr_repository.app.arn]
  }

  statement {
    sid       = "WriteLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.this["app"].arn}:*"]
  }

  statement {
    sid       = "ReadSecrets"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = each.value
  }

  statement {
    sid       = "DecryptSecrets"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.this["data"].arn]

    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["secretsmanager.${local.region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "execution" {
  for_each = local.execution_secrets

  name   = "start-${each.key}"
  role   = aws_iam_role.execution[each.key].id
  policy = data.aws_iam_policy_document.execution[each.key].json
}

# ---------------------------------------------------------------- the running application
# Its only AWS permissions are for the evidence bucket: add an object with a retention date, and list object names. It
# cannot read objects back, delete them or shorten their retention. The names are enough to compare the ledger with
# (docs/EVIDENCE.md); without the list permission, removed ledger events would not be noticed.
resource "aws_iam_role" "app" {
  name               = "${local.name}-app"
  description        = "Running web and job containers: may add and list evidence objects, nothing else"
  assume_role_policy = data.aws_iam_policy_document.assume["tasks"].json
}

data "aws_iam_policy_document" "app" {
  statement {
    sid       = "AddEvidence"
    actions   = ["s3:PutObject", "s3:PutObjectRetention"]
    resources = ["${aws_s3_bucket.evidence.arn}/*"]
  }

  statement {
    sid       = "CompareCheckpoints"
    actions   = ["s3:ListBucketVersions"]
    resources = [aws_s3_bucket.evidence.arn]
  }

  statement {
    sid       = "EncryptEvidence"
    actions   = ["kms:GenerateDataKey"]
    resources = [aws_kms_key.this["evidence"].arn]

    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["s3.${local.region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "app" {
  name   = "evidence"
  role   = aws_iam_role.app.id
  policy = data.aws_iam_policy_document.app.json
}

# ---------------------------------------------------------------- scheduler: start the jobs task, nothing else
resource "aws_iam_role" "scheduler" {
  name               = "${local.name}-scheduler"
  description        = "Starts the scheduled jobs container"
  assume_role_policy = data.aws_iam_policy_document.assume["scheduler"].json
}

data "aws_iam_policy_document" "scheduler" {
  statement {
    sid       = "StartJobs"
    actions   = ["ecs:RunTask"]
    resources = ["${aws_ecs_task_definition.this["jobs"].arn_without_revision}:*"]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.main.arn]
    }
  }

  statement {
    sid       = "HandOverTaskRoles"
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.execution["runtime"].arn, aws_iam_role.app.arn]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }

  # The schedules themselves are encrypted with the data key.
  statement {
    sid       = "ReadSchedule"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.this["data"].arn]

    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["scheduler.${local.region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "scheduler" {
  name   = "start-jobs"
  role   = aws_iam_role.scheduler.id
  policy = data.aws_iam_policy_document.scheduler.json
}

# ---------------------------------------------------------------- VPC flow logs
resource "aws_iam_role" "flow_logs" {
  name               = "${local.name}-flow-logs"
  description        = "Writes VPC flow logs"
  assume_role_policy = data.aws_iam_policy_document.assume["flow_logs"].json
}

data "aws_iam_policy_document" "flow_logs" {
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"]
    resources = ["${aws_cloudwatch_log_group.this["flow"].arn}:*"]
  }
}

resource "aws_iam_role_policy" "flow_logs" {
  name   = "write-flow-logs"
  role   = aws_iam_role.flow_logs.id
  policy = data.aws_iam_policy_document.flow_logs.json
}

# ---------------------------------------------------------------- AWS-managed policies for AWS-run jobs
data "aws_iam_policy_document" "assume_aws_job" {
  for_each = {
    monitoring = "monitoring.rds.amazonaws.com"
    backup     = "backup.amazonaws.com"
  }

  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = [each.value]
    }
  }
}

resource "aws_iam_role" "database_monitoring" {
  name               = "${local.name}-database-monitoring"
  description        = "Lets RDS publish operating-system metrics"
  assume_role_policy = data.aws_iam_policy_document.assume_aws_job["monitoring"].json
}

resource "aws_iam_role_policy_attachment" "database_monitoring" {
  role       = aws_iam_role.database_monitoring.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AmazonRDSEnhancedMonitoringRole"
}

resource "aws_iam_role" "backup" {
  count = var.monthly_snapshots ? 1 : 0

  name               = "${local.name}-backup"
  description        = "Lets AWS Backup take the monthly database snapshots"
  assume_role_policy = data.aws_iam_policy_document.assume_aws_job["backup"].json
}

resource "aws_iam_role_policy_attachment" "backup" {
  count = var.monthly_snapshots ? 1 : 0

  role       = aws_iam_role.backup[0].name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup"
}
