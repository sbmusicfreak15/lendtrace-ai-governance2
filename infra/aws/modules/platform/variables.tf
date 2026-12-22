variable "environment" {
  description = "dev, staging or production. Each is meant to live in its own AWS account."
  type        = string

  validation {
    condition     = contains(["dev", "staging", "production"], var.environment)
    error_message = "environment must be dev, staging or production."
  }
}

# ---------------------------------------------------------------- network
variable "vpc_cidr" {
  description = "Address range of the VPC. A /16, different in every environment."
  type        = string

  validation {
    condition     = can(cidrhost(var.vpc_cidr, 0)) && endswith(var.vpc_cidr, "/16")
    error_message = "vpc_cidr must be a valid /16 range."
  }
}

variable "availability_zones" {
  description = "Availability zones to use, by name. Listed explicitly so a zone AWS adds later never moves existing subnets."
  type        = list(string)

  validation {
    condition     = length(var.availability_zones) >= 2 && length(var.availability_zones) <= 3
    error_message = "Give 2 or 3 zones (the load balancer and Aurora need at least 2)."
  }
}

variable "single_nat_gateway" {
  description = "true shares one NAT gateway (cheaper; losing its zone stops outbound calls). false puts one in each zone."
  type        = bool
  default     = false
}

# ---------------------------------------------------------------- web entry point
variable "certificate_arn" {
  description = "ARN of an issued ACM certificate for the site's host name, in the same region."
  type        = string

  validation {
    condition     = can(regex("^arn:aws[a-z-]*:acm:", var.certificate_arn))
    error_message = "certificate_arn must be an ACM certificate ARN."
  }
}

variable "waf_count_only" {
  description = "true makes the AWS managed rule groups count matches without blocking. Use it to look for false positives first."
  type        = bool
  default     = false
}

variable "waf_rate_limit_per_5_minutes" {
  description = "Requests one IP address may send in 5 minutes before the firewall blocks it."
  type        = number
  default     = 2000
}

# ---------------------------------------------------------------- application
variable "image_tag" {
  description = "Tag of the container image in this environment's ECR repository. Tags cannot be overwritten; use the git commit SHA."
  type        = string
}

variable "app_count" {
  description = "Containers to run, before autoscaling. Set 0 for the very first apply, before an image exists."
  type        = number
}

variable "app_max_count" {
  description = "Upper limit for autoscaling."
  type        = number
}

variable "task_cpu" {
  description = "CPU units for each container (1024 = 1 vCPU)."
  type        = number
  default     = 512
}

variable "task_memory" {
  description = "Memory in MiB for each container."
  type        = number
  default     = 1024
}

variable "demo_mode" {
  description = "Sets LT_DEMO_MODE and seeds the synthetic data. Demo mode serves data without sign-in, so never turn it on where real data lives."
  type        = bool
  default     = false
}

variable "encompass_enabled" {
  description = "Sets LT_ENCOMPASS_ENABLED, the deployment-level connector switch. The connector stays in mock mode."
  type        = bool
  default     = false
}

variable "worker_schedule" {
  description = "EventBridge Scheduler expression for the worker (drains the queue, verifies ledgers, signs checkpoints)."
  type        = string
  default     = "rate(15 minutes)"
}

variable "reconcile_schedule" {
  description = "EventBridge Scheduler expression for the daily reconciliation."
  type        = string
  default     = "cron(45 6 * * ? *)"
}

# ---------------------------------------------------------------- database
variable "database_engine_version" {
  description = "Aurora PostgreSQL version. After AWS applies an automatic minor upgrade, raise this to match."
  type        = string
  default     = "16.15"
}

variable "database_min_acu" {
  description = "Smallest size of each database instance in Aurora capacity units. 0 lets an idle database pause."
  type        = number
}

variable "database_max_acu" {
  description = "Largest size of each database instance in Aurora capacity units."
  type        = number
}

variable "database_standby" {
  description = "Adds a second instance in another availability zone that takes over if the first fails."
  type        = bool
}

variable "analytics_replica" {
  description = "Adds a read-only instance with its own endpoint for reports."
  type        = bool
}

variable "backup_retention_days" {
  description = "Point-in-time recovery window for the database, in days (Aurora allows 1 to 35)."
  type        = number

  validation {
    condition     = var.backup_retention_days >= 7 && var.backup_retention_days <= 35
    error_message = "backup_retention_days must be between 7 and 35."
  }
}

variable "monthly_snapshots" {
  description = "Also keeps monthly snapshots for a year in a locked backup vault."
  type        = bool
  default     = false
}

variable "deletion_protection" {
  description = "Blocks deletion of the database and load balancer. false also lets terraform destroy remove stored files, images and the master key, with no final snapshot: dev only."
  type        = bool
  default     = true
}

# ---------------------------------------------------------------- evidence, logs and alarms
variable "evidence_copies" {
  description = "Lets the application copy signed checkpoints to the evidence bucket after every ledger write. In COMPLIANCE mode each copy stays for the whole retention period, whatever happens."
  type        = bool
  default     = false
}

variable "evidence_retention_days" {
  description = "Days an evidence object cannot be deleted or overwritten. In COMPLIANCE mode this cannot be shortened later for objects already stored. The institution sets its own period."
  type        = number

  validation {
    condition     = var.evidence_retention_days >= 1 && var.evidence_retention_days <= 36500 && floor(var.evidence_retention_days) == var.evidence_retention_days
    error_message = "evidence_retention_days must be a whole number from 1 to 36500."
  }
}

variable "evidence_lock_mode" {
  description = "COMPLIANCE (nobody can lift it, including AWS and the account root) or GOVERNANCE (a specially permitted administrator can)."
  type        = string
  default     = "COMPLIANCE"

  validation {
    condition     = contains(["GOVERNANCE", "COMPLIANCE"], var.evidence_lock_mode)
    error_message = "evidence_lock_mode must be GOVERNANCE or COMPLIANCE."
  }
}

variable "log_retention_days" {
  description = "Days to keep CloudWatch logs. Must be a value CloudWatch accepts, such as 365, 400, 545 or 731."
  type        = number
  default     = 400
}

variable "alarm_email" {
  description = "Address that receives alarms. AWS sends a confirmation link first. Leave empty to add subscribers another way."
  type        = string
  default     = ""
}

variable "account_trail" {
  description = "Creates a CloudTrail trail here. Set false if the organization already has one covering this account."
  type        = bool
  default     = true
}
