import { Action } from '@stacksjs/actions'
import { schema, isEnumInput } from '@stacksjs/validation'
import { setSubjectMute } from './muteSubject'
import { currentUser } from '../Identity/lookup'
import { refuseAccessToken } from '../Tokens/guard'
import { MUTE_DURATIONS, muteExpiry } from './settings'
import { coerced } from '../inputs'
import { refuse, succeed } from '../Support/forge'

const SUBJECTS = ['repository', 'organization', 'issue', 'pull_request'] as const

/**
 * Mute or unmute a repository, organization, issue, or pull request.
 *
 * Reachable from wherever the subject appears rather than only from settings,
 * because a mute somebody has to go and find is a mute they will not use: they
 * will turn notifications off entirely instead, and then be unreachable for the
 * review everybody is waiting on.
 *
 * Muting is not unwatching. The subscription is left alone, so unmuting restores
 * exactly what was there.
 */
export default new Action({
  name: 'MuteNotifications',
  description: 'Mute or unmute notifications for a subject',
  method: 'POST',

  // Declared so the document can publish them: every key is one the handler
  // reads. **Enforced, not descriptive**: the framework checks these before the
  // handler runs and answers 422 itself, so a named type here is a promise that
  // the endpoint refuses every other spelling of the value. A field the handler
  // coerces takes `coerced` from `app/Actions/inputs.ts` instead.
  validations: {
    duration: { rule: schema.string() },
    muted: { rule: schema.string() },
    subject_id: { rule: coerced },
    subject_type: { rule: schema.string() },
  },

  async handle(request: RequestInstance) {
    // No access token, whatever it carries. See `app/Actions/Tokens/guard.ts`:
    // muting is an account setting, and a narrow token silencing what its owner
    // hears about is a token hiding its own work.
    const tokenRefusal = await refuseAccessToken(request, 'An access token cannot change notification settings. Do this from a browser you are signed in to.')
    if (tokenRefusal)
      return tokenRefusal

    const user = await currentUser(request)
    if (!user)
      return refuse(request, 'Unauthenticated', 401)

    const subjectType = String(request.get('subject_type') ?? '')
    if (!isEnumInput(subjectType, SUBJECTS))
      return refuse(request, 'A subject is a repository, organization, issue, or pull request', 422)

    const subjectId = Number(request.get('subject_id'))
    if (!Number.isInteger(subjectId) || subjectId <= 0)
      return refuse(request, 'A subject is required', 422)

    // Unmuting deletes the row rather than expiring it. There is nothing worth
    // keeping about a mute somebody has ended.
    if (request.get('muted') === false || String(request.get('muted') ?? '') === 'false') {
      const existing = await db
        .selectFrom('notification_mutes')
        .select(['id'])
        .where('user_id', '=', user.id)
        .where('subject_type', '=', subjectType)
        .where('subject_id', '=', subjectId)
        .executeTakeFirst()

      if (existing) {
        await db
          .deleteFrom('notification_mutes')
          .where('id', '=', Number(existing.id))
          .execute()
      }

      return succeed(request, { subject_type: subjectType, subject_id: subjectId, muted: false }, 'Unmuted')
    }

    const duration = String(request.get('duration') ?? 'forever')
    if (!isEnumInput(duration, MUTE_DURATIONS))
      return refuse(request, `A duration is one of ${MUTE_DURATIONS.join(', ')}`, 422)

    const schedule = await db
      .selectFrom('notification_schedules')
      .select(['timezone'])
      .where('user_id', '=', user.id)
      .executeTakeFirst()

    const expiresAt = muteExpiry(
      duration,
      String(schedule?.timezone ?? 'UTC'),
      Date.now(),
    )

    const expiresAtText = expiresAt === null ? null : new Date(expiresAt).toISOString()

    const created = await setSubjectMute(user.id, { type: subjectType, id: subjectId }, expiresAtText)

    return succeed(request, {
      subject_type: subjectType,
      subject_id: subjectId,
      muted: true,
      expires_at: expiresAtText,
    }, 'Muted', { status: created ? 201 : 200 })
  },
})
