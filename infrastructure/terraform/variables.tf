variable "account_id" {
  description = "Cloudflare account ID."
  type        = string
}
variable "worker_name" {
  description = "Worker script name."
  type        = string
  default     = "madain"
}
variable "d1_database_name" {
  description = "D1 policy database name."
  type        = string
  default     = "madain-policy"
}
variable "compatibility_date" {
  description = "Workers runtime compatibility date."
  type        = string
  default     = "2026-12-09"
}
variable "github_repository" {
  description = "Private GitHub content repository in owner/name format."
  type        = string
}

variable "r2_bucket_name" {
  description = "R2 bucket name used for Terraform state and backups."
  type        = string
  default     = "madain-terraform-state"
}

variable "backup_retention_gb" {
  description = "R2 storage threshold (GB) at which the scheduled cleanup Worker deletes oldest backups (80% of the 10 GB free tier)."
  type        = number
  default     = 8
}

variable "backup_keep_count" {
  description = "Minimum number of newest backups to always retain during scheduled cleanup."
  type        = number
  default     = 5
}

variable "backup_cleanup_cron" {
  description = "Cron schedule for the scheduled backup-cleanup Worker (UTC). Defaults to daily at midnight."
  type        = string
  default     = "0 0 * * *"
}
