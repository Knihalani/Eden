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
  "EDEN_SCREEN",
  // The operator's answer to a reasoning-by-default endpoint (D2270): the roles' tight reply caps burn on
  // reasoning exactly as the agent's own calls do, and the scrubbed copy never carried the word (D2317).
  "EDEN_DISABLE_THINKING",
  // The in-process encoder (D2364, D2365): a model directory, the runtime's module path and the encoder's query
  // instruction — model configuration as the endpoint's names are, never credentials.
  "EDEN_EMBED_ONNX",
  "EDEN_ORT_MODULE",
  "EDEN_EMBED_QUERY_PREFIX",
  "EDEN_RERANK_ONNX",
] as const;
