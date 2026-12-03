export { PurgeService, computeAgeOut, enumeratePersonCandidates } from './purge-service.js';
export type {
  AgeOutInfo,
  PersonPurgeCounts,
  PurgePreview,
  PurgeResult,
  ResumeOutcome,
  PurgeServiceDeps,
} from './purge-service.js';
export { pruneRetention, resolveAuditRetentionDays } from './retention.js';
export type { RetentionDeps, RetentionReport } from './retention.js';
