# LendTrace on AWS: one environment. Nothing here has been applied. See docs/INFRASTRUCTURE.md.
#   network.tf   VPC, subnets, NAT, security groups, flow logs
#   kms.tf       encryption keys
#   database.tf  Aurora PostgreSQL, standby, analytics replica, monthly snapshots
#   secrets.tf   LT_MASTER_KEY (the database owner password is created and rotated by RDS)
#   alb.tf       load balancer, TLS, web application firewall
#   app.tf       container registry, ECS service, migration task, scheduled jobs
#   iam.tf       one narrow role per job
#   evidence.tf  S3 bucket with Object Lock
#   logs.tf      log bucket, log groups, CloudTrail
#   alarms.tf    alarms and the topic they notify

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}

locals {
  name       = "lendtrace-${var.environment}"
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition
  region     = data.aws_region.current.region
  azs        = var.availability_zones

  database_name  = "lendtrace"
  container_port = 8080
}
