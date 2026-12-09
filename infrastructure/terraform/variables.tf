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
  description = "Workers runtime compatibility date. Change deliberately and review runtime behavior."
  type        = string
  default     = "2026-12-09"
}

variable "github_repository" {
  description = "Private GitHub content repository in owner/name format."
  type        = string
}

variable "github_app_id" {
  description = "GitHub App ID. Stored as an encrypted Worker secret."
  type        = string
  sensitive   = true
}

variable "github_app_installation_id" {
  description = "GitHub App installation ID for the configured content repository."
  type        = string
  sensitive   = true
}

variable "github_app_private_key" {
  description = "GitHub App PEM private key. Stored as an encrypted Worker secret."
  type        = string
  sensitive   = true
}

variable "agent_token_pepper" {
  description = "Random high-entropy pepper used to hash agent bearer tokens."
  type        = string
  sensitive   = true
}
