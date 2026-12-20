/** Generated from OpenAPI. Do not edit; run buddy generate:openapi. */

export interface paths {
  "/.well-known/jwks.json": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "keys"?: Array<Record<string, unknown>> } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/.well-known/openid-configuration": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/.well-known/reviewos-step-keys.json": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "keys"?: Array<Record<string, unknown>> } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/_pages/*": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/actions/{host}/{owner}/{repository}/git-upload-pack": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "host": string; "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/actions/{host}/{owner}/{repository}/info/refs": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "host": string; "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/audit": {
    get: {
    parameters: {
      query?: { "organization_id"?: number; "actor_id"?: number; "owner"?: string; "repo"?: string; "action"?: string; "since"?: string; "until"?: string; "limit"?: number; "before"?: number; "format"?: "json" | "jsonl" }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/auth/atproto": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "identifier": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/auth/atproto/callback": {
    get: {
    parameters: {
      query?: { "state"?: string; "code"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/auth/login": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "code"?: string; "email"?: string; "next"?: string; "passkey"?: string; "password"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/auth/logout": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/auth/password/reset": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "email"?: string; "operation"?: string; "password"?: string; "token"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/auth/register": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "email"?: string; "handle"?: string; "name"?: string; "next"?: string; "password"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/auth/sso": {
    get: {
    parameters: {
      query?: { "code"?: string; "next"?: string; "state"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/auth/verify": {
    get: {
    parameters: {
      query?: { "id"?: number; "token"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/auth/verify/resend": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "id"?: number; "token"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/auth/{provider}": {
    get: {
    parameters: {
      query?: { "next"?: string }
      header?: never
      path: { "provider": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/auth/{provider}/callback": {
    get: {
    parameters: {
      query?: { "code"?: string; "state"?: string; "error"?: string }
      header?: never
      path: { "provider": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "provider": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "code"?: string; "state"?: string; "error"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/cli/login/approve": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "challenge": string; "state": string; "device"?: string; "port"?: string; "decision"?: "approve" | "deny" } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "303": { content: never }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/cli/login/token": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "code": string; "verifier": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/discover": {
    get: {
    parameters: {
      query?: { "before"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "entries"?: Array<Record<string, unknown>>; "cursor"?: number } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/explore": {
    get: {
    parameters: {
      query?: { "topic"?: string; "language"?: string; "days"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/featured": {
    get: {
    parameters: {
      query?: { "limit"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/feed": {
    get: {
    parameters: {
      query?: { "before"?: unknown }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/gh/repos/{owner}/{repo}/issues/{number}/comments": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repo": string; "number": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "resource"?: string; "sha"?: string; "number"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: never }
      "401": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/gh/repos/{owner}/{repo}/statuses/{sha}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repo": string; "sha": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "resource"?: string; "sha"?: string; "number"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: never }
      "401": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/gh/repos/{owner}/{repo}/{resource}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repo": string; "resource": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "resource"?: string; "sha"?: string; "number"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: never }
      "401": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/health": {
    get: {
    parameters: {
      query?: { "quick"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/insight": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "days"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "window"?: { "days"?: number; "from"?: string; "to"?: string }; "overall"?: { "workflow"?: string; "path"?: string; "runs"?: number; "success_rate"?: number | null; "p50_ms"?: number | null; "p95_ms"?: number | null; "retry_rate"?: number | null; "samples"?: number }; "workflows"?: Array<{ "workflow"?: string; "path"?: string; "runs"?: number; "success_rate"?: number | null; "p50_ms"?: number | null; "p95_ms"?: number | null; "retry_rate"?: number | null; "samples"?: number }>; "failures_by_job"?: Array<{ "name"?: string; "failures"?: number; "runs"?: number }>; "wait"?: Array<{ "queue"?: string; "pool"?: string; "samples"?: number; "p50_ms"?: number | null; "p95_ms"?: number | null }>; "runners"?: Array<{ "runner"?: string; "busy_ms"?: number; "utilization"?: number; "idle_ms"?: number }>; "cost"?: { "repositories"?: Array<Record<string, unknown>>; "owners"?: Array<Record<string, unknown>>; "queues"?: Array<Record<string, unknown>> }; "flaky"?: { "runs_failed_by_known_flaky"?: number; "failed_runs"?: number; "share"?: number | null } } } }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/instance/admin": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "operation"?: "stats" | "users" | "repositories" | "queue" | "promote" | "demote" | "retry-job" | "deprovision"; "handle"?: string; "search"?: string; "id"?: number; "limit"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/instance/fleet": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "operation"?: "list" | "create-pool" | "create-queue" | "pause-queue" | "resume-queue" | "require-signatures" | "attach-plugin" | "detach-plugin" | "plugin-policy" | "assign-repository" | "unassign-repository" | "assign-runner" | "stop-runner" | "create-runner" | "create-token" | "revoke-token" | "add-maintainer" | "remove-maintainer" | "set-secret" | "unset-secret" | "list-secrets"; "name"?: string; "slug"?: string; "labels"?: string; "reason"?: string; "pool"?: number; "queue"?: number; "runner"?: number; "repository"?: number; "force"?: boolean; "required"?: boolean; "plugin"?: string; "allowlist"?: string; "capabilities"?: string; "pinned"?: boolean; "token"?: number; "expires"?: string; "user"?: number; "key"?: string; "value"?: string } } }
    responses: {
      "200": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/instance/settings": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "key"?: string; "value"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/mcp": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/metrics": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/mirrors/sync": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/mirrors/webhook": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/notification-deliveries": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "data": Array<{ "id": number; "channel": "email" | "sms" | "chat" | "database" | "push" | "broadcast"; "recipient": string; "subject"?: string; "body": string; "status": "pending" | "sent" | "delivered" | "failed" | "skipped"; "error"?: string; "metadata"?: string; "sent_at"?: unknown; "created_at"?: string; "updated_at"?: string }> } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/notification-deliveries/bulk-delete": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/notification-deliveries/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "data": { "id": number; "channel": "email" | "sms" | "chat" | "database" | "push" | "broadcast"; "recipient": string; "subject"?: string; "body": string; "status": "pending" | "sent" | "delivered" | "failed" | "skipped"; "error"?: string; "metadata"?: string; "sent_at"?: unknown; "created_at"?: string; "updated_at"?: string } } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "data": { "id": number; "channel": "email" | "sms" | "chat" | "database" | "push" | "broadcast"; "recipient": string; "subject"?: string; "body": string; "status": "pending" | "sent" | "delivered" | "failed" | "skipped"; "error"?: string; "metadata"?: string; "sent_at"?: unknown; "created_at"?: string; "updated_at"?: string } } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/notifications": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "data": Array<{ "id": number; "uuid": string; "type": string; "data": string; "read_at"?: unknown; "created_at"?: string; "updated_at"?: string }> } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "201": { content: { "application/json": { "data": { "id": number; "uuid": string; "type": string; "data": string; "read_at"?: unknown; "created_at"?: string; "updated_at"?: string } } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/notifications/bulk-delete": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/notifications/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "data": { "id": number; "uuid": string; "type": string; "data": string; "read_at"?: unknown; "created_at"?: string; "updated_at"?: string } } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "data": { "id": number; "uuid": string; "type": string; "data": string; "read_at"?: unknown; "created_at"?: string; "updated_at"?: string } } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "data": { "id": number; "uuid": string; "type": string; "data": string; "read_at"?: unknown; "created_at"?: string; "updated_at"?: string } } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "data": { "id": number; "uuid": string; "type": string; "data": string; "read_at"?: unknown; "created_at"?: string; "updated_at"?: string } } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/og": {
    get: {
    parameters: {
      query?: { "path"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/openapi.json": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/operations/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/operations/{id}/cancel": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orgs": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "handle"?: string; "organization_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "billing_email"?: string; "description"?: string; "handle"?: string; "name"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete: {
    parameters: {
      query?: { "confirm"?: string; "organization_id"?: unknown }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orgs/delete": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "confirm"?: string; "organization_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orgs/machine-accounts": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "handle"?: string; "name"?: string; "organization_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orgs/members": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "handle"?: string; "organization_id"?: unknown; "role"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete: {
    parameters: {
      query?: { "organization_id"?: unknown; "user_id"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orgs/members/accept": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "operation"?: string; "organization_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orgs/members/remove": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "organization_id"?: unknown; "user_id"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orgs/members/role": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "organization_id"?: unknown; "role"?: string; "user_id"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "organization_id"?: unknown; "role"?: string; "user_id"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orgs/members/visibility": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "organization_id"?: unknown; "visibility": "public" | "private" } } }
    responses: {
      "200": { content: never }
      "303": { content: never }
      "401": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orgs/teams": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "description"?: string; "name"?: string; "operation"?: string; "organization_id"?: unknown; "parent_team_id"?: unknown; "slug"?: string; "team_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orgs/teams/members": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "operation"?: string; "role"?: string; "team_id"?: unknown; "user_id"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orgs/tokens": {
    get: {
    parameters: {
      query?: { "organization_id"?: unknown }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orgs/update": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "handle"?: string; "organization_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/owners": {
    get: {
    parameters: {
      query: { "owner": string; "q"?: string; "page"?: number; "per_page"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/releases": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "data": Array<{ "id": number; "uuid": string; "version"?: string; "type"?: string; "status"?: string; "notes"?: string; "downloads"?: number; "author"?: string; "repository_id"?: number; "user_id"?: number; "tag_name"?: string; "target_sha"?: string; "name"?: string; "is_prerelease"?: boolean; "published_at"?: string; "external_id": string; "created_at"?: string; "updated_at"?: string }> } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/releases/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "data": { "id": number; "uuid": string; "version"?: string; "type"?: string; "status"?: string; "notes"?: string; "downloads"?: number; "author"?: string; "repository_id"?: number; "user_id"?: number; "tag_name"?: string; "target_sha"?: string; "name"?: string; "is_prerelease"?: boolean; "published_at"?: string; "external_id": string; "created_at"?: string; "updated_at"?: string } } } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "allow_merge_commit"?: unknown; "allow_rebase_merge"?: unknown; "allow_squash_merge"?: unknown; "default_branch"?: string; "default_merge_strategy"?: string; "delete_branch_on_merge"?: unknown; "description"?: string; "homepage"?: string; "is_archived"?: unknown; "is_template"?: unknown; "name"?: string; "visibility"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "default_branch"?: string; "description"?: string; "gitignore"?: string; "host"?: string; "license"?: string; "license_holder"?: string; "name"?: string; "readme"?: unknown; "visibility"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete: {
    parameters: {
      query: { "owner": string; "repo"?: string; "repository"?: string; "confirm"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/archive": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "format"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/attachments": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/badge": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "workflow"?: string; "branch"?: string; "label"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: never }
      "304": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/blame": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "limit"?: number; "path"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/blob": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "path"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/blob/rows": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "count"?: number; "from"?: unknown; "path"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/branches": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/checks": {
    get: {
    parameters: {
      query: { "owner": string; "repository"?: string; "sha"?: string; "number"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "sha"?: string; "state"?: "success" | "failure" | "pending" | "neutral"; "counts"?: Record<string, unknown>; "statuses"?: Array<Record<string, unknown>>; "check_runs"?: Array<Record<string, unknown>> } } }
      "401": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repository"?: string; "sha": string; "kind"?: "status" | "check_run" } } }
    responses: {
      "200": { content: { "application/json": { "id"?: number; "name"?: string; "status"?: "queued" | "in_progress" | "completed"; "conclusion"?: string | null; "ignored"?: string } } }
      "201": { content: { "application/json": { "id"?: number; "name"?: string; "context"?: string; "status"?: string; "state"?: string; "conclusion"?: string | null } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/collaborators": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "handle"?: string; "operation"?: string; "permission"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/commit": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "ref"?: string; "sha"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/commits": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "before"?: string; "limit"?: number; "path"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/compare": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "base"?: string; "head"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/coverage": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "sha": string; "lcov"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "413": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/delete": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "confirm"?: string } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/deploy-keys": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "can_write"?: string; "id"?: number; "key"?: string; "operation"?: string; "title"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/deployments": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "operation"?: "list" | "create" | "update" | "deactivate" | "rollback" | "history" | "health" | "hold" | "resume"; "environment"?: string; "sha"?: string; "ref"?: string; "url"?: string; "state"?: "in_progress" | "active" | "failed" | "inactive"; "description"?: string; "stages"?: string; "health"?: string; "pull_request"?: number; "run"?: number; "reason"?: string; "id"?: number; "limit"?: number } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/dispatches": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "event_type"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: { "application/json": { "event_type"?: string; "created"?: Array<number>; "note"?: string } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/environments": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "operation"?: "list" | "create" | "update" | "delete" | "add-reviewer" | "remove-reviewer"; "name"?: string; "wait_minutes"?: number; "require_checks"?: boolean; "branches"?: string; "description"?: string; "reviewer"?: string } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/forks": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "to"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: never }
      "401": { content: never }
      "404": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/issues": {
    get: {
    parameters: {
      query: { "owner": string; "repo"?: string; "repository"?: string; "state"?: "open" | "closed" | "all"; "sort"?: "created" | "updated" | "comments"; "direction"?: "asc" | "desc"; "labels"?: string; "label"?: string; "assignee"?: string; "author"?: string; "milestone"?: string; "q"?: string; "search"?: string; "limit"?: number; "cursor"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "body"?: string; "title"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "title": string; "body"?: string; "labels"?: unknown; "milestone_id"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: never }
      "401": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/issues/assignees": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "number": number; "assignees"?: Array<unknown> } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/issues/bulk": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "label"?: string; "milestone_id"?: number; "numbers"?: string; "operation"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/issues/comments": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "body"?: string; "comment_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "number": number; "body": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "comment_id"?: unknown }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/issues/labels": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "number": number; "labels"?: Array<unknown> } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/issues/lock": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "number": number; "locked"?: boolean } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/issues/milestone": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "milestone"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/issues/reactions": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "comment_id"?: unknown; "content"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/issues/state": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "reason"?: string; "state"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/issues/tasks": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "checked"?: string; "comment_id"?: unknown; "expected"?: string; "index"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/labels": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "color"?: string; "description"?: string; "id"?: number; "name"?: string; "operation"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/media": {
    get: {
    parameters: {
      query: { "owner": string; "repo"?: string; "repository"?: string; "ref"?: string; "path": string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: never }
      "404": { content: never }
      "413": { content: never }
      "422": { content: never }
      "500": { content: never }
      "503": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/milestones": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "description"?: string; "due_on"?: string; "id"?: number; "operation"?: string; "title"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pages": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "operation"?: "show" | "update"; "enabled"?: boolean; "source_branch"?: string; "domain"?: string; "visibility"?: "public" | "repository" } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/protected-branches": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "operation"?: string; "pattern"?: string; "allow_deletion"?: unknown; "allow_force_push"?: unknown; "dismiss_stale_reviews"?: unknown; "require_conversation_resolution"?: unknown; "require_human_approval_for_agents"?: unknown; "require_linear_history"?: unknown; "required_approvals"?: unknown; "required_checks"?: unknown; "require_up_to_date"?: unknown; "enforce_admins"?: unknown; "push_restrictions"?: unknown; "push_restrictions_users"?: unknown; "push_restrictions_teams"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "state"?: "open" | "closed" | "merged" | "all"; "author"?: string; "base"?: string; "per_page"?: number; "cursor"?: string; "fields"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "title": string; "head": string; "base"?: string; "body"?: string; "draft"?: boolean } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: never }
      "401": { content: never }
      "404": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/auto-merge": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "strategy"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/auto-merge/disarm": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/comments": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "path"?: string; "line"?: number; "side"?: "left" | "right"; "start_line"?: number; "body"?: string; "thread_id"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/diff/blame": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number; "line"?: number; "path"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/diff/conflicts": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/diff/context": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number; "from"?: unknown; "layout"?: string; "offset"?: unknown; "path"?: string; "to"?: unknown }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/diff/interdiff": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number; "path"?: string; "since"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/diff/manifest": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number; "highlight"?: string; "layout"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/diff/rows": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number; "from"?: string; "highlight"?: string; "layout"?: string; "open"?: string; "to"?: unknown }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/diff/structured": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number; "path"?: string; "per_page"?: number; "offset"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/last-look": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/live": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/merge": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "number": number; "strategy"?: "merge" | "squash" | "rebase"; "subject"?: string; "body_text"?: string } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/merge-stack": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "strategy"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/mergeability": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "force"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/restore-branch": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/review-requests": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "number": number; "reviewer_id": number; "reviewer_type"?: "user" | "team" } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/review-state": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/review-state/draft": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/review-state/since": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number; "since"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/review-state/stale": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/review-state/viewed": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "path"?: string; "viewed"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/reviews": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "state"?: "approved" | "changes_requested" | "commented"; "body"?: string; "comments"?: Array<unknown> } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/reviews/dismiss": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "reason"?: string; "review_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/show": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number; "fields"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/stack": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/state": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "state"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/suggested-reviewers": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/pulls/threads": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "resolved"?: unknown; "thread_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "resolved"?: unknown; "thread_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/raw": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "inline"?: string; "path"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/releases": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "body"?: string; "is_draft"?: unknown; "is_prerelease"?: string; "name"?: string; "operation"?: string; "tag_name"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/releases/assets": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "name"?: string; "ref"?: string; "tag_name"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "tag_name"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/repair-settings": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "operation"?: string; "enabled"?: boolean; "forbidden_paths"?: string; "steps"?: string; "max_attempts"?: number; "max_minutes"?: number; "max_cost"?: number } } }
    responses: {
      "200": { content: { "application/json": { "repair"?: { "enabled"?: boolean; "forbidden_paths"?: Array<string>; "steps"?: Array<string>; "max_attempts"?: number; "max_minutes"?: number; "max_cost"?: number }; "defaults"?: Record<string, unknown> } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/search": {
    get: {
    parameters: {
      query: { "owner": string; "repository"?: string; "q": string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/secrets": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "operation"?: "list" | "set" | "unset"; "scope"?: "instance" | "owner" | "repository" | "environment"; "reference"?: string; "environment"?: string; "key"?: string; "value"?: string } } }
    responses: {
      "200": { content: { "application/json": { "secrets"?: Array<{ "key"?: string; "scope"?: string; "updated_at"?: string | null }> } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/settings": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "allow_merge_commit"?: unknown; "allow_rebase_merge"?: unknown; "allow_squash_merge"?: unknown; "default_branch"?: string; "default_merge_strategy"?: string; "delete_branch_on_merge"?: unknown; "description"?: string; "homepage"?: string; "is_archived"?: unknown; "is_template"?: unknown; "name"?: string; "visibility"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/stars": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string } } }
    responses: {
      "200": { content: never }
      "302": { content: never }
      "401": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/tags": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/teams": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "operation"?: string; "permission"?: string; "team_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/tests": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "view"?: "suites" | "runs" | "executions" | "states"; "suite"?: string; "branch"?: string; "run"?: number; "test"?: number; "state"?: string; "limit"?: number; "cursor"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "suites"?: Array<Record<string, unknown>>; "runs"?: Array<Record<string, unknown>>; "executions"?: Array<Record<string, unknown>>; "states"?: Array<Record<string, unknown>>; "next"?: number | null } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/tests/ingest": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "suite"?: string; "sha"?: string; "branch"?: string; "key"?: string; "format"?: "junit" | "json"; "report"?: string } } }
    responses: {
      "200": { content: { "application/json": { "run"?: number; "verdict"?: string; "duplicate"?: boolean; "counts"?: { "passed"?: number; "failed"?: number; "skipped"?: number; "muted_failures"?: number }; "newly_flaky"?: Array<string> } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/tests/manage": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "operation"?: "list" | "flaky" | "quarantined" | "mute" | "skip" | "enable" | "own" | "history"; "suite"?: string; "test"?: number; "reason"?: string; "review"?: string; "who"?: string; "limit"?: number } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/tests/monitors": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "operation"?: "list" | "create" | "update" | "delete" | "evaluate"; "monitor"?: number; "suite"?: string; "condition"?: "flaky" | "fail_rate" | "duration"; "threshold"?: number; "window_days"?: number; "enabled"?: boolean } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/tests/split": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "suite"?: string; "nodes"?: number; "index"?: number } } }
    responses: {
      "200": { content: { "application/json": { "items"?: Array<string>; "estimated_ms"?: number; "unknown"?: number; "note"?: string | null } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/topics": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "topics"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "topics"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/transfer": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "to"?: string; "new_owner"?: string } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/tree": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "path"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/variables": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "operation"?: "list" | "set" | "unset"; "scope"?: "instance" | "owner" | "repository"; "key"?: string; "value"?: string } } }
    responses: {
      "200": { content: { "application/json": { "variables"?: Array<{ "key"?: string; "value"?: string; "scope"?: string; "from"?: string; "shadowed"?: Array<Record<string, unknown>> }> } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/watches": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "subscription"?: "all" | "participating" | "ignore" | "none" } } }
    responses: {
      "200": { content: never }
      "302": { content: never }
      "401": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "subscription"?: "all" | "participating" | "ignore" | "none" } } }
    responses: {
      "200": { content: never }
      "302": { content: never }
      "401": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/webhooks": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "owner": string; "repo"?: string; "repository"?: string; "operation"?: "create" | "update" | "delete" | "deliveries"; "id"?: number; "url"?: string; "secret"?: string; "rotate_secret"?: boolean; "content_type"?: string; "active"?: boolean; "limit"?: number; "events"?: unknown } } }
    responses: {
      "200": { content: never }
      "201": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/webhooks/redeliver": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "delivery_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-metrics": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "workflow"?: number; "days"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "window"?: { "days"?: number; "since"?: string }; "runs"?: Record<string, unknown>; "jobs"?: Record<string, unknown>; "steps"?: Array<Record<string, unknown>>; "cache"?: Record<string, unknown> } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-notifications": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "operation"?: "list" | "add" | "remove"; "user"?: string; "workflow"?: string; "branch"?: string; "job"?: string; "condition"?: "failure" | "success" | "recovery" | "always"; "id"?: number } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "state"?: string; "branch"?: string; "sha"?: string; "workflow"?: number; "per_page"?: number; "cursor"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "workflow_runs"?: Array<Record<string, unknown>>; "next"?: string | null } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs/approve": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "job"?: unknown } } }
    responses: {
      "200": { content: { "application/json": { "job"?: { "job_id"?: string; "state"?: string }; "run"?: { "number"?: number; "state"?: string }; "outputs"?: Record<string, unknown> } } }
      "303": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs/approve-fork": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "decision"?: string } } }
    responses: {
      "200": { content: { "application/json": { "run"?: { "number"?: number; "state"?: string; "approval_state"?: string; "trusted"?: boolean }; "note"?: string } } }
      "303": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs/artifact": {
    get: {
    parameters: {
      query: { "owner"?: string; "repo"?: string; "id": number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: never }
      "401": { content: never }
      "404": { content: never }
      "410": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs/artifacts": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number; "q"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "artifacts"?: Array<Record<string, unknown>>; "total_bytes"?: number } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs/artifacts/archive": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "410": { content: never }
      "413": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs/cancel": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "reason"?: string } } }
    responses: {
      "200": { content: { "application/json": { "workflow_run"?: { "number"?: number; "state"?: string }; "cancelled"?: boolean; "reason"?: string } } }
      "303": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs/cancel-job": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "job"?: string; "reason"?: string } } }
    responses: {
      "200": { content: { "application/json": { "job"?: { "job_id"?: string; "state"?: string }; "run_state"?: string; "cancelled"?: boolean } } }
      "303": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs/event": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "event"?: string; "payload"?: string; "key"?: string } } }
    responses: {
      "200": { content: { "application/json": { "event"?: string; "duplicate"?: boolean; "delivered"?: number } } }
      "303": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs/log": {
    get: {
    parameters: {
      query: { "owner"?: string; "repo"?: string; "job": number; "after"?: number; "attempt"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "chunks"?: Array<Record<string, unknown>>; "cursor"?: number; "state"?: string; "complete"?: boolean; "attempt"?: number } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs/log-image": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number; "artifact"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: never }
      "404": { content: never }
      "410": { content: never }
      "415": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs/pause": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "action"?: string } } }
    responses: {
      "200": { content: { "application/json": { "workflow_run"?: { "number"?: number; "state"?: string }; "changed"?: boolean } } }
      "303": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs/rerun": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "number"?: number; "scope"?: string; "job"?: string; "step"?: string } } }
    responses: {
      "200": { content: { "application/json": { "workflow_run"?: { "number"?: number; "state"?: string; "attempt"?: number }; "jobs"?: number; "reused"?: number; "reason"?: string } } }
      "303": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-runs/show": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "number"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "workflow_run"?: Record<string, unknown> } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflow-templates": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "operation"?: "list" | "publish" | "remove" | "apply"; "slug"?: string; "name"?: string; "description"?: string; "path"?: string; "source"?: string; "template"?: number; "branch"?: string; "overwrite"?: boolean } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflows": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "state"?: string; "per_page"?: number; "cursor"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "workflows"?: Array<Record<string, unknown>>; "next"?: string | null } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflows/dispatch": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "workflow"?: string; "ref"?: string; "key"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: { "application/json": { "workflow_run"?: { "number"?: number; "state"?: string; "event"?: string; "inputs"?: Record<string, unknown>; "request_id"?: string } } } }
      "303": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflows/manage": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "owner"?: string; "repo"?: string; "workflow"?: string; "operation"?: "enable" | "disable"; "reason"?: string } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/workflows/show": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "workflow"?: string; "version"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { "workflow"?: Record<string, unknown>; "versions"?: Array<Record<string, unknown>>; "version"?: Record<string, unknown> } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/projects": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody: { content: { "application/json": { "title": string; "description"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/projects/{project}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "project": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "project": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "title"?: string; "description"?: string; "state"?: string; "revision"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/projects/{project}/columns": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "project": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "title"?: string; "operation"?: string; "column_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/projects/{project}/items": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "project": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "number"?: unknown; "column_id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/projects/{project}/items/{item}/move": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "project": string; "item": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "column_id"?: unknown; "before_item_id"?: unknown; "revision"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/projects/{project}/items/{item}/remove": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "project": string; "item": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "revision"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/registry": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/registry/packages/{scope}/{package}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "scope": string; "package": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/registry/packages/{scope}/{package}/{version}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "scope": string; "package": string; "version": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/registry/packages/{scope}/{package}/{version}/tarball": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "scope": string; "package": string; "version": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/registry/publish": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "metadata"?: unknown; "name"?: string; "version"?: string; "description"?: string; "license"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/wiki": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody: { content: { "application/json": { "title": string; "slug"?: string; "body"?: string; "summary"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/wiki-preview": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "body"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/wiki/{slug}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "slug": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "slug": string }
      cookie?: never
    }
    requestBody: { content: { "application/json": { "title": string; "body"?: string; "revision"?: unknown; "summary"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/repos/{owner}/{repository}/wiki/{slug}/delete": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "slug": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "revision"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/reviews/queue": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/annotations": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "summary"?: string; "context"?: string; "append"?: boolean } } }
    responses: {
      "200": { content: { "application/json": { "recorded"?: number; "check_run"?: number } } }
      "401": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/artifacts": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: { "application/json": { "id"?: number; "name"?: string; "digest"?: string; "size_bytes"?: number; "expires_at"?: string; "duplicate"?: boolean } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "409": { content: never }
      "413": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/artifacts/fetch": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "name"?: string; "job_id"?: number } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "404": { content: never }
      "409": { content: never }
      "410": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/caches": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: { "application/json": { "scope"?: string; "duplicate"?: boolean } } }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "413": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/caches/restore": {
    get: {
    parameters: {
      query?: { "key"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: never }
      "204": { content: never }
      "401": { content: never }
      "404": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/claim": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "accept_work"?: boolean; "hold_reason"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/download": {
    get: {
    parameters: {
      query?: { "target"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/heartbeat": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "steps"?: Array<unknown> } } }
    responses: {
      "200": { content: { "application/json": { "lease_expires_at"?: string; "steps_recorded"?: number } } }
      "401": { content: never }
      "409": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/logs": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "sequence": number; "content"?: string; "stream"?: "stdout" | "stderr" } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/metadata": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "action"?: string; "key"?: string; "value"?: string; "if_version"?: number } } }
    responses: {
      "200": { content: { "application/json": { "entry"?: { "key"?: string; "value"?: string; "version"?: number } | null; "entries"?: Array<Record<string, unknown>> } } }
      "401": { content: never }
      "409": { content: never }
      "413": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/oidc": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "audience"?: string } } }
    responses: {
      "200": { content: { "application/json": { "value"?: string; "expires_in"?: number; "claims"?: Record<string, unknown> } } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/orchestrator": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "sequence": number; "kind"?: string; "name"?: string } } }
    responses: {
      "200": { content: { "application/json": { "decision"?: string; "result"?: unknown; "entry_id"?: number; "reason"?: string; "wake_at"?: string } } }
      "401": { content: never }
      "404": { content: never }
      "409": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/orchestrator/result": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "entry_id": number } } }
    responses: {
      "200": { content: { "application/json": { "recorded"?: boolean } } }
      "401": { content: never }
      "404": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/register": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "name"?: string; "labels"?: string; "tags"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: { "application/json": { "runner"?: { "id"?: number; "name"?: string; "token"?: string; "queue"?: string } } } }
      "401": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/report": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "state"?: "succeeded" | "failed" | "cancelled"; "error"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/split": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "suite"?: string; "nodes"?: number; "index"?: number } } }
    responses: {
      "200": { content: { "application/json": { "items"?: Array<string>; "estimated_ms"?: number; "unknown"?: number; "note"?: string | null } } }
      "401": { content: never }
      "409": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/upload": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "steps": string } } }
    responses: {
      "200": { content: { "application/json": { "added"?: Array<number>; "reason"?: string } } }
      "401": { content: never }
      "409": { content: never }
      "422": { content: never }
      "426": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/runner/workspaces/retirable": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "job_ids"?: Array<unknown> } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/search": {
    get: {
    parameters: {
      query?: { "q"?: string; "scope"?: "repositories" | "issues" | "pulls" | "users" | "code"; "page"?: number; "per_page"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/search/code": {
    get: {
    parameters: {
      query: { "q": string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/atproto": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "operation"?: "link" | "list" | "unlink"; "identifier"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/forge-credentials": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "operation"?: "connect" | "list" | "disconnect"; "host"?: string; "provider"?: "github" | "gitlab" | "gitea"; "token"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/gpg-keys": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "key"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete: {
    parameters: {
      query?: { "id"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/gpg-keys/delete": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "id"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/keys": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "key"?: string; "title"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete: {
    parameters: {
      query?: { "id"?: number }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/keys/delete": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "id"?: number } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/notifications": {
    get: {
    parameters: {
      query?: { "reason"?: string; "repository"?: string; "unread"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/notifications/mutes": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "duration"?: string; "muted"?: string; "subject_id"?: unknown; "subject_type"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/notifications/preferences": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "channel"?: string; "delivery"?: string; "event"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/notifications/push": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "auth"?: string; "endpoint"?: string; "operation"?: string; "p256dh"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/notifications/push/test": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/notifications/read": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "id"?: number; "ids"?: string; "mark_all"?: unknown; "reason"?: string; "repository"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/notifications/schedule": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "breaks_through"?: string; "days"?: unknown; "do_not_disturb_until"?: string; "ends_at"?: unknown; "starts_at"?: unknown; "timezone"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "breaks_through"?: string; "days"?: unknown; "do_not_disturb_until"?: string; "ends_at"?: unknown; "starts_at"?: unknown; "timezone"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/passkeys": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "operation"?: "list" | "options" | "register" | "remove"; "id"?: unknown; "credential"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/profile": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "handle"?: string; "website"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/sessions": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "operation"?: "list" | "revoke" | "revoke-others"; "id"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/tokens": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "name": string; "selection"?: "all" | "organization" | "selected"; "expires_at"?: string; "organization_id"?: number; "machine_account_id"?: number; "permissions"?: Array<unknown>; "repository_ids"?: unknown } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "201": { content: never }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete: {
    parameters: {
      query: { "id": number; "reason"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/tokens/revoke": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "id": number; "reason"?: string } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/tokens/rotate": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "id": number; "expires_at"?: string } } }
    responses: {
      "200": { content: never }
      "401": { content: never }
      "403": { content: never }
      "404": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/user/two-factor": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "operation"?: "status" | "begin" | "enable" | "disable" | "recovery-codes"; "code"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/view/manifest": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "kind"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/view/patch": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "kind"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/view/rows": {
    get: {
    parameters: {
      query?: { "owner"?: string; "repo"?: string; "kind"?: string; "ref"?: string }
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/atproto/client-metadata.json": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/attachments/{key}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "key": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/git/{owner}/{repository}/bundles/checkpoint": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/git/{owner}/{repository}/git-receive-pack": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/git/{owner}/{repository}/git-upload-pack": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/git/{owner}/{repository}/info/lfs/locks": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/git/{owner}/{repository}/info/lfs/locks/verify": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/git/{owner}/{repository}/info/lfs/locks/{id}/unlock": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/git/{owner}/{repository}/info/lfs/objects/batch": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/git/{owner}/{repository}/info/lfs/objects/{oid}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "oid": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "oid": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/git/{owner}/{repository}/info/lfs/verify": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/git/{owner}/{repository}/info/refs": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/internal/git/post-receive": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/internal/git/pre-receive": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/unsubscribe/{token}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "token": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "token"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/{owner}/{repository}/bundles/checkpoint": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/{owner}/{repository}/git-receive-pack": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/{owner}/{repository}/git-upload-pack": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/{owner}/{repository}/info/lfs/locks": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/{owner}/{repository}/info/lfs/locks/verify": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/{owner}/{repository}/info/lfs/locks/{id}/unlock": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/{owner}/{repository}/info/lfs/objects/batch": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/{owner}/{repository}/info/lfs/objects/{oid}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "oid": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string; "oid": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/{owner}/{repository}/info/lfs/verify": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/{owner}/{repository}/info/refs": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "repository": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
}

export interface components {
  schemas: {
    "Notification": { "id": number; "uuid": string; "type": string; "data": string; "read_at"?: unknown; "created_at"?: string; "updated_at"?: string }
    "NotificationDelivery": { "id": number; "channel": "email" | "sms" | "chat" | "database" | "push" | "broadcast"; "recipient": string; "subject"?: string; "body": string; "status": "pending" | "sent" | "delivered" | "failed" | "skipped"; "error"?: string; "metadata"?: string; "sent_at"?: unknown; "created_at"?: string; "updated_at"?: string }
    "Release": { "id": number; "uuid": string; "version"?: string; "type"?: string; "status"?: string; "notes"?: string; "downloads"?: number; "author"?: string; "repository_id"?: number; "user_id"?: number; "tag_name"?: string; "target_sha"?: string; "name"?: string; "is_prerelease"?: boolean; "published_at"?: string; "external_id": string; "created_at"?: string; "updated_at"?: string }
  }
  requestSchemas: {
    "Notification": { "id": number; "uuid": string; "type": string; "data": string; "read_at"?: unknown; "created_at"?: string; "updated_at"?: string }
    "NotificationDelivery": { "id": number; "channel": "email" | "sms" | "chat" | "database" | "push" | "broadcast"; "recipient": string; "subject"?: string; "body": string; "status": "pending" | "sent" | "delivered" | "failed" | "skipped"; "error"?: string; "metadata"?: string; "sent_at"?: unknown; "created_at"?: string; "updated_at"?: string }
    "Release": { "id": number; "uuid": string; "version"?: string; "type"?: string; "status"?: string; "notes"?: string; "downloads"?: number; "author"?: string; "repository_id"?: number; "user_id"?: number; "tag_name"?: string; "target_sha"?: string; "name"?: string; "is_prerelease"?: boolean; "published_at"?: string; "external_id": string; "created_at"?: string; "updated_at"?: string }
  }
}
