import type { CLI } from '@stacksjs/types'
import { dedupeTable, DEDUPE_TARGETS } from '../Actions/Support/dedupe'

/**
 * Remove the duplicate pairs a unique index would refuse.
 *
 * Run before `buddy migrate` on an instance created before December 2026:
 * the migrations that make `issue_labels`, `issue_assignees` and
 * `notification_subscriptions` unique fail while two rows share a key. See
 * `app/Actions/Support/dedupe.ts` for which copy is kept.
 */
export default function (cli: CLI) {
  cli.command('db:dedupe-pairs', 'Remove duplicate label, assignee and subscription rows before their unique indexes')
    .option('--dry-run', 'Count the duplicates and delete nothing')
    .action(async (options: { dryRun?: boolean }) => {
      const dryRun = Boolean(options?.dryRun)
      let total = 0

      for (const target of DEDUPE_TARGETS) {
        const count = await dedupeTable(target, dryRun)
        total += count
        console.log(`${target.table}: ${count} duplicate row(s) ${dryRun ? 'found' : 'removed'}`)
      }

      console.log(total === 0 ? 'No duplicates.' : `${total} in all${dryRun ? '; run without --dry-run to remove them' : ''}.`)
    })
}
