variable "name_prefix" {
  description = "Prefix for new services and stores; store-name changes require replacement."
  type        = string
  default     = "fastly-tick"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,39}$", var.name_prefix))
    error_message = "Use 1–40 lowercase letters, digits or hyphens, starting with a letter."
  }
}

variable "receiver_host" {
  description = "DNS hostname assigned to the Compute receiver, with working public TLS before trigger activation."
  type        = string

  validation {
    condition     = length(var.receiver_host) <= 253 && can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.receiver_host))
    error_message = "Use a lowercase DNS hostname without a scheme, path or port."
  }
}

variable "trigger_host" {
  description = "Distinct DNS hostname assigned to the dedicated VCL trigger."
  type        = string

  validation {
    condition     = length(var.trigger_host) <= 253 && can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.trigger_host))
    error_message = "Use a lowercase DNS hostname without a scheme, path or port."
  }
}

variable "shared_entry" {
  description = "Route worker dispatch through the VCL service that owns the receiver health check. Compile the receiver with trigger_host as its fetch destination."
  type        = bool
  default     = false
  nullable    = false
}

variable "worker_host" {
  description = "Direct origin of the existing worker, distinct from both the entry and the receiver."
  type        = string

  validation {
    condition     = length(var.worker_host) <= 253 && can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", var.worker_host))
    error_message = "Use a lowercase DNS hostname without a scheme, path or port."
  }
}

variable "tick_probe_token" {
  description = "Receiver TICK_PROBE_TOKEN, inserted into the trigger health check. Sensitive in plans but retained in state/service configuration."
  type        = string
  sensitive   = true

  validation {
    condition     = can(regex("^[!-~]{32,256}$", var.tick_probe_token))
    error_message = "Supply a dedicated 32–256 character printable ASCII token without whitespace."
  }
}

variable "receiver_package" {
  description = "Optional path to the reviewed Fastly .tar.gz package; null provisions the receiver without uploading code."
  type        = string
  default     = null

  validation {
    condition     = var.receiver_package == null ? true : can(regex("\\.tar\\.gz$", var.receiver_package)) && fileexists(var.receiver_package)
    error_message = "Use null or an existing Fastly .tar.gz package path, preferably absolute."
  }
}

variable "activate_receiver" {
  description = "Activate the receiver's reviewed package/configuration; default is an inactive draft."
  type        = bool
  default     = false
}

variable "activate_trigger" {
  description = "Activate the trigger only after the receiver's authenticated TLS smoke; default is an inactive draft."
  type        = bool
  default     = false
}

variable "timing_profile" {
  description = "Timing supported by the selected receiver build and worker registry."
  type        = string
  default     = "standard"
  validation {
    condition     = contains(["standard", "five-second"], var.timing_profile)
    error_message = "Choose standard or five-second."
  }
}

variable "receiver_package_sha256" {
  description = "Reviewed lowercase archive SHA-256. Required for package upload with the five-second profile."
  type        = string
  default     = null
  validation {
    condition     = var.receiver_package_sha256 == null ? true : can(regex("^[a-f0-9]{64}$", var.receiver_package_sha256))
    error_message = "Use the hexadecimal SHA-256 of the receiver package."
  }
}
