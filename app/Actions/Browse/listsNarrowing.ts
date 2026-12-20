/**
 * Narrowing the issue list to one label or one milestone.
 *
 * The labels page linked every count to `issues?label=` and the milestones page
 * to `issues?milestone=`, and the issue list read neither: every one of those
 * links opened the whole list, which reads as the filter being broken rather
 * than as the filter not existing.
 *
 * Resolved against the repository before anything is applied, so a label from
 * another repository, or a milestone id somebody typed, cannot reach into rows
 * that are not this list's. A name or id that matches nothing makes the list
 * empty rather than being ignored: silently widening a filter shows people the
 * rows they asked not to see.
 */

import { db } from '@stacksjs/database'
import { raw } from 'bun-query-builder'

export interface IssueNarrowing {
  /** The label's name, as the labels page links it. */
  label?: string | null
  /** The milestone's id, as the milestones page links it, or its title. */
  milestone?: string | number | null
}

export interface ResolvedNarrowing {
  /** The label asked for, trimmed; empty when there is none. */
  label: string
  /** The milestone asked for, trimmed; empty when there is none. */
  milestone: string
  /** What the milestone is called, for the line saying what the list shows. */
  milestoneTitle: string | null
  /** A narrowing was asked for and nothing in this repository answers to it. */
  matchesNothing: boolean
  /** Adds the narrowing to a query over `issues`. */
  apply: <T>(builder: T) => T
}

/** The milestone value, when it is one: a positive integer id or a title. */
function milestoneKey(raw: unknown): { id: number } | { title: string } | null {
  const value = String(raw ?? '').trim()
  if (value === '')
    return null

  if (/^\d+$/.test(value)) {
    const id = Number(value)
    return Number.isSafeInteger(id) && id > 0 ? { id } : { title: value }
  }

  return { title: value }
}

export async function resolveIssueNarrowing(repositoryId: number, narrowing: IssueNarrowing): Promise<ResolvedNarrowing> {
  const label = String(narrowing.label ?? '').trim()
  const milestone = String(narrowing.milestone ?? '').trim()
  const clauses: Array<(builder: any) => any> = []
  let matchesNothing = false
  let milestoneTitle: string | null = null

  if (label !== '') {
    const rows: any[] = await db
      .selectFrom('repository_labels')
      .select(['id'])
      .where('repository_id', '=', repositoryId)
      .where('name', '=', label)
      .execute()

    const ids = rows.map(row => Number(row.id)).filter(id => Number.isSafeInteger(id) && id > 0)

    if (ids.length === 0) {
      matchesNothing = true
    }
    else {
      /*
       * A correlated EXISTS rather than a list of issue ids, for the reason
       * `ListIssuesAction` gives: a label on fifty thousand issues is fifty
       * thousand bound parameters. Nothing here is bound - the only values are
       * label ids this function read and checked to be integers.
       */
      clauses.push(builder => builder.whereRaw(raw(
        `EXISTS (SELECT 1 FROM issue_labels WHERE issue_labels.issue_id = issues.id AND issue_labels.label_id IN (${ids.join(', ')}))`,
      )))
    }
  }

  const key = milestoneKey(milestone)
  if (key) {
    let query = db
      .selectFrom('milestones')
      .select(['id', 'title'])
      .where('repository_id', '=', repositoryId)

    query = 'id' in key ? query.where('id', '=', key.id) : query.where('title', '=', key.title)

    const row: any = await query.executeTakeFirst()

    if (!row) {
      matchesNothing = true
    }
    else {
      milestoneTitle = String(row.title)
      const id = Number(row.id)
      clauses.push(builder => builder.where('issues.milestone_id', '=', id))
    }
  }

  return {
    label,
    milestone,
    milestoneTitle,
    matchesNothing,
    apply: <T>(builder: T): T => clauses.reduce((current: any, clause) => clause(current), builder),
  }
}
