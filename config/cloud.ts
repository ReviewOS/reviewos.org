import type { CloudConfig } from '@stacksjs/types'
import type { CloudConfig as TsCloudConfig } from '@stacksjs/ts-cloud'
import { boxes } from '../cloud/boxes'
import { servers } from '../cloud/servers'
import { objectStorageRuntimeEnvironment, reviewosObjectStorage } from '../cloud/object-storage'
import { deploymentHookSecret } from '../cloud/git-hooks'
import { env } from '@stacksjs/env'
import toolchain from './deps'

const BUN_VERSION = toolchain.dependencies?.bun
if (typeof BUN_VERSION !== 'string' || !/^\d+\.\d+\.\d+$/.test(BUN_VERSION))
  throw new Error('ReviewOS deployments require the exact Bun version declared in config/deps.ts')
const GIT_VERSION = toolchain.dependencies?.git
if (typeof GIT_VERSION !== 'string' || !/^\d+\.\d+\.\d+$/.test(GIT_VERSION))
  throw new Error('ReviewOS deployments require the exact Git version declared in config/deps.ts')
const LFS_VERSION = toolchain.dependencies?.['git-lfs']
if (typeof LFS_VERSION !== 'string' || !/^\^?\d+\.\d+\.\d+$/.test(LFS_VERSION))
  throw new Error('ReviewOS deployments require the declared git-lfs version')
const BUN_DIRECTORY = `pantry/bun.com/v${BUN_VERSION}/bin`
const BUN_BINARY = `${BUN_DIRECTORY}/bun`
// Resolve a release's own runtime before installing or starting anything.
// A shared executable can drift independently of the source's tool pin.
const INSTALL_RUNTIME = [
  `pantry install bun.sh@${BUN_VERSION} git@${GIT_VERSION} git-lfs@${LFS_VERSION} --no-save`,
  `export PATH="$PWD/${BUN_DIRECTORY}:$PWD/pantry/.bin:$PATH"`,
  `test "$(bun --version)" = "${BUN_VERSION}"`,
  `test "$(git --version)" = "git version ${GIT_VERSION}"`,
  'bun install --frozen-lockfile',
]

/**
 * The port the API process listens on, and the one the page server proxies to.
 *
 * Adjacent to the page server's 3072 so this project's ports read as one block
 * on a box it shares with other deployments, and deliberately not the
 * framework default of 3008: the same reasoning that moved the page server off
 * 3010, which verygoodadblock's api already held. Two processes can bind one
 * port without erroring - one on loopback, one on every interface - and which
 * of them answers then depends on how the request arrived.
 *
 * Named once because it has to be right in two places: the API binds it and
 * the page server's `PORT_API` points at it. `assertPortsAreFree` checks it
 * against `ss -lntp` on the box before a release ships, so a collision fails
 * the deploy rather than producing a site that answers intermittently.
 */
const API_PORT = 3073
const SEARCH_PORT = 8108

// These are runtime objects, never contents of a deployment tarball. The
// production environment points every process at the same absolute blob root.
const BLOB_STORAGE_PATHS = ['storage/artifacts', 'storage/attachments', 'storage/lfs', 'storage/release-assets', 'storage/wal', 'storage/packs', 'storage/archives', 'storage/scratch', 'storage/restored', 'storage/repos-deleted']

// Secrets are resolved from this protected file by each worker, never job payloads.
const OBJECT_STORAGE_ENV = {
  BLOB_SCRATCH_ROOT: '/var/lib/stacks-deployments/reviewos-scratch',
  STACKS_QUEUE_RESERVATION_TTL_SEC: '10800',
  ...objectStorageRuntimeEnvironment(String(env.APP_ENV || ''), { bucket: env.BLOB_S3_BUCKET, wal: env.GIT_WAL }),
  GIT_HOOK_SECRET: deploymentHookSecret(String(env.APP_KEY || ''), String(env.GIT_HOOK_SECRET || '')),
  GIT_HOOK_URL: `http://127.0.0.1:${API_PORT}`,
  BLOB_LOCAL_ROOT: '/var/www/reviewos-shared/blobs',
  BLOB_MIGRATION_S3_BUCKET: reviewosObjectStorage.bucket,
  BLOB_S3_PROVIDER: reviewosObjectStorage.provider,
  BLOB_S3_REGION: reviewosObjectStorage.region,
  BLOB_S3_PREFIX: reviewosObjectStorage.prefix,
  BLOB_S3_CREDENTIALS_FILE: reviewosObjectStorage.credentialsFile,
}

/*
 * The cache both sites and their workers share: the box's own Dragonfly, on
 * loopback. Set by hand in the live `.env` first (2026-12-08). This file writes
 * that `.env` on every deploy, so left out here, the next one would have put
 * each process back on a memory cache of its own.
 */
const CACHE_ENV = {
  CACHE_DRIVER: 'redis',
  CACHE_PREFIX: 'reviewos:cache',
  REDIS_HOST: '127.0.0.1',
  REDIS_PORT: '6379',
  REDIS_URL: 'redis://127.0.0.1:6379',
}

/**
 * Stacks Cloud Configuration
 *
 * This file defines your cloud infrastructure configuration for Stacks.
 * Supports both server mode (Forge-style) and serverless mode (Vapor-style).
 *
 * Environment variables:
 * - CLOUD_ENV: Set the active environment (production, staging, development)
 * - NODE_ENV: Fallback for CLOUD_ENV
 *
 * @see https://github.com/stacksjs/ts-cloud
 */

// ts-cloud configuration for deployment
/** Our own servers, comma-separated. Undefined, not `[]`, which would clear the list. */
const allowedServerList = (process.env.CLOUDFLARE_ALLOWED_SERVERS || '').split(',').map(address => address.trim()).filter(Boolean)
const allowedServers = allowedServerList.length ? allowedServerList : undefined

/**
 * Blanked in every site's `.env`. The deploy copies all of `.env.production`
 * into them, and this key edits DNS and firewall rules, which no running
 * process here does. Stacks holds it back by itself from 0.75.794; until this
 * app is on that, leaving this out puts the key on the server.
 */
const DEPLOY_ONLY_ENV = { CLOUDFLARE_API_TOKEN: '' }

export const tsCloud: TsCloudConfig = {
  /**
   * Project configuration
   */
  project: {
    name: 'reviewos',
    slug: 'reviewos',
    region: 'us-east-1', // Default AWS region
  },

  /**
   * Where ts-cloud keeps its machine-local state: the dashboard credentials
   * and session key, the auth encryption key, the control-plane database, the
   * staged dashboard release, cached templates. Stacks keeps every
   * runtime-owned directory under storage/ rather than a `.ts-cloud` in the
   * project root - see `cloudStatePath()` in @stacksjs/path, which also
   * exports this as TS_CLOUD_STATE_DIR for processes that never read a config.
   *
   * This is also where the drivers already record the provisioned box
   * (`storage/cloud/state/<stack>.json`), so all cloud state now sits together.
   */
  stateDir: 'storage/cloud',

  // Deploy compute to Hetzner Cloud (apiToken falls back to HCLOUD_TOKEN env).
  cloud: {
    provider: 'hetzner',
    // ReviewOS does not own a box. It rides on the shared production server
    // the `stacks` project provisions - `stacks-production-app` - alongside
    // the other sites already there.
    //
    // Declared rather than left to be discovered, because discovery was
    // machine-local: `storage/cloud/state` is gitignored, so a laptop that had
    // deployed once remembered the server id while CI, starting empty, derived
    // a name from this project's own slug, found nothing, and asked Hetzner for
    // a NEW server - which failed on placement, and would have been worse if it
    // had succeeded.
    attachTo: 'stacks',
  },

  /*
   * Where the division of labour sits, because it is not obvious from either
   * side alone.
   *
   * **ts-cloud provisions the box; pantry runs everything on it.** The cloud
   * driver's job ends at a server with an address, a disk and ssh - it does
   * not install git, it does not install a search engine, and it does not
   * write unit files. Everything above the machine is pantry: the binaries
   * from `config/deps.ts`, the managed services declared there (Postgres,
   * Typesense, and this instance's own `app` and `worker`), each as a
   * KeepAlive agent with its own logs and health check.
   *
   * So a production box is pantry plus a `.env`, with no container runtime
   * required, and the Dockerfile's `apt-get install git ca-certificates
   * openssh-client` is a duplicate of a declaration rather than a second
   * source of truth. See "Pantry runs the instance" in docs/self-hosting.md.
   */

  /**
   * Deployment Mode
   *
   * - 'server': Traditional EC2-based deployment (Forge-style)
   * - 'serverless': Container + static site deployment (Vapor-style)
   */
  mode: 'server',

  /**
   * Environment configurations
   * Each environment can have its own settings
   *
   * Note: Deployment mode is automatically determined by your infrastructure configuration.
   * Simply define the resources you need below (functions, servers, storage, etc.) and
   * ts-cloud will deploy them accordingly. You can mix and match any resources.
   */
  environments: {
    production: {
      type: 'production',
      // Branch that deploys here (main = prod). `domainPrefix` is omitted, so
      // production sites keep their bare apex domains.
      deployBranch: 'main',
      region: 'us-east-1',
      variables: {
        NODE_ENV: 'production',
        LOG_LEVEL: 'info',
      },

      /**
       * Serverless Application (Vapor-style) — optional
       *
       * Deploy one codebase as three AWS Lambda functions sharing one artifact:
       * HTTP (API Gateway v2), a queue worker (SQS, one job per invocation), and
       * a CLI function (EventBridge scheduler + on-demand commands / migrations).
       *
       * Defining `app` opts this environment into the serverless deploy pipeline
       * (`buddy deploy --serverless`). Leave it commented to keep the default
       * server/container deployment. Every option is shown below.
       *
       * @see https://ts-cloud.stacksjs.com/features/serverless
       */
      // app: {
      //   // Runtime + application kind. Common Node versions use the AWS managed
      //   // runtime; Bun and newer Node (e.g. 24) run on a ts-cloud-built
      //   // provided.al2023 custom layer (built once via `buddy cloud` / the
      //   // `serverless:build-{node,bun,php}-layer` ts-cloud CLI commands).
      //   kind: 'node', // 'node' | 'bun' | 'php'
      //   runtimeVersion: '22', // node: 18/20/22 (managed) or 24+ (custom layer); bun: a release
      //   // runtime: 'provided.al2023', // override (usually derived from kind + runtimeVersion)
      //   entry: 'server.ts', // entry exporting { fetch, queue, cli } (node/bun)
      //
      //   // HTTP function.
      //   memory: 1024, // MB
      //   timeout: 28, // seconds (API Gateway v2 caps at 29)
      //   concurrency: undefined, // reserved concurrency, optional
      //   gatewayVersion: 2, // 2 = HTTP API (default), 1 = REST API
      //   warm: 2, // keep N containers warm via scheduled pings
      //
      //   // CLI function (scheduler + commands/migrations).
      //   cliMemory: 1024,
      //   cliTimeout: 900,
      //
      //   // Queue worker.
      //   queues: true, // true = single default queue; or ['emails', { invoices: 10 }]; false = disabled
      //   queueConcurrency: 1000,
      //   queueTimeout: 120,
      //   queueMemory: 1024,
      //   queueTries: 3, // max receives before DLQ
      //
      //   // Scheduler: 'on' | 'off' | 'sub-minute'.
      //   scheduler: 'on',
      //
      //   // Build hooks (local, before packaging) + deploy hooks (remote, via CLI fn).
      //   build: ['bun install', 'bun run build'],
      //   deploy: ['migrate'],
      //
      //   // Persistent mode (Laravel Octane / long-lived server). Lower latency.
      //   octane: false,
      //
      //   // Packaging: 'zip' (default) or 'image' (ECR container, for >250MB apps).
      //   packaging: 'zip',
      //
      //   // Static assets → S3 + CloudFront, exposed as ASSET_URL.
      //   assets: 'public',
      //
      //   // Custom domain + ACM certificate.
      //   domain: 'app.stacksjs.com',
      //   // certificateArn: 'arn:aws:acm:us-east-1:...:certificate/...',
      //
      //   // Managed data (require vpc.subnets — private subnets):
      //   // vpc: { subnets: ['subnet-aaa', 'subnet-bbb'], securityGroups: [] },
      //   // database: { connection: 'aurora-serverless' },
      //   // rdsProxy: true,
      //   cache: { driver: 'dynamodb' }, // 'dynamodb' (zero-NAT default) | 'elasticache'
      //   // storage: { bucket: 'stacks-production-app' },
      //
      //   // Managed WAF in front of the HTTP API.
      //   // firewall: { enabled: true, rateLimit: 2000, rules: ['common', 'sqlInjection'] },
      //
      //   // Env vars + secrets (secrets resolved from Secrets Manager / SSM at deploy).
      //   env: { APP_ENV: 'production' },
      //   // secrets: ['APP_KEY', 'DB_PASSWORD'],
      //
      //   // Ephemeral /tmp size in MB (512–10240).
      //   tmpStorage: 512,
      //
      //   // PHP-only (kind: 'php'):
      //   // phpVersion: '8.3',
      //   // architecture: 'x86_64', // or 'arm64'
      //   // layers: ['arn:aws:lambda:us-east-1:...:layer:tscloud-php-83-x86_64:1'],
      // },
    },
    staging: {
      type: 'staging',
      // Push to `stage` → deploy here. Sites are served at `staging.<domain>`
      // (own Hetzner box `stacks-staging-app`, provisioned on first deploy).
      deployBranch: 'stage',
      domainPrefix: 'staging',
      region: 'us-east-1',
      variables: {
        NODE_ENV: 'staging',
        LOG_LEVEL: 'debug',
      },
    },
    development: {
      type: 'development',
      // Push to `dev` → deploy here, served at `dev.<domain>`. Set
      // `server: 'staging'` to share the staging box instead of a separate one.
      deployBranch: 'dev',
      domainPrefix: 'dev',
      region: 'us-east-1',
      variables: {
        NODE_ENV: 'development',
        LOG_LEVEL: 'debug',
      },
    },
  },

  /**
   * Infrastructure configuration
   * Define your cloud resources here
   */
  infrastructure: {
    /**
     * Compute Configuration
     *
     * For mode: 'server'
     * Defines the EC2 instances running your Stacks/Bun application.
     * When instances > 1, load balancer is automatically enabled.
     *
     * For mode: 'serverless'
     * These settings are not used. See 'containers' configuration instead.
     *
     * @example Single instance (development/staging)
     * compute: { instances: 1, size: 'micro' }
     *
     * @example Multiple instances with auto-scaling (production)
     * compute: {
     *   instances: 3,
     *   size: 'small',
     *   autoScaling: { min: 2, max: 10, scaleUpThreshold: 70 },
     * }
     *
     * @example Mixed instance fleet for cost optimization
     * compute: {
     *   instances: 3,
     *   fleet: [
     *     { size: 'small', weight: 1 },
     *     { size: 'medium', weight: 2 },
     *     { size: 'small', weight: 1, spot: true },
     *   ],
     *   spotConfig: {
     *     baseCapacity: 1,           // Always keep 1 on-demand
     *     onDemandPercentage: 50,    // 50% on-demand, 50% spot
     *     strategy: 'capacity-optimized',
     *   },
     * }
     */
    compute: {
      instances: 1,
      // This is the owner of a busy shared host with many Bun services,
      // dashboards, mail, PostgreSQL, and the rpx gateway. Hetzner `medium`
      // maps to cx33 (4 vCPU / 8 GB), doubling the previous cx23 capacity.
      size: 'medium',
      disk: {
        size: 80,
        type: 'ssd', // Provider-agnostic: 'standard', 'ssd', 'premium'
        encrypted: true,
      },
      // This shared box also hosts mail.stacksjs.com. Hetzner firewalls are
      // reconciled to this declaration on every deploy, so omitting these
      // ports silently removes public mail access even while mail.service is
      // healthy. Keep the mail and DAV listeners explicit and source-owned.
      firewall: {
        enabled: true,
        allowedPorts: [25, 143, 465, 587, 993, 8008, 8443],
      },
      // Deploy-time Bun installs can briefly exceed physical headroom on this
      // shared host. Low-swappiness swap prevents a box-wide OOM cascade.
      swapGb: 4,
      autoUpdates: true,
      monitoring: {
        enabled: true,
        alerts: {
          cpuLoadPerCore: 1.5,
          memPercent: 85,
          diskPercent: 80,
        },
      },
      webServer: 'rpx',
      proxy: {
        engine: 'rpx',
        onDemandTls: true,
        onDemandTlsEmail: 'hello@stacksjs.com',
        // rpx normally stays below 100M. Contain abnormal growth in its own
        // cgroup so it cannot compete with the mail server for the last RAM.
        memoryHigh: '512M',
        memoryMax: '768M',
      },
      // Uncomment for auto-scaling:
      // autoScaling: {
      //   min: 1,
      //   max: 5,
      //   scaleUpThreshold: 70,
      //   scaleDownThreshold: 30,
      // },
      // Uncomment for mixed instance fleet:
      // fleet: [
      //   { size: 'micro', weight: 1 },
      //   { size: 'small', weight: 2 },
      //   { size: 'micro', weight: 1, spot: true },
      // ],
      // spotConfig: {
      //   baseCapacity: 1,
      //   onDemandPercentage: 50,
      //   strategy: 'capacity-optimized',
      // },
    },

    /**
     * Server Definitions
     * EC2 instances for server mode deployment
     */
    servers: {
      app: servers.app,
      // app2: servers.app2,
      // web: servers.web,
      // cache: servers.cache,
    } as NonNullable<TsCloudConfig['infrastructure']>['servers'],

    /**
     * Dedicated machines: this instance's runners. See `cloud/boxes.ts`;
     * converged with `buddy runner:provision`.
     */
    boxes,

    /**
     * Jump Box / Bastion Host
     *
     * Provides SSH access to your private cloud resources.
     * Set to `true` for a default t3.micro jump box, or configure options.
     *
     * Connect via: buddy cloud:ssh
     * Or via SSM: aws ssm start-session --target <instance-id>
     */
    // jumpBox: true,
    // jumpBox: {
    //   enabled: true,
    //   size: 'micro',
    //   keyName: 'stacks-production',
    //   allowedCidrs: ['0.0.0.0/0'],
    //   databaseTools: true,
    //   mountEfs: true,
    // },

    /**
     * Container Configuration (for serverless mode only)
     *
     * Defines ECS Fargate containers running your Bun API.
     * Only used when mode: 'serverless'.
     *
     * @example Basic API container
     * containers: {
     *   api: {
     *     cpu: 256,    // 0.25 vCPU
     *     memory: 512, // 512 MB
     *     port: 3000,
     *     healthCheck: '/health',
     *   }
     * }
     *
     * @example Production API with auto-scaling
     * containers: {
     *   api: {
     *     cpu: 512,
     *     memory: 1024,
     *     port: 3000,
     *     desiredCount: 2,
     *     autoScaling: {
     *       min: 2,
     *       max: 10,
     *       targetCpuUtilization: 70,
     *     },
     *   }
     * }
     */
    containers: {
      api: {
        cpu: 512, // 256, 512, 1024, 2048, 4096
        memory: 1024, // Must be compatible with CPU (512 MB - 16 GB)
        port: 3000,
        healthCheck: '/health',
        desiredCount: 2,
        autoScaling: {
          min: 1,
          max: 10,
          targetCpuUtilization: 70,
          targetMemoryUtilization: 80,
        },
      },
    },

    /**
     * Load Balancer Configuration
     *
     * Controls whether to use an Application Load Balancer (ALB) for traffic distribution.
     * Automatically enabled when compute.instances > 1.
     *
     * Benefits of ALB:
     * - SSL termination with ACM certificates (free)
     * - Health checks and automatic failover
     * - HTTP to HTTPS redirect
     * - Multiple target support
     *
     * When to disable:
     * - Cost optimization (ALB costs ~$16/month minimum)
     * - Simple single-instance deployments
     * - Using Let's Encrypt for SSL instead of ACM
     */
    loadBalancer: {
      enabled: true,
      type: 'application',
      healthCheck: {
        path: '/health',
        interval: 30,
        healthyThreshold: 2,
        unhealthyThreshold: 5,
      },
    },

    /**
     * SSL/TLS Configuration
     *
     * Supports two providers:
     * - 'acm': AWS Certificate Manager (free, requires ALB or CloudFront)
     * - 'letsencrypt': Free certificates (works without ALB, runs on EC2)
     *
     * When loadBalancer.enabled = true:
     *   - Uses ACM by default (recommended)
     *   - Certificates are automatically requested and validated via DNS
     *   - HTTP to HTTPS redirect handled by ALB
     *
     * When loadBalancer.enabled = false:
     *   - Uses Let's Encrypt by default
     *   - Certificates are obtained and renewed automatically on EC2
     *   - Requires port 80 for HTTP-01 challenge or DNS for DNS-01
     */
    ssl: {
      enabled: true,
      provider: 'acm', // 'acm' | 'letsencrypt'
      domains: env.SSL_DOMAINS?.split(',') || ['reviewos.org', 'www.reviewos.org'],
      redirectHttp: true,
      // Let's Encrypt configuration (used when provider: 'letsencrypt' or loadBalancer.enabled: false)
      letsEncrypt: {
        email: env.LETSENCRYPT_EMAIL || 'admin@stacksjs.com',
        staging: false, // Set to true for testing
        autoRenew: true,
      },
    },

    /**
     * DNS Configuration
     */
    dns: {
      domain: env.APP_DOMAIN || 'reviewos.org',
      // Registered with Porkbun, served by Cloudflare. CLOUDFLARE_API_TOKEN is
      // in .env.production, encrypted. Without it, both the records and the
      // zone settings below are skipped.
      provider: 'cloudflare',
      // Without a registrar the deploy skips the zone settings below. The
      // nameservers already point at Cloudflare, so it must not move them.
      registrar: { provider: 'porkbun', delegate: false },
      zone: {
        // Bot Fight Mode challenges runners like any other script, and on the
        // free plan only an address can skip it. The addresses are encrypted in
        // .env.production because this repository is public. Unset leaves
        // Cloudflare's list as it is.
        allowedServers,
      },
      // No default: the inherited id belonged to another project's Route 53
      // account.
      hostedZoneId: env.AWS_HOSTED_ZONE_ID,
    },

    /**
     * Storage Configuration
     * S3 buckets for frontend, assets, uploads, etc.
     *
     * Mirrors the old CDK StorageStack defaults:
     * - public: website-hosting bucket for frontend (index.html)
     * - private: locked-down bucket for uploads, secrets, etc.
     * - docs: website-hosting bucket for documentation (conditional)
     * - logs: access-log bucket (retained on delete for audit)
     *
     * NOTE: The `public`, `docs`, and `blog` website-hosting buckets below are
     * being SUPERSEDED by the server-static `sites` entries (see `sites` at the
     * bottom of this file), which build each static site locally and ship it to
     * `/var/www/<site>` on the Hetzner box (served by the reverse proxy's
     * `file_server`). They are intentionally LEFT IN PLACE as the rollback path
     * and to keep their existing CloudFront distributions alive during the
     * migration. Once the Hetzner server-static sites are verified in
     * production, these three website-hosting buckets (and their CloudFront)
     * can be decommissioned.
     */
    storage: {
      'public': {
        public: true,
        encryption: true,
        versioning: true,
        website: {
          indexDocument: 'index.html',
          errorDocument: 'index.html',
        },
      },
      'private': {
        encryption: true,
        versioning: true,
      },
      'docs': {
        public: true,
        encryption: true,
        versioning: true,
        path: '/docs',
        pathRewriteStyle: 'flat',
        website: {
          indexDocument: 'index.html',
          errorDocument: '404.html',
        },
      },
      'blog': {
        public: true,
        encryption: true,
        versioning: true,
        path: '/blog',
        website: {
          indexDocument: 'index.html',
          errorDocument: '404.html',
        },
      },
      'logs': {
        encryption: true,
        versioning: false,
      },
      'backups': {
        encryption: true,
        versioning: true,
      },
      'email': {
        public: false,
        encryption: true,
        versioning: false,
      },
    },

    /**
     * Functions Configuration (optional)
     * Lambda functions for specific serverless workloads
     *
     * Note: Stacks uses Bun-based routing (./routes) for APIs, not Lambda functions.
     * Only add functions here for specific use cases like:
     * - Background job processing
     * - Event-driven tasks
     * - Image processing
     * - Scheduled tasks
     */
    functions: {
      // Example background worker (optional)
      // 'background-worker': {
      //   handler: 'worker.handler',
      //   runtime: 'nodejs20.x',
      //   timeout: 300,
      //   memorySize: 1024,
      // },
    },

    /**
     * Queue Configuration (SQS)
     * Background job processing, event-driven tasks, and scheduled work.
     *
     * Jobs defined in app/Jobs/*.ts are auto-discovered at deploy time
     * and scheduled via EventBridge rules targeting these queues.
     */
    queues: {
      jobs: {
        visibilityTimeout: 120,
        deadLetterQueue: true,
        maxReceiveCount: 3,
      },
      // Uncomment for ordered processing:
      // orders: {
      //   fifo: true,
      //   contentBasedDeduplication: true,
      // },
    },

    /**
     * Database Configuration (optional)
     */
    databases: {
      // Uncomment to add a database
      // 'main': {
      //   engine: 'postgres',
      //   instanceClass: 'db.t3.micro',
      //   storage: 20,
      //   username: 'admin',
      //   password: 'changeme123', // Use AWS Secrets Manager in production
      // },
    },

    /**
     * CDN Configuration
     * CloudFront distribution for global content delivery
     */
    cdn: {
      // Uncomment to enable CloudFront CDN
      // 'frontend': {
      //   origin: 'stacks-production-frontend.s3.us-east-1.amazonaws.com',
      //   customDomain: 'cdn.stacks-js.org',
      // },
    },

    /**
     * Redirects Configuration
     * Domain-level and path-level URL redirects.
     *
     * Domain redirects create S3 redirect buckets.
     * Path redirects create CloudFront Functions.
     */
    // redirects: {
    //   // Redirect these domains to your primary domain
    //   // domains: ['www.stacksjs.com', 'stacks.dev'],
    //   // target: 'stacksjs.com',
    //
    //   // Path-level redirects (source -> target)
    //   // paths: {
    //   //   '/old-page': '/new-page',
    //   //   '/blog/old-post': '/blog/new-post',
    //   // },
    // },

    /**
     * Cache Configuration (ElastiCache)
     * Redis or Memcached for in-memory caching
     */
    // Cache temporarily disabled for initial deployment - enable after stack is stable
    // cache: {
    //   type: 'redis',
    //   nodeType: 'cache.t3.micro',
    //   redis: {
    //     engineVersion: '7.1',
    //     numCacheNodes: 2,
    //     automaticFailoverEnabled: true,
    //     snapshotRetentionLimit: 7,
    //   },
    // },

    /**
     * Email Configuration (SES)
     * Amazon SES for transactional email sending
     *
     * Domain is auto-detected from dns.domain if not specified.
     * DNS records (SPF, DKIM, DMARC) are auto-created when hostedZoneId is available.
     *
     * Note: 'email' is not a valid property on InfrastructureConfig.
     * Uncomment and move to a supported config section when the type supports it.
     */
    // email: {
    //   domain: 'stacksjs.com',
    //   configurationSet: true,
    //   enableDkim: true,
    //   server: {
    //     enabled: true,
    //   },
    // },

    /**
     * Search Configuration (OpenSearch)
     * Full-text search engine powered by OpenSearch
     */
    // search: {
    //   instanceType: 't3.small.search',
    //   instanceCount: 1,
    //   volumeSize: 10,
    //   volumeType: 'gp3',
    //   encryption: {
    //     atRest: true,
    //     nodeToNode: true,
    //   },
    //   autoTune: true,
    // },

    /**
     * File System Configuration (EFS)
     * Elastic File System for shared storage across instances
     */
    // fileSystem: {
    //   shared: {
    //     encrypted: true,
    //     performanceMode: 'generalPurpose',
    //     throughputMode: 'bursting',
    //   },
    // },

    /**
     * AI Configuration (Bedrock)
     * Amazon Bedrock for AI/ML model access
     */
    // ai: {
    //   models: ['anthropic.claude-3-5-sonnet-20241022-v2:0'],
    //   allowStreaming: true,
    //   service: 'ecs', // 'ecs' | 'ec2' | 'lambda'
    // },

    /**
     * Tunnel Configuration
     *
     * Deploy a custom tunnel server for `buddy share`.
     * Only needed if you want your own tunnel domain — localtunnel.dev
     * is the shared Stacks default and requires no deployment.
     *
     * Set enabled: true and provide a custom domain to deploy a
     * dedicated tunnel server via `buddy deploy:tunnel`.
     */
    // tunnel: {
    //   enabled: false,
    //   // domain: 'tunnel.mycompany.com',  // must NOT be localtunnel.dev
    //   // region: 'us-east-1',
    //   // ssl: { enabled: true },
    // },

    /**
     * Monitoring Configuration (optional)
     */
    monitoring: {
      // Uncomment to add alarms
      // alarms: {
      //   'high-cpu': {
      //     metricName: 'CPUUtilization',
      //     namespace: 'AWS/EC2',
      //     threshold: 80,
      //     comparisonOperator: 'GreaterThanThreshold',
      //   },
      // },
    },
  },

  /**
   * Sites Configuration (optional)
   * For multi-site deployments
   *
   * Site kinds (resolved by ts-cloud's `resolveSiteKind`):
   *  - `server` + `start`  → server-app  (systemd service behind the reverse proxy)
   *  - `server` + no `start` (has `root`) → server-static (built locally, shipped
   *    to `/var/www/<siteName>`, served by the reverse proxy's `file_server`)
   *  - `bucket`            → upload built `root` to object storage + CDN
   *
   * The static sites below (`docs`, `blog`, and external marketing sites) are the Hetzner
   * server-static replacement for the AWS website-hosting buckets in
   * `infrastructure.storage` (see the supersede note there). `buddy deploy`'s
   * Hetzner path (`deployAllComputeSites`) builds each site's `root`, tars it,
   * and ships it to `/var/www/<siteName>` on the box. No new Hetzner buckets are
   * created. Each site's key maps 1:1 to `/var/www/<key>`:
   *   - `docs`   → /var/www/docs   → served at /docs   on stacksjs.com
   *   - `blog`   → /var/www/blog   → served at /blog   on stacksjs.com
   *
   * The Stacks root is served by the `main` server app; do not add a second
   * static `/` site for stacksjs.com or it will compete with the app route.
   */
  sites: {
    // Git belongs to the API process. A page-rendering stall or a page-server
    // restart must not sever a CI checkout or a user's clone/push mid-stream.
    // Keep the mount intact: routes/git.ts authenticates and serves /git/**.
    // This gateway-only site shares the API upstream without shipping a second
    // release, starting another process, or introducing a separate auth gate.
    git: {
      domain: env.APP_DOMAIN || 'reviewos.org',
      path: '/git',
      proxyTo: `127.0.0.1:${API_PORT}`,
      env: DEPLOY_ONLY_ENV,
    },
    reviewos: {
      // ReviewOS itself, added to the shared production box alongside the
      // sites already on it. Its own port, so it cannot collide with theirs —
      // which 3010 did not manage: verygoodadblock's api holds it, and both
      // processes have been bound to it, one on 127.0.0.1 and one on every
      // interface. That does not error. The kernel simply hands each new
      // connection to one of them, and the more specific bind wins loopback,
      // so which site answers depends on how the request arrived. 3072 was
      // checked against `ss -lntp` on the box rather than assumed free.
      root: '.',
      path: '/',
      domain: env.APP_DOMAIN || 'reviewos.org',
      // The page renderer shares a host with the control plane and registry.
      // Collect the growing render heap earlier instead of competing with
      // runner heartbeats for the host's last RAM. The API/Git process keeps
      // its own runtime and request budgets.
      start: `./${BUN_BINARY} --smol node_modules/@stacksjs/buddy/dist/serve-entry.js`,
      port: 3072,

      /*
       * A ceiling the process is killed at. Only killed at - there is no soft
       * limit under it any more, and that is the whole point.
       *
       * The growth itself is fixed elsewhere: it was crawlers, not the
       * renderer. GoogleOther and Applebot were walking `/tree/` across every
       * branch and every tag of every mirrored repository, and the robots
       * policy in `config/app.ts` (`seo.robots`) now says not to, through the
       * generated /robots.txt. What is left here is the backstop.
       *
       * `MemoryHigh` made a poor backstop, twice, for the same reason each
       * time. It is a throttle rather than a kill: the kernel reclaims the
       * cgroup instead of ending it, so the process parks exactly at the limit
       * with `available: 0B`, stays "active (running)", and answers nothing.
       * `Restart=always` never fires, because nothing ever exits.
       *
       * The first attempt at this comment assumed a high limit under a hard
       * one would reclaim early and then hand over to the kill. It does not.
       * Reclaim is good enough to hold the process just under `MemoryHigh`
       * indefinitely, so `MemoryMax` is never reached and the kill never
       * comes - the site hung at 1.5G with two gigabytes of headroom it was
       * not allowed to use.
       *
       * So: one limit, and it is the one that ends the process. systemd
       * restarts five seconds later and the site is back in the half minute it
       * takes to compile the views. A blip on a timer beats a hang nobody
       * notices.
       *
       * `memoryHigh` is said out loud rather than left out, because leaving it
       * out is not the same as turning it off: ts-cloud defaults it to 2G, and
       * a soft limit sitting on the hard one throttles first and kills only if
       * reclaim fails - which is the hang again, at a different number.
       */
      memoryHigh: 'infinity',
      memoryMax: '2G',
      // The published package ships `dist` and not `src`, so the entry is used
      // as built rather than rebuilt here. The template's build step assumes a
      // vendored `storage/framework/core`, which a core-less app - the default
      // `buddy new` layout - does not have.
      preStart: [
        ...INSTALL_RUNTIME,
        // Repository storage lives beside the releases, not inside one.
        //
        // A release directory is replaced on every deploy; bare repositories
        // are not disposable. Keeping them in `shared` and linking them in is
        // what stops a deploy from taking the repositories with it - which is
        // exactly what happened the first time they were excluded from the
        // tarball without somewhere else to live.
        //
        // The link target is resolved from the *link's* directory, not from
        // the working directory these commands run in. `../../shared/...`
        // written at `<release>/storage/repos` therefore points at
        // `releases/shared/...`, which does not exist - so the link dangled,
        // `storage/repos` resolved to nothing, and the instance had no
        // repository storage at all while looking completely healthy. An
        // absolute target cannot be read relative to anything and is the only
        // form that stays correct wherever the link is written.
        //
        // `../..` and not `..`: these run from the release directory
        // (`<site>/releases/<sha>`), so one level up is `releases/` and two
        // is the site root that holds `shared/`. Getting this wrong is what
        // produced `releases/shared/storage/repos`, a path nothing creates.
        'mkdir -p "$(cd ../.. && pwd)/shared/storage/repos"',
        'rm -rf storage/repos',
        'ln -sfn "$(cd ../.. && pwd)/shared/storage/repos" storage/repos',
        // A dangling link here is silent and total, so it is checked rather
        // than assumed: better to fail the deploy than to serve an instance
        // whose repositories are not there.
        'test -d storage/repos/ || { echo "storage/repos does not resolve" >&2; exit 1; }',
        /*
         * Deleted repositories, beside the live ones rather than inside the
         * release.
         *
         * `DELETED_DIRECTORY` is `storage/repos-deleted`, a path relative to
         * the working directory - which on this box is the release. So a
         * delete moved the repository into a directory the *next deploy
         * replaces*, and the promise `app/Actions/Repo/settings.ts` makes in
         * as many words - "a mistake is a `mv` away from being undone" - was
         * true until the next release and then quietly was not. Deleting is
         * the one operation where that gap is the whole point of the design.
         */
        'mkdir -p "$(cd ../.. && pwd)/shared/storage/repos-deleted"',
        'rm -rf storage/repos-deleted',
        'ln -sfn "$(cd ../.. && pwd)/shared/storage/repos-deleted" storage/repos-deleted',
        // Migrate on every deploy. Without it a fresh box serves the app
        // against a database that does not exist, and every page that reads
        // one renders its empty state - which looks like a working site with
        // nothing in it rather than a broken one.
        'bun node_modules/@stacksjs/buddy/dist/cli.js migrate',
        'bun node_modules/@stacksjs/buddy/dist/cli.js git:hooks',
        /*
         * The mirrors this instance is supposed to have, from `mirrors.yml`.
         *
         * Every mirror on this box was added by hand, one `mirror:add` at a
         * time, and the record of which ones lived in whoever ran them. That
         * is how `stacksjs/.github` came to be the one repository nobody
         * thought to add - and its absence was invisible, because an
         * organization page with no profile repository renders exactly like an
         * organization that never wrote a profile.
         *
         * Additive: a mirror here and not in the file is counted and left
         * alone, so this can never take a repository off the box. Run after
         * `migrate` because it writes rows, and before the process starts so a
         * release is never serving a page whose repository the same release
         * was about to create.
         *
         * A declared owner that does not exist here yet is skipped rather than
         * fatal - one line of the file being early is not a release that
         * refuses to start.
         */
        'bun node_modules/@stacksjs/buddy/dist/cli.js mirror:apply mirrors.yml',
        /*
         * The runner fleet, from `fleet.yml`: pools, queues, which repositories
         * they serve, and the registration tokens autoscaled machines join
         * with. Additive like the mirrors, and after `migrate` for the same
         * reason. A declared token whose variable is unset is reported, not
         * fatal: the pool still exists, it just takes no new machines yet.
         */
        'bun node_modules/@stacksjs/buddy/dist/cli.js fleet:apply fleet.yml',
        /*
         * This instance's own profile page, from `profile/README.md`.
         *
         * `/reviewos` was blank because the repository behind it did not
         * exist, and creating it was a thing somebody had to remember - the
         * same shape as the mirror nobody added. The content is a file in this
         * repository now, reviewed with everything else, and the deploy writes
         * it.
         *
         * **Only into a repository with no commits in it.** Once there is a
         * ref this does nothing, forever: a step that rewrote the page on
         * every release would quietly undo an edit somebody made through the
         * interface, which is worse than the blank page it fixes. An owner
         * this instance does not have is skipped rather than fatal.
         */
        'bun node_modules/@stacksjs/buddy/dist/cli.js profile:seed --owner reviewos --file profile/README.md',
        // The personal profile is the exact Markdown GitHub publishes from
        // chrisbbreuer/.github/profile/README.md. Seed it once with the
        // operator's Git identity; subsequent releases preserve local edits.
        'bun node_modules/@stacksjs/buddy/dist/cli.js profile:seed --owner chris --file profile/chris/README.md --author-name "Chris Breuer" --author-email chrisbreuer93@gmail.com --message "docs: migrate GitHub profile README"',
        // The documentation site, built into `dist/docs` where
        // `resources/views/docs/` reads it.
        //
        // Built on the box rather than shipped, because the output is thirty
        // odd HTML files regenerated from `docs/` in under a second, and a
        // committed build is a build that goes stale silently.
        //
        // **bunpress directly, not `buddy build:docs`.** That command shells
        // out to a `bunpress` binary and expects to find it on `$PATH`;
        // `node_modules/.bin` is on a developer's PATH and is not on the one
        // preStart runs with, so the step died with
        // `Executable not found in $PATH: "bunpress"` and left no `dist/` at
        // all. The failure was invisible from outside: the app started
        // normally and every documentation URL answered with the view's own
        // "the documentation has not been built" notice, which reads as a
        // missing build rather than a broken deploy step. Naming the entry
        // point removes the lookup, and with it the dependence on how the
        // shell that runs this happens to be configured.
        'bun node_modules/@stacksjs/bunpress/dist/bin/cli.js build',
      ],
      // The scheduler is what makes a mirror a mirror rather than a snapshot.
      // `app/Scheduler.ts` runs MirrorSweep, which fetches every mirror whose
      // interval has elapsed and enqueues the metadata import. Without this
      // unit the sweep never fires and the repository silently freezes at
      // whatever it held on the day it was deployed.
      scheduler: true,
      backgroundBun: BUN_BINARY,
      /*
       * The worker, and why it is a `daemon` rather than a `queues` entry.
       *
       * `scheduler: true` writes a unit that runs the clock, so the sweep fires
       * on time. What it does is **enqueue**: `MirrorSweepJob` is a job on the
       * `mirrors` queue, and until something drains that queue the sweep is a
       * row in a table. This site declared `queues` for exactly that - and it
       * did not work, in a way worth writing down.
       *
       * ts-cloud's Stacks driver builds each worker's `ExecStart` as
       * `bun <release>/storage/framework/core/buddy/src/cli.ts queue:work`,
       * which is the CLI of a *vendored core*. This application has no
       * `storage/framework/core` - it is the core-less layout `buddy new`
       * produces, which is why every other command on this page reaches for
       * `node_modules/@stacksjs/buddy/dist/cli.js` - so all seven units failed
       * on `Module not found` and systemd restarted them every five seconds
       * for as long as they existed. `systemctl list-units` showed seven
       * workers `activating (auto-restart)`, which reads as "starting" at a
       * glance, and `/api/health` reported the queue healthy throughout,
       * because a queue nothing fills has no depth to complain about. The
       * driver's flags are the same story from the other end: it passes
       * `--sleep`, `--tries` and `--timeout`, which are Artisan's options and
       * not buddy's.
       *
       * A daemon takes the command as written, so this one names the CLI that
       * is actually in the release.
       *
       * **One process for every queue, not one process per queue.** With no
       * `--queue`, the worker reads the distinct queues out of the jobs table
       * and works all of them, re-reading every ten seconds - so a queue added
       * to a job in `app/Jobs` needs nothing here, which removes the whole
       * class of bug where a new queue is silently unworked.
       * `tests/unit/cloud-queues.test.ts` holds that shape: it accepts a
       * worker that names no queue, and if one ever does name queues, it
       * requires them to cover every queue a job uses.
       *
       * The general worker keeps concurrency 4, matching `compose.yaml` and
       * `config/deps.ts`. One dedicated Git mirror worker keeps fetches moving
       * while a large metadata batch occupies the general worker. Its two
       * slots bound background Git work on this shared 16 GB machine.
       *
       * `--verbose` is not decoration. Without it buddy captures the worker's
       * output instead of inheriting it, and the journal for this unit is
       * empty whatever happens inside it.
       */
      daemons: [
        {
          name: 'worker',
          command: `./${BUN_BINARY} node_modules/@stacksjs/ts-cloud/dist/bin/stacks-queue-worker.js --queue=default,git,search,webhooks,mirrors,notifications,emails --concurrency=4 --verbose`,
        },
        {
          name: 'storage-worker',
          command: `./${BUN_BINARY} node_modules/@stacksjs/ts-cloud/dist/bin/stacks-queue-worker.js --queue=storage --concurrency=1 --verbose`,
        },
        {
          name: 'repository-snapshots-worker',
          command: `./${BUN_BINARY} node_modules/@stacksjs/ts-cloud/dist/bin/stacks-queue-worker.js --queue=repository-snapshots --concurrency=1 --verbose`,
        },
        {
          name: 'mirror-code-worker',
          command: `./${BUN_BINARY} node_modules/@stacksjs/ts-cloud/dist/bin/stacks-queue-worker.js --queue=mirrors-code --concurrency=2 --verbose`,
        },
      ],
      // Bare repositories live on the box and are authoritative there: the
      // mirror fetches into them, and pushes land in them. Packaging a local
      // copy turned a 2 MB release into a 195 MB one and would have replaced
      // live repository storage with whatever this machine happened to have.
      exclude: ['storage/repos', ...BLOB_STORAGE_PATHS],
      // Postgres runs on the box itself, reached over loopback. Declared here
      // rather than left to the deployer's defaults because a release .env
      // without these is not a misconfigured database, it is no database at
      // all: the app starts, answers 200, and quietly finds nothing.
      //
      // Its own role, not the cluster superuser, matching every other app on
      // the box. The server's `pg_hba.conf` is `trust` only on the unix socket
      // and `md5` over 127.0.0.1, so a TCP connection needs a real password -
      // an empty one fails with an authentication error rather than falling
      // back to trust.
      env: {
        ...DEPLOY_ONLY_ENV,
        DB_CONNECTION: 'postgres',
        DB_HOST: '127.0.0.1',
        DB_PORT: '5432',
        DB_DATABASE: 'reviewos',
        DB_USERNAME: 'reviewos',
        // Referenced, never inlined. The value lives in the gitignored .env
        // and is read at deploy time, so it is not in the repository.
        DB_PASSWORD: env.DB_PASSWORD || '',
        // Referenced, never inlined: the value lives in the gitignored .env
        // and is read at deploy time.
        APP_KEY: env.APP_KEY || '',
        /*
         * The credential the mirrors read from GitHub with.
         *
         * Both workflows already export `GITHUB_TOKEN` into the deploy step,
         * and it stopped there: the release env never carried it, so
         * `mirrorToken()` fell through to null on the box and every metadata
         * sync ran unauthenticated. Unauthenticated GitHub is sixty requests
         * an hour, which does not import one repository's issues, let alone a
         * dozen - so the mirrors fetched code perfectly and imported no issues
         * at all, with nothing saying why.
         *
         * Referenced, never inlined, exactly like the two above. Good enough
         * for public repositories, which is all of these; a private mirror
         * needs a PAT in `MIRROR_TOKEN_<ref>` rather than this.
         */
        // `String(...)` because the env helper types a value as
        // `string | number | true` - a bare `||` leaves the number and the
        // boolean, and this field is a string.
        GITHUB_TOKEN: String(env.GITHUB_TOKEN ?? ''),
        GITHUB_SYNC_USER: String(env.GITHUB_SYNC_USER ?? ''),
        GITHUB_SYNC_CREDENTIAL: String(env.GITHUB_SYNC_CREDENTIAL ?? 'github_account'),
        MIRROR_TOKEN_GITHUB_ACCOUNT_FILE: String(env.MIRROR_TOKEN_GITHUB_ACCOUNT_FILE ?? ''),
        TYPESENSE_HOST: '127.0.0.1',
        TYPESENSE_PORT: String(SEARCH_PORT),
        TYPESENSE_PROTOCOL: 'http',
        TYPESENSE_API_KEY: String(env.TYPESENSE_API_KEY ?? ''),
        /*
         * An optional separate credential for mirrors using `credential: stacks`.
         * Account discovery and HQ use the protected github_account file.
         *
         * A fine-grained token scoped to those repositories - Contents: read
         * to fetch them, Commit statuses: read and write to report their runs
         * back - rather than widening `GITHUB_TOKEN`, which every public
         * mirror's metadata sync shares. Referenced, never inlined; without
         * it the private mirrors fail their fetch and say so on the mirror's
         * row, and nothing public is affected.
         */
        MIRROR_TOKEN_STACKS: String(env.MIRROR_TOKEN_STACKS ?? ''),
        /*
         * Where this site's `/api/**` proxy sends same-origin requests.
         *
         * Required, and its absence is why the whole API surface answered 502
         * in production for as long as it did. The page server proxies `/api`
         * to the API process rather than routing it itself, and
         * `resolveApiBase` refuses to guess the port on a deployed box - this
         * one is shared, and the framework default (3008) belongs to whoever
         * claimed it first. With nothing to resolve, every request under
         * `/api` answered 502: health, metrics, the OpenAPI document, the MCP
         * endpoint, the on-demand social cards, and every `fetch('/api/...')`
         * the interface makes. The front page was 200 throughout, which is
         * what the deploy's own verification looks at.
         *
         * Stacks refuses to deploy this shape now (`apiDeploymentProblem`),
         * so a project cannot ship half of the pair again.
         */
        /*
         * The address this instance answers at, which nothing was telling it.
         *
         * `APP_URL` was not in either site's environment, so both processes
         * ran on whatever `.env` shipped - `reviewos.localhost`, or nothing -
         * and every value derived from it was wrong in a way only somebody
         * outside could see: the clone box handed visitors a URL pointing at
         * their own machine, notification emails linked to a host that does
         * not exist, and a passkey would have been registered against the
         * wrong relying party.
         *
         * With the scheme on it, deliberately. `SendNotificationJob` joins it
         * to a path directly, so a bare host produces `reviewos.org/pulls/1`,
         * which is not a link. The consumers that accept a bare host all
         * accept a full URL; the reverse is not true.
         *
         * `domain` above is the same fact for the gateway, and they are read
         * from the same place so the two cannot drift.
         */
        APP_URL: `https://${env.APP_DOMAIN || 'reviewos.org'}`,

        PORT_API: String(API_PORT),

        /*
         * The queue, and the variable whose absence made the worker ornamental.
         *
         * The framework's fallback is `sync`, which runs every job **inline in
         * whatever process dispatched it** - and the release .env carried no
         * `QUEUE_DRIVER` at all, so that is what this instance had been doing.
         * Not visibly broken: the scheduler did its own work in its own
         * process, and a push did the push pipeline inside the post-receive
         * request. But it means the `jobs` table was never written, the worker
         * daemon beside this had nothing to drain however healthy it looked,
         * and a slow webhook receiver held somebody's `git push` open.
         *
         * `docs/self-hosting.md` has said to set this since the queue existed,
         * and the deployed instance was the one place nothing did. It is
         * declared here rather than left to `.env.example` because this file is
         * what actually writes the release's environment.
         *
         * Needs the `jobs` table to have the types the framework writes -
         * `payload text`, `reserved_at integer`. This box's table predated the
         * current migration and had `varchar(255)` and `date`, which is a
         * reservation sweep that fails on every pass and a queue that can never
         * hand a job to anybody. `0000000297-alter-jobs-columns.sql` is that
         * repair, and it runs in preStart before this takes effect.
         */
        ...OBJECT_STORAGE_ENV,
        ...CACHE_ENV,
        QUEUE_DRIVER: 'database',
      },
    },

    /*
     * The API, as its own process.
     *
     * Stacks serves the JSON API from a separate service - `buddy serve:api`,
     * bun-router over `app/Routes.ts` - and the page server above proxies
     * same-origin `/api` requests to it. This site is what makes that process
     * exist; without it the proxy has nowhere to send anything.
     *
     * `path: '/api'`, stated rather than left off.
     *
     * Leaving it off would have been the tidier story - everything in through
     * the page server's loopback proxy, one front door, one set of security
     * headers - and it rests on knowing what ts-cloud does with a server app
     * that declares no path. If the answer is "defaults to `/`" then this site
     * competes with the page server for the same domain and root, which is the
     * collision the note above this block warns about, and the symptom is the
     * whole site answering from whichever service the reverse proxy picked.
     * Not worth being clever about: `/api` is what this process serves, so it
     * is what the route says.
     *
     * The page server's proxy stays useful either way - it is what its own
     * server-side `fetch('/api/...')` calls go through.
     */
    api: {
      root: '.',
      path: '/api',
      domain: env.APP_DOMAIN || 'reviewos.org',
      /*
       * The port is passed as well as declared.
       *
       * `port` is what the reverse proxy and `assertPortsAreFree` read;
       * `serve:api` binds `PORT` and falls back to the framework default of
       * 3008 when it is not set. Those agree only because ts-cloud injects
       * `PORT` per site - which it does, and which is inferred from the page
       * server working rather than stated anywhere. If that ever changed the
       * API would bind 3008, the proxy would keep pointing at 3073, and the
       * result would be the same silent 502 this whole change exists to end.
       * One flag makes it independent of the inference.
       */
      start: `./${BUN_BINARY} node_modules/@stacksjs/buddy/dist/cli.js serve:api --port ${API_PORT}`,
      port: API_PORT,

      /*
       * The repositories, linked the same way the page server links them.
       *
       * The API is not a metadata-only surface: the git wire protocol, raw
       * file reads, archives and attachments all read the bare repositories
       * off disk. A release without this link answers every one of them as an
       * empty repository, which reads as data loss rather than as a broken
       * mount.
       *
       * Deliberately no `migrate` and no docs build. The page server owns both
       * - it is the site ts-cloud picks as the database owner - and running
       * migrations from two services in one deploy is a race whose loser
       * corrupts the schema it was trying to create.
       */
      preStart: [
        ...INSTALL_RUNTIME,
        /*
         * The repositories the *other* site keeps, not a second empty copy.
         *
         * `shared/` belongs to a site, and these two are separate sites, so
         * `../../shared/storage/repos` resolved to `api/shared/...` here and
         * `reviewos/shared/...` over there. This process therefore linked an
         * empty directory of its own and every endpoint that reads a bare
         * repository off disk - the git wire protocol, raw files, archives,
         * LFS - answered as though every repository on the instance were
         * empty. `/api/repos/raw` said "No such file at that ref" for a README
         * the page server was rendering at the same moment.
         *
         * So the link looks for a sibling site whose shared storage actually
         * holds something, rather than naming one: the page site is called
         * `reviewos` today and that is a fact about this configuration, not
         * about the layout. Finding nothing it keeps its own directory, which
         * is what it had - the probe cannot make anything worse, and the
         * `test -d` below still refuses to start a release whose storage does
         * not resolve at all.
         */
        'repos=""; for candidate in ../../../*/shared/storage/repos; do [ -d "$candidate" ] || continue; [ -n "$(ls -A "$candidate" 2>/dev/null)" ] || continue; repos="$(cd "$candidate" && pwd)"; break; done; [ -n "$repos" ] || { repos="$(cd ../.. && pwd)/shared/storage/repos"; mkdir -p "$repos"; }; echo "repositories: $repos"; rm -rf storage/repos; ln -sfn "$repos" storage/repos',
        'test -d storage/repos/ || { echo "storage/repos does not resolve" >&2; exit 1; }',
        // Deleted repositories, in the same place the page site keeps them.
        // See the note there; the same reasoning, and the same directory, so a
        // delete through either process is recoverable from one place.
        'deleted="$(dirname "$(readlink -f storage/repos)")/repos-deleted"; mkdir -p "$deleted"; rm -rf storage/repos-deleted; ln -sfn "$deleted" storage/repos-deleted',
        /*
         * The runner `/api/runner/download` serves, built from this release.
         *
         * An autoscaled machine's first act is downloading it from here, and
         * nothing ever built it: the endpoint answered 404 and every instance
         * the HQ AWS group launched converged, failed the download, and
         * terminated itself two minutes later without a line reaching this
         * box. Built per release so a machine always gets the runner that
         * speaks this release's protocol.
         *
         * Not fatal. A runner that fails to compile means no new autoscaled
         * machines, which is bad; an API that refuses to start over it would
         * take every long-lived runner and every push down with it.
         */
        'bun node_modules/@stacksjs/buddy/dist/cli.js build:runner --target linux-x64 --out dist/runner/linux-x64 || echo "build:runner failed: autoscaled machines cannot download a runner from this release" >&2',
      ],

      exclude: ['storage/repos', ...BLOB_STORAGE_PATHS],

      // The same database, the same key, the same token. `mergeSiteDeployEnv`
      // folds the resolved production values in underneath these, so the two
      // services cannot end up pointed at different databases.
      env: {
        ...DEPLOY_ONLY_ENV,
        // The same address the page site announces. See the note there.
        APP_URL: `https://${env.APP_DOMAIN || 'reviewos.org'}`,
        DB_CONNECTION: 'postgres',
        DB_HOST: '127.0.0.1',
        DB_PORT: '5432',
        DB_DATABASE: 'reviewos',
        DB_USERNAME: 'reviewos',
        DB_PASSWORD: env.DB_PASSWORD || '',
        APP_KEY: env.APP_KEY || '',
        GITHUB_TOKEN: String(env.GITHUB_TOKEN ?? ''),
        GITHUB_SYNC_USER: String(env.GITHUB_SYNC_USER ?? ''),
        GITHUB_SYNC_CREDENTIAL: String(env.GITHUB_SYNC_CREDENTIAL ?? 'github_account'),
        MIRROR_TOKEN_GITHUB_ACCOUNT_FILE: String(env.MIRROR_TOKEN_GITHUB_ACCOUNT_FILE ?? ''),
        TYPESENSE_HOST: '127.0.0.1',
        TYPESENSE_PORT: String(SEARCH_PORT),
        TYPESENSE_PROTOCOL: 'http',
        TYPESENSE_API_KEY: String(env.TYPESENSE_API_KEY ?? ''),
        // Runner claims and reports arrive here, so this process needs the
        // same private-mirror credential as the worker that fetches its code.
        MIRROR_TOKEN_STACKS: String(env.MIRROR_TOKEN_STACKS ?? ''),
        // The same queue as the page server's, for the same reason. This
        // process dispatches too - a webhook received here, a run cancelled
        // through the API - and on `sync` it would do that work inside the
        // request rather than handing it to the worker.
        ...OBJECT_STORAGE_ENV,
        ...CACHE_ENV,
        QUEUE_DRIVER: 'database',
      },
    },
  },
}

// Stacks cloud configuration (for existing Stacks cloud features)
const config: CloudConfig = {
  /**
   * Other projects whose env namespace must never appear in this one.
   *
   * Mostly the tenants sharing this box - they deploy from their own
   * repositories with `cloud.attachTo: 'stacks'` and their own env files, so
   * none of their values belong here. `bughq` runs its own box and `ghost` is
   * what `analyticshq` used to be called; both are listed because their keys
   * did leak in, and the list is a guard, not an inventory.
   *
   * This is what lets the framework recognise an `ANALYTICSHQ_…` key in
   * `.env.*` as somebody else's. Such keys have no reader here, and
   * `buddy deploy` ships this project's env file to every site it deploys - so
   * left in place they write another project's secrets into stacksjs.com's
   * `.env` on disk. Deploy drops them before shipping; `buddy env:check` lists
   * them so they can be moved back to the project that owns them.
   *
   * Adding a slug is cheap and safe as long as its prefix does not collide
   * with a real key here (this project uses APP_, DB_, MAIL_, AWS_, STRIPE_,
   * FRONTEND_, MEILISEARCH_, SEARCH_, HCLOUD_, TS_, DOTENV_, SUDO_, GITHUB_).
   */
  tenants: [
    'analyticshq',
    'ghost',
    'bughq',
    'pantry',
    'reveal',
    'training',
    'verygoodadblock',
    'whitepaper',
    'wildloop',
    'zigutils',
  ],
}

export default config
