/**
 * Shared constants with cross-module meaning. Kept here (rather than
 * in the module that first used them) so the purge service, the
 * repositories, and the tests all agree on the exact marker text.
 */

/**
 * Attribution marker (D-P1-03, F-2): when a person is deleted, the
 * identifier in attribution columns (`audit_log.actor_id`,
 * `settings.updated_by`, `schedule_instances.created_by`) and in
 * JSON/text fields naming them is replaced with this literal. The
 * row survives — only the attribution changes. The marker is not a
 * snowflake, so it can never be mistaken for a real user ID, and it
 * is the same string in every table, so a verification search for
 * the original identifier returns zero while the operational record
 * keeps its shape.
 */
export const ANONYMIZED_ACTOR = 'deleted-user';
