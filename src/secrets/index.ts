export type {
  SavedSecretMetadata,
  SecretFieldSpec,
  SecretInjectionCancelInput,
  SecretInjectionRequestView,
  SecretInjectionSubmitInput,
  SecretUsageScope,
} from "./types.js";
export { SecretInjectionVault } from "./injection-vault.js";
export {
  createSecretsExtension,
  createSecretTools,
  SECRET_TOOL_NAMES,
  type SecretToolDeps,
} from "./tools.js";
