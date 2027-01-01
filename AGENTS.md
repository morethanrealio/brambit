# Instructions for agents

Read this before changing anything in this repository. It applies to coding
agents (Claude Code, Codex, Cursor...) and to people alike; `CONTRIBUTING.md`
has the contribution workflow.

## Language: always English

ALWAYS use English for everything you write in this repository: comments, code,
identifiers (functions, variables, files, folders, environment variables, routes,
JSON keys), log lines, error codes, tests, commit messages, branch names, pull
requests, issues, `TODO.md`, docs and release notes.

The only exceptions:

- Text the user reads in the product, which is translated into Portuguese,
  English and Spanish. How that text is written, keyed and translated is in
  [`docs/i18n.md`](docs/i18n.md); read it before adding or changing any of it.
- `README.pt-BR.md` and `CLA.md`, which exist in Portuguese on purpose.

Part of the core still has Portuguese names from before the project went open
(`nome`, `portas`, `ligar`, `createPermissoesSimples`...). Use
them as they are; do not rename them in passing. Renaming them is its own pull
request.

## Core and plugins

Brambit is a generic engine. Anything that only serves one deployment (a brand,
a client, billing rules, analytics) goes in a plugin, not in the core: see
"Plugins" in the README and the format in `web/plugins.mjs`. The core asks the
deployment through *ports* and has a default for each one, so it runs with no
plugin at all. Optional parts that ship with Brambit are *extensions*: each lives
in `web/extensions/<name>/`, is a plugin object registered in
`web/extensions.mjs`, and an installation turns it on or off with
`BRAMBIT_EXTENSIONS` (the usage profile sets the default). Public support is
the first one: its owner screen is also open to members of a client area
(`client-areas.mjs`, off unless `BRAMBIT_CLIENT_AREAS=on`), so every route in `public-support-owner.mjs` resolves the
assistant or contact through `agentAccess()` or `contatoDoPedido()` and calls the
store with the owner's id, and a route that opens, exports, deletes or changes
something records it in the access log (`client-area-activity.mjs`, read only by the owner; a member opening the panel is logged once per sign-in, from `session_started_at` on the user). The owner can invite an email with no account: that
creates a *panel account*, which `web/account-scope.mjs` holds to the routes the
extension registers (owner pages redirect to `/public-support`, any other API is
404); a new extension route a panel member needs must be added to
`panelScope()`. Its metrics come from `public_support_events`: a plugin records with
`ctx.track(kind, ref)` and returns cards from the `metricCards` hook (`{label, value, detail?, top?}`, detail a line or up to `CARD_DETAIL_LINES_MAX` lines, a funnel
`{label, steps}` (a step with `rate: false` shows no share of the one before) or a ranking table `{label, detail?, columns, rows}`, in the `language` it gets; `top: true` puts a card in the dashboard's first row; `clicks: true` marks a per-button click card and hides the page's total of clicks); a `metricHide` hook names volume boxes to leave out for an assistant (only from `METRIC_HIDEABLE`, now `messages`); a `whatsappPace` hook (`{typing?, pause?: {perCharMs, minMs, maxMs}}`) slows an assistant's replies on WhatsApp: the person's message is marked as read with "typing…" once the turn is past its guards (never for a silent turn: blocked, stopped, held by a person), and each bubble after the first waits by its length (`bubblePacer` in `web/whatsapp.mjs`) until the person writes again, when the rest leaves at once; without the hook replies leave as fast as they are ready; a `metricSegment` hook (`{label, inside, outside, step}`) splits the dashboard by who ever did one step (`?segment=in|out` on the metrics, contacts and events spreadsheet routes; a new metric query must take the segment too, through `inSegment` in `public-support-events.mjs`); the owner or an admin keeps a list of test contacts per assistant (`TEST_CONTACTS_PATH`, e-mails or phone numbers, stored encrypted): a contact whose WhatsApp number or any note matches gets `public_contacts.is_test`, set for all past contacts when the list is saved and for new ones by blind index, and every metric, event count, funnel and the events spreadsheet leave it out, so a new metric query must too (`AND NOT c.is_test`); a count or funnel step may take a list of kinds and refs, and `events.top(step)` gives the step's most frequent refs; with `contactId` (`?contact=` on the metrics route) the cards are one conversation's, shown under it. A plugin's `contactProfiles` hook turns each contact's notes (and, for what it keeps by phone, the `channel` and `address` it also gets) into profile fields (`{label, value}`, at most `PROFILE_FIELDS_MAX`) shown in the contact list and above the conversation (a value may be a list); the raw notes never leave the server. The list filters by one field's value (`?field=&value=`, options from `PROFILES_PATH`) and an owner or admin downloads it as a spreadsheet (`PROFILES_CSV_PATH`, logged); both go through at most `PROFILE_SCAN_MAX` newest contacts. With extra WhatsApp numbers (`wa-numbers.mjs`) the list also filters by the number each contact last wrote to (`?number=<phone id>`, or `own` for the installation's), and a row carries that number's label, never its id. The list and the spreadsheet also filter by one WhatsApp number (`?phone=`, as typed: with or without the country code, the ninth digit and punctuation): the number's blind indexes (`chaveDoContato` of its `waPhoneVariants`) are looked up, exact only, so the encrypted address is never searched. The list and the spreadsheet also filter by date (`?from=&to=`, the dashboard's period): only who had messages in those days, ordered and paged by the last one in them. Each client area may have a look: a theme is a `themes/<id>.css` file in any site folder (a plugin ships its own through `publico`) that overrides the `:root` variables of `public-support.html`; the owner picks it in the Areas section and the page loads it for the assistant's area (`client-area-themes.mjs`). Themes must stay same-origin (CSP), fonts included. A `contactNames` hook gives a contact a name from its notes (at most `CONTACT_NAME_MAX` chars), shown in front of the channel address, in the spreadsheet, and as the `?named=1` filter; it may answer `{name?, tag?}` instead of a bare name, and the `tag` (at most `CONTACT_TAG_MAX` chars) is a short mark drawn beside the name in the list. The name a WhatsApp profile carries comes beside each inbound message (`value.contacts[].profile.name`, read by `profileNames` in `web/whatsapp-inbox.mjs` on both the inbox and the direct path) and is stored encrypted on the contact (`public_contacts.profile_name`, replaced by each message that brings one); the hook gets it as `profileName`, and without a name from the plugin the screen shows it. The owner or an admin may take a contact's conversation over from the assistant and hand it back (`public-support-handoff.mjs`, `HANDOFF_PATH`): while it is held the contact's messages are recorded (`public_messages.held`) and no model is called, and it goes back to the assistant by itself `HANDOFF_IDLE_HOURS` after the person's last message. What the person writes (`REPLY_PATH`) leaves on the contact's channel (on WhatsApp only inside `WA_WINDOW_MS` of the contact's last message) and is stored as an assistant turn with `sent_by_name`; the model reads the stored turns only through `asModelHistory`, which marks a person's turns and keeps the roles alternating, so code that feeds history to a model or speaks the last reply must go through it or leave `sent_by_name` rows out. The open conversation on the screen follows new messages with `?after=<id>`, which adds no access log entry. Link buttons are measured through `/go` (`measureLinks`); on the
web the button keeps its real `url` and the measured one goes in `clickUrl`, because the chat picks the button's
style and in-chat modal by the url's domain. A store whose phone app claims every link on its domain (universal links) opens its own app on a 302 from `/go`; list that host in `BRAMBIT_CLICK_IN_BROWSER` and `/go` leaves by script instead, so the page stays in the browser. The installation admin picks, per assistant on `/admin/settings`, which panel menu items (`PANEL_MODULES`) and templates are on (`public-support-panel.mjs`, table `public_panel_items`): a core module with no row is on, a plugin's module or a template with no row is off, and a template with `agentIds` fits only those assistants. The same section lets the installation admin delete a public assistant of any account (`AGENT_DELETE_PATH`): it runs the owner's delete (`archiveAgent`, history stays) on the account that owns it, and a personal assistant (no `public_agents` row) is out of reach. A plugin adds its own menu items and templates with the `panelCatalog` hook (format in `readPanelCatalog`): a template draws itself with a same-origin script from the plugin's `publico` (`window.publicSupportTemplates[id].mount(el, ctx)`) and answers its requests through `TEMPLATE_API_PATH`, which checks access, the item and the template being on, and the role; a template with `wide: true` lifts the page max width while its view is open. The core has one template of its own, `wa-campaigns` in the `whatsapp` item (`wa-panel.mjs`), off until the admin turns it on like any other: message templates for the installation's number, created in the WhatsApp Business account named by `WA_BUSINESS_ACCOUNT_ID` and kept in `public_wa_templates` (`wa-templates.mjs`). It fits only the assistant that answers the number and lists only the templates created on it, because the account may be shared with other systems. Its second tab keeps the lists of who a campaign goes to (`wa-lists.mjs`, tables `public_wa_lists` and `public_wa_list_members`): a list is a snapshot, from an uploaded CSV or text file or from a source the plugin offers with the `waListSources` and `waListRecipients` hooks (a `waListPhone` hook reads numbers written without the country code; a source may declare optional `filters`, of the kinds `options`, `number` and `dates`, that the form draws, the core checks and the recipients hook gets as `filters: {id: value}`; an optional `waListCount` hook answers, from what the plugin already holds in memory, how many the form's choices take and each box's count as the owner clicks, through `list-count`, a GET so the access log does not get a row per click); numbers and names are stored encrypted under the contact's blind index, and no request of the screen may carry a whole number or a name, only counts and masked numbers (`maskPhone`), except `list-members`: a POST (so only an owner or admin reaches it, and the access log records it) that gives one list's people whole, `LIST_PAGE` at a time, to the window the list's View button opens. Its third tab, which asks the server again every 5 s while it is on screen (delivered and read reach our database by Meta's webhook; the screen never asks Meta), sends a campaign, one approved template to one list (`wa-campaigns.mjs`, tables `public_wa_campaigns` and `public_wa_campaign_messages`): a worker in the process takes one number a second, marks it before calling Meta so no number gets the message twice, leaves out who asked to stop, and pauses the campaign by itself when Meta refuses for the account or an outcome is unknown; a row that was handled keeps no number and no name. Only with `WA_BROADCAST_LIVE=on` does a campaign reach the list: without it only the assistant's test contacts get a real message and every other number is recorded as simulated, so keep it off wherever the lists hold real people who must not be written to. Its fourth tab registers extra numbers for the assistant (`wa-numbers.mjs`, table `public_wa_numbers`): the installation's own number stays in the environment and is never a row, so with no row nothing changes. Whoever writes to an extra number talks to that public assistant, account or not (linked accounts, the menu, routines and reminders stay on the installation's number), and the reply leaves through the number that was written to, kept in `public_contacts.wa_number`; code that sends on behalf of an extra number runs inside `withWaNumber` (`whatsapp.mjs`), which sets the sending number and token for everything called within. A number of another WhatsApp Business account has a token of its own, stored encrypted and never sent back to the screen; registering or removing a number here changes nothing at Meta. A list source of the plugin's may be given one of the numbers (table `public_wa_number_sources`, the same tab; no row = the installation's): several sources may share a number, and a campaign to a list of that source leaves through it unless the form says otherwise. The campaign keeps the number it leaves through (`public_wa_campaigns.wa_number` and `number_label`; null = the installation's) and never falls back to another: when that number is no longer registered it pauses with `number_gone`. A number registered under another account than `WA_BUSINESS_ACCOUNT_ID` is not offered to a campaign, because the templates are that account's. A fifth tab, automations (`wa-automations.mjs`, tables `public_wa_automations` and `public_wa_automation_messages`), is there only where a plugin offers a trigger with the `waAutomationTriggers` hook (`[{id, label}]`) or a rule was left from when it did, so an installation without one sees nothing new: a rule sends one approved template by itself to each person the `waAutomationDue` hook says is due (`[{phone, name?, event}]`; `event` names the occasion, a purchase's date for one). The message row's key is the person and the event, and it outlives the rule, so nobody gets the same message twice for the same event, even when the rule is deleted and created again. One rule per trigger, never edited. A rule asks its trigger once a day from its hour and sends only between `SEND_FROM_HOUR` and `SEND_UNTIL_HOUR` in the installation's timezone; more than `DUE_MAX` people due at once pause it with `too_many` and queue nobody, and a queued row older than `EXPIRE_DAYS` is left out. Automations and campaigns send through the same rules, kept once in `wa-sending.mjs` (who asked to stop, the test contacts and `WA_BROADCAST_LIVE`, how Meta's answer is read, the number a message leaves through): change them there, never in one of the two. Its texts are the `wa_campaigns` area, every key starting with `wa_`, since the areas a page loads share one key space. A route of an item that is off answers 404 (`moduleOn` in `public-support-owner.mjs`), so a new owner route must name the item it belongs to. Extension tests stay in `tests/`. `test-support/core-guard.mjs` fails CI if the core imports or
cites a cloud file listed in `cloud.txt`.

`private-chat` is a page, `/private-chat`, that each person turns on in Settings
(it only shows with `VENICE_API_KEY`). The browser checks the evidence of the
sealed machine that runs the model and encrypts to it; the server relays
ciphertext, charges for it and must never log, store or need the content. So
nothing that depends on reading the conversation (memory, tools, files) fits
there. `public/private-chat/session.js` is the protocol, tested against
`test-support/sealed-machine.mjs`; the SDK file next to it is generated from
`sdk-build/` (its README says how to update) and is never edited by hand.

## Library spreadsheets

A spreadsheet in the user's library is a family of versions; the current one is
the newest. The family is `familyKey` in `web/sheet-edit.mjs`: by name
(`baseFamily`) for files this code wrote (generated, edited, synced, or archived
with a stamp), but an upload, attachment or runner file stands alone (by id), so
a "fatura.xlsx" sent every month is not one spreadsheet with versions. An older
version is read with `analisar_planilha versao_id` (`openVersionForAnalysis` in
`web/sheet-library.mjs`), which never syncs it nor keeps it loaded. Uploads whose
bytes are not a zip (`opensAsSheet`) are left out of the automatic choices.
`analisar_planilha arquivo_id` analyzes the current version of that id's
spreadsheet (`openIdForAnalysis`); without a library file it analyzes only the
copies loaded in this conversation (`analysisCopies`), and with none loaded it
opens the library's only spreadsheet or asks which. An id that is not found lists
the files whose id starts or ends the same way (`idNotFound` in
`web/media-list.mjs`, also in `ler_arquivo`, `listar_midia versoes_de` and
`editar_planilha`): models copy long ids wrong, so none is opened on a guess. `ler_arquivo` with neither id nor name opens a
file only when the library has a single document (`onlyDocument` in
`web/media-list.mjs`); otherwise it asks. `editar_planilha` with neither id nor
name edits the one spreadsheet loaded in this conversation (`editTarget` in
`web/sheet-library.mjs`), and asks when several are loaded or, with none loaded,
the library has several; it never just takes the newest. A loaded copy from
outside the library (link, Drive, OneDrive, e-mail) has no `assetId` and is saved
in the library (source `link`) on its first edit, also when it is named with
`nome` (the library is searched first).

The loaded registry (`web/sheet.mjs`) is per user, in memory, 6h; each copy
records the conversation it was loaded in (`withSheetThread`, set for the whole
turn in `runConversationTurn`), so one a routine or another chat loaded is never
taken for "the spreadsheet" without a name. `safeName`
cuts long names at 80 characters keeping the extension (openpyxl refuses a path
without one). Before an analysis, a loaded copy that is no longer its family's
current version is reloaded (`refreshLoaded`); an edit that fails puts the
original bytes back in the sandbox and one that is saved relabels the sandbox
copy with the new version's id, so the sandbox never keeps a rejected edit. The
editor and the analyst have the whole sandbox, so a loaded copy the editor was not
asked to change, or any one the analyst changes, is written back as it was
(`keepLoadedCopies` in `web/sheet.mjs`). An edit that comes out with rows repeated
cell by cell, or one that shrinks a lot, is redone unless the editor declares it
was asked (`detectarProblema` in `web/sheet-edit.mjs`).

A family may be linked to a Google Sheets file (`web/sheet-google.mjs`, table from
`migrations/2026-11-09-sheet-google-links.sql`), found by family or by the id of
any of its versions, so a rename keeps the link. `sheetSync.sync`
(`web/sheet-sync.mjs`) runs before every read, analysis and edit and after every
change, so a new path that reads or writes a library spreadsheet goes through it.
A question answered from the history calls no tool, so each turn also runs
`sheetSync.changedInGoogle` (at most 5 links, one version call each, 4s in all):
a spreadsheet changed in Google syncs and the model is told to read it again.
A copy loaded in the sandbox is matched to the library by `assetId`, never by its
sandbox file name. Changes on both sides are merged by `web/sheet-merge.mjs` in
the sandbox, columns matched before rows; a cell changed on both sides keeps the
Google Sheets value, and when the last version in common is gone Google Sheets
wins and the local one stays as an older version. An `.xlsm` (macros) is never
linked nor synced. The merge's real test needs a local Python with openpyxl
(`SHEET_PY`) and is skipped without one.

## Routines and what the person says about them

A routine runs in its own conversation and delivers into the conversation of its
channel, where the person answers. Two things carry that answer back to the run,
both as blocks of the routine frame and both skipped for routines with their own
control (curation, flight monitor; `routineHasOwnControl`, so a new kind of
routine whose parameters say everything it delivers goes in that list). An
e-mail search routine takes the adjustments, because its parameters only say
which e-mails to look for, but not the channel messages:

- `web/routine-feedback.mjs`: the person's messages in the delivery channel's
  conversation since the routine last ran. The copy of a delivery kept in that
  conversation carries the routine's title, as the person saw it.
- `web/routine-adjustments.mjs`: lasting adjustments in
  `routines.config.adjustments` (short lines, optional last day, a ceiling),
  written by the chat tools `note_routine_adjustment` and
  `remove_routine_adjustment` with no confirmation card, and removed by the
  person on the Routines screen. The key is written alone (never the whole
  `config`) and is left out of the snapshots that edit and delete proposals
  compare, like `execution`: a new key the platform writes by itself needs the
  same two things.

Rewriting a routine's task text replaces it whole, so `editar_rotina` (the full
tool and the no-credit one) refuses the first call of a turn that brings a new
text and returns the current one (`web/routine-edit-target.mjs`); the same call
again goes through. A test that rewrites a text calls the tool twice.

An e-mail search routine (`email_search` in the routine's config) is run by the
platform before the model, which only gets the list as a block of the frame
(`web/email-search-runtime.mjs`). With `awaitingReply` the platform reads each
conversation whole and keeps only those whose last message is not the owner's
(`web/email-search-pending.mjs`): who owes a reply is never the model's call.
`web/email-search-routine.mjs` remembers what the last scheduled run reported
(table from `migrations/2026-11-29-email-pending-state.sql`; only conversation
and message ids, per person and search, so routines repeating one search during
the day continue one another). The first scheduled run of the person's day gets
the whole list, the next ones only what changed, and a run becomes the last
report only when it ends with a whole text. Without the table every run gets the
whole list.

## Overview of the person's other conversations

Every turn with an owner gets one line per other conversation of the last days
(`web/conversations-overview.mjs`). A line carries the person's latest messages
there, with the start of the summary only as the topic, because a summary's
start is its oldest part. A conversation where a row with role `user` is not the
person writing (a routine's own conversation, a webhook, a team assistant's
channel) keeps the plain line: a new kind of conversation like those goes in
`personWritesHere`.

## When each message was written

Messages in `threads.history` carry `at` (ISO), stamped once when they are saved
(`web/message-clock.mjs`); older ones have none and are left as they are. The date
reaches the model only in the copy sent to it (`messagesForModel` in `runAgent`)
and in what the summarizer reads, never in the stored or shown text. Code that
adds a message to a conversation goes through `appendThreadMessage` or
`mergeThreadHistory` (`web/thread-history.mjs`), or the model will not know its day.

## When the reply says it recorded something

`web/action-evidence.mjs` checks "I noted it" against the receipts of the turn. With
no receipt, the model first gets one short run to record what it said, unseen by the
person (`web/unkept-record.mjs`); only then does an unproven sentence give way to
the reason that run gave, or is cut. That run offers just the memory, list and
reminder tools named there: never add one that reaches another person. A new tool
that records something for the person needs a receipt in `action-evidence.mjs`, or a
place in its `NOTED` set, or its true sentences are cut and the record is made
twice. Words that also say other things ("created", "added") only start the run
(`recordHint`): their sentence is cut only when the run could not record it.

## Deferred tool groups

Rare suites (`cofre`, `espacos`, `skills`, `codigo`) stay out of a turn's
registry until opened with `abrir_ferramentas`; the opening logic lives in
`web/deferred-tool-groups.mjs`. A group opened in an earlier turn reopens from
the history, and a call to a tool of a closed group opens the group by itself
(compaction may drop the opening but keep the call), so the tool runs through its
normal path and a write still stops at the confirmation card. A turn that prunes
`abrir_ferramentas` from its registry (onboarding, curation routines) keeps every
group closed.

## App builder tasks

`construir_app` runs an app task (`web/app-task-runner.mjs`) in rounds of 40
steps; the job queue runs a round that ends in `execution_quantum` or
`execution_window` again by itself, with no person in between. What keeps that
from going on forever:

- The request is bounded in model calls. In edit mode, `REQUEUE_IDLE_CALLS` calls
  in a row with no change applied to the app end it with `no_progress`, and
  `REQUEUE_REQUEST_CALLS` calls in all end any request with `requeue_limit`. Only
  an applied change counts as progress: a new tool that does not change the app
  goes in `READS`, `INSPECTIONS` or `RECORDS`, or calling it would reset the
  count.
- A round that resumes gets the files the app has now, not the request again
  (`web/app-task-continuation.mjs`), and a summary gets the previous checkpoint
  whole (`web/app-task-summary.mjs`).
- The working memory follows the context window the model's provider declares
  (`web/app-working-set.mjs`). A provider name that is not in `WINDOW_TOKENS`
  keeps the default sizes, and an app larger than those is read over and over:
  a new model route for the builder needs its window there.
- In edit mode the model keeps a task list (`update_task_list`,
  `web/app-task-list.mjs`), saved in the task record and given back at the head
  of a summary and when a task resumes. It is a plan, never evidence.

An edit that ends validated is started by the host in a disposable container
(`provar_app`, the proof of life; the model never sees the tool). What follows
from the verdict:

- An app that does not stay up (`crashou`, `nao_subiu`) closes the round as
  `execution_quantum`, so the queue runs the request again, and the next round
  opens with what the start showed (`bootFailureOf` in
  `web/app-task-continuation.mjs`). At most `BOOT_REPAIRS_MAX` times per
  request; then the request completes with the verdict attached. Outside a job
  there is no execution to count rounds on, so nothing is requeued.
- The reply to the person reads the verdict (`web/app-editing-reply.mjs`): an
  app that did not start is never offered for publication.
- A proof that did not run (`nao_rodou`) and an app that starts but answers
  wrong (`quebrado`) only inform; neither changes the outcome or the reply.
- `validar_rascunho_do_app` also names every file that does not parse
  (`draftSyntaxIssues` in `web/app-syntax.mjs`), as a warning: it never changes
  `validacao`. A test that loads `web/hosting.mjs` as text in a `vm` context
  has to pass `validateDraftSyntax` in.

`codar` in advanced mode (`web/coding-task-runner.mjs`) runs in the same rounds,
requeued the same way. One request is bounded in model calls there too
(`REQUEUE_REQUEST_CALLS`, ending in `requeue_limit`), and the count starts again
when the person resumes. It has no idle bound: a task that only reads is a
legitimate one.

## Checks CI runs on every pull request

- `web/server.mjs` and `web/db.mjs` may only shrink
  (`test-support/growth-guard.mjs`): new code goes in its own module and enters
  those two files at most as an import or a registration.
- No new test that reads the production source as text
  (`test-support/fragile-guard.mjs`): import the module instead.
- Every `BRAMBIT_*` environment variable the code reads is documented in
  `.env.example` (`test-support/env-example-guard.mjs`).
- Secrets (gitleaks) and unsafe workflows (zizmor). Never commit keys, real user
  data, IPs or internal hosts, not even in tests.
- The core boots on Windows, macOS and Linux (`node dev/local.mjs --check`),
  the launcher works end to end (`node installer/e2e.mjs`) and the real installer
  (`install.ps1` / `install.sh`) installs a copy that opens, sets up, stops and
  uninstalls (`node installer/install-check.mjs`).
- The version in `install.sh` (`BRAMBIT_VERSION`) and `install.ps1`
  (`$brambitVersion`) equals the one in `package.json`: bump all three together
  when releasing, since the scripts download the tag they name.

## Tests

Tests live in `tests/`. Only the TypeScript areas (`deepseek/`, `discovery/`,
`onboarding/`) keep their `.test.mts` next to the code they compile with, and
`ops/` keeps the tests and probes of its own scripts. Run only the tests for the
area you changed: `node --test tests/<file>.test.mjs` or the matching
`npm run <area>:test` in `package.json`. The full `npm test` takes several
minutes; run it only when asked. Add a test only when it catches a plausible
change that nothing else (CI, boot, normal use) would catch.

## Pull requests and releases

Don't edit `CHANGELOG.md`: release notes are generated from pull request titles
and labels when a version is published ([`docs/releasing.md`](docs/releasing.md)).
Write the pull request title as one plain sentence about what changes for whoever
runs Brambit. When an installation has to do something after upgrading (a renamed
setting or command, a reinstall), say what in the pull request description; the
`breaking change` label puts it at the top of the notes.
