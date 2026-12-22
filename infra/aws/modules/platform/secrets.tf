# LT_MASTER_KEY, the root key the app derives its other keys from. Terraform creates an empty container;
# the owner sets the value from the command line so it never appears in code or Terraform state.
#
# The database owner password is separate. RDS creates it, keeps it in Secrets Manager under the "data" key and
# replaces it every 7 days (manage_master_user_password in database.tf). Only the migration task can read it.
resource "aws_secretsmanager_secret" "master_key" {
  #checkov:skip=CKV2_AWS_57:Replacing this key makes encrypted fields unreadable and changes pseudonyms and role passwords, so it follows a manual procedure
  name                    = "${local.name}/lt-master-key"
  description             = "LT_MASTER_KEY. Losing it is permanent: see docs/INFRASTRUCTURE.md"
  kms_key_id              = aws_kms_key.this["data"].arn
  recovery_window_in_days = var.deletion_protection ? 30 : 0
}
