output "d1_database_id" {
  description = "D1 database UUID."
  value       = cloudflare_d1_database.policy.id
}

output "worker_name" {
  description = "Cloudflare Worker name."
  value       = cloudflare_worker.madain.name
}

output "worker_url" {
  description = "workers.dev URL, when the account has a workers.dev subdomain."
  value       = cloudflare_worker.madain.subdomain.url
}
