import { requireOptionalNativeModule } from 'expo';

type SubjectLiftModule = {
  isAvailable: boolean;
  liftSubject(inputPath: string): Promise<string | null>;
};

// Optional so the JS bundle still loads on platforms/builds where the native
// module isn't present (e.g. Android, or before a native rebuild).
const SubjectLift =
  requireOptionalNativeModule<SubjectLiftModule>('SubjectLift');

/** True when on-device subject extraction (iOS 17+) is available. */
export const isSubjectLiftAvailable = SubjectLift?.isAvailable ?? false;

/**
 * Lifts the foreground subject (the food) off its background and returns a
 * file:// path to a transparent-background PNG. Returns `null` when extraction
 * isn't possible (no subject found, pre-iOS 17, simulator, etc.) so callers can
 * fall back to the original photo.
 */
export async function liftSubject(inputPath: string): Promise<string | null> {
  if (!SubjectLift) return null;
  try {
    return await SubjectLift.liftSubject(inputPath);
  } catch {
    return null;
  }
}
