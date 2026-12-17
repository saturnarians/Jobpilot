/**
 * The tailored CV and cover letter for one Instant Apply session, as the server fill makes them
 * (docs/features/tailored-applications.md). Used for the extension's cover letter and for downloading what was sent.
 */
import { tailoredMaterials, tailoringEnabled, type TailoredMaterials } from '../../../../packages/composition/src/tailored-materials.ts';
import { candidateProfiles, cvImport, fillFacts, instantApply, resumes } from '../composition.ts';

export async function sessionTailoredMaterials(userId: string, tenantId: string, sessionId: string): Promise<TailoredMaterials | null> {
  if (!tailoringEnabled()) return null;
  const session = await instantApply.getSession(sessionId, userId, tenantId);
  const profile = session ? await candidateProfiles.getSessionProfile(userId, tenantId, sessionId) : null;
  if (!session?.job || !profile) return null;
  // The same facts the server fill uses: confirmed profile facts plus resume fields.
  const facts = await fillFacts(userId, tenantId, (await candidateProfiles.getSessionFacts(userId, tenantId, sessionId))
    .map((fact) => ({ key: fact.key, value: fact.value, verified: Boolean(fact.verified) })));
  return tailoredMaterials({ resumes, cvReader: cvImport }, { userId, tenantId, job: session.job, facts, cvDocumentId: profile.cvDocuments[0]?.id ?? null }).catch(() => null);
}
