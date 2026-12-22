resource "aws_sns_topic" "alarms" {
  name              = "${local.name}-alarms"
  kms_master_key_id = aws_kms_key.this["logs"].arn
}

resource "aws_sns_topic_subscription" "email" {
  count = var.alarm_email == "" ? 0 : 1

  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

# ---------------------------------------------------------------- counts taken from the application log
# The app writes one JSON object per line. The messages below come from api/jobs/worker.js and infra/container/server.mjs.
locals {
  log_metrics = {
    LedgerVerificationFailed = "{ $.msg = \"ledger verification failed\" }"
    ApplicationErrors        = "{ $.level = \"error\" }"
    WorkerFinished           = "{ $.msg = \"job finished\" && $.job = \"worker\" }"
  }
}

resource "aws_cloudwatch_log_metric_filter" "app" {
  for_each = local.log_metrics

  name           = "${local.name}-${each.key}"
  log_group_name = aws_cloudwatch_log_group.this["app"].name
  pattern        = each.value

  metric_transformation {
    namespace     = "LendTrace/${var.environment}"
    name          = each.key
    value         = "1"
    default_value = "0"
  }
}

# ---------------------------------------------------------------- alarms
locals {
  alb_dimensions = { LoadBalancer = aws_lb.main.arn_suffix }
  db_dimensions  = { DBClusterIdentifier = aws_rds_cluster.main.cluster_identifier }

  # Each alarm: what it means, the metric, and "how long, how many times in a row, which side of which number".
  alarms = {
    ledger-verification-failed = {
      description = "A tenant's evidence ledger no longer matches its hashes. Treat as possible tampering: follow the incident process."
      namespace   = "LendTrace/${var.environment}"
      metric      = "LedgerVerificationFailed"
      dimensions  = {}
      statistic   = "Sum"
      period      = 300
      evaluations = 1
      comparison  = "GreaterThanOrEqualToThreshold"
      threshold   = 1
      missing     = "notBreaching"
    }
    worker-not-running = {
      description = "The worker has not finished once in a day, so ledgers are not being verified."
      namespace   = "LendTrace/${var.environment}"
      metric      = "WorkerFinished"
      dimensions  = {}
      statistic   = "Sum"
      period      = 86400
      evaluations = 1
      comparison  = "LessThanThreshold"
      threshold   = 1
      missing     = "breaching"
    }
    application-errors = {
      description = "The application logged 5 or more errors in 5 minutes."
      namespace   = "LendTrace/${var.environment}"
      metric      = "ApplicationErrors"
      dimensions  = {}
      statistic   = "Sum"
      period      = 300
      evaluations = 1
      comparison  = "GreaterThanOrEqualToThreshold"
      threshold   = 5
      missing     = "notBreaching"
    }
    site-errors = {
      description = "The load balancer could not get an answer from the app 5 or more times in 5 minutes."
      namespace   = "AWS/ApplicationELB"
      metric      = "HTTPCode_ELB_5XX_Count"
      dimensions  = local.alb_dimensions
      statistic   = "Sum"
      period      = 300
      evaluations = 1
      comparison  = "GreaterThanOrEqualToThreshold"
      threshold   = 5
      missing     = "notBreaching"
    }
    unhealthy-containers = {
      description = "At least one container has failed its health check for 5 minutes."
      namespace   = "AWS/ApplicationELB"
      metric      = "UnHealthyHostCount"
      dimensions  = merge(local.alb_dimensions, { TargetGroup = aws_lb_target_group.app.arn_suffix })
      statistic   = "Maximum"
      period      = 60
      evaluations = 5
      comparison  = "GreaterThanOrEqualToThreshold"
      threshold   = 1
      missing     = "notBreaching"
    }
    slow-responses = {
      description = "Average response time has been over 2 seconds for 15 minutes."
      namespace   = "AWS/ApplicationELB"
      metric      = "TargetResponseTime"
      dimensions  = local.alb_dimensions
      statistic   = "Average"
      period      = 300
      evaluations = 3
      comparison  = "GreaterThanThreshold"
      threshold   = 2
      missing     = "notBreaching"
    }
    blocked-requests = {
      description = "The web application firewall blocked over 1,000 requests in 5 minutes. Possibly an attack, possibly a false positive."
      namespace   = "AWS/WAFV2"
      metric      = "BlockedRequests"
      dimensions  = { WebACL = aws_wafv2_web_acl.main.name, Region = local.region, Rule = "ALL" }
      statistic   = "Sum"
      period      = 300
      evaluations = 1
      comparison  = "GreaterThanThreshold"
      threshold   = 1000
      missing     = "notBreaching"
    }
    database-cpu = {
      description = "Database processor use has been over 80% for 15 minutes."
      namespace   = "AWS/RDS"
      metric      = "CPUUtilization"
      dimensions  = local.db_dimensions
      statistic   = "Average"
      period      = 300
      evaluations = 3
      comparison  = "GreaterThanThreshold"
      threshold   = 80
      missing     = "notBreaching"
    }
    database-near-maximum-size = {
      description = "The database has been above 90% of its largest allowed size for 15 minutes. Raise database_max_acu."
      namespace   = "AWS/RDS"
      metric      = "ACUUtilization"
      dimensions  = local.db_dimensions
      statistic   = "Average"
      period      = 300
      evaluations = 3
      comparison  = "GreaterThanThreshold"
      threshold   = 90
      missing     = "notBreaching"
    }
    replica-lag = {
      description = "A read replica has been more than 5 seconds behind for 10 minutes."
      namespace   = "AWS/RDS"
      metric      = "AuroraReplicaLagMaximum"
      dimensions  = local.db_dimensions
      statistic   = "Maximum"
      period      = 300
      evaluations = 2
      comparison  = "GreaterThanThreshold"
      threshold   = 5000
      missing     = "notBreaching"
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "this" {
  for_each = local.alarms

  alarm_name          = "${local.name}-${each.key}"
  alarm_description   = each.value.description
  namespace           = each.value.namespace
  metric_name         = each.value.metric
  dimensions          = each.value.dimensions
  statistic           = each.value.statistic
  period              = each.value.period
  evaluation_periods  = each.value.evaluations
  comparison_operator = each.value.comparison
  threshold           = each.value.threshold
  treat_missing_data  = each.value.missing
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}
