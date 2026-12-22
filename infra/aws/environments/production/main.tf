# Production. LendTrace is a prototype: do not put real borrower data here until the items in
# docs/SECURITY.md section 6 are done.
provider "aws" {
  region              = var.region
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Application = "lendtrace"
      Environment = "production"
      ManagedBy   = "terraform"
    }
  }
}

module "platform" {
  source = "../../modules/platform"

  environment = "production"
  vpc_cidr    = "10.30.0.0/16"

  certificate_arn = var.certificate_arn
  image_tag       = var.image_tag
  alarm_email     = var.alarm_email
  app_count       = var.app_count
  app_max_count   = 6

  availability_zones = ["${var.region}a", "${var.region}b", "${var.region}c"]
  single_nat_gateway = false
  demo_mode          = false

  # At least 2 containers, 2 database instances in different zones, and a separate replica for reports.
  database_min_acu      = 1
  database_max_acu      = 8
  database_standby      = true
  analytics_replica     = true
  backup_retention_days = 35
  monthly_snapshots     = true
  deletion_protection   = true

  # 25 months, the Regulation B record period used as an illustration elsewhere in this repository. The institution
  # confirms its own period with counsel before evidence_copies is switched on: in COMPLIANCE mode nobody can delete a
  # copy or shorten its period afterwards.
  evidence_copies         = false
  evidence_retention_days = 760
  evidence_lock_mode      = "COMPLIANCE"
}
