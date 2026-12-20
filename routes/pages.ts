import { route } from '@stacksjs/router'
import { pagesEnabled } from '../app/Actions/Pages/host'
import { PAGES_MOUNT, answerPagesRequest } from '../app/Actions/Pages/serve'

/**
 * Serving published sites.
 *
 * Two doors, because a ReviewOS instance is two processes and the Pages host is
 * neither of them:
 *
 * - **`/_pages/{owner}/{repository}/…`** is the canonical one. It is a path, so
 *   `config/server.ts` can proxy it from the page process to this one, the same
 *   way `/git/` is proxied - and an operator's gateway maps
 *   `*.pages.example.com` onto it with one rewrite. It answers only when the
 *   request arrived at `{owner}.<PAGES_DOMAIN>`: the path is registered on every
 *   host, and a site served from the forge's own host would run its script with
 *   every reader's session (see `mountMayServe`).
 * - **the host door** answers any path when the request's `Host` is under
 *   `PAGES_DOMAIN`. It is what a single-process instance and the test suite
 *   drive, and what anybody fronting the API process directly gets.
 *
 * The host door is registered **only when Pages is configured**, and that is
 * deliberate rather than tidy: its pattern is `/*`, which matches everything.
 * An instance that never set `PAGES_DOMAIN` must not have a catch-all in its
 * route table at all - the failure mode of one that does is every 404 in the
 * product going through code that was written for something else.
 *
 * This file is registered last in `app/Routes.ts`, after `git`, for the same
 * reason `git` is registered after everything else: first match wins, and a
 * catch-all that runs before a real route is a route that never runs.
 *
 * The handling itself lives in `app/Actions/Pages/serve.ts`, so it can be
 * driven with a request in a test without registering a catch-all to do it.
 */

route.get(`${PAGES_MOUNT}*`, answerPagesRequest)

if (pagesEnabled())
  route.get('/*', answerPagesRequest)
