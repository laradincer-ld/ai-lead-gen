# AI Lead Gen

An outbound sales workspace for a small B2B team: define who you sell to, find the companies and people, write a personal first email and two follow-ups with Claude, approve every message yourself, send from a pool of Gmail mailboxes, and route the replies to the right sales rep.

It is a working application, not a prototype of one screen: about 450 automated tests, a deployment on Cloud Run with PostgreSQL, and a public read-only demo.

**Try it (no sign-in, sample data, nothing is sent):**

- English: https://leadgen-demo-en-344629457065.europe-west1.run.app
- Turkish: https://leadgen-demo-344629457065.europe-west1.run.app

The demo opens with a short guided tour (nine steps, two minutes) that walks through the funnel, the agent, approval and reply handling. You can restart it from the banner at the top.

The product was built for the Turkish market, so Turkish is the source language of the interface and of the generated emails. The English interface is a translation layer on top; see [Languages](#languages).

Background, design decisions and what I would do differently: [docs/case-study.md](docs/case-study.md).

| | |
| --- | --- |
| ![Weekly summary and campaign funnel](docs/img/weekly-summary.jpg) | ![Reply rate by hook](docs/img/what-works.jpg) |
| Weekly summary against a quarterly goal, and the campaign funnel | "What works?": reply rate by hook, sector or title |
| ![Campaign agent steps](docs/img/campaign-agent.jpg) | ![ICP suggestions learned from replies](docs/img/learn-from-replies.jpg) |
| The campaign agent's steps, with its budget | ICP suggestions learned from replies |

The screenshots are from the public demo: the company and people are made up, and sends and replies are simulated.

## What it does

```
Company profile → ICP → find leads → overlap check → AI email + 2 follow-ups
      → human approval → send → follow-ups on day 3 and 7 → classify reply → route to rep → CRM
```

| Step | What happens |
| --- | --- |
| Company profile | One company per installation. What you sell, proof points you can back up, tone, sales reps and how replies are distributed among them. Claude can read the company's own website and suggest the fields; nothing is saved until you pick and save, and proof points are never pre-selected. Run twice against the real API on one public site: the fields were accurate; the first run mixed the model's own caveats into the proof points, the prompt was tightened, and the second run returned clean ones (with duplicates, which the server now merges). |
| ICP | Sector, location, target titles, pain points. Every lead gets a 0–100 fit score with the reason for each criterion. |
| Lead sources | Apollo search, Lusha search, CSV in any column layout (Claude maps unknown headers), and company research with Claude's web search. Missing emails are filled from Lusha or Hunter. |
| Overlap check | Existing customers (typed in or pulled from HubSpot) and people already contacted in another campaign are filtered out before any email is written. |
| Email generation | Claude writes a first email and two short follow-ups per lead from the company profile and a sourced "hook" (a new role, headcount growth, a note you wrote). Without an API key a template is used instead. |
| Approval and sending | Nothing leaves without a person approving it. Follow-ups are approved together with the first email and go out in the same Gmail thread if there is no reply. |
| Replies | A background job reads replies, classifies them (interested, wants information, later, wrong person, not interested, unsubscribe, auto-reply), assigns a rep, drafts an answer and opens a HubSpot deal for warm replies. |
| Handoff | The BDR introduces the assigned rep in the same thread; later customer replies are forwarded to the rep. |
| Call list | Contacts whose email sequence finished without a reply are listed for a phone call. The app calls no one: the rep calls, and records the outcome (meeting booked, spoke, no answer, call back on a date). Claude can write a short call brief from the company profile; it never sees the contact's name, address or number. Outcomes go to the company history and to HubSpot as notes, and do not change the email reply rate. |
| Campaign agent | You write the goal in one sentence. Claude researches companies, changes its approach when results are weak, looks up decision makers and returns a list with its reasoning. It cannot send or save anything. |
| Dashboard | A campaign funnel (lead → email ready → approved → sent → delivered → reply → positive reply → handed off) with the conversion at each step, and a "what works" table that breaks reply rate down by hook, sector, title, email engine or sending mailbox. Rows with fewer than five delivered emails are flagged as a small sample. |
| Learning from replies | The ICP page can turn send results into ICP suggestions: which sectors and titles outside the ICP reply positively, and which ones inside it never do. The numbers are computed in code; with real sends Claude adds a reading of the table, and the server re-checks every suggestion it makes against the table. Suggestions only fill the form; the ICP changes when you save it. |
| Weekly summary | A Dashboard card and an optional Monday email: progress against a quarterly goal (positive replies, or meetings read from the CRM) with an end-of-quarter projection, the week's sends and replies, open deals in HubSpot (count, value, stages, deals idle for 14 days, won and lost this week) and rule-based suggestions such as "at this pace you end at 5 of 10; consider a new campaign". All numbers are computed in code; the CRM is only read. |
| Prospect pool | A separate scoring module (`potential/`) that learns from order history and ranks new businesses 0–100 with an explanation. Runs on synthetic data only, and says so on screen. |

## Guardrails

Outbound email is easy to automate badly. Most of the code is about not doing that.

- **A person approves every email.** The server only schedules follow-ups whose text arrived with an approved send. A reply, a bounce, an unsubscribe or a "this person left" mark cancels them.
- **No personal data goes to the model.** Email generation receives company, title, sector and city, never a name or an address. Names inside a hook are swapped for placeholders before the request and restored afterwards. CSV sample rows are masked before column mapping. The campaign agent sees companies as `c1`, `c2` and contacts as a title and a verification status.
- **Hooks come from data or are left out.** A hook needs a source (Apollo signal, a verified match, or a note the user wrote). Research findings never become a hook without the user reading the source. Every source URL returned by web research is checked against the actual search results; unverified ones are flagged.
- **The agent has a budget and no hands.** Ten model turns, two research calls and a capped number of contact lookups per run. Its output is a suggestion list. Its memory of earlier runs is derived from what the user accepted and rejected, not written by the model, so text from the web cannot turn into a standing instruction.
- **The model does not get to invent the evidence.** For ICP suggestions the model sees only a company-level table (sector and title labels, counts, the current ICP), never names, addresses or reply text. Each suggestion must point at a row of that table, and the server drops it if the row does not exist, the sample is under five delivered emails, or the counts do not support it. No Claude call is made on simulated data.
- **Sender reputation is enforced on the server.** Warm-up limits for new mailboxes, a daily cap per mailbox, a bounce brake that stops sending at 10% bounces, and a 30-day cooldown per address across all mailboxes.
- **Unsubscribe always works.** Every email carries a signed one-click unsubscribe link and a `List-Unsubscribe-Post` header. The server refuses to send an email without the opt-out line or to an address on the opt-out list.
- **History cannot be edited.** Sent emails, replies, bounces and opt-outs are written to a table that database triggers protect from UPDATE and DELETE. The opt-out list is derived from it.
- **The demo cannot write.** In demo mode every non-read request returns 403, and the server refuses to start in demo mode if an API key, a Google identity or a real database is configured.

## Run it locally

Requires Node 22 (LTS). Node 26 cannot build `better-sqlite3` 11.

```bash
npm ci
cp .env.example .env
npm start
```

Open http://localhost:3000. With an empty `.env` the app runs without sign-in, on SQLite, with sample leads and template emails. Add keys to `.env` to switch features on:

| Variable | Enables |
| --- | --- |
| `ANTHROPIC_API_KEY` | Claude for emails, reply classification, CSV column mapping, web research and the campaign agent |
| `APOLLO_API_KEY`, `LUSHA_API_KEY`, `HUNTER_API_KEY` | Lead search, email lookup and verification. Apollo's people search and match endpoints are closed on its free plan (both returned 403 when tried), so Apollo needs a paid key. |
| `HUBSPOT_ACCESS_TOKEN` | Existing customers from the CRM, notes and deals written back |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google sign-in and sending through the Gmail API |
| `LLM_PROVIDER` | `anthropic` (default), `vertex_claude` or `gemini` on Vertex AI |

These services are paid. Set `MAIL_REDIRECT_TO` while trying real sending so that every email goes to your own address.

The demo runs locally too:

```bash
npm run demo
```

```bash
npm run demo:en
```

## Tests

```bash
npm test
```

About 450 tests in roughly ten seconds. A fake layer loaded into the server process imitates Google OAuth, Gmail, Claude, Apollo, Lusha, Hunter and HubSpot in memory; any unknown outbound address fails the test, so the suite cannot reach a real service or spend credits. The browser script runs in Node against a fake DOM, which is how the business rules and the end-to-end flow are covered without a browser.

## How it is built

- **Server:** Node and Express, one process. SQLite locally, PostgreSQL when `DATABASE_URL` is set; queries are written once in a shared dialect.
- **Client:** plain JavaScript, no framework and no build step.
- **Model layer (`llm.js`):** one set of prompts and JSON schemas, three providers. Every schema-bound call goes through a single function.
- **Background work (`sequences.js`):** an hourly Cloud Scheduler call reads replies, classifies them and sends due follow-ups. Everything tied to a send is matched by Gmail thread id.
- **Shared rules (`public/rules.js`):** reply classification, rep assignment and applying a reply to a lead live in one side-effect-free file used by both browser and server.
- **Deployment:** Cloud Run and Cloud SQL, secrets in Secret Manager. Setup guide (Turkish): [docs/gcp-kurulum.md](docs/gcp-kurulum.md).

A file-by-file map and the rules that must not be loosened are in [CLAUDE.md](CLAUDE.md) (Turkish). The feature-by-feature user guide is [docs/kullanim-kilavuzu.md](docs/kullanim-kilavuzu.md) (Turkish).

## Languages

Interface text stays Turkish in the source. When the language is English, `public/i18n.js` translates what reaches the screen from a dictionary keyed by the Turkish string (`public/i18n-en.js`); a test fails if a new string has no translation. The English demo also loads English sample data.

The language of the emails is a separate setting in the company profile (Turkish or English). With English selected, Claude is asked to write in English, the footer and opt-out line, reply drafts and the unsubscribe page are English, and the rule-based reply classifier recognises English phrases as well. The instructions to the model stay in one language so that the rules cannot drift apart; only the output language changes.

## What is real and what is not

| | |
| --- | --- |
| Run against the real service | Google sign-in, Gmail sending and reply reading (test mode, mail redirected to a test inbox), Claude email generation in Turkish and English, web research, the campaign agent with Claude and Hunter, HubSpot sync on a free account, Gemini on Vertex AI, the domain check (SPF, DKIM, DMARC) |
| Running now | A first small campaign to real recipients, sent from a Google Workspace mailbox. The first follow-ups went out on schedule through the hourly background job, and the bounce brake paused the mailbox on real bounces until a person resumed it. Results are not in yet and will be written up when the sequence ends |
| Not done yet | Handoff to a rep outside test mode; it needs a warm reply from that campaign |
| Only against fakes | Sending from several real mailboxes, Lusha, Claude on Vertex AI (no quota), Apollo (its search is closed on the free plan). The call list's rules and call outcomes mirrored to HubSpot (the card was seen only in the demos, on simulated data; the call brief was run once against real Claude at the model layer, not end to end from the UI). |
| Simulated by design | Opens, bounces and replies when Gmail is not connected, everything in the demo, and all data in the prospect pool. The demo campaign is scripted: the pattern it shows (emails with a hook get more replies) is an illustration, not a finding |

Each real run, with its numbers and what went wrong, is in the [case study](docs/case-study.md#what-i-measured); the full list and known limits are at the end of [CLAUDE.md](CLAUDE.md) (Turkish).

## How it was made

I designed the product and its rules, decided what to build and in what order, and tested it against real accounts. The code was written with Claude Code as a pair programmer; [CLAUDE.md](CLAUDE.md) is the working agreement the two of us kept up to date.

## License

[MIT](LICENSE)
