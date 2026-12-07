# Search chat

Describe the job you want in your own words instead of filling in filters. JobPilot turns what you say into search settings, shows them to you, and saves them as a [saved search](recommendations.md) **only when you press Save**.

Open it at **/jobs/chat** (linked from the Jobs page).

> "Senior backend roles, remote or in Lagos, at least USD 80k a year, no crypto"
> → `senior backend · Lagos · remote · USD 80K+/year · fit 7+ · not crypto`

You can adjust any setting by hand under **Adjust by hand**, and **Preview matching jobs** opens the Jobs page with the same role, place and work mode.

## What the settings can say

| Setting | Example | How it filters |
|---|---|---|
| Role, skill or company | `backend engineer` | Words in the title, company or description |
| Location | `Lagos` | Words in the job's location |
| Work mode | remote, hybrid, on-site | The job's published work mode |
| Minimum pay per year | `USD 80000` | Jobs whose published **top** of range, converted to a year (month ×12, week ×52, day ×260, hour ×2080), reaches it. Only compared within the **same currency**; JobPilot doesn't convert currencies. |
| Include jobs without pay | on by default | Most postings don't publish pay. Turn it off to see only jobs that do. Jobs in another currency are kept too, for the same reason. |
| Avoid | `crypto, agency` | Jobs whose title or company contains any of these words are hidden (up to 20) |
| Fit threshold | 7 | Saved searches add jobs scoring at least this to your queue |

## Where your chat goes

| What | Where it's kept | Who can see it | How long |
|---|---|---|---|
| Your messages and JobPilot's replies | `search_chats`, `search_chat_messages` | Only you | **30 days after the last message**, then deleted automatically (the worker checks hourly; listing your chats also purges). Delete a chat any time. |
| The settings being worked out | The chat row | Only you | Same as the chat |
| A saved search | `saved_searches` | Only you | Until you delete it; only created by **Save** |
| Memory | `search_memory` | Only you | Until you remove it |

Each message is sent to the **AI model this server is configured with** to understand it (the same one used for drafting, [docs/llm-strategy.md](../llm-strategy.md)). With a local model such as Ollama, messages never leave the machine. Without a model, JobPilot matches words simply and says so in its reply.

Everything above is included in **Download my data** and removed by **Delete my account** ([account-data.md](account-data.md)).

Operators: `JOBPILOT_SEARCH_CHAT_RETENTION_DAYS` (1–365, default 30).

## Memory: "What JobPilot knows about your search"

Memory is a short list of job-search preferences that each new chat starts from, so you don't repeat yourself. It's shown in full on the chat page.

- **Nothing is remembered unless you say yes.** After a reply, JobPilot may ask "Remember for future chats? Industry: fintech [Yes] [No]". Ignoring it is the same as No.
- You can add a line yourself, remove any line, or **Forget everything**.
- Kinds: role, skill, location, work mode, minimum pay, seniority, industry, avoid. Minimum pay, work mode and seniority keep one value each; a new one replaces the old.
- Up to 40 lines.

### Never remembered

Whatever you type, JobPilot refuses to remember (and drops from the settings) anything about **visa or immigration status, health or disability, family or relationships, religion, ethnicity, gender or sexuality, age, what you earn now or earned before, debts, or criminal records**. A minimum pay you *want* is a search setting; your current salary is not.

This matters because a saved list like this tends to get reused. If something sensitive affects your search (for example, you need visa sponsorship), say it in the chat for that search; it stays in that chat's history and is deleted with it.

### How the model is kept honest

The model only **suggests**; the server checks every answer before using it:

- Memory suggestions must use a known kind, contain words you actually typed, and pass the sensitive-detail filter.
- A pay floor is used only if that number appears in your own messages and has a currency. The model can't invent one.
- Settings are length-limited and validated the same way as the saved-search form.
- Your text is fenced in the prompt so it can't rewrite the instructions.

## Limits

30 messages per hour per user (plus the server's daily AI budget), 20 new chats per hour, 60 messages per chat, 50 chats kept.

## API

| Method | Path | Notes |
|---|---|---|
| GET / POST | `/api/v1/search-chats` | List (title, summary, `expiresAt`) / start a chat (starts from memory) |
| GET / DELETE | `/api/v1/search-chats/:id` | Messages, current settings, `expiresAt` / delete the chat and its messages |
| POST | `/api/v1/search-chats/:id/messages` | `{message ≤2000}` → `{reply, proposal, remember[], method: AI\|RULES, summary}`. `remember` are suggestions only. |
| PUT | `/api/v1/search-chats/:id/proposal` | Adjust settings by hand |
| POST | `/api/v1/search-chats/:id/save` | `{name?}` → creates the saved search |
| GET / POST / DELETE | `/api/v1/search-memory` | List / add `{kind, value}` (400 for sensitive values) / forget everything |
| DELETE | `/api/v1/search-memory/:id` | Forget one line |

Extension tokens can't use these routes. `GET /api/v1/jobs` also accepts `minPay` + `payCurrency`, `includeUnstatedPay=false` and repeated `exclude=` parameters.
