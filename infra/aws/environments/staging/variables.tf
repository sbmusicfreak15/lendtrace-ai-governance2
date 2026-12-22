variable "aws_account_id" {
  description = "The 12-digit AWS account for this environment. Terraform refuses to run against any other account."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "aws_account_id must be 12 digits."
  }
}

variable "region" {
  description = "AWS region."
  type        = string
  default     = "us-east-1"
}

variable "certificate_arn" {
  description = "ARN of the issued ACM certificate for this environment's host name."
  type        = string
}

variable "image_tag" {
  description = "Container image to run: the git commit SHA it was built from."
  type        = string
}

variable "alarm_email" {
  description = "Address that receives alarms."
  type        = string
  default     = ""
}

variable "app_count" {
  description = "Containers to run. Use 0 for the first apply, before an image exists."
  type        = number
  default     = 1
}
