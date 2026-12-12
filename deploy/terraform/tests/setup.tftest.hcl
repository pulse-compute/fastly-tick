# Mock plans exercise activation and loop guards without Fastly credentials/API calls.
mock_provider "fastly" {}

variables {
  receiver_host    = "tick.example.com"
  trigger_host     = "trigger.example.com"
  worker_host      = "uptime.example.com"
  tick_probe_token = "fixture-probe-token-not-a-credential"
}

run "bootstrap_drafts" {
  command = plan

  assert {
    condition = (
      one(fastly_service_vcl.trigger.healthcheck).check_interval == 15000 &&
      one(fastly_service_vcl.trigger.healthcheck).timeout == 5000 &&
      one(fastly_service_compute.receiver.backend).first_byte_timeout == 1000
    )
    error_message = "The default receiver and trigger must preserve the shipped timing."
  }
  assert {
    condition     = !fastly_service_compute.receiver.activate && !fastly_service_vcl.trigger.activate
    error_message = "Bootstrap must leave both service versions inactive."
  }
  assert {
    condition     = length(fastly_service_compute.receiver.package) == 0
    error_message = "Bootstrap must not upload a package unless one is supplied."
  }
}

run "bootstrap_origin_associations" {
  command = plan
  override_resource {
    target          = fastly_service_compute.receiver
    override_during = plan
    values          = { id = "AAAAAAAAAAAAAAAAAAAAAA" }
  }
  override_resource {
    target          = fastly_service_vcl.trigger
    override_during = plan
    values          = { id = "BBBBBBBBBBBBBBBBBBBBBB" }
  }
  assert {
    condition = (
      length(fastly_service_compute.receiver.domain) == 0 && length(fastly_service_vcl.trigger.domain) == 0 &&
      fastly_domain.receiver.fqdn == var.receiver_host && fastly_domain.receiver.service_id == fastly_service_compute.receiver.id &&
      fastly_domain.trigger.fqdn == var.trigger_host && fastly_domain.trigger.service_id == fastly_service_vcl.trigger.id
    )
    error_message = "Each hostname must have a versionless association with its own service."
  }
}

run "receiver_activation_requires_package" {
  command = plan
  variables {
    activate_receiver = true
  }
  expect_failures = [fastly_service_compute.receiver]
}

run "trigger_requires_receiver_activation" {
  command = plan
  variables {
    activate_trigger = true
  }
  expect_failures = [fastly_service_vcl.trigger]
}

run "trigger_cannot_probe_itself" {
  command = plan
  variables {
    trigger_host = "tick.example.com"
  }
  expect_failures = [fastly_service_vcl.trigger]
}

run "worker_cannot_call_receiver" {
  command = plan
  variables {
    worker_host = "tick.example.com"
  }
  expect_failures = [fastly_service_compute.receiver]
}

run "reject_weak_probe_token" {
  command = plan
  variables {
    tick_probe_token = "short"
  }
  expect_failures = [var.tick_probe_token]
}

run "five_second_drafts" {
  command = plan
  variables {
    timing_profile = "five-second"
  }
  assert {
    condition = (
      one(fastly_service_vcl.trigger.healthcheck).check_interval == 5000 &&
      one(fastly_service_vcl.trigger.healthcheck).timeout == 4500 &&
      one(fastly_service_vcl.trigger.backend).healthcheck == "tick_probe" &&
      one(fastly_service_vcl.trigger.backend).first_byte_timeout == 4500 &&
      one(fastly_service_vcl.trigger.backend).between_bytes_timeout == 4500 &&
      one(fastly_service_compute.receiver.backend).first_byte_timeout == 3000 &&
      one(fastly_service_compute.receiver.backend).between_bytes_timeout == 3000
    )
    error_message = "The probe, receiver backend and worker backend must match the five-second profile."
  }
}

run "digest_without_package" {
  command = plan
  variables {
    receiver_package_sha256 = sha256("missing package")
  }
  expect_failures = [fastly_service_compute.receiver]
}

run "direct_worker_compatibility" {
  command = plan
  assert {
    condition = (
      one(fastly_service_compute.receiver.backend).address == var.worker_host &&
      one(fastly_service_compute.receiver.backend).override_host == var.worker_host &&
      length(fastly_service_vcl.trigger.snippet) == 0 &&
      one(fastly_service_vcl.trigger.backend).address == var.receiver_host
    )
    error_message = "Existing direct-worker deployments must retain their topology."
  }
}

run "shared_entry_five_second" {
  # A multi-backend set includes computed fields. Resolve them in mock state only.
  command = apply
  # Keep resource_link set identities stable across the mock plan and apply.
  override_resource {
    target          = fastly_kvstore.tick_state
    override_during = plan
    values          = { id = "cccccccccccccccccccccc" }
  }
  override_resource {
    target          = fastly_secretstore.tick_secrets
    override_during = plan
    values          = { id = "dddddddddddddddddddddd" }
  }
  override_resource {
    target          = fastly_service_compute.receiver
    override_during = plan
    values          = { id = "AAAAAAAAAAAAAAAAAAAAAA" }
  }
  override_resource {
    target          = fastly_service_vcl.trigger
    override_during = plan
    values          = { id = "BBBBBBBBBBBBBBBBBBBBBB" }
  }
  variables {
    shared_entry   = true
    timing_profile = "five-second"
  }
  assert {
    condition = (
      one(fastly_service_compute.receiver.backend).name == "uptime" &&
      one(fastly_service_compute.receiver.backend).address == var.trigger_host &&
      one(fastly_service_compute.receiver.backend).ssl_cert_hostname == var.trigger_host &&
      one(fastly_service_compute.receiver.backend).ssl_sni_hostname == var.trigger_host &&
      one(fastly_service_compute.receiver.backend).override_host == var.trigger_host &&
      one(fastly_service_vcl.trigger.healthcheck).host == var.receiver_host &&
      one(fastly_service_vcl.trigger.healthcheck).check_interval == 5000
    )
    error_message = "Worker traffic must reach the VCL service that checks the direct receiver."
  }
  assert {
    condition = (
      length(fastly_service_vcl.trigger.backend) == 2 &&
      length([for b in fastly_service_vcl.trigger.backend : b.name if b.name == "tick_receiver" && b.address == var.receiver_host && b.healthcheck == "tick_probe"]) == 1 &&
      length([for b in fastly_service_vcl.trigger.backend : b.name if b.name == "tick_worker" && b.address == var.worker_host &&
        b.ssl_check_cert && b.ssl_cert_hostname == var.worker_host && b.ssl_sni_hostname == var.worker_host &&
        b.override_host == var.worker_host && b.first_byte_timeout == 3000 && b.healthcheck != "tick_probe"
      ]) == 1
    )
    error_message = "Only the receiver gets health checks. The worker must terminate the route at its own TLS origin."
  }
  assert {
    condition = (
      length(fastly_service_vcl.trigger.snippet) == 2 &&
      length([for s in fastly_service_vcl.trigger.snippet : s.name if s.type == "recv" &&
        strcontains(s.content, "req.http.host != \"trigger.example.com\"") &&
        strcontains(s.content, "req.method == \"POST\" && req.url == \"/__tick/run\"") &&
        strcontains(s.content, "unset req.http.x-tick-probe-token;") &&
        strcontains(s.content, "set req.backend = F_tick_worker;") &&
        strcontains(s.content, "unset req.http.Authorization;") &&
        strcontains(s.content, "set req.backend = F_tick_receiver;") &&
        !strcontains(s.content, "/__tick/probe") && endswith(trimspace(s.content), "error 404;")
      ]) == 1 &&
      length([for s in fastly_service_vcl.trigger.snippet : s.name if s.type == "error" && strcontains(s.content, "set obj.status = 200;")]) == 1
    )
    error_message = "The shared entry must isolate credentials, pass approved routes, warm locally and deny other requests."
  }
}

run "shared_entry_cannot_loop_to_worker" {
  command = plan
  variables {
    shared_entry = true
    trigger_host = "uptime.example.com"
  }
  expect_failures = [fastly_service_vcl.trigger]
}
