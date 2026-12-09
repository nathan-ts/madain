output "worker_name" {
  description = "Cloudflare Worker name."
  value       = cloudflare_workers_script.madain.script_name
}
output "worker_url" {
  description = "Worker URL on the account's workers.dev subdomain."
  value       = "https://${var.worker_name}.${var.account_id}.workers.dev"
}
