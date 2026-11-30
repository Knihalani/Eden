/**
 * The lab uses the engine's shipped compact local card extraction exactly. This module remains as the stable import
 * location for benchmark scripts written while the extractor was a lab prototype; do not fork the prompt or repair
 * logic here, or the benchmark stops measuring the product.
 */
export { COMPACT_CARD_FORMAT, COMPACT_CARD_SYSTEM, CompactCardMaker } from "@eden/engine";
