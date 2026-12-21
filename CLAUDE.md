# Study Cards

Multi-deck flashcard study app: Next.js 16 + Payload CMS 3 (single repo, single deployment) on top of MongoDB.

## Architecture

- **Next.js App Router** (`src/app`); Payload admin lives at `/admin` via the `(payload)` route group; everything else is the user-facing app under `(app)`.
- **Payload 3** is embedded — `src/payload.config.ts` is loaded by `withPayload(nextConfig)` in `next.config.ts`.
- **MongoDB** via `@payloadcms/db-mongodb`. Local dev uses `docker-compose.yml` (single mongo:8 container). Production is MongoDB Atlas.
- **Auth**: dual path. Payload's built-in email/password (admins, bootstrap) + Auth.js v5 Google provider (`src/auth.ts`). Both converge on the Payload `users` collection. Google sign-in **only succeeds if the email already exists** in `users` — admin-curated allow-list, no auto-provisioning.
- **Claude connector (MCP)**: remote MCP server at `/api/mcp` with its own OAuth 2.1 server (`src/lib/mcp/`), so Claude sessions read and edit decks in production. Card faces are exchanged as Card Markdown (`src/lexical/markdown.ts`). See `docs/MCP.md`.
- **i18n**: bilingual (cs/en). Frontend uses a tiny in-house dictionary (`src/lib/i18n/{cs,en}.json` + provider). Payload admin uses `@payloadcms/translations/languages` (`cs`, `en`). Content (cards, etc.) is stored verbatim, no per-record translation.

## Data model (Payload collections)

- `users` — auth, role (`admin` | `user`), `preferredLanguage`, `googleId`. Allow-list: only admins can create users.
- `studies` — top-level decks.
- `subjects` — child of study; `mode = flat | topical` (validated): flat means cards attach directly; topical means cards must belong to a topic under the subject.
- `topics` — child of subject (only for topical subjects).
- `cards` — `front` and `back` are Payload Lexical rich text. Custom blocks: `mathBlock` (rendered as `<div class="math-block">`), `code` (fenced code, → `<pre class="code-block">`), `fraction` (inline, → `<span class="frac">`), `tag` (inline, → `<span class="tag">`). Frontend renderer is `src/lexical/render.tsx`. Legacy HTML importer is `src/lexical/html-import.ts`.
- `progress` — per-user per-card state. Composite unique index on `(user, card)`.
- `questions` — test bank (single choice, Moodle-style). `subject` (required), `topic` (optional even for topical subjects, but must belong to the subject; deliberately not the card placement rule), `section` (free text for filtering/stats), `order`, `stem`, `options` (exactly 4 × `{ text, explanation }`), `correct` (0–3, 0 = A), `source`, `note`, `externalId` (stable id from an import file; unique per subject through a partial unique index `subject_1_externalId_1_unique` on string values, which Payload can't declare, so `ensureQuestionIndexes` in `src/lib/questions/indexes.ts` creates it in `onInit`; the import and MCP also check it up front), auto `preview`. Plain text, not Lexical. Admin-only writes. An `afterDelete` hook removes the question's progress rows (admin, REST and MCP alike). Shape rules live in `src/lib/questions/validation.ts`, shared by the MCP tools.
- `questionProgress` — per-user per-question state: `attempts`, `correctCount`, `lastCorrect`, `mastered` (= last answer correct; a wrong answer clears it), `lastAnsweredAt`, `resetAt` (informational), `resetGen` (bumped by every reset; answers made under an older generation are ignored), `recentEventIds` (last 50 answer event ids, for replay dedupe), `rev` (compare-and-set version, `$inc`'d by every write). Written through the collection's Mongoose model with compare-and-set on `rev` (`src/lib/questions/progress-store.ts`), since the Local API has no conditional update. Composite unique index on `(user, question)` (Mongo collection `questionprogresses`, built by Mongoose `autoIndex` on connect).

## Learning modes

`src/lib/learning/`:
- `buildTutorialDeck` — sort by `order`, each card once.
- `buildLearningDeck` — Fisher-Yates shuffle.
- `markKnown` — drop the front card.
- `markUnknown` — re-insert at a random offset in [2, 5] from the front.

Session state is React-only (no `sessions` collection). Marks write through to `progress` via `POST /api/progress/mark`.

### Test bank (`questions`)

Bulk import (admin only): page `/app/questions/import` (linked from the subject's test-question block) → `POST /api/questions/import` `{ subjectId, mode: 'append' | 'replace', dryRun, items, confirm? }`. File format and mapping in `src/lib/questions/import.ts` (`id` → `externalId`, `q` → `stem`, `options[i]` + `why[i]` → `options[i]`, `src[]` joined → `source`, file order → `order`). All items are validated before any write; append skips items whose `externalId` already exists in the subject (retry-safe; overlapping imports are made atomic by the unique index, duplicate-key inserts count as skipped); replace deletes all the subject's questions and every `questionProgress` row of them, including the `resetGen`/`rev` bookkeeping, and sweeps once more after inserting so an answer racing the delete leaves no orphan row; imported questions get new ids and start with no progress row (generation 0) (needs `confirm` = subject title). Writes use the collections' Mongoose models in bulk (`insertMany` / `deleteMany`, reproducing the `preview` hook and the progress cleanup), so ~2 000 questions take well under a second. The page gzips the body (`X-Body-Encoding: gzip`) to stay under Vercel's 4.5 MB request limit. One `mcp_audit` entry per import (`tool: import_questions`).

Pure logic in `src/lib/learning/questions.ts` (tested in `questions.test.ts`):
- **Shuffle** (`mode=shuffle`) — every question in scope once, random order; summary with score and the wrong ones, "Practise wrong ones" starts a learn session on them (`scope=wrong`).
- **Shuffle and learn** (`mode=learn`) — random order; a wrong answer re-inserts the question 2–5 places later (same `REINSERT_OFFSET_*` as `markUnknown`, clamped), a correct one leaves the deck; done when every question was answered correctly once. Not built on `LearningState` (no drain mode or known-card filler).
- **Scope** — `fresh`: all questions in the chosen sections; `overall`: only questions not yet `mastered` (server progress plus answers still in the outbox), so repeated sessions converge to the whole bank.
- Option order is reshuffled on every showing (`optionOrder[display] = original`), explanations stay with their option. Questions without a section are the `NO_SECTION` bucket.

Flaky-network design: `/app/questions/[subjectId]` loads the subject's whole question set and the user's mastered ids in one request; after that nothing waits on the network. The session (ids, order, counters, current answer; no text) is mirrored to localStorage per user + subject + mode + scope (`src/lib/questions/session-store.ts`), so a reload resumes and the subject block offers "Continue". Answers go to a per-user outbox in localStorage (`src/lib/questions/answer-queue.ts`, wired in `client.ts`) that sends FIFO batches to `POST /api/questions/answers`, retries with exponential backoff (1 s → 60 s) and flushes on `online` / tab visible. Each batch carries the queue owner's `userId`; the server answers 409 when another user is signed in and the client keeps the batch. The server merge (`src/lib/questions/progress.ts`, `saveAnswers` + `applyAnswers`): an answer whose `eventId` is in the row's `recentEventIds` is a replay and ignored; answers carry the `gen` (reset generation) the session page was loaded with, and answers from a generation older than the row's `resetGen` are ignored (generations rather than timestamps, so client clock skew can't move an answer across a reset); the newest answer in time sets `mastered` / `lastCorrect`, an older one that syncs late only counts as an attempt; the row is written compare-and-set and the merge retried on conflict. A batch from a clock more than a minute ahead is shifted back as a whole (order and spacing kept). `POST /api/questions/reset` zeroes the user's rows for a subject or some sections (upserting a row for every question in scope, `$inc` of `resetGen` and `rev`); the client runs it inside `AnswerQueue.exclusive()` (waits for the batch in flight, holds new sends), then drops queued answers and saved overall sessions for those questions.

## Key paths

- `src/payload.config.ts` — Payload config (collections, admin theme, i18n).
- `src/lexical/{blocks,editor,render,html-import}.ts` — card rich text plumbing.
- `src/lib/auth/session.ts` — `getCurrentUser()` resolves either auth path.
- `src/components/LearnSession.tsx` — flip / swipe / keyboard / mark.
- `src/components/QuestionBankPanel.tsx` (subject block) and `QuestionSession.tsx` (test-bank session); `src/lib/questions/` (validation, outbox, session store, server loaders).
- `src/lib/mcp/` — MCP endpoint plumbing: `oauth.ts` (authorization server), `store.ts` (`mcp_*` Mongo collections), `tools/` (structure, cards, questions, audit).
- `src/lexical/markdown.ts` — Card Markdown ⇄ Lexical; keep it in sync with the card editor features and blocks.
- `src/seed/seed-szz.ts` — one-shot import from `legacy/flashcards.js` (302 cards / 9 subjects / 20 topics).

## Conventions

- Server components default; `'use client'` only where needed.
- Path alias `@/*` → `src/*`. `@payload-config` → `src/payload.config.ts`.
- Tailwind 4 (CSS-first config in `src/app/globals.css`); the legacy `.frac`, `.frac-num`, `.frac-den`, `.math-block`, `.tag` classes are preserved verbatim there.

## Local dev

```bash
pnpm install
cp .env.example .env.local   # then fill PAYLOAD_SECRET, AUTH_SECRET
pnpm dev                      # auto-starts mongo, runs next dev, stops mongo on exit if it wasn't already up
# create first admin via Payload first-run at /admin, then:
pnpm seed                     # imports the legacy SZZ deck
pnpm vitest                   # unit tests (learning algorithms, test bank, Card Markdown, MCP OAuth)
```

Scripts:
- `pnpm db` — start mongo only (leaves it running)
- `pnpm db:stop` — stop mongo
- `pnpm dev` — start mongo if not running, run next dev, auto-stop mongo on exit unless it was already up
- `pnpm devsafe` — wipe `.next` then run next dev (does not touch docker)

## Legacy

Original static PWA (302 cards bundled in JS, localStorage, Czech-only) lives in `legacy/`. Kept only as a source for the seed script; not deployed.
