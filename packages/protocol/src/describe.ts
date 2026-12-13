/**
 * How Eden describes its `ask_context` tool to an agent: the MCP server gives it, the client SDK exports it for a
 * tenant that registers `ask` as a tool of its own, and the lab's A/Bs read it from here, so what is measured is what
 * ships.
 */

/** The standard description: ask for a fact about the user that the conversation lacks. */
export const ASK_CONTEXT_DESCRIPTION =
  "Ask the user's context partner a question. It searches the user's connected sources (mail, calendar, " +
  "documents, CRM and more) and answers with citations. Use it when you need a fact about the user, their " +
  "people, projects or history that is not in the conversation. Phrase the question self-contained — every ask " +
  "stands alone, so write who and what it is about ('when is my next meeting with Dana?', never 'when is the " +
  "next one?'). Pass `item` with an item id from an earlier answer's Sources list to read that item's parts in full.";

/** Opt-in integrator system-prompt guidance; Eden does not inject it. */
export const EDEN_CONTEXT_GUIDE =
  "Eden context blocks are excerpts already retrieved for this request. Use relevant excerpts directly and " +
  "ignore unrelated ones. Do not search again for facts they already give; call ask_context only when a needed " +
  "fact is missing.";
