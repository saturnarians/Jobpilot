# Accounts: sign-up, sign-in and their limits

Sign-up sends a verification email; sign-in needs a verified address. Every outcome of sign-up (new, unverified,
already registered) gets the same answer, so the form cannot be used to test which emails have accounts: the inbox
gets the specifics. Google sign-in is in [google-sign-in.md](google-sign-in.md).

## Password checks under load

A password check is scrypt (N=16384, r=8, p=1): about 45 ms of CPU on purpose, so stolen hashes are slow to crack.

- **Off the main thread.** The check runs on libuv's thread pool (`crypto.scrypt`, in
  `packages/identity/src/password-hash.ts`), so pages, search and `/health` keep being answered during a sign-in
  surge. It used to run on the API's only thread: 2,000 logins at once froze the whole site for 17 s.
- **A few at once.** At most `JOBPILOT_PASSWORD_CHECKS_AT_ONCE` checks run together (default: CPU cores, up to 4),
  so threads stay free for file and network work. The Docker image sets `UV_THREADPOOL_SIZE=8`.
- **A bounded line, then "busy".** Up to `JOBPILOT_PASSWORD_CHECKS_WAITING` wait (default 200 per check at once,
  about 9 s of waiting on 2 cores). Beyond that, sign-in and sign-up answer **503 `BUSY`** with `Retry-After: 3`
  straight away, before any rate-limit counting or database work, so a retry caused by a busy server never uses up
  the person's tries.
- **The pages try again by themselves**, up to 12 times (about a minute), each after `Retry-After` plus a random
  extra of up to the same again, so everyone does not come back at the same moment. They show "Lots of people are
  signing in. Trying again in a moment…".
- Stored hashes are unchanged (`salt:hex`), so existing passwords keep working.

**Capacity is CPU.** Measured with `pnpm load:signin` ([load-testing.md](../operations/load-testing.md#sign-in-surge)):
about 24 checks a second per core. 2,000 people signing in at once all get in within about 45 s on 2 cores; 5,000
need about 4 cores to all get in within a minute (on 2 cores, 3,172 did within the pages' minute of retrying).

## Sign-in limits

Mobile networks in Nigeria (MTN, Airtel, Glo) put thousands of customers behind one address (CGNAT). A limit per
address alone refused real people: 490 of 500 in a load test. Each form now has a generous limit per address, which
still stops one machine flooding, and a limit per email (`apps/api/src/http/sign-in-limits.ts`). Signing in is tight per
email *and* network (an IPv4 address, or an IPv6 /64), so a stranger's wrong guesses do not lock the owner out:

| Form | Per address | Per email | Window |
|---|---|---|---|
| Sign in | 1,000 | 10 from one network, 100 in all | 15 min |
| Sign up | 60 | 3 | 1 h |
| Resend verification | 30 | 3 | 15 min |
| Password reset request | 50 | 3 | 15 min |
| Verify email, reset password (with a long random token) | 200 / 100 | — | 1 h / 15 min |

The per-email counters are keyed by a hash of the address, so the rate-limit table never holds emails.
Behind Caddy the address is the real client's (`JOBPILOT_TRUST_PROXY=1`, only from the proxy's private network).

## Trade-offs

- **Slower sign-in, not a frozen site.** In a surge, people wait up to a minute with a message instead of the whole
  site stopping. More CPU cores shorten the wait; making the hash cheaper would too, but would make stolen hashes
  faster to crack, so it stays.
- **More tries per address.** One address can now try 1,000 sign-ins in 15 minutes, against 10 before. Each account
  gets 10 tries per 15 minutes from one network and 100 from everywhere, which is what stops password guessing.
- **Lockout needs many networks.** Someone guessing from 10 or more networks at once can still use up an account's 100
  tries and block its sign-in for up to 15 minutes.
- **Busy answers are retries, not failures.** A 503 under load is expected; the alert that matters is
  `JobPilotEventLoopBlocked` (event loop held over 200 ms at p99 for 10 minutes).
