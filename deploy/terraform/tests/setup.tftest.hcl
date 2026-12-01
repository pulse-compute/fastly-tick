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
