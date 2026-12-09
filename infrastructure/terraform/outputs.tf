output "worker_name" {
  description = "Cloudflare Worker name."
  value       = cloudflare_workers_script.madain.script_name
}
