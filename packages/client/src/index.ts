export {
  DEFAULT_WAIT_MS,
  EdenClient,
  edenId,
  redactUrls,
  type EdenClientOptions,
  type EdenUsage,
  type EdenSourceInfo,
  type EdenSourcesResult,
  type PushedItem,
  type SourceChange,
} from "./client";
export { hashParts } from "./conversation";
export { defaultOnError, edenEnv, fixFor, type EdenEnv } from "./on-error";
export {
  findLocalBinary,
  LocalEden,
  resolveLocalEden,
  startLocalEden,
  type LocalEdenOptions,
  type StartedLocalEden,
  type StartLocalEdenOptions,
} from "./local";
export {
  createLocalSurface,
  envOf,
  MAX_KEPT_BYTES,
  MAX_SEEN,
  rememberCopyCount,
  rememberReported,
  textOf,
  type LocalSurface,
  type LocalSurfaceOptions,
  type SurfaceSession,
  type TextBlock,
} from "./surface";
export { guardTool, guardTools, type Checker, type GuardOptions } from "./guard";
export { askContextSchema, heldResult, withContext, withSources, type ChatMessageLike } from "./messages";
export { probeLocalModel, type LocalModelProbeOptions, type LocalModelProbeResult } from "./model-probe";
// The description Eden recommends for `ask`, and the optional prompt wording for reading Eden's packets.
export { ASK_CONTEXT_DESCRIPTION, EDEN_CONTEXT_GUIDE } from "@eden/protocol";
export type {
  ActionCheck,
  AgentEvent,
  AskResponse,
  ExplainedDecision,
  ExplainResponse,
  Injection,
  ObserveResult,
  SourceChangedReason,
  SourceChangedResult,
} from "@eden/protocol";
