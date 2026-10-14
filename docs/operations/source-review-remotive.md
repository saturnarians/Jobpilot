# Source review: Remotive public API — not activated

Review date: 2026-10-13
Decision: **Do not enable for the current JobPilot authenticated listing workflow without written permission from Remotive.**

Official references reviewed:
- API documentation: https://remotive.com/remote-jobs/api
- Current site terms: https://remotive.com/terms-of-use
- API project documentation: https://github.com/remotive-com/remote-jobs-api

The API documentation describes public access for developers to share jobs, asks consumers to link back to the Remotive listing and name Remotive as the source, says jobs are delayed by 24 hours, advises fetching a couple of times per day (max four per day), and warns that using listings to collect signups/email addresses to show a listing breaches its terms. The current site terms also restrict automated extraction without written permission and commercial reuse of job listings.

JobPilot's current product includes authenticated accounts and profile data. That creates enough ambiguity/risk around showing listings after sign-up that we must not turn this source on based only on the existence of a public endpoint. Obtain written permission that explicitly covers JobPilot's use case, listing visibility, attribution, storage/retention, and commercial use before integration. Re-review the current terms before any future activation.

No request was sent to the API and no source was enabled. This is a terms review, not legal advice or proof of permission. Until a source is approved, Phase 2's real-source exit gate remains blocked.
