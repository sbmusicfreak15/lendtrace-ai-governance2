output "load_balancer_dns_name" {
  description = "Point the site's host name at this address (CNAME, or a Route 53 alias)."
  value       = aws_lb.main.dns_name
}

output "ecr_repository_url" {
  description = "Where to push the container image."
  value       = aws_ecr_repository.app.repository_url
}

output "master_key_secret_name" {
  description = "Secrets Manager entry to fill with LT_MASTER_KEY before the first start."
  value       = aws_secretsmanager_secret.master_key.name
}

output "migration_command" {
  description = "Runs the database migration once. Run it before raising app_count and before every release."
  value = join(" ", [
    "aws ecs run-task --cluster ${aws_ecs_cluster.main.name} --launch-type FARGATE",
    "--task-definition ${aws_ecs_task_definition.this["migrate"].family}",
    "--network-configuration 'awsvpcConfiguration={subnets=[${join(",", aws_subnet.app[*].id)}],securityGroups=[${aws_security_group.app.id}],assignPublicIp=DISABLED}'",
  ])
}

output "analytics_endpoint" {
  description = "Read-only database address for reports. null when there is no analytics replica."
  value       = var.analytics_replica ? aws_rds_cluster_endpoint.analytics[0].endpoint : null
}

output "evidence_bucket" {
  description = "Write-once evidence bucket."
  value       = aws_s3_bucket.evidence.id
}

output "alarm_topic_arn" {
  description = "SNS topic that receives every alarm."
  value       = aws_sns_topic.alarms.arn
}
