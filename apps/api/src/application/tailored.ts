/**
 * The tailored CV and cover letter for one Instant Apply session, as the server fill makes them
 * (docs/features/tailored-applications.md). Used for the extension's cover letter and for downloading what was sent.
 */
import { tailoredMaterials, tailoringEnabled, type TailoredMaterials } from '../../../../packages/composition/src/tailored-materials.ts';
import { cvRewording } from '../../../../packages/composition/src/cv-rewording.ts';
import { candidateProfiles, cvImport, fillFacts, instantApply, persistence, resumes } from '../composition.ts';

/** Shows the wording a form fill stored for this job; never asks the model itself. */
const reword = cvRewording({ persistence, candidateProfiles });

export async function sessionTailoredMaterials(userId: string, tenantId: string, sessionId: string): Promise<TailoredMaterials | null> {
  if (!tailoringEnabled()) return null;
  const session = await instantApply.getSession(sessionId, userId, tenantId);
  const profile = session ? await candidateProfiles.getSessionProfile(userId, tenantId, sessionId) : null;
  if (!session?.job || !profile) return null;
  // The same facts the server fill uses: confirmed profile facts plus resume fields.
  const facts = await fillFacts(userId, tenantId, (await candidateProfiles.getSessionFacts(userId, tenantId, sessionId))
    .map((fact) => ({ key: fact.key, value: fact.value, verified: Boolean(fact.verified) })));
  return tailoredMaterials({ resumes, cvReader: cvImport, reword }, { userId, tenantId, job: session.job, facts, cvDocumentId: profile.cvDocuments[0]?.id ?? null }).catch(() => null);
}

/** The letter a fill sends: the newest one the user approved for this job and profile version, else the tailored one. */
export async function sessionCoverLetter(userId: string, tenantId: string, sessionId: string): Promise<string | null> {
  const profile = await candidateProfiles.getSessionProfile(userId, tenantId, sessionId);
  const approved = profile && (await persistence.listApprovedSessionMaterials(sessionId, userId, tenantId))
    .find((item) => item.type === 'COVER_LETTER' && item.profileId === profile.profileId && item.profileVersion === profile.version);
  return approved ? approved.content : (await sessionTailoredMaterials(userId, tenantId, sessionId))?.coverLetter ?? null;
}
