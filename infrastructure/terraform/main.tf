locals {
  migrations_dir  = "${path.module}/../../migrations"
  migration_files = sort(fileset(local.migrations_dir, "*.sql"))
  migration_hash = sha256(join("|", [
    for file in local.migration_files : format(
      "%s:%s",
      file,
      filesha256(format("%s/%s", local.migrations_dir, file))
    )
  ]))
}

resource "cloudflare_d1_database" "policy" {
  account_id = var.account_id
  name       = var.d1_database_name

  lifecycle {
    prevent_destroy = true
  }
}

# R2 bucket holding Terraform state and scheduled backups. Managed by
# Terraform via import of the existing dashboard-provisioned bucket
# (madain-terraform-state), so it is not recreated on apply.
resource "cloudflare_r2_bucket" "tfstate" {
  account_id = var.account_id
  name       = var.r2_bucket_name
}

# The provider has no native D1 SQL migration resource. This provisioner
# invokes Cloudflare's supported cf migration CLI; D1's ledger makes retries safe.
resource "terraform_data" "d1_migrations" {
  triggers_replace = [
    cloudflare_d1_database.policy.id,
    local.migration_hash,
  ]

  depends_on = [cloudflare_d1_database.policy]

  provisioner "local-exec" {
    command = format(
      "cf d1 migrations apply %s --dir '%s'",
      cloudflare_d1_database.policy.id,
      local.migrations_dir
    )

    environment = {
      CLOUDFLARE_ACCOUNT_ID = var.account_id
    }
  }
}

resource "cloudflare_workers_script" "madain" {
  account_id     = var.account_id
  script_name    = var.worker_name
  main_module    = "index.js"
  content_file   = "${path.module}/../../build/index.js"
  content_sha256 = filesha256("${path.module}/../../build/index.js")

  compatibility_date  = var.compatibility_date
  compatibility_flags = ["nodejs_compat"]
  keep_bindings       = ["secret_text"]

  bindings = [
    {
      type = "d1"
      name = "DB"
      id   = cloudflare_d1_database.policy.id
    },
    {
      type        = "r2_bucket"
      name        = "BACKUPS"
      bucket_name = cloudflare_r2_bucket.tfstate.name
    },
    {
      type = "plain_text"
      name = "BACKUP_RETENTION_GB"
      text = var.backup_retention_gb
    },
    {
      type = "plain_text"
      name = "BACKUP_KEEP_COUNT"
      text = var.backup_keep_count
    },
    {
      type = "plain_text"
      name = "GITHUB_REPOSITORY"
      text = var.github_repository
    },
  ]

  observability = {
    enabled = true
    logs = {
      enabled         = true
      invocation_logs = true
      persist         = true
    }
  }

  depends_on = [terraform_data.d1_migrations]
}

resource "cloudflare_workers_script_subdomain" "madain" {
  account_id       = var.account_id
  script_name      = cloudflare_workers_script.madain.script_name
  enabled          = true
  previews_enabled = false
}

# Scheduled Worker that deletes the oldest R2 backups once stored size exceeds
# the retention threshold. Runs on `var.backup_cleanup_cron` (default daily at
# midnight UTC). Class B list + Class A delete ops stay inside the Workers Free
# tier for a daily/weekly run.
resource "cloudflare_workers_cron_trigger" "backup_cleanup" {
  account_id  = var.account_id
  script_name = cloudflare_workers_script.madain.script_name
  schedules = [
    {
      cron = var.backup_cleanup_cron
    },
  ]

  depends_on = [cloudflare_workers_script.madain]
}
