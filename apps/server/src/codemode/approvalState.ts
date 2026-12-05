// @effect-diagnostics nodeBuiltinImport:off - hashing has no Effect equivalent.
import * as NodeCrypto from "node:crypto";

import { stableStringify } from "@t3tools/shared/relaySigning";

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

/** The script a parked run belongs to: a continuation must send the same code that started it. */
export const codeDigestOf = (code: string) => sha256(code);

/**
 * The `state` (and `inputResponses` key) of one inner call's approval. `call.key` is
 * `<runToken>:<callId>`; the digest binds the name to the tool and arguments asked about, so an
 * answer stored for one call can never read as the answer to another.
 */
export const approvalStateOf = (call: {
  readonly name: string;
  readonly input: unknown;
  readonly key: string;
}) => `code-mode:${call.key}:${sha256(stableStringify([call.name, call.input])).slice(0, 16)}`;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
// The optional suffix is the request id McpClientInput appends to a state it hands to a client.
const REQUEST_STATE = new RegExp(`^code-mode:(${UUID}):\\d+:[0-9a-f]{16}(?: request=${UUID})?$`);

/**
 * The run token in a `requestState` a client echoed back, or undefined when it is not one of ours.
 * The token only selects an already authorized run; it never grants an approval.
 */
export const runTokenOfRequestState = (requestState: string | undefined) =>
  requestState === undefined ? undefined : REQUEST_STATE.exec(requestState)?.[1];
