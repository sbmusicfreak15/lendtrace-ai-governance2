terraform {
  required_version = ">= 1.11.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.25.0"
    }
  }

  # Until backend.tf exists, state stays in a local file. Copy backend.tf.example before the first real apply.
}
