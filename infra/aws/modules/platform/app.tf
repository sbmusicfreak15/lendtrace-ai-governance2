# One container image runs everything: the web site and API (always on), and two short-lived tasks started from the
# same image: the database migration (by hand, per release) and the scheduled worker and reconciliation.

resource "aws_ecr_repository" "app" {
  name                 = local.name
  image_tag_mutability = "IMMUTABLE"
  force_delete         = !var.deletion_protection

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = aws_kms_key.this["data"].arn
  }
}

resource "aws_ecr_lifecycle_policy" "app" {
  repository = aws_ecr_repository.app.name

  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 50 images, enough to roll back"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = 50
      }
      action = { type = "expire" }
    }]
  })
}

resource "aws_ecs_cluster" "main" {
  name = local.name

  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

# ---------------------------------------------------------------- task definitions
locals {
  image = "${aws_ecr_repository.app.repository_url}:${var.image_tag}"

  # No password here: at runtime the app signs in as one of its lt_* roles with passwords derived from
  # LT_MASTER_KEY. Only the host and database name of this URL are used.
  runtime_environment = merge({
    NODE_ENV             = "production"
    PORT                 = tostring(local.container_port)
    VERCEL_ENV           = var.environment == "production" ? "production" : "development"
    DATABASE_URL         = "postgres://lt_app@${aws_rds_cluster.main.endpoint}:5432/${local.database_name}"
    LT_DEMO_MODE         = var.demo_mode ? "on" : "off"
    LT_ENCOMPASS_ENABLED = tostring(var.encompass_enabled)
    LT_ENCOMPASS_MODE    = "mock"
    }, var.evidence_copies ? {
    # No access key: the containers use the temporary credentials of their own role (server/evidence/credentials.js).
    LT_EVIDENCE_BUCKET         = aws_s3_bucket.evidence.id
    LT_EVIDENCE_REGION         = local.region
    LT_EVIDENCE_LOCK_MODE      = var.evidence_lock_mode
    LT_EVIDENCE_RETENTION_DAYS = tostring(var.evidence_retention_days)
  } : {})

  migrate_environment = {
    NODE_ENV     = "production"
    LT_DB_HOST   = aws_rds_cluster.main.endpoint
    LT_DB_NAME   = local.database_name
    LT_DB_OWNER  = aws_rds_cluster.main.master_username
    LT_SEED_DEMO = tostring(var.demo_mode)
  }

  database_owner_secret_arn = aws_rds_cluster.main.master_user_secret[0].secret_arn

  # Shared by every container: no root user, no writable file system, no extra Linux privileges.
  hardening = {
    essential              = true
    readonlyRootFilesystem = true
    user                   = "1000:1000"
    linuxParameters        = { initProcessEnabled = true, capabilities = { drop = ["ALL"] } }
  }

  tasks = {
    web = {
      command     = ["infra/container/server.mjs"]
      environment = local.runtime_environment
      secrets     = { LT_MASTER_KEY = aws_secretsmanager_secret.master_key.arn }
      role        = aws_iam_role.app.arn
      execution   = aws_iam_role.execution["runtime"].arn
      ports       = [{ containerPort = local.container_port, protocol = "tcp" }]
    }
    jobs = {
      command     = ["infra/container/server.mjs", "--job", "worker"]
      environment = local.runtime_environment
      secrets     = { LT_MASTER_KEY = aws_secretsmanager_secret.master_key.arn }
      role        = aws_iam_role.app.arn
      execution   = aws_iam_role.execution["runtime"].arn
      ports       = []
    }
    migrate = {
      command     = ["infra/container/migrate.mjs"]
      environment = local.migrate_environment
      secrets = {
        LT_MASTER_KEY        = aws_secretsmanager_secret.master_key.arn
        LT_DB_OWNER_PASSWORD = "${local.database_owner_secret_arn}:password::"
      }
      role      = null
      execution = aws_iam_role.execution["migrate"].arn
      ports     = []
    }
  }
}

resource "aws_ecs_task_definition" "this" {
  for_each = local.tasks

  family                   = "${local.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = each.value.execution
  task_role_arn            = each.value.role

  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }

  container_definitions = jsonencode([merge(local.hardening, {
    name         = each.key
    image        = local.image
    command      = each.value.command
    portMappings = each.value.ports
    environment  = [for name, value in each.value.environment : { name = name, value = value }]
    secrets      = [for name, arn in each.value.secrets : { name = name, valueFrom = arn }]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.this["app"].name
        awslogs-region        = local.region
        awslogs-stream-prefix = each.key
      }
    }
  })])
}

# ---------------------------------------------------------------- the always-on web service
resource "aws_ecs_service" "web" {
  name                              = "web"
  cluster                           = aws_ecs_cluster.main.id
  task_definition                   = aws_ecs_task_definition.this["web"].arn
  desired_count                     = var.app_count
  launch_type                       = "FARGATE"
  health_check_grace_period_seconds = 60
  enable_execute_command            = false

  network_configuration {
    subnets          = aws_subnet.app[*].id
    security_groups  = [aws_security_group.app.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.app.arn
    container_name   = "web"
    container_port   = local.container_port
  }

  # A release that does not become healthy is rolled back to the previous one.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  depends_on = [aws_lb_listener.https]
}

# Off until app_count is above 0, so the first apply does not start containers before an image exists.
# Each apply sets the count back to app_count; autoscaling raises it again within minutes if it is needed.
resource "aws_appautoscaling_target" "web" {
  count = var.app_count > 0 ? 1 : 0

  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.web.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = var.app_count
  max_capacity       = max(var.app_count, var.app_max_count)
}

resource "aws_appautoscaling_policy" "web_cpu" {
  count = var.app_count > 0 ? 1 : 0

  name               = "${local.name}-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.web[0].service_namespace
  resource_id        = aws_appautoscaling_target.web[0].resource_id
  scalable_dimension = aws_appautoscaling_target.web[0].scalable_dimension

  target_tracking_scaling_policy_configuration {
    target_value = 60

    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}

# ---------------------------------------------------------------- scheduled jobs (replace the Vercel cron jobs)
locals {
  schedules = {
    worker    = { when = var.worker_schedule, enabled = true }
    reconcile = { when = var.reconcile_schedule, enabled = var.encompass_enabled } # fails if the connector is off
  }
}

resource "aws_scheduler_schedule" "job" {
  for_each = local.schedules

  name                         = "${local.name}-${each.key}"
  description                  = "Runs the ${each.key} job in a one-off container"
  schedule_expression          = each.value.when
  schedule_expression_timezone = "UTC"
  state                        = var.app_count > 0 && each.value.enabled ? "ENABLED" : "DISABLED"
  kms_key_arn                  = aws_kms_key.this["data"].arn

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_ecs_cluster.main.arn
    role_arn = aws_iam_role.scheduler.arn

    input = jsonencode({
      containerOverrides = [{
        name    = "jobs"
        command = ["infra/container/server.mjs", "--job", each.key]
      }]
    })

    ecs_parameters {
      task_definition_arn = aws_ecs_task_definition.this["jobs"].arn
      launch_type         = "FARGATE"

      network_configuration {
        subnets          = aws_subnet.app[*].id
        security_groups  = [aws_security_group.app.id]
        assign_public_ip = false
      }
    }

    # A missed run is picked up by the next one.
    retry_policy {
      maximum_retry_attempts       = 2
      maximum_event_age_in_seconds = 600
    }
  }
}
