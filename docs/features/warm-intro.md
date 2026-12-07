# Warm intro

A short, personal note to someone at the company, such as the hiring manager, the team lead or a founder, written alongside your application. **JobPilot never sends it.** You copy it, or open it in your own email app, and send it yourself.

It's on each application's page, under **Warm intro**.

## Finding who to write to

| Button | Where it looks | What it can find |
|---|---|---|
| **Look in the posting** | The job posting you're applying to | People it names ("You'll report to Ada Obi, Head of Engineering") and hiring inboxes ("jobs@acme.com") |
| **Use a page you choose** | A public `https://` page you give it (team page, founder's blog), or text you paste | Names, titles and work emails published there |
| **Search the web** (when the server has a search provider) | Web-search results for the company and the team | Names and titles shown in result titles and snippets |
| **Add someone yourself** | You | Whoever you found, for example on LinkedIn in your own browser |

Every suggestion shows **where it came from**, with a link. Check it before writing.

### The rules

- **Professional facts only:** name, job title, and a work email *published* in the posting or on your chosen page. Phone numbers, home addresses and personal accounts are never kept, even when they appear in a snippet.
- **Emails are never guessed** (no "firstname.lastname@" patterns). Search contributes names and titles only.
- **Web search never opens result pages.** It uses what the search engine shows (title, snippet, link). So LinkedIn pages are never scraped, but a LinkedIn result's title, such as "Ada Obi – Head of Engineering – Acme", can still suggest a person.
- **The person must be at this company:** a search result must mention the company's name.
- **Some sites are never fetched as pages:** LinkedIn, Facebook, Instagram, X/Twitter, TikTok, Threads, Indeed and Glassdoor. Copy the text you need and paste it instead.
- **AI reading is checked against the source:** when a model helps read a page, every name and email it returns must appear word for word in that page. Invented people are dropped.
- **Everything belongs to one application.** Contacts and the draft are stored with that application only (`outreach_contacts`, `outreach_drafts`), never as a profile of the person. They're deleted with the application or your account, and included in your data export.

## The message

- **Write to them** drafts 60–110 words addressed to that person. It mentions one or two strengths taken **only** from your resume and facts, and ends with a low-pressure ask.
  - With a configured model, the AI draft is checked: right greeting, sensible length, no links or addresses. Otherwise a simple template is used.
- **No one named?** **Write with a [name] placeholder** leaves the greeting for you.
- **Edit freely,** then **Save changes**. **Copy message** copies it; **Open in your email app** appears when the contact has a published email, and fills in the subject and body.

## Web search setup (optional)

Free first. Pick one, then run `pnpm doctor` to check it.

**SearXNG on your Fedora machine: free, open source, self-hosted.**

```bash
# Docker CE installed as in docs/operations/run-locally.md
mkdir -p ~/searxng && cat > ~/searxng/settings.yml <<'YAML'
use_default_settings: true
server:
  secret_key: "change-me-to-a-long-random-string"
  limiter: false
search:
  formats: [html, json]
YAML
docker run -d --name searxng --restart unless-stopped -p 127.0.0.1:8888:8080 -v ~/searxng:/etc/searxng:Z docker.io/searxng/searxng:latest
```

Then add these to `.env`:

```
JOBPILOT_SEARCH_PROVIDER=searxng
JOBPILOT_SEARCH_URL=http://127.0.0.1:8888
```

**Tavily** (hosted, free monthly credits, no card): `JOBPILOT_SEARCH_PROVIDER=tavily` and `JOBPILOT_SEARCH_API_KEY=…`.

**Brave** (hosted, monthly credits, card at signup): `JOBPILOT_SEARCH_PROVIDER=brave` and `JOBPILOT_SEARCH_API_KEY=…`.

Each **Search the web** click makes two queries. It's limited to 10 clicks per user per day.

## API

All routes are under `/api/v1/instant-apply/sessions/:id/outreach` and need a signed-in owner.

| Method | Path | Body |
|---|---|---|
| GET | `` | → `{contacts, draft, searchAvailable}` |
| POST | `/contacts` | `{from: "posting"}`, `{from: "page", url}` or `{from: "page", text}`, `{from: "search"}`, `{from: "manual", name, title, email}` |
| DELETE | `/contacts/:contactId` | |
| POST | `/draft` | `{contactId}` or `{contactId: null}` for "[name]" |
| PUT | `/draft` | `{body}` (your edits) |
