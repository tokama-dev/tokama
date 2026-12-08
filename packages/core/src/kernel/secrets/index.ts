// kernel/secrets: connection credentials in the OS secret store (macOS Keychain, the Secret Service
// on Linux; Windows Credential Manager later), behind one interface. There is no fallback: with no
// OS store a call fails with a reason, and nothing is kept in a file or an environment variable.
// Values travel as `Secret`, which never prints itself, so they stay out of logs, agent prompts and
// errors.
import type { ProcessRunner } from "../process/index.js";
import { createKeychainStore } from "./keychain.js";
import { createSecretServiceStore } from "./secret-service.js";
import { unsupportedSecretStore, type SecretStore } from "./store.js";

export { createKeychainStore, type KeychainStoreOptions } from "./keychain.js";
export { createSecretServiceStore, type SecretServiceStoreOptions } from "./secret-service.js";
export { Secret } from "./secret.js";
export { SECRET_MASK, scrubSecrets } from "./scrub.js";
export {
  MAX_SECRET_BYTES,
  SECRET_SERVICE,
  createMemorySecretStore,
  unsupportedSecretStore,
  type SecretError,
  type SecretErrorCode,
  type SecretRef,
  type SecretStore,
} from "./store.js";

/** The OS secret store of this machine; `unsupported_platform` on every call where there is none yet. */
export function createSecretStore(options: { readonly platform?: NodeJS.Platform; readonly runner?: ProcessRunner } = {}): SecretStore {
  const platform = options.platform ?? process.platform;
  const runner = options.runner === undefined ? {} : { runner: options.runner };
  if (platform === "darwin") return createKeychainStore(runner);
  if (platform === "linux") return createSecretServiceStore(runner);
  return unsupportedSecretStore(platform);
}
