/**
 * Billing and account-data wiring shared by the API and the operator CLI, so both export and delete user data
 * the same way (CV files, decrypted answers for their owner, Paystack cancellation on deletion).
 */
import type { DatabasePort } from '../../persistence/src/database-port.ts';
import { AccountDataService } from '../../account/src/account-data-service.ts';
import { BillingService, billingConfigFromEnv } from '../../billing/src/billing-service.ts';
import type { ApplicationAnswersService } from '../../application-answers/src/answers-service.ts';
import type { CvStorageService } from '../../storage/src/cv-storage.ts';

export function createAccountRuntime(store: DatabasePort, deps: { applicationAnswers: ApplicationAnswersService; cvStorage: CvStorageService },
  env: Record<string, string | undefined> = process.env) {
  // Billing (Paystack). Off unless PAYSTACK_SECRET_KEY, PAYSTACK_PRO_PLAN_CODE and PAYSTACK_PRO_AMOUNT_KOBO are set.
  const billing = new BillingService(store, billingConfigFromEnv(env));
  const accountData = new AccountDataService(store, {
    answers: (userId, tenantId) => deps.applicationAnswers.list(userId, tenantId),
    readCv: (key) => deps.cvStorage.readByStorageKey(key),
    removeCv: (key) => deps.cvStorage.removeByStorageKey(key),
    cancelBilling: (userId, tenantId) => billing.cancelForDeletion(userId, tenantId),
  });
  return { billing, accountData };
}
