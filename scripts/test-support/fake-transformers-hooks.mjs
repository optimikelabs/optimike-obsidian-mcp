export async function resolve(specifier, context, next) {
  if (specifier === "./semantic-index/transformers.mjs" && context.parentURL?.endsWith("/semantic-index-producer.mjs")) {
    return { url: new URL("./fake-transformers-client.mjs", import.meta.url).href, shortCircuit: true };
  }
  return next(specifier, context);
}
