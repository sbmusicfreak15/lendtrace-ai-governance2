# Development: as small as the design allows, synthetic data only.
# One database instance that pauses when idle, one NAT gateway.
provider "aws" {
  region              = var.region
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Application = "lendtrace"
      Environment = "dev"
      ManagedBy   = "terraform"
    }
  }
}

module "platform" {
  source = "../../modules/platform"

  environment = "dev"
  vpc_cidr    = "10.10.0.0/16"

  certificate_arn = var.certificate_arn
  image_tag       = var.image_tag
  alarm_email     = var.alarm_email
  app_count       = var.app_count
  app_max_count   = 1

  availability_zones = ["${var.region}a", "${var.region}b"]
  single_nat_gateway = true
  waf_count_only     = true
  demo_mode          = true

  database_min_acu      = 0
  database_max_acu      = 2
  database_standby      = false
  analytics_replica     = false
  backup_retention_days = 7
  deletion_protection   = false

  # Once a day, so the database can pause in between.
  worker_schedule = "cron(15 6 * * ? *)"

  # Copies are locked for a day, and nobody can delete them sooner. terraform destroy fails until then.
  evidence_copies         = true
  evidence_retention_days = 1
}
