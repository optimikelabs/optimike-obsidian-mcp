import { createSealedTransformersEncoder } from "../../dist/adapters/embed/transformers.js";
import { validateVector } from "./bitnet.mjs";

// In-process document encoder for a sealed local Transformers.js model. The
// weights are hashed before loading and never downloaded at run time.
export function transformersClient(modelDir, modelId, revision, modelSha256) {
  let encoder;
  try {
    encoder = createSealedTransformersEncoder(modelDir, modelId);
  } catch {
    throw Error("--backend transformers requires a sealed model and an absolute --model-dir");
  }
  return {
    async profile() {
      const profile = await encoder.profile();
      if (profile.identity.revision !== revision || profile.identity.modelSha256 !== modelSha256) {
        throw Error("Local Transformers model does not match the expected model or encoding identity");
      }
      return profile;
    },
    tokens: input => encoder.tokens(input),
    async encode(parts, profile) {
      const rows = [];
      for (const part of parts) {
        const { vector } = await encoder.encode(profile.identity.documentPrefix + part.input);
        if (!vector) {
          rows.push(null);
          continue;
        }
        validateVector(vector, profile.model.dimensions);
        const bytes = Buffer.allocUnsafe(vector.length * 4);
        vector.forEach((value, i) => bytes.writeFloatLE(value, i * 4));
        rows.push(bytes);
      }
      return rows;
    },
  };
}
