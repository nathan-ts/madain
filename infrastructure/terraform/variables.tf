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
