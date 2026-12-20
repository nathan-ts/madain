terraform {
  required_version = ">= 1.10.0"
  backend "local" {
    path = "terraform.tfstate.local"
  }
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.29.0"
    }
  }
}
