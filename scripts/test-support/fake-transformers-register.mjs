// `node --import` entry for producer tests: swaps the in-process Transformers.js client for a hermetic fake.
import { register } from "node:module";

register("./fake-transformers-hooks.mjs", import.meta.url);
