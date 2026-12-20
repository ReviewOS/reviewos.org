import type { SubscriptionReason } from './definitions'
/**
 * Emitting a domain event, from the one place the state changed.
 *
 * A thin helper rather than nine call sites each assembling a payload, because
 * the payload has eight fields and the two that matter most - who caused it, and
 * what it is about - are the two an inline object gets wrong. Getting `actorId`
 * wrong means notifying somebody about their own action, which is the fastest
 * way to teach people to ignore notifications.
 *
 * **Emitted after the write, never before.** Every caller here has already
 * changed something by the time it runs: a branch has moved, a row says merged.
 * An event sent first and then rolled back is a notification about something
 * that did not happen, and there is no way to take it back.
 *
 * **Never throws.** A notification is a consequence of somebody's action and
 * must not be able to fail it. `dispatch` is synchronous under the current
 * queue driver, so an exception here would propagate into the action that
 * caused it and report a failure for something that succeeded.
 */

import type { EventSubject, NotificationEvent } from './definitions'
import { dispatch } from '@stacksjs/events'
import { MENTION_LIMIT, readersAmong, repositoryForAccess, subscribe } from './recipients'

/**
 * The events only programs hear.
 *
 * `string` until the event map stopped carrying an index signature, which is
 * the change that made a dispatch to an undeclared name a compile error rather
 * than a message that reached nobody. Listed here because these names are not
 * `NotificationEvent`: nobody is subscribed to them and no inbox entry is
 * written, they go to the webhook listener and stop there.
 */
export type ProgramEvent =
  | 'artifact:expired'
  | 'check:reported'
  | 'deployment:status'
  | 'job:transitioned'
  | 'pr:ready_for_review'
  | 'pr:reopened'
  | 'pr:synchronized'
  | 'run:action_required'
  | 'run:transitioned'
  | 'status:reported'
  | 'test:flaky'
  | 'test:monitor'
  | 'test:recorded'

export interface EmitOptions extends EventSubject {
  /** People to reach whatever they are subscribed to. A requested reviewer. */
  addressed?: number[]
  /** People just assigned. Reached directly, and subscribed as `assigned`. */
  assigned?: number[]
  /**
   * People `@mentioned` in what was just written. Reached unless they opted
   * out of the thread or ignore the repository, and subscribed as `mentioned`.
   * At most `MENTION_LIMIT` of them.
   */
  mentioned?: number[]
  /**
   * Subscribe the actor to what they just touched.
   *
   * Opening, commenting on, or being assigned to something subscribes you, and
   * the reason is recorded so the notification can say why it arrived. Off for
   * events where the actor is acting *on* somebody else's thread without
   * joining it - closing a stale issue should not sign you up for the rest of
   * the conversation.
   */
  subscribeActor?: SubscriptionReason | false
}

export async function notify(event: NotificationEvent, options: EmitOptions): Promise<void> {
  try {
    if (options.subscribeActor) {
      await subscribe({
        userId: options.actorId,
        subjectType: options.subjectType,
        subjectId: options.subjectId,
        reason: options.subscribeActor,
      })
    }

    /*
     * Anybody addressed directly is subscribed too, so the next event on the
     * thread reaches them without being addressed again. A reviewer asked once
     * should hear about the reply to their own comment.
     *
     * **Only people who can read the repository.** A mention is whatever handle
     * the author typed, so every `@name` in a private issue used to become a
     * permanent subscription for that person - recorded as a review request,
     * which it was not - and a notification carrying the issue's title.
     * Each kind is subscribed under its own reason, because the reason is the
     * sentence the reader is shown and acts on when they want less of it.
     */
    const mentioned = unique(options.mentioned, options.actorId).slice(0, MENTION_LIMIT)
    const assigned = unique(options.assigned, options.actorId)
    const addressed = unique(options.addressed, options.actorId)

    const everyone = [...mentioned, ...assigned, ...addressed]
    const readers = everyone.length > 0
      ? await readersAmong(await repositoryForAccess(options.subjectType === 'repository' ? options.subjectId : options.repositoryId), everyone)
      : new Set<number>()

    const direct: Array<[number[], SubscriptionReason]> = [
      [addressed, 'review_requested'],
      [assigned, 'assigned'],
      [mentioned, 'mentioned'],
    ]

    for (const [people, reason] of direct) {
      for (const userId of people.filter(id => readers.has(id))) {
        // `subscribe` never overwrites, so somebody who unsubscribed from the
        // thread stays unsubscribed however often they are mentioned in it.
        await subscribe({
          userId,
          subjectType: options.subjectType,
          subjectId: options.subjectId,
          reason,
        })
      }
    }

    // The payload carries the filtered lists. The listener checks access again
    // anyway, because that is the rule's home, but nothing downstream - the
    // webhook listener included - should be handed the ids of strangers.
    const payload: EmitOptions = {
      ...options,
      addressed: addressed.filter(id => readers.has(id)),
      assigned: assigned.filter(id => readers.has(id)),
      mentioned: mentioned.filter(id => readers.has(id)),
    }

    // The event name travels in the payload as well as being the channel. The
    // listener needs it to pick a sentence, and the two event libraries in play
    // disagree about whether a handler is told which event fired.
    dispatch(event, { ...payload, event })
  }
  catch (error) {
    console.error(`[notify] ${event} could not be emitted:`, error)
  }
}

/** Positive integer ids, once each, without the actor. */
function unique(ids: readonly number[] | undefined, actorId: number): number[] {
  return [...new Set((ids ?? []).map(Number))].filter(id => Number.isInteger(id) && id > 0 && id !== actorId)
}

/**
 * Emit an event that only programs care about.
 *
 * No subscriptions, no inbox entry, no activity - it goes to the webhook
 * listener and stops there. `pr:synchronized` is the case it exists for: a
 * reviewing agent needs to know the head moved, and telling every reviewer
 * about every push is how an inbox becomes something people filter.
 *
 * Separate from `notify` rather than a flag on it, because the difference is
 * not a setting. `notify` subscribes people, and a function that sometimes does
 * and sometimes does not is one whose call sites have to be read carefully
 * forever.
 *
 * Never throws, for the same reason `notify` does not: by the time this runs
 * the push has landed, and a webhook must not be able to fail it.
 */
export async function notifyProgramsOnly(event: ProgramEvent, subject: EventSubject): Promise<void> {
  try {
    dispatch(event, { ...subject, event })
  }
  catch (error) {
    console.error(`[notify] ${event} could not be emitted:`, error)
  }
}
