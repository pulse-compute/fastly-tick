locals {
  dispatch_host     = var.shared_entry ? var.trigger_host : var.worker_host
  five_second       = var.timing_profile == "five-second"
  interval_ms       = local.five_second ? 5000 : 15000
  probe_timeout_ms  = local.five_second ? 4500 : 5000
  worker_timeout_ms = local.five_second ? 3000 : 1000
}

resource "fastly_kvstore" "tick_state" {
  name          = "${var.name_prefix}-state"
  force_destroy = false

  lifecycle {
    prevent_destroy = true
  }
}

resource "fastly_secretstore" "tick_secrets" {
  name = "${var.name_prefix}-secrets"

  lifecycle {
    prevent_destroy = true
  }
}

data "fastly_package_hash" "receiver" {
  count    = var.receiver_package == null ? 0 : 1
  filename = var.receiver_package
}

resource "fastly_service_compute" "receiver" {
  name          = "${var.name_prefix}-receiver"
  activate      = var.activate_receiver
  stage         = false
  force_destroy = false

  resource_link {
    name        = "tick_state"
    resource_id = fastly_kvstore.tick_state.id
  }

  resource_link {
    name        = "tick_secrets"
    resource_id = fastly_secretstore.tick_secrets.id
  }

  backend {
    name                  = "uptime"
    address               = local.dispatch_host
    port                  = 443
    use_ssl               = true
    ssl_check_cert        = true
    ssl_cert_hostname     = local.dispatch_host
    ssl_sni_hostname      = local.dispatch_host
    override_host         = local.dispatch_host
    connect_timeout       = 500
    first_byte_timeout    = local.worker_timeout_ms
    between_bytes_timeout = local.worker_timeout_ms
  }

  dynamic "package" {
    for_each = var.receiver_package == null ? [] : [var.receiver_package]
    content {
      filename         = package.value
      source_code_hash = data.fastly_package_hash.receiver[0].hash
    }
  }

  lifecycle {
    precondition {
      condition     = !var.activate_receiver || var.receiver_package != null
      error_message = "Receiver activation requires a reviewed Fastly package."
    }
    precondition {
      condition = var.receiver_package == null ? var.receiver_package_sha256 == null : (
        var.receiver_package_sha256 == null ? !local.five_second : try(filesha256(var.receiver_package) == var.receiver_package_sha256, false)
      )
      error_message = "Supply the reviewed archive SHA-256 when uploading a five-second package. Any supplied digest must match the package."
    }
    precondition {
      condition     = var.receiver_host != var.worker_host
      error_message = "The worker backend must not point back to the receiver hostname."
    }
  }
}

# A separate default-VCL service owns recurring backend health checks.
resource "fastly_service_vcl" "trigger" {
  name          = "${var.name_prefix}-trigger"
  activate      = var.activate_trigger
  stage         = false
  force_destroy = false

  healthcheck {
    name              = "tick_probe"
    host              = var.receiver_host
    path              = "/__tick/probe"
    method            = "GET"
    http_version      = "1.1"
    check_interval    = local.interval_ms
    timeout           = local.probe_timeout_ms
    expected_response = 200
    window            = 5
    threshold         = 3
    initial           = 3
    headers = [
      "x-tick-probe-token: ${var.tick_probe_token}",
      "x-tick-probe-kind: healthcheck",
    ]
  }

  backend {
    name                  = "tick_receiver"
    address               = var.receiver_host
    port                  = 443
    use_ssl               = true
    ssl_check_cert        = true
    ssl_cert_hostname     = var.receiver_host
    ssl_sni_hostname      = var.receiver_host
    override_host         = var.receiver_host
    healthcheck           = "tick_probe"
    connect_timeout       = 1000
    first_byte_timeout    = local.probe_timeout_ms
    between_bytes_timeout = local.probe_timeout_ms
  }

  # Only the receiver origin owns the clock. The worker origin is a terminal hop.
  dynamic "backend" {
    for_each = var.shared_entry ? [var.worker_host] : []
    content {
      name                  = "tick_worker"
      address               = backend.value
      port                  = 443
      use_ssl               = true
      ssl_check_cert        = true
      ssl_cert_hostname     = backend.value
      ssl_sni_hostname      = backend.value
      override_host         = backend.value
      connect_timeout       = 500
      first_byte_timeout    = local.worker_timeout_ms
      between_bytes_timeout = local.worker_timeout_ms
    }
  }

  dynamic "snippet" {
    for_each = var.shared_entry ? [var.trigger_host] : []
    content {
      name     = "tick_entry"
      type     = "recv"
      priority = 1
      content  = <<-VCL
        if (req.http.host != "${snippet.value}") { error 404; }
        if (req.method == "GET" && req.url == "/__tick/warm") {
          error 618 "tick_warm";
        }
        if (req.method == "GET" && req.url == "/__tick/status") {
          unset req.http.Authorization;
          set req.backend = F_tick_receiver;
          return(pass);
        }
        if (req.method == "POST" && req.url == "/__tick/run") {
          unset req.http.x-tick-probe-token;
          set req.backend = F_tick_worker;
          return(pass);
        }
        error 404;
      VCL
    }
  }

  dynamic "snippet" {
    for_each = var.shared_entry ? [true] : []
    content {
      name     = "tick_warm"
      type     = "error"
      priority = 1
      content  = <<-VCL
        if (obj.status == 618 && obj.response == "tick_warm") {
          set obj.status = 200;
          set obj.response = "OK";
          set obj.http.Cache-Control = "no-store";
          set obj.http.Content-Type = "text/plain";
          synthetic "warm";
          return(deliver);
        }
      VCL
    }
  }

  depends_on = [fastly_service_compute.receiver]

  lifecycle {
    precondition {
      condition     = var.trigger_host != var.receiver_host && var.trigger_host != var.worker_host
      error_message = "Use a dedicated trigger hostname distinct from the receiver and worker."
    }
    precondition {
      condition     = !var.activate_trigger || var.activate_receiver
      error_message = "Activate and smoke-test the receiver before activating the trigger."
    }
  }
}

resource "fastly_domain" "receiver" {
  fqdn       = var.receiver_host
  service_id = fastly_service_compute.receiver.id
}

resource "fastly_domain" "trigger" {
  fqdn       = var.trigger_host
  service_id = fastly_service_vcl.trigger.id
}
