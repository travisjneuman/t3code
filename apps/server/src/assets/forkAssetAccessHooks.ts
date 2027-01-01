/**
 * Fork add-on(thread-retention): serve disk-offloaded tool output images via
 * toolImageStore with legacy base64 fallback, extracted from AssetAccess.ts.
 */
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  readToolOutputImage as readSharedToolOutputImage,
  toolOutputImageBlocks,
} from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";

import * as ServerConfig from "../config.ts";
import {
  readToolImageSha256,
  readToolOutputImageBuffer,
} from "../orchestration-v2/toolImageStore.ts";

export const readForkToolOutputImage = Effect.fnUntraced(function* (
  item: OrchestrationV2TurnItem | null | undefined,
  index: number,
) {
  const block =
    item?.type === "dynamic_tool" ? toolOutputImageBlocks(item.output)[index] : undefined;
  const image = block === undefined ? null : readSharedToolOutputImage(block);
  if (image === null) return null;
  const toolImageSha256 = readToolImageSha256(block);
  if (toolImageSha256 !== null) {
    const config = yield* ServerConfig.ServerConfig;
    const bytes = yield* Effect.promise(() =>
      readToolOutputImageBuffer(config.stateDir, toolImageSha256, image.mimeType),
    );
    if (
      bytes !== null &&
      Math.ceil(bytes.byteLength / 3) * 4 <= MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH
    ) {
      return { mimeType: image.mimeType, bytes };
    }
  }
  return image.data === undefined || image.data.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH
    ? null
    : { mimeType: image.mimeType, bytes: Buffer.from(image.data, "base64") };
});
