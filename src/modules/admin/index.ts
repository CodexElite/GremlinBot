/**
 * Administrative commands (Slice 4): `/schedule`, `/dashboard`,
 * `/config`, `/privacy`. Handlers resolve the actor tier and return
 * reply text; the router performs the single ephemeral reply. The
 * service layer stays the enforcement point (P1-28) — this module
 * never grants a tier, it only reads it from the interaction.
 */
export {
  handleAdminCommand,
  validateConfigValue,
  type AdminActor,
  type AdminCommandContext,
} from './commands.js';
export {
  actorFromInteraction,
  memberRoleIds,
  resolveActorTier,
  tierSatisfies,
  type InteractionActor,
} from './tiers.js';
