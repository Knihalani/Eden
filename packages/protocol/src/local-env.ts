/**
 * Model configuration a local Eden inherits from its owner, in the fixed order the share record fingerprints it
 * (D2109). Endpoint credentials in this list are inherited deliberately; unrelated paid-provider variables
 * stay scrubbed.
 */
export const LOCAL_MODEL_ENV = [
  "EDEN_MODEL",
  "EDEN_MODEL_BASE_URL",
  "EDEN_MODEL_API_KEY",
  "EDEN_MODEL_TIMEOUT_MS",
  "EDEN_EMBED_MODEL",
  "EDEN_EMBED_BASE_URL",
  "EDEN_EMBED_API_KEY",
  "EDEN_EMBED_TIMEOUT_MS",
  "EDEN_MODEL_ROLES",
  "EDEN_ENGINE_CONFIG",
  "EDEN_ADAPTER",
  "EDEN_SCREEN",
] as const;
