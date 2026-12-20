import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { currentUser } from '../Identity/lookup'
import { refuseAccessToken } from '../Tokens/guard'
import { vapidKeys } from './vapid'
import { dbTimestamp } from '../Support/sql'
import { vetDestination } from '../Webhook/ssrf'

/**
 * Register, refresh, or drop this browser's push subscription.
 *
 * One endpoint with the operation in the body, because all three turn on the
 * same question - is this endpoint already ours - and splitting them is how
 * that check ends up written three times and forgotten once.
 *
 * **Upserted on the endpoint, not created.** A browser re-subscribes on its own
 * schedule: after a service worker update, after a permission re-grant, after
 * the push service rotates the endpoint. Inserting each time would leave one
 * person with nine rows and ring them nine times, and every one of those rows
 * would be live.
 *
 * The endpoint is unique across the table rather than per user, deliberately.
 * It names one browser, and if it somehow moved between accounts the old owner
 * must stop receiving - a duplicate scoped per user would keep ringing them.
 */
export default new Action({
  name: 'PushSubscribe',
  description: 'Register or remove this browser for push notifications',
  method: 'POST',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    auth: { rule: schema.string() },
    endpoint: { rule: schema.string() },
    operation: { rule: schema.string() },
    p256dh: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    // No access token, whatever it carries. See `app/Actions/Tokens/guard.ts`:
    // a push subscription decides where the account's notifications are sent,
    // and a token that could add one could read them on its own endpoint.
    const tokenRefusal = await refuseAccessToken(request)
    if (tokenRefusal)
      return tokenRefusal

    const user = await currentUser(request)
    if (!user)
      return response.json({ error: 'Unauthenticated' }, 401)

    const endpoint = String(request.get('endpoint') ?? '').trim()

    if (!endpoint || !/^https:\/\//.test(endpoint))
      return response.json({ error: 'A push endpoint is an https URL' }, 422)

    if (String(request.get('operation') ?? '') === 'delete') {
      // Scoped to this user. Without that, anybody who learns an endpoint could
      // unsubscribe somebody else's browser - which is not a disclosure, but is
      // a way to silence a reviewer.
      await db
        .deleteFrom('push_subscriptions')
        .where('user_id', '=', user.id)
        .where('endpoint', '=', endpoint)
        .execute()

      return response.json({ subscribed: false })
    }

    /*
     * Vetted like a webhook, because it is one.
     *
     * The server POSTs to this URL on every notification, so "any https URL"
     * was a way to have this instance call its own metadata service or an
     * admin port on the LAN, with the push test button reporting back whether
     * the target answered 404 or 410. The check is on every address the name
     * resolves to, and it runs again at send time in `pushToUser`: a name that
     * was public when somebody subscribed is not promised to stay that way.
     */
    const destination = await vetDestination(endpoint, { requireHttps: true, allowList: false })
    if (!destination.allowed)
      return response.json({ error: 'That is not a push service this instance will deliver to' }, 422)

    const p256dh = String(request.get('p256dh') ?? '').trim()
    const auth = String(request.get('auth') ?? '').trim()

    // Both, or neither is any use. A row with one key is one that can never
    // accept an encrypted payload, and an encrypted payload is the only kind
    // the protocol has - so it would sit there failing forever.
    if (!p256dh || !auth)
      return response.json({ error: 'A subscription needs both keys' }, 422)

    // `last_seen_at` is one of the four columns this schema declares as a
    // date rather than as an ISO string, so it needs the literal both engines
    // take - see `dbTimestamp`.
    const now = dbTimestamp()
    const userAgent = String(request.header?.('user-agent') ?? '').slice(0, 500)

    const existing = await db
      .selectFrom('push_subscriptions')
      .select(['id', 'user_id', 'public_key', 'auth_secret'])
      .where('endpoint', '=', endpoint)
      .executeTakeFirst()

    /*
     * Moving an endpoint to another account needs the browser's own keys.
     *
     * The upsert used to hand the row to whoever posted its endpoint, so
     * anybody who learned one - from a log, a shared screen, a proxy - could
     * take a reviewer's subscription over and overwrite its keys, and the
     * reviewer's browser would go quiet. The legitimate move, one browser
     * signed out of one account and into another, re-subscribes with the same
     * keys, and the auth secret is something only that browser and this server
     * hold. So the same keys move the row and different ones do not.
     */
    if (existing && Number(existing.user_id) !== Number(user.id)
      && (String(existing.public_key) !== p256dh || String(existing.auth_secret) !== auth)) {
      return response.json({ error: 'That subscription cannot be registered' }, 409)
    }

    if (existing) {
      await db
        .updateTable('push_subscriptions')
        .set({ user_id: user.id, public_key: p256dh, auth_secret: auth, user_agent: userAgent, last_seen_at: now })
        .where('id', '=', Number(existing.id))
        .execute()
    }
    else {
      await db.insertInto('push_subscriptions').values({
        user_id: user.id,
        endpoint,
        // The wire names map to the column names here, which is the one place
        // the Push API vocabulary belongs.
        public_key: p256dh,
        auth_secret: auth,
        user_agent: userAgent,
        last_seen_at: now,
      }).execute()
    }

    // The public key travels back so the page can confirm the browser
    // subscribed against the key this instance actually holds. A mismatch is
    // otherwise invisible until the first notification silently fails.
    return response.json({ subscribed: true, publicKey: vapidKeys()?.publicKey ?? null })
  },
})
