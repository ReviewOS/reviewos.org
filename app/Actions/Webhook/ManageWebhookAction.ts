import { Action } from '@stacksjs/actions'
import { schema, isEnumInput } from '@stacksjs/validation'
import { authorizeRepository } from '../Repo/authorize'
import { pingPayload, WEBHOOK_EVENTS } from '../../Webhooks/payloads'
import { inspectUrl } from './ssrf'
import { readFlag } from '../inputs'
import { refuse, succeed } from '../Support/forge'

/**
 * Create, update, or delete a repository's webhook.
 *
 * One endpoint with the operation in the body, for the reason the release and
 * label endpoints are one each: all three share the rule that decides whether
 * this URL is allowed to be called at all, and splitting them is how that rule
 * ends up written three times and forgotten once. That rule is the security
 * boundary of the whole feature, so it gets one home.
 *
 * `repository:settings` rather than `repository:push`. A webhook sends this
 * repository's activity to a server the configurer chooses, which is a decision
 * about the project rather than a change to its code.
 *
 * **The URL is checked before it is stored, and again before every delivery.**
 * Checking only at delivery would accept a URL the interface then displays as
 * working; checking only here would be defeated by DNS, which the configurer
 * controls and can change a second later. Both, and neither is redundant.
 */
export default new Action({
  name: 'ManageWebhook',
  description: 'Create, update, or delete a webhook',
  method: 'POST',

  /*
   * Declared here so the reference lists them and the validator enforces them
   * from the same object. Read against the handler rather than the field name:
   * a declared rule is enforced, so a wrong one turns an ordinary request into
   * a 422.
   */
  validations: {
    owner: { rule: schema.string().required() },
    repo: { rule: schema.string() },
    repository: { rule: schema.string() },
    operation: { rule: schema.enum(['create', 'update', 'delete', 'deliveries']) },
    id: { rule: schema.number() },
    url: { rule: schema.string() },
    // Accepted only to be refused on update with a reason: a secret is
    // generated, never chosen. `rotate_secret` asks for a new one.
    secret: { rule: schema.string() },
    rotate_secret: { rule: schema.boolean() },
    content_type: { rule: schema.string() },
    active: { rule: schema.boolean() },
    limit: { rule: schema.number() },
    // `*` or a list of event names, as a comma-separated string or an array.
    // Both spellings reach `readEvents`, so neither is refused here.
    events: { rule: schema.custom(() => true, 'Events must be * or a list this product sends') },
  },

  responses: {
    200: { description: 'The webhook as it now stands, or its recent deliveries when `operation` is `deliveries`.' },
    201: { description: 'The webhook, with the secret shown once.' },
    401: { description: 'Unauthenticated.' },
    403: { description: 'Managing webhooks needs administration access to the repository.' },
    422: { description: 'A URL this instance will not deliver to, or an event name it does not send. The SSRF policy refuses loopback and private ranges unless the operator allowed the host.' },
    404: { description: 'No such repository or webhook, or none this caller may see.' },
  },

  async handle(request: RequestInstance) {
    const auth = await authorizeRepository(request, 'repository:settings')
    if (!auth.ok)
      return refuse(request, auth.error, auth.status)

    const { repository, user } = auth.context
    const operation = String(request.get('operation') ?? 'create').trim().toLowerCase()

    if (operation === 'deliveries') {
      /*
       * The delivery log, which the settings page has always shown and no
       * endpoint served.
       *
       * `deliveries.ts` opens by saying it is "pure over plain rows, so the
       * page and the endpoint cannot disagree" - and there was no endpoint. The
       * parity check found it. The log answers one question and it is always
       * the same one, "you never called my endpoint", so an agent debugging its
       * own webhook needed exactly this and had to read HTML for it.
       */
      const id = Number(request.get('id'))
      const existing = await owned(id, Number(repository.id))

      if (!existing)
        return refuse(request, 'No such webhook', 404)

      const { foldAttempts, health, parseDelivery } = await import('./deliveries')

      const rows = await db
        .selectFrom('webhook_deliveries')
        .selectAll()
        .where('webhook_id', '=', id)
        .orderBy('id', 'desc')
        .limit(Math.min(Math.max(1, Number(request.get('limit')) || 50), 200))
        .execute()

      const deliveries = foldAttempts(rows.map(row => parseDelivery(row)))

      return succeed(request, {
        deliveries,
        // The same summary the page shows. Two implementations of "is this
        // webhook healthy" would eventually disagree, and the one somebody
        // reads in a script would be the wrong one.
        health: health(deliveries),
      }, '')
    }

    if (operation === 'delete') {
      const id = Number(request.get('id'))
      const existing = await owned(id, Number(repository.id))

      if (!existing)
        return refuse(request, 'No such webhook', 404)

      // The deliveries go with it. They are a log of calls to an endpoint that
      // no longer exists, and keeping them would leave rows pointing at nothing
      // - the delivery page has no way to render them and no reason to.
      await db.deleteFrom('webhook_deliveries').where('webhook_id', '=', id).execute()
      await db.deleteFrom('webhooks').where('id', '=', id).execute()

      return succeed(request, { deleted: id }, 'Webhook deleted')
    }

    if (operation !== 'create' && operation !== 'update')
      return refuse(request, 'An operation is create, update or delete', 422)

    const url = String(request.get('url') ?? '').trim()
    const verdict = inspectUrl(url)

    // Refused with the reason `ssrf.ts` wrote, because the person reading it is
    // the one who typed the URL: "that address is on this machine" tells them
    // what to change and a code does not.
    if (!verdict.allowed)
      return refuse(request, verdict.message ?? 'That URL cannot be used', 422)

    const events = readEvents(request.get('events'))
    if (!events)
      return refuse(request, 'Events must be * or a list this product sends', 422)

    const contentType = String(request.get('content_type') ?? 'application/json')
    if (!isEnumInput(contentType, ['application/json', 'application/x-www-form-urlencoded']))
      return refuse(request, 'Unsupported webhook content type', 422)
    const active = request.get('active') === undefined ? true : (readFlag(request.get('active')) ?? false)

    if (operation === 'update') {
      const id = Number(request.get('id'))
      const existing = await owned(id, Number(repository.id))

      if (!existing)
        return refuse(request, 'No such webhook', 404)

      /*
       * The secret is replaced only by rotation, and rotation generates it.
       *
       * This used to take whatever `secret` the caller sent, so the rule the
       * create path states - generated, never chosen - held for exactly one
       * request: the next update could set it to `password` and the receiver
       * would verify signatures against that. A supplied value is refused
       * rather than ignored, because a caller who sent one believes the
       * receiver should now use it, and silently keeping the old one would
       * fail every delivery with no hint why.
       *
       * Still never blanked: an update that cleared it would quietly turn
       * signature checking off at the receiver, which is the one failure
       * nobody would look for.
       */
      if (String(request.get('secret') ?? '') !== '')
        return refuse(request, 'A webhook secret is generated, never chosen. Send rotate_secret to replace it with a new one.', 422)

      const secret = readFlag(request.get('rotate_secret')) ? crypto.randomUUID().replaceAll('-', '') : ''

      await db
        .updateTable('webhooks')
        .set({
          url,
          events,
          content_type: contentType,
          active,
          // Re-enabling resets the counter: it was switched off for sustained
          // failure, and keeping the count would switch it off again on the
          // first hiccup after somebody fixed their endpoint.
          ...(active && !existing.active ? { consecutive_failures: 0 } : {}),
          ...(secret ? { secret } : {}),
        })
        .where('id', '=', id)
        .execute()

      // A rotated secret is shown once, here, exactly as a new webhook's is.
      return succeed(request, { id, url, events, active, ...(secret ? { secret } : {}) }, secret ? 'Webhook secret rotated' : 'Webhook updated')
    }

    // Generated rather than accepted. A secret somebody chooses is one they
    // reuse, and there is nothing a caller gains by picking it: they are told
    // it once, here, and it is the only time it leaves the server in the clear.
    //
    // This said so and then accepted one anyway - `secret` from the request
    // won whenever it was sent, so the generator only ran for callers who left
    // it out. A supplied value is ignored here rather than refused, because the
    // response carries the secret actually stored, so the caller cannot be
    // misled about it; on update, where nothing would tell them, it is refused.
    const secret = crypto.randomUUID().replaceAll('-', '')

    const created = await db
      .insertInto('webhooks')
      .values({
        repository_id: Number(repository.id),
        url,
        secret,
        events,
        content_type: contentType,
        active,
        consecutive_failures: 0,
      })
      .returning(['id'])
      .executeTakeFirst()

    const id = Number(created?.id)

    // A ping, immediately. Verifying an endpoint should exercise the real path
    // - the same signature, the same headers, the same SSRF checks - because a
    // special verification path proves the special path works.
    if (active && id) {
      const { default: DeliverWebhookJob } = await import('../../Jobs/DeliverWebhookJob')
      const owner = String(request.get('owner') ?? '').trim().toLowerCase()

      await DeliverWebhookJob.dispatch({
        webhookId: id,
        event: 'ping',
        body: JSON.stringify(pingPayload(
          { id: Number(repository.id), owner, name: repository.name },
          user ? { handle: String(user.handle ?? ''), id: Number(user.id) } : null,
          new Date().toISOString(),
        )),
        deliveryId: crypto.randomUUID(),
        attempt: 1,
      })
    }

    return succeed(request, { id, url, events, active, secret }, 'Webhook created', { status: 201 })
  },
})

/** A webhook, but only if it belongs to this repository. */
async function owned(id: number, repositoryId: number): Promise<any> {
  if (!Number.isInteger(id) || id <= 0)
    return null

  return db
    .selectFrom('webhooks')
    .select(['id', 'active'])
    .where('id', '=', id)
    .where('repository_id', '=', repositoryId)
    .executeTakeFirst()
}

/**
 * The subscription list, or null when it names something this product does not
 * send.
 *
 * Refused rather than silently dropped: a webhook subscribed to a typo would be
 * silent forever, and the configurer's only clue would be that nothing ever
 * arrives - which is indistinguishable from the endpoint being wrong.
 */
function readEvents(value: unknown): string | null {
  const raw = Array.isArray(value) ? value : String(value ?? '*').split(',')
  const list = raw.map(entry => String(entry).trim()).filter(Boolean)

  if (list.length === 0)
    return null

  if (list.includes('*'))
    return '*'

  const known = new Set<string>(WEBHOOK_EVENTS as readonly string[])
  if (list.some(entry => !known.has(entry)))
    return null

  return [...new Set(list)].join(',')
}

