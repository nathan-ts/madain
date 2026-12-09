resource "cloudflare_d1_database" "policy" {
  account_id           = var.account_id
  name                 = var.d1_database_name
  primary_location_hint = "enam"

  lifecycle {
    prevent_destroy = true
  }
}

# Cloudflare's Terraform provider currently manages D1 database resources,
# but does not expose a resource for applying SQL statements/migrations.
# Terraform therefore orchestrates Cloudflare's supported D1 migration CLI.
resource "terraform_data" "d1_migrations" {
  triggers_replace = [
    cloudflare_d1_database.policy.id,
    sha256(join("", [
      for file in sort(fileset("${path.module}/../../migrations", "*.sql")) :
      filesha256("${path.module}/../../migrations/${file}")
    ]))
  ]

  depends_on = [cloudflare_d1_database.policy]

  provisioner "local-exec" {
    command = "cf d1 migrations apply ${cloudflare_d1_database.policy.id} --dir \"${path.module}/../../migrations\""
  }
}

resource "cloudflare_worker" "madain" {
  account_id = var.account_id
  name       = var.worker_name

  subdomain = {
    enabled          = true
    previews_enabled = false
  }

  observability = {
    enabled = true
    logs = {
      enabled         = true
      invocation_logs = true
      persist         = true
    }
  }
}

resource "cloudflare_worker_version" "madain" {
  account_id         = var.account_id
  worker_id          = cloudflare_worker.madain.id
  compatibility_date = var.compatibility_date
  compatibility_flags = ["nodejs_compat"]
  main_module        = "index.js"

  modules = [{
    name         = "index.js"
    content_type = "application/javascript+module"
    content_file = "${path.module}/../../build/index.js"
  }]

  bindings = [
    {
      type = "d1"
      name = "DB"
      id   = cloudflare_d1_database.policy.id
    },
    {
      type = "plain_text"
      name = "GITHUB_REPOSITORY"
      text = var.github_repository
    },
    {
      type = "secret_text"
      name = "GITHUB_APP_ID"
      text = var.github_app_id
    },
    {
      type = "secret_text"
      name = "GITHUB_APP_INSTALLATION_ID"
      text = var.github_app_installation_id
    },
    {
      type = "secret_text"
      name = "GITHUB_APP_PRIVATE_KEY"
      text = var.github_app_private_key
    },
    {
      type = "secret_text"
      name = "AGENT_TOKEN_PEPPER"
      text = var.agent_token_pepper
    }
  ]

  depends_on = [terraform_data.d1_migrations]
}

resource "cloudflare_workers_deployment" "madain" {
  account_id  = var.account_id
  script_name = cloudflare_worker.madain.name
  strategy    = "percentage"

  versions = [{
    percentage = 100
    version_id = cloudflare_worker_version.madain.id
  }]

  annotations = {
    workers_message = "Managed by Terraform"
  }
}
