import { createLogger } from '../../../../packages/observability/src/log.ts';

/** The API's JSON logger (packages/observability/src/log.ts). Pass requestId on request-scoped lines. */
export const logger = createLogger('api');
