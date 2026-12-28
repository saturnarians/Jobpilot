# Location matching

JobPilot reads where a job is and shows a user the jobs they could take from where they are. Fixed rules and a place list, no AI: the same text always gives the same answer.

## Reading a location (`packages/matching/src/places.ts`)

Employers write locations freely. Each text is read to one or more countries and, when it says so, states:

| Text | Read as |
|---|---|
| `Austin, TX` / `Atlanta, Georgia` | United States, Texas / Georgia |
| `Lagos, Lagos` / `Lagos, Portugal` | Nigeria, Lagos / Portugal |
| `Remote - US`, `Remote in the UK or Ireland` | the named countries |
| `EMEA`, `Africa`, `LATAM`, `EU` | every country of the region |
| `Worldwide`, `Anywhere`, `Global` | no limit |
| `Remote`, `Hybrid`, nothing | not stated |

The place list (`places-data.json`: 252 countries, 3,800 states, 32,000 cities) comes from [GeoNames](https://www.geonames.org), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). `scripts/build-places.py` rebuilds it.

## Matching

- **Where to look:** the search's location; when it is empty, the country on the user's resume; when the resume gives none, the server's default country (`JOBPILOT_DEFAULT_COUNTRY`, **NG** unless set: JobPilot launches in Nigeria); with the default set to `none`, everywhere. "Anywhere" as the search location means no limit. A word that is no known place is looked for in the location text, as before.
- **On-site and hybrid** jobs must be in the wanted country, and in the wanted state when the search names a state or city.
- **Remote or local:** first-run setup and Resume → Details ask. *Remote* finds remote jobs, *Local* every job that is not remote (`workMode: LOCAL`), *Both* either. The answer is kept on each saved search; changing it on the Resume page changes them all.
- **Remote** jobs must be open to the wanted country, or worldwide.
- **Not stated** (just "Remote", "Hybrid", or an office somewhere in a region): scoring and matches keep the job and mark it **Location not confirmed**. The All jobs page leaves it out when a location is typed.

Matching happens before scoring, so no AI call is spent on a job in the wrong place.

**Automatic submission** only sends a job that clearly matches. Any other is filled and waits for the user. With "Anywhere", the job must still be open to the user's country (the resume's, else the default); with no country at all (default `none`), nothing is submitted automatically.

## The default country

For someone in Nigeria (on the resume, or by default), this is what matches:

| Job location | Match | Autopilot may send it |
|---|---|---|
| Remote - Nigeria, Lagos, Abuja | yes | yes |
| Remote, Africa · Remote (EMEA) · Remote - Worldwide · Anywhere | yes | yes |
| Plain "Remote" | yes (unclear) | no: filled, waits for the user |
| Remote - US, UK, Europe, EU only, Kenya, South Africa | no | no |

When JobPilot opens to more countries, set `JOBPILOT_DEFAULT_COUNTRY` to another code, or `none` for no limit.
Only a resume without a country is affected; a resume's own country always wins (`tests/default-country.test.ts`).

## Limits

- The nearest level is the state: "Ikeja" finds all of Lagos State. There is no distance in kilometres.
- A city name alone means the best-known one: "Birmingham" is in England, "Birmingham, AL" in Alabama.
- A country is where the job can be done, not a right to work there: visas and work permits are not checked.

## Tests

`tests/places.test.ts` (reading, matching, the job search filter) and `tests/pipeline.test.ts` (automatic submission).
