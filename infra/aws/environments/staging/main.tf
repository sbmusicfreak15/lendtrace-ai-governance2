# Staging: the same shape as production at a smaller size, synthetic data only.
# Releases and restore drills are rehearsed here.
provider "aws" {
  region              = var.region
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Application = "lendtrace"
      Environment = "staging"
      ManagedBy   = "terraform"
    }
  }
}

module "platform" {
  source = "../../modules/platform"

  environment = "staging"
  vpc_cidr    = "10.20.0.0/16"

  certificate_arn = var.certificate_arn
  image_tag       = var.image_tag
  alarm_email     = var.alarm_email
  app_count       = var.app_count
  app_max_count   = 2

  availability_zones = ["${var.region}a", "${var.region}b"]
  single_nat_gateway = true
  demo_mode          = true

  database_min_acu      = 0.5
  database_max_acu      = 4
  database_standby      = true
  analytics_replica     = false
  backup_retention_days = 7
  deletion_protection   = true

  # Copies are locked for a day, and nobody can delete them sooner.
  evidence_copies         = true
  evidence_retention_days = 1
}
