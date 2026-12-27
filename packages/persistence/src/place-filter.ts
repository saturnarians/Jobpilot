/** SQL side of location matching (docs/features/location-matching.md): the rules run once per distinct location, not per job. */
import { matchPlace, modeFits, type Place } from '../../matching/src/places.ts';
import type { QueryExecutor } from './database-port.ts';

/** A job's location and work mode as one value, for `IN (…)` with the keys below. */
export const PLACE_KEY = (alias: string) => `(COALESCE(${alias}.work_mode, '') || '|' || COALESCE(${alias}.location, ''))`;

/** What one search wants. `wanted` null: any place. `workMode` empty: any arrangement. */
export interface Area { wanted: Place[] | null; workMode: string }

/** Keys of the active jobs that suit at least one of `areas`; with `unclear`, also those whose location does not say. */
export async function placeKeys(database: QueryExecutor, areas: Area[], unclear: boolean): Promise<string[]> {
  const rows = await database.query<{ location: string | null; workMode: string | null }>(
    'SELECT DISTINCT location, work_mode AS "workMode" FROM jobs WHERE active = 1', []);
  return rows.filter((job) => areas.some(({ wanted, workMode }) => {
    if (!modeFits(workMode, job.workMode)) return false;
    const match = wanted ? matchPlace(job, wanted) : 'YES';
    return match === 'YES' || (unclear && match === 'UNCLEAR');
  })).map((job) => `${job.workMode ?? ''}|${job.location ?? ''}`);
}
