# Case study: an outbound workflow where the AI drafts and a person decides

Live demo: [English](https://leadgen-demo-en-344629457065.europe-west1.run.app) · [Turkish](https://leadgen-demo-344629457065.europe-west1.run.app) · Code and setup: [README](../README.md)

## In short

- **The question.** How much of outbound sales can a language model take over while a person still reads and approves every email, and while the model is kept from inventing facts about the sender or the recipient?
- **What I built.** One application for the whole path: target profile, lead sourcing, drafting with Claude, approval, sending from Gmail, follow-ups, reply classification, handoff to a rep and CRM sync. It runs on Cloud Run with PostgreSQL, has about 430 automated tests and a public read-only demo.
- **Evidence so far.** Most parts have been run against the real service at least once, and those runs are listed below with their numbers; the ones that have not (a second sending mailbox, two data providers, one model provider) are named in the [README](../README.md#what-is-real-and-what-is-not). What is missing is the result that matters most: no campaign has been sent to real recipients yet. A first one (11 contacts) is prepared; its outcome will be added here whatever it is.
- **What I learned.** Contact data is the bottleneck, not writing: a contact lookup found the right role at 2 of 20 institutions until I filtered by department, then at 11. The model keeps to the facts it is given but drifts into promises, so a person has to read every draft. And real-service runs kept finding bugs the fakes had hidden, including a scheduler failure that only appeared on PostgreSQL.
- **My part.** Product decisions, rules, order of work and testing against real accounts; the code was written with Claude Code under those rules.

## The problem

A small B2B sales team doing outbound spends most of its time on work that is not selling: building a list, checking that the company is not already a customer, finding the right person and a working address, writing a first email that does not read like a template, remembering to follow up, and then sorting replies and passing the warm ones to the right colleague. Each step usually lives in a different tool, and the hand-offs between them are where leads get lost or get emailed twice.

The obvious answer is to automate all of it with a language model. The obvious failure is a system that sends confident, slightly wrong emails at scale from the company's own domain. I wanted to find out how much of the work a model can take over while a person stays responsible for everything that leaves the building.

The project began as a proof of concept for a B2B sales team in Turkey and continued as a personal project.

## What I built

![The campaign agent's steps in the demo](img/campaign-agent.jpg)

*The campaign agent in the public demo (sample data; the run shown is a re-enactment).*

One application that covers the whole path: company profile, ideal customer profile, lead sourcing, overlap check, email and follow-up drafting, approval, sending, reply handling, handoff to a sales rep, and CRM sync. The [README](../README.md#what-it-does) lists each step.

Three parts are worth describing in more detail.

**Reply handling.** A background job reads replies from Gmail, classifies them into seven classes, assigns a rep by region, sector or load, drafts an answer, sets a reminder for "get back to me in spring", extracts the referred person from "this is not my area, write to X", and opens a CRM deal for warm replies. The user sees a prioritised list instead of an inbox.

**The campaign agent.** The user writes a goal in one sentence. Claude then works with three tools: research companies on the web, look up contacts for the companies it found, and finish with a reasoned list. In its first real run it noticed that its first research returned weak results and changed the focus on its own; in the second it started from what the user had accepted and rejected the time before. It has no tool for sending or saving, so the worst it can do is suggest a bad list.

**The dashboard.** A campaign funnel with the conversion at each stage, and a "what works" table that compares reply rate by hook, sector, title, email engine or mailbox. Rows with fewer than five delivered emails are flagged, because a rate over three emails reads as a finding and is not one. The numbers in the demo come from a scripted sample campaign and are labelled as simulation; the real measurement is still the first item under "what I would do next".

**Learning from replies.** The agent already learned from which companies the user accepted. A second loop learns from who replied: send results are tabulated by sector and title against the ICP, and the app suggests adding groups that reply positively from outside the ICP and dropping groups inside it that never do. The counting is done in code. Claude only reads the table and argues for a suggestion, each suggestion has to name a row, and the server throws away any that the numbers do not support. It is wired and tested with a fake model; it has not run against the real API, and there are not yet enough real sends for it to say anything.

**A weekly summary.** Everything above happens when someone opens the app. The weekly summary is the first thing the app says unprompted: once a week it mails progress against a quarterly goal, the week's numbers, the open deals it reads from the CRM and a few rule-based suggestions, and the same summary sits on the Dashboard. There is no model in it; a projection that says "5 of 10 at this pace" is arithmetic, and it stays silent when there are only simulated numbers to report. It has run against fake CRM and mail services only.

**The prospect pool.** A separate module that learns from order history which kinds of businesses buy, scores new ones from 0 to 100 and explains each score. It currently runs on synthetic data and is labelled that way everywhere it appears.

## Decisions that shaped it

**Approval is a server rule, not a button.** It is not enough for the interface to ask for confirmation. The server schedules a follow-up only if its exact text arrived as part of an approved send, and it cancels pending follow-ups on any reply, bounce, opt-out or reset. An automated email that nobody read cannot exist in this system.

**The model never sees who the person is.** Prompts carry company, title, sector and city. Names and addresses are added after the model returns. This costs some personalisation and removes a whole category of risk: personal data in a third-party API, and a model addressing someone by a name it guessed.

**A hook needs a source.** The line that makes an email feel personal ("I saw you opened a second warehouse") is also the line most likely to be invented. So a hook is only produced from data with a source, the source is shown next to the draft, and findings from web research never become a hook until the user has opened the link.

**Verify what the model cites.** Web research returns companies with source URLs. Each URL is checked against the search results the model actually received; anything that does not appear there is flagged and left unselected.

**Agent memory is derived, not written.** The agent improves across runs because the next run is told which companies the user accepted and rejected and what the user noted. The model does not write its own memory. Company names and research text come from the open web, and letting that flow into a permanent instruction would be an injection path.

**Protect the sender.** Warm-up limits, per-mailbox caps, a bounce brake and a cooldown per address are enforced where the email is sent, so no code path can skip them. Emails are plain, with no tracking pixel, which means there is no open rate. I chose deliverability over that metric.

**History is append-only.** What was sent to whom, and who opted out, is the record a company needs if someone complains. Database triggers reject changes to it, and "reset all data" leaves it alone.

**Tests cannot spend money.** Every external service has an in-memory fake, and an unknown outbound address fails the test. That made it safe to let an AI pair programmer run the suite freely, and it is why a rule such as "no send without approval" has a test that breaks when the rule is loosened.

## What I measured

- Web research, one real run: five companies requested, four searches, 58 seconds, roughly 71 thousand input and 5 thousand output tokens (about 0.40 USD). All five companies were real and their sources verified.
- Campaign agent, first real run with Claude and Hunter: four turns, two research calls, 245 seconds. Research mostly found companies through job listings, eight of nine came back without a domain, and a contact was found at only one.
- Campaign agent, second real run on the same goal with campaign memory (one earlier decision: one company accepted, two rejected, plus a user note about company size): five turns, two research calls, three contact lookups, 128 seconds. The agent opened by citing the earlier decision and narrowed its research to companies like the accepted one. All four companies it found had verified sources, three came with a domain, and it did not bring back any company from the first run. Contacts were found at two, neither with a target title.
- Campaign agent, same goal with and without memory, side by side (target of three companies, both runs started together). With memory: three turns, two research calls, no contact lookups, 112 seconds. It cited the earlier decision, searched a narrower size band, then rejected all three companies it found itself (two over the user's 500-employee limit, one outside Istanbul) and returned no suggestions. Without memory: five turns, two research calls, six contact lookups, 173 seconds, about twice the tokens. It found fifteen companies and suggested three, none with a contact in the target title and one with an unverified source, both of which it said in its own summary.
- Learning from replies with the real Claude API, on a made-up table of 29 delivered emails: three suggestions, all three passed the server's check and matched the rule-based ones. It said the sample was small, made no suggestion for the small rows, and did not follow an instruction I planted in a sector label.
- Other model providers through Vertex AI. Gemini wrote a Turkish email with two follow-ups in ten seconds and classified a reply in five; it used the hook, kept to the profile's proof points, extracted the follow-up date and left a `[pricing]` placeholder instead of inventing a price. Claude on Vertex could not be tried: the request reached Vertex and authenticated, but a new project has zero quota for Claude models, and the app's error message called it a rate limit until I changed it.
- Website profile suggestion on a near-empty site: one search, twelve seconds, and an empty suggestion rather than an invented one.
- A third agent goal (small furniture makers in another city): seven companies with verified sources and domains, and no contact found at any of the six it looked up. Contact data for small Turkish companies is thin, and the agent said so and handed over a list without contacts.
- HubSpot against a real free account. Company, contact, note, deal, deal search, pipeline stages and the weekly summary's CRM section all worked with a service key (new accounts no longer offer private apps). Three things the fakes had hidden: the account's pipeline was customised, so the default deal stage did not exist and deal creation failed; two calls a second apart created the same company twice, because HubSpot's search sees a new record only after a few seconds; and HubSpot rejects `.example` addresses. I fixed the first two the same day (the deal now opens in the pipeline's first open stage, and a company just created is remembered for a few minutes) and re-ran them through the app's own endpoints against the real account.
- A second live round on real Gmail in test mode: an email with a PDF attachment, a reply read and classified, an unsubscribe recorded, and both follow-ups cancelled for the right reason. Running out of API credit mid-session showed the fallback: generation dropped to the template, and the warning was immediately overwritten by the success message, so it looked silent. That is fixed; the template is still visibly cruder than the model's text.
- Real Claude email generation on sample leads: thirteen calls, no invented facts beyond the company profile.
- Contact lookup at large institutions, real Hunter, 20 university domains, target role head of IT: the unfiltered search returned people for every domain but the target role for only 2 of 20 (the first ten people came from the library, public relations, construction). The same search with Hunter's department filter found the head of IT at 11 of 20. The app now repeats the search with the department when the first one finds no matching title.
- Preparing a first real campaign (11 contacts; since sent to real recipients, with the first follow-ups delivered by the hourly job and the bounce brake triggered on real bounces; results will be added when the sequence ends): a Google Workspace account connected as a sending mailbox without being blocked; the domain check ran against a real domain for the first time and correctly reported SPF and DKIM present and DMARC missing. Claude wrote 11 Turkish emails with two follow-ups each using only the facts in the profile, but it turned benefits into promises ("effortless", "no extra load on your team") and wrote sentences that implied experience the profile did not claim. The reviewer has to catch these; this is why nothing is sent without a person reading it.

These are single runs, not benchmarks. The side-by-side agent run is one pair: memory made the agent stricter and cheaper, and on a narrow goal that meant an empty list rather than a better one. Research results change from run to run, so one pair does not settle how much memory adds. Apollo could not be tried at all: its people search and match endpoints are closed on the free plan, so the Apollo path has only run against a fake. I have no reply-rate numbers, because no campaign has been sent to real prospects; opens and replies in the demo are simulated.

## What did not work, and what I changed

- **Contact data is the bottleneck, not writing.** For mid-sized Turkish companies, contact lookup returned zero or one person per domain. The agent now recommends such a company without a contact and says so, instead of dropping it or guessing.
- **Name-based domain lookup returns look-alikes.** Searching a provider by company name returned a different company with a similar name. A returned domain is now accepted only when the organisation name matches, and it is shown with a warning.
- **The title matcher agreed too easily.** In the second real run the lookup tool marked an accounting manager as a match for "operations manager": the shared word "manager" and a verified address were enough. The agent noticed and said so in its summary, which is the only reason I saw it. Matching now looks at the functional area only, and there is a test for that case.
- **Rule-based classification is brittle.** Substring rules misread ordinary sentences as auto-replies. Claude classifies real replies now; the rules remain as a fallback and always win for "unsubscribe".
- **Too much logic started in the browser.** Scoring, the generation flow and the overlap check still run client-side. Reply handling has been moved to the server; the rest is the next step before the product can serve more than one company.

## What I would do next

1. Send one small real campaign and measure positive-reply rate per hook type.
2. Repeat the with/without-memory comparison enough times to separate memory from run-to-run noise, and give the agent a way to say which constraint emptied the list.
3. Finish the live end-to-end check. One round ran on the deployed app with real Gmail and the real Claude API in test mode (all mail redirected to a test inbox): English emails generated, approved and sent, a reply read from the same thread and classified, its follow-up cancelled, and the lead handed to a rep. It also exposed a setup mistake the app accepted silently (a rep line typed without commas), which the profile form now rejects. The unsubscribe link worked from a real mail client, but its label was still Turkish in the English email: the profile held the Turkish default with different capitalisation, so it was treated as custom text. Stock texts are now recognised regardless of language and case. Still open: the scheduled follow-up actually going out, and handoff outside test mode.
4. Move the remaining rules to the server and make the data model multi-tenant.

## How I worked

I wrote the product decisions and the rules above, chose the order of work, and tested against real accounts. Claude Code wrote most of the code under those rules. The file [CLAUDE.md](../CLAUDE.md) is the running agreement: structure, rules that must not be loosened, what has been verified against real services and what has not. Keeping that last list honest was the most useful habit of the project.
