import { Action } from '@stacksjs/actions'
import { currentUser } from '../Identity/lookup'
import { refuseAccessToken } from '../Tokens/guard'
import { dashboardFeed, withHandles } from './read'
import { coerced } from '../inputs'

/**
 * What happened in the repositories this reader watches.
 *
 * The dashboard page renders its first page on the server, like every other
 * page here. This exists for the second page and beyond: a feed is the one
 * screen people page through, and a full reload per page would lose their
 * scroll position every time.
 *
 * Keyset paginated. `before` is the id of the last row the reader has, so every
 * page costs the same - `OFFSET 200` would make Postgres read and discard two
 * hundred rows to return twenty, and the pages people actually reach are the
 * expensive ones.
 */
export default new Action({
  name: 'DashboardFeed',
  description: 'Activity from the repositories the caller watches',
  method: 'GET',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    before: { rule: coerced },
  },

  async handle(request: RequestInstance) {
    // No access token, whatever it carries. See `app/Actions/Tokens/guard.ts`:
    // the feed covers every repository the account can see, and a token reaching
    // one repository would read activity in all of them.
    const tokenRefusal = await refuseAccessToken(request, 'An access token cannot read the dashboard feed. It spans every repository the account can see, which is wider than any token\'s reach. Read it from a browser you are signed in to.')
    if (tokenRefusal)
      return tokenRefusal

    const user = await currentUser(request)
    if (!user)
      return response.json({ error: 'Unauthenticated' }, 401)

    const before = Number(request.get('before'))

    const page = await withHandles(await dashboardFeed({
      viewerId: user.id,
      before: Number.isInteger(before) && before > 0 ? before : null,
    }))

    return response.json({
      entries: page.entries.map(entry => ({
        id: entry.id,
        actor: entry.actorHandle,
        verb: entry.verb,
        phrase: entry.phrase,
        target: entry.target,
        title: entry.title,
        url: entry.url,
        at: new Date(entry.at).toISOString(),
      })),
      // Null means there is no more, which is what the page needs to stop
      // offering a button that would return nothing.
      cursor: page.cursor,
    })
  },
})
