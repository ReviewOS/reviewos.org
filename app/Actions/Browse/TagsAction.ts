import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation'
import { browseContext } from './context'
import { tagsWithHeads } from '../Git/tags'
import { tagNames } from './load'

/**
 * Every tag, newest first.
 *
 * By the date the tag points at rather than alphabetically, because
 * alphabetical order puts v10 between v1 and v2, which is useless on a release
 * list.
 *
 * `tags` stays the list of names it always was. `heads` is what the tags page
 * shows - each tag with the commit it resolves to - from the same single
 * `for-each-ref`, so a token sees what the page sees.
 */
export default new Action({
  name: 'BrowseTags',
  description: 'List a repository tags',
  method: 'GET',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    owner: { rule: schema.string() },
    repo: { rule: schema.string() },
    ref: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    const browse = await browseContext(request)
    if (!browse.ok)
      return response.json({ error: browse.error }, browse.status)

    const [tags, heads] = await Promise.all([
      tagNames(browse.context.diskPath),
      tagsWithHeads(browse.context.diskPath, 200),
    ])

    return response.json({ tags, heads })
  },
})
